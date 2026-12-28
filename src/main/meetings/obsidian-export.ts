// Obsidian: after a meeting is done, its AI notes (notes.md) are saved as "YYYY-MM-DD Title.md" in a folder you
// pick (your vault). Off by default (Settings: obsidianExportEnabled, obsidianFolder).
//
// Rules that keep it from slowing anything down or losing anything:
// - The meeting hook only puts the meeting on this file's own queue and returns at once. The meeting queue never
//   waits for a save (a slow OneDrive write would hold up the next meeting and keep its engine loaded).
// - One save at a time, async file work only (fs/promises), and it waits while a dictation is running.
// - It reads notes.md by its own path (and another meeting's meeting.json by its path, to tell two imports of one
//   recording apart). It never lists, stats or opens a meeting folder (on Windows that changes
//   the folder's "last opened" time, which fires the Meetings page's folder watch). It never reads my-notes.md.
// - It never creates the vault folder, never overwrites a file it didn't write, and a later save for the same
//   meeting replaces only its own earlier file. Failures are kept as a short code, never thrown into the pipeline.
import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import type { MeetingMeta } from '../../shared/meetings';
import type { MeetingSavedHook } from './controller';
import { META_FILE, NOTES_FILE, TRANSCRIPT_FILE } from './library';

/** The file calls the exporter makes (fs/promises in the app; a fake in tests). */
export interface ExportFs {
  readFile(file: string, encoding: 'utf8'): Promise<string>;
  writeFile(file: string, data: string): Promise<void>;
  /** Called with COPYFILE_EXCL only: fails with EEXIST if `dest` exists (the no-overwrite placement). */
  copyFile(src: string, dest: string, mode: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(file: string): Promise<void>;
  stat(p: string): Promise<{ isDirectory(): boolean; mtimeMs: number }>;
  readdir(dir: string): Promise<string[]>;
}

export const realFs: ExportFs = {
  readFile: (f, e) => fsp.readFile(f, e),
  writeFile: (f, d) => fsp.writeFile(f, d),
  copyFile: (a, b, m) => fsp.copyFile(a, b, m),
  rename: (a, b) => fsp.rename(a, b),
  unlink: (f) => fsp.unlink(f),
  stat: (p) => fsp.stat(p),
  readdir: (d) => fsp.readdir(d),
};

/** In userData: which file each meeting was saved as, so a later save replaces it instead of adding another. */
export const EXPORT_RECORD_FILE = 'obsidian-exports.json';

interface ExportEntry {
  /** The meeting's start time (stays the same when it's renamed). */
  startedAt: string;
  /** The meeting's folder name when it was last saved (also its updraft-id). */
  id: string;
  /** The vault folder it was saved in. */
  folder: string;
  /** The file name in that folder. */
  file: string;
  /** SHA-256 of what Updraft wrote: if the file no longer matches, someone changed it and it's left alone. */
  sha256: string;
  at: string;
}

interface ExportRecord {
  version: 2;
  exports: ExportEntry[];
}

export interface ObsidianExportDeps {
  settings(): { obsidianExportEnabled: boolean; obsidianFolder: string | null };
  /** The meetings folder: a vault inside it (or holding it) is refused. */
  meetingsRoot(): string;
  /** Full path of the export record (EXPORT_RECORD_FILE in userData). */
  recordFile: string;
  fs?: ExportFs;
  /** A dictation is recording, transcribing or pasting: saves wait until it's done. */
  dictationBusy?(): boolean;
  busyPollMs?: number;
  /** Longest wait for a dictation before saving anyway (default 10 minutes). */
  busyMaxWaitMs?: number;
  /** One-line notes for the log (never a title or note text). */
  log?(line: string): void;
  /** A save finished or failed. */
  onChanged?(): void;
  /** The hook's and the log's name (default "obsidian"; the Drift copy is "drift"). */
  name?: string;
  /** Text added at the end of the saved file (Drift: an "Open in Updraft" link). */
  footer?(id: string): string;
  /** After a new file was saved (not a replace): extra work such as Drift's Inbox to-dos. Its failures are only logged. */
  afterNew?(info: { vault: string; file: string; notes: string; meta: MeetingMeta }): Promise<void>;
}

export type ExportOutcome = 'saved' | 'replaced' | 'off' | 'no-notes' | 'failed';

/** A failure with a short code (shown on the row as "Last save failed (code)"). */
class ExportError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const CODES: Record<string, string> = {
  ENOENT: 'not-found',
  EACCES: 'no-permission',
  EPERM: 'no-permission',
  ENOSPC: 'disk-full',
  EBUSY: 'file-busy',
  EROFS: 'read-only',
  ENAMETOOLONG: 'name-too-long',
};

/** A short code for any error: never its message (which could hold a path or a title). */
export function failureCode(err: unknown): string {
  if (err instanceof ExportError) return err.code;
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string') return CODES[code] ?? (/^E[A-Z0-9]{1,20}$/.test(code) ? code : 'failed');
  return 'failed';
}

const errCode = (err: unknown) => (err as { code?: unknown } | null)?.code;
const pad = (n: number) => String(n).padStart(2, '0');

// ---- Names ----

/** Windows' reserved device names (also with an extension, e.g. "con.md"). */
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
/** File name + " (99)" + ".md" stays at or under 120 characters. */
const MAX_STEM = 112;
export const MAX_NAME = 120;

/**
 * A name Windows, macOS and Obsidian all accept: no \ / : * ? " < > | or control characters (and no # ^ [ ], which
 * break Obsidian links), no leading or trailing dots and spaces, not a reserved name, at most `max` characters.
 */
export function safeName(name: string, max = MAX_STEM): string {
  let s = name.replace(/[<>:"/\\|?*#^[\]\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  // Count characters, not UTF-16 halves, so an emoji is never cut in two.
  s = Array.from(s).slice(0, max).join('');
  s = s.replace(/^[. ]+/, '').replace(/[. ]+$/, '');
  if (!s) s = 'Meeting';
  if (RESERVED.test(s)) s = `_${s}`.slice(0, max);
  return s;
}

/** The local date, YYYY-MM-DD, or null for a broken date. */
function localDay(iso: string): string | null {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return null;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** "2026-11-03 Weekly sync" (without ".md"). */
export function exportStem(meta: Pick<MeetingMeta, 'startedAt' | 'title'>): string {
  const day = localDay(meta.startedAt);
  return safeName(day ? `${day} ${meta.title}` : meta.title);
}

/** The name for try `n` (1, 2, 3...): "Stem.md", "Stem (2).md"... */
export function numberedName(stem: string, n: number): string {
  return n <= 1 ? `${stem}.md` : `${stem} (${n}).md`;
}

/** A plain file name in the vault (an entry from the record file is only trusted if it is one). */
function isPlainName(name: unknown): name is string {
  return typeof name === 'string' && name.length <= 255 && name.endsWith('.md') && !/[\\/:\u0000]/.test(name) && name !== '.md' && !name.startsWith('.');
}

// ---- What's written ----

export function durationText(ms: number): string {
  const min = Math.max(1, Math.round((Number.isFinite(ms) ? ms : 0) / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** A YAML double-quoted string (JSON's string syntax is valid YAML). */
const yaml = (s: string) => JSON.stringify(s);

/** notes.md with YAML front matter: title, date, duration, app, updraft-id. Speaker names are left out. */
export function exportMarkdown(meta: Pick<MeetingMeta, 'title' | 'startedAt' | 'durationMs' | 'app'>, id: string, notes: string): string {
  const d = new Date(meta.startedAt);
  const lines = ['---', `title: ${yaml(meta.title)}`];
  if (Number.isFinite(d.getTime())) lines.push(`date: ${localDay(meta.startedAt)}T${pad(d.getHours())}:${pad(d.getMinutes())}`);
  lines.push(`duration: ${yaml(durationText(meta.durationMs))}`);
  if (meta.app) lines.push(`app: ${yaml(meta.app)}`);
  lines.push(`updraft-id: ${yaml(id)}`, '---', '');
  return `${lines.join('\n')}\n${notes.replace(/^﻿/, '')}`;
}


/** Updraft's temp files in the vault, and how old one must be before it counts as left over. */
export const TEMP_NAME = /^\.updraft-[0-9a-f]{12}\.tmp$/;
export const TEMP_MAX_AGE_MS = 3_600_000;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const caseless = process.platform === 'win32' || process.platform === 'darwin';
const norm = (p: string) => {
  const r = path.resolve(p);
  return caseless ? r.toLowerCase() : r;
};

function samePath(a: string, b: string): boolean {
  return norm(a) === norm(b);
}

/** `inner` is `outer` or inside it. */
export function isInside(inner: string, outer: string): boolean {
  const rel = path.relative(norm(outer), norm(inner));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Why a vault folder can't be used with this meetings folder, or null when it can. Paths only; no disk access. */
export function folderProblem(folder: string, meetingsRoot: string): 'inside-meetings' | 'contains-meetings' | null {
  if (isInside(folder, meetingsRoot)) return 'inside-meetings';
  if (isInside(meetingsRoot, folder)) return 'contains-meetings';
  return null;
}

interface Job {
  folder: string;
  meta: MeetingMeta;
  /** The guard only: the guard's seeded meetings have no AI notes, so their transcript stands in. */
  guardTranscript?: boolean;
}

/** Saves finished meetings' notes into the Obsidian folder, one at a time, off the meeting pipeline. */
export class ObsidianExporter {
  /** The short code of the last failed save, or null once one works. */
  lastError: string | null = null;
  private readonly pending = new Map<string, Job>();
  private running: Promise<void> | null = null;
  private record: ExportRecord | null = null;
  /** Vault folders whose old temp files were already swept this session. */
  private readonly swept = new Set<string>();
  /** Counts for tests and the guard. */
  readonly counts = { saved: 0, failed: 0 };

  /** The meeting pipeline's hook: queues the meeting and returns at once. */
  readonly hook: MeetingSavedHook;

  constructor(private readonly deps: ObsidianExportDeps) {
    this.hook = {
      name: deps.name ?? 'obsidian',
      onSaved: (folder, meta) => {
        this.enqueue(folder, meta);
        return Promise.resolve();
      },
    };
  }

  private get fs(): ExportFs {
    return this.deps.fs ?? realFs;
  }

  private log(line: string): void {
    (this.deps.log ?? console.log)(`[${this.deps.name ?? 'obsidian'}] ${line}`);
  }

  /**
   * Puts a finished meeting on the queue (nothing when saving is off). The same meeting queued again before its
   * turn is saved once, with the newest details. Never throws, never touches the disk itself.
   */
  enqueue(folder: string, meta: MeetingMeta, guard?: { transcriptIfNoNotes: true }): void {
    try {
      const s = this.deps.settings();
      if (!s.obsidianExportEnabled || !s.obsidianFolder) return;
      // Queued by folder: two imports of the same recording share a start time but never a folder.
      const key = folder;
      this.pending.delete(key);
      this.pending.set(key, { folder, meta: { ...meta }, guardTranscript: guard?.transcriptIfNoNotes === true });
      this.kick();
    } catch (err) {
      this.log(`not queued (${failureCode(err)})`);
    }
  }

  /** Resolves once the queue is empty (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  get queued(): number {
    return this.pending.size;
  }

  clearError(): void {
    this.lastError = null;
  }

  private kick(): void {
    if (this.running) return;
    this.running = this.drain().finally(() => {
      this.running = null;
      if (this.pending.size) this.kick();
    });
  }

  private async drain(): Promise<void> {
    // Never start file work in the caller's turn: the hook has returned before anything here runs.
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (;;) {
      const next = this.pending.entries().next();
      if (next.done) return;
      const [key, job] = next.value;
      this.pending.delete(key);
      let outcome: ExportOutcome;
      try {
        outcome = await this.save(job);
        if (outcome === 'saved' || outcome === 'replaced') {
          this.lastError = null;
          this.counts.saved++;
        }
      } catch (err) {
        outcome = 'failed';
        this.lastError = failureCode(err);
        this.counts.failed++;
      }
      this.log(outcome === 'failed' ? `save failed (${this.lastError})` : outcome);
      try {
        this.deps.onChanged?.();
      } catch {
        /* a closed window */
      }
    }
  }

  private async waitForDictation(): Promise<void> {
    const busy = this.deps.dictationBusy;
    if (!busy) return;
    const until = Date.now() + (this.deps.busyMaxWaitMs ?? 600_000);
    while (busy() && Date.now() < until) await new Promise((r) => setTimeout(r, this.deps.busyPollMs ?? 500));
  }

  private async save(job: Job): Promise<ExportOutcome> {
    const s = this.deps.settings();
    const vault = s.obsidianFolder;
    if (!s.obsidianExportEnabled || !vault) return 'off';
    if (folderProblem(vault, this.deps.meetingsRoot())) throw new ExportError('inside-meetings');
    await this.waitForDictation();
    const { fs } = this;
    // The vault must already exist: it's never created (a typo or an unplugged drive shouldn't make a new folder).
    let isDir: boolean;
    try {
      isDir = (await fs.stat(vault)).isDirectory();
    } catch (err) {
      throw new ExportError(errCode(err) === 'ENOENT' ? 'folder-missing' : failureCode(err));
    }
    if (!isDir) throw new ExportError('not-a-folder');
    await this.sweepTemps(vault);
    // notes.md by its own path only: the meeting folder itself is never opened.
    let notes: string;
    try {
      notes = await fs.readFile(path.join(job.folder, NOTES_FILE), 'utf8');
    } catch (err) {
      if (errCode(err) !== 'ENOENT') throw new ExportError('notes-unreadable');
      if (!job.guardTranscript) return 'no-notes';
      notes = await fs.readFile(path.join(job.folder, TRANSCRIPT_FILE), 'utf8').catch(() => '');
      if (!notes) return 'no-notes';
    }
    const id = path.basename(job.folder);
    const content = exportMarkdown(job.meta, id, notes) + (this.deps.footer ? this.deps.footer(id) : '');
    const record = await this.loadRecord();
    const prev = await this.findEntry(record, job, id);
    await this.waitForDictation();
    let file: string | null = null;
    let outcome: ExportOutcome = 'saved';
    if (prev && samePath(prev.folder, vault) && isPlainName(prev.file)) {
      // Replace only Updraft's own earlier file, and only if nobody changed it since.
      const target = path.join(vault, prev.file);
      let existing: string | null = null;
      try {
        existing = await fs.readFile(target, 'utf8');
      } catch {
        existing = null;
      }
      if (existing !== null && sha256(existing) === prev.sha256) {
        const tmp = this.tempFile(vault);
        await fs.writeFile(tmp, content);
        try {
          await fs.rename(tmp, target);
        } catch (err) {
          await fs.unlink(tmp).catch(() => {});
          throw err;
        }
        file = prev.file;
        outcome = 'replaced';
      }
    }
    file ??= await this.createNew(vault, exportStem(job.meta), content);
    const entry: ExportEntry = { startedAt: job.meta.startedAt, id, folder: vault, file, sha256: sha256(content), at: new Date().toISOString() };
    record.exports = [...record.exports.filter((e) => e !== prev), entry];
    await this.saveRecord(record);
    if (outcome === 'saved' && this.deps.afterNew) {
      try {
        await this.deps.afterNew({ vault, file, notes, meta: job.meta });
      } catch (err) {
        this.log(`after-save step failed (${failureCode(err)})`);
      }
    }
    return outcome;
  }

  /**
   * This meeting's earlier save, if any. The same folder name is the same meeting. Otherwise an entry with the same
   * start time is this meeting renamed, unless its old folder still holds a meeting with that start time: then it's
   * another meeting (two imports of one recording share a start time). That check reads the old folder's
   * meeting.json by its path; no meeting folder is ever listed or opened.
   */
  private async findEntry(record: ExportRecord, job: Job, id: string): Promise<ExportEntry | null> {
    const same = record.exports.filter((e) => e.startedAt === job.meta.startedAt);
    const byId = same.find((e) => e.id === id);
    if (byId) return byId;
    const root = path.dirname(job.folder);
    for (const e of same) {
      if (!e.id || /[\\/]/.test(e.id) || e.id === '.' || e.id === '..') continue;
      try {
        const other = JSON.parse(await this.fs.readFile(path.join(root, e.id, META_FILE), 'utf8')) as { startedAt?: unknown };
        if (other?.startedAt === e.startedAt) continue; // still there: another meeting
      } catch (err) {
        if (errCode(err) !== 'ENOENT') continue; // can't tell: treat it as another meeting (a new file, never a lost one)
      }
      return e;
    }
    return null;
  }

  /**
   * Once per session, before the first save into a vault: deletes Updraft's own temp files there older than an hour
   * (left by a crash mid-save). Only names Updraft makes (".updraft-<12 hex>.tmp"), only in the vault folder, never
   * in a meeting folder. Never fails a save.
   */
  private async sweepTemps(vault: string): Promise<void> {
    const key = norm(vault);
    if (this.swept.has(key)) return;
    this.swept.add(key);
    if (folderProblem(vault, this.deps.meetingsRoot())) return;
    try {
      const cutoff = Date.now() - TEMP_MAX_AGE_MS;
      for (const name of await this.fs.readdir(vault)) {
        if (!TEMP_NAME.test(name)) continue;
        const file = path.join(vault, name);
        try {
          if ((await this.fs.stat(file)).mtimeMs < cutoff) await this.fs.unlink(file);
        } catch {
          /* gone already, or in use */
        }
      }
    } catch {
      /* can't list the vault: the save says why */
    }
  }

  private tempFile(vault: string): string {
    // A hidden ".tmp": Obsidian doesn't show it and OneDrive doesn't upload it.
    return path.join(vault, `.updraft-${randomBytes(6).toString('hex')}.tmp`);
  }

  /** Writes a temp file, then puts it under the first free name: "Stem.md", "Stem (2).md"... Never overwrites. */
  private async createNew(vault: string, stem: string, content: string): Promise<string> {
    const { fs } = this;
    const tmp = this.tempFile(vault);
    await fs.writeFile(tmp, content);
    try {
      for (let n = 1; n <= 99; n++) {
        const name = numberedName(stem, n);
        try {
          await this.placeNoOverwrite(tmp, path.join(vault, name));
          return name;
        } catch (err) {
          if (errCode(err) === 'EEXIST') continue;
          throw err;
        }
      }
      throw new ExportError('too-many-copies');
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
  }

  /**
   * Puts the temp file's content under `target` only if nothing is there (EEXIST otherwise): an exclusive copy. No hard
   * links, so a sync app (OneDrive, Dropbox) never sees one file under two names.
   */
  private async placeNoOverwrite(tmp: string, target: string): Promise<void> {
    await this.fs.copyFile(tmp, target, fsConstants.COPYFILE_EXCL);
  }

  private async loadRecord(): Promise<ExportRecord> {
    if (this.record) return this.record;
    let rec: ExportRecord = { version: 2, exports: [] };
    try {
      const raw = JSON.parse(await this.fs.readFile(this.deps.recordFile, 'utf8')) as { exports?: unknown };
      const list = Array.isArray(raw?.exports) ? (raw.exports as Partial<ExportEntry>[]) : [];
      for (const e of list) {
        if (e && typeof e.startedAt === 'string' && typeof e.id === 'string' && typeof e.folder === 'string' && isPlainName(e.file) && typeof e.sha256 === 'string') {
          rec.exports.push({ startedAt: e.startedAt, id: e.id, folder: e.folder, file: e.file, sha256: e.sha256, at: String(e.at ?? '') });
        }
      }
    } catch {
      rec = { version: 2, exports: [] };
    }
    this.record = rec;
    return rec;
  }

  private async saveRecord(rec: ExportRecord): Promise<void> {
    const tmp = `${this.deps.recordFile}.tmp`;
    await this.fs.writeFile(tmp, JSON.stringify(rec, null, 2));
    await this.fs.rename(tmp, this.deps.recordFile);
  }
}

/**
 * Dictation Guard only (a test copy started with UPDRAFT_OBSIDIAN_GUARD=<n>): every `everyMs`, queues the newest `n`
 * meetings again, so the bench keeper can measure main's loop delay while saves into a OneDrive folder keep running.
 * Lists the meetings folder once and reads each meeting.json by its path (never opens a meeting folder). The seeded
 * meetings (scripts/connectors-page-guard.mjs --seed) have no AI notes, so for the guard only their transcript.md
 * stands in.
 */
export function startExportGuard(opts: { exporter: ObsidianExporter; root(): string; count: number; everyMs?: number; fs?: ExportFs }): () => void {
  const fs = opts.fs ?? realFs;
  let ids: string[] | null = null;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const root = opts.root();
      ids ??= (await fs.readdir(root)).sort().reverse().slice(0, opts.count);
      for (const id of ids) {
        try {
          const meta = JSON.parse(await fs.readFile(path.join(root, id, META_FILE), 'utf8')) as MeetingMeta;
          if (meta.status === 'done') opts.exporter.enqueue(path.join(root, id), meta, { transcriptIfNoNotes: true });
        } catch {
          /* not a meeting */
        }
      }
    } catch {
      /* no meetings folder yet */
    } finally {
      busy = false;
    }
  };
  console.log(`[obsidian] guard: saving the newest ${opts.count} meetings again every ${(opts.everyMs ?? 2000) / 1000} s`);
  const timer = setInterval(() => void tick(), opts.everyMs ?? 2000);
  timer.unref?.();
  return () => clearInterval(timer);
}
