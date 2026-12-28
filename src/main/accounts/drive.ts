// Google Drive save: after a meeting is done, its AI notes (notes.md, never my-notes.md) are saved as
// "YYYY-MM-DD Title.md" in an "Updraft Meetings" folder in your Drive. Off by default (driveSaveEnabled).
// Scope drive.file: Updraft can only see and change files it made itself, nothing else in your Drive.
//
// Like the Obsidian save: the meeting hook only queues the meeting and returns at once; one save at a time; it waits
// while a dictation runs; a later save of the same meeting replaces its own earlier file. Failures are kept as a
// short line for the accounts row, never thrown into the meetings pipeline.
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { MeetingMeta } from '../../shared/meetings';
import type { Settings } from '../../shared/settings';
import { writeFileAtomic } from '../fs-atomic';
import type { MeetingSavedHook } from '../meetings/controller';
import { NOTES_FILE, safeFileName } from '../meetings/library';
import type { FetchLike } from './oauth';

export const DRIVE_RECORD_FILE = 'drive-save.json';
export const DRIVE_FOLDER_NAME = 'Updraft Meetings';
const FILES = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';

interface DriveRecord {
  folderId: string | null;
  /** Meeting start time -> the Drive file Updraft made for it. */
  files: Record<string, string>;
}

export interface DriveSaverDeps {
  settings(): Pick<Settings, 'driveSaveEnabled'>;
  /** A Drive token, or null when Google isn't signed in with Drive allowed. */
  token(): Promise<string | null>;
  fetch: FetchLike;
  /** userData: where drive-save.json lives. */
  dir: string;
  dictationBusy?(): boolean;
  busyPollMs?: number;
  onChanged(): void;
}

export function driveFileName(meta: Pick<MeetingMeta, 'startedAt' | 'title'>): string {
  const d = new Date(meta.startedAt);
  const date = Number.isNaN(d.getTime()) ? 'undated' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `${date} ${safeFileName(meta.title, 80)}.md`;
}

/** A multipart/related upload body: JSON metadata, then the Markdown. */
export function multipart(meta: object, text: string, boundary: string): string {
  return [`--${boundary}`, 'Content-Type: application/json; charset=UTF-8', '', JSON.stringify(meta), `--${boundary}`, 'Content-Type: text/markdown; charset=UTF-8', '', text, `--${boundary}--`, ''].join('\r\n');
}

export class DriveSaver {
  private readonly queue: { folder: string; meta: MeetingMeta }[] = [];
  private running = false;
  lastError: string | null = null;

  constructor(private readonly deps: DriveSaverDeps) {}

  readonly hook: MeetingSavedHook = {
    name: 'drive',
    onSaved: async (folder, meta) => {
      if (!this.deps.settings().driveSaveEnabled) return;
      this.queue.push({ folder, meta });
      void this.run();
    },
  };

  /** Resolves once the queue is empty (tests). */
  async idle(): Promise<void> {
    while (this.running || this.queue.length) await new Promise((r) => setTimeout(r, 5));
  }

  private get recordFile(): string {
    return path.join(this.deps.dir, DRIVE_RECORD_FILE);
  }

  private record(): DriveRecord {
    try {
      if (existsSync(this.recordFile)) {
        const r = JSON.parse(readFileSync(this.recordFile, 'utf8')) as DriveRecord;
        return { folderId: typeof r.folderId === 'string' ? r.folderId : null, files: r.files && typeof r.files === 'object' ? r.files : {} };
      }
    } catch {
      /* a broken record starts over; old Drive files stay where they are */
    }
    return { folderId: null, files: {} };
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift()!;
        await this.waitForDictation();
        try {
          const saved = await this.save(job.folder, job.meta);
          if (saved) this.lastError = null;
        } catch (err) {
          this.lastError = (err instanceof Error ? err.message : String(err)).slice(0, 120);
          console.warn(`[drive] save failed: ${this.lastError}`);
        }
        this.deps.onChanged();
      }
    } finally {
      this.running = false;
    }
  }

  private async waitForDictation(): Promise<void> {
    const busy = this.deps.dictationBusy;
    if (!busy) return;
    const until = Date.now() + 600_000;
    while (busy() && Date.now() < until) await new Promise((r) => setTimeout(r, this.deps.busyPollMs ?? 500));
  }

  private async call(url: string, method: string, token: string, body?: string, contentType = 'application/json'): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await this.deps.fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': contentType, Accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    const json = ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (!res.ok && res.status !== 404) throw new Error(`Drive answered HTTP ${res.status}`);
    return { status: res.status, json };
  }

  private async folderId(token: string, rec: DriveRecord): Promise<string> {
    if (rec.folderId) return rec.folderId;
    const r = await this.call(FILES, 'POST', token, JSON.stringify({ name: DRIVE_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }));
    if (typeof r.json.id !== 'string') throw new Error("Drive didn't make the folder");
    rec.folderId = r.json.id;
    return rec.folderId;
  }

  /** True when saved; false when there was nothing to save or no Drive sign-in. */
  async save(folder: string, meta: MeetingMeta): Promise<boolean> {
    const notesFile = path.join(folder, NOTES_FILE);
    const text = await readFile(notesFile, 'utf8').catch(() => null);
    if (text === null) return false;
    const token = await this.deps.token();
    if (!token) throw new Error('Google is not signed in with Drive allowed');
    const rec = this.record();
    const key = meta.startedAt;
    const name = driveFileName(meta);
    const boundary = `updraft-${Date.now().toString(36)}`;
    const type = `multipart/related; boundary=${boundary}`;
    const existing = rec.files[key];
    if (existing) {
      const r = await this.call(`${UPLOAD}/${encodeURIComponent(existing)}?uploadType=multipart`, 'PATCH', token, multipart({ name }, text, boundary), type);
      if (r.status !== 404) {
        console.log('[drive] meeting notes updated');
        return true;
      }
      delete rec.files[key];
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const parent = await this.folderId(token, rec);
      const r = await this.call(`${UPLOAD}?uploadType=multipart`, 'POST', token, multipart({ name, parents: [parent], mimeType: 'text/markdown' }, text, boundary), type);
      if (r.status === 404) {
        // The folder was deleted in Drive: make a new one once.
        rec.folderId = null;
        continue;
      }
      if (typeof r.json.id !== 'string') throw new Error("Drive didn't save the file");
      rec.files[key] = r.json.id;
      writeFileAtomic(this.recordFile, JSON.stringify(rec));
      console.log('[drive] meeting notes saved');
      return true;
    }
    throw new Error('the Drive folder is missing');
  }
}
