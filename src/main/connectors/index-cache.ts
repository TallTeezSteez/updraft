// Connectors' in-memory index of the meetings folder: each meeting's title (meeting.json), transcript.md and notes.md.
// Read-only: nothing here ever writes, renames or deletes in the meetings folder. my-notes.md is never read
// (library.ts promises it never goes to Claude, and Claude Code is Claude).
//
// Kept cheap so it can't get in the way of dictation:
// - refreshed at most every 30 s, and only when asked (a tool call) or while files are still waiting to be read;
// - a file is only read again when its size or modified time changed, and at most 20 per refresh;
// - about 50 MB of text at most; past that the oldest meetings' text is left out ("too much text");
// - cloud-only files (OneDrive, iCloud) are never read, so they're never downloaded; they show as "not on this PC".
import { readdir, readFile, lstat } from 'node:fs/promises';
import path from 'node:path';
import { META_FILE, NOTES_FILE, TRANSCRIPT_FILE, readMeta } from '../meetings/library';
import { FileProbe, type FileState } from './cloud';

const REFRESH_MS = 30_000;
const MAX_REREADS = 20;
const MAX_INDEX_BYTES = 50 * 1024 * 1024;
/** get_transcript and get_meeting_notes refuse files bigger than this. */
const MAX_FILE_BYTES = 50 * 1024 * 1024;

class FileTooBigError extends Error {}

/** Reads a file only if it is a plain file (never a link to somewhere else) and not over `max` bytes. */
export async function readPlainFile(file: string, max: number): Promise<string> {
  const info = await lstat(file);
  if (!info.isFile()) throw new Error('not a plain file');
  if (info.size > max) throw new FileTooBigError('too big');
  return readFile(file, 'utf8');
}

export type DocName = 'transcript' | 'notes';
/** The only files Connectors reads in a meeting folder (apart from meeting.json). Never my-notes.md. */
const DOC_FILES: Record<DocName, string> = { transcript: TRANSCRIPT_FILE, notes: NOTES_FILE };

export type DocState =
  | { kind: 'none' }
  | { kind: 'cloud' }
  | { kind: 'text'; text: string; size: number; mtimeMs: number; stale: boolean }
  | { kind: 'pending'; size: number; mtimeMs: number }
  | { kind: 'over-cap'; size: number; mtimeMs: number };

export interface IndexedMeeting {
  id: string;
  title: string;
  startedAt: string;
  durationMs: number;
  status: string;
  /** meeting.json itself is cloud-only: only the folder name is known. */
  metaCloudOnly: boolean;
  docs: Record<DocName, DocState>;
  metaKey: string;
}

export class ConnectorError extends Error {}

export const UNKNOWN_MEETING = 'No meeting with that ID. Use list_recent_meetings or search_meetings to find one.';

/** A meeting ID is a folder name in the meetings folder: anything that could reach outside it is refused. */
function plainMeetingId(id: unknown): string {
  if (typeof id !== 'string' || !id || id.length > 200) throw new ConnectorError(UNKNOWN_MEETING);
  if (/[\\/:\u0000-\u001f]/.test(id) || id === '.' || id === '..' || id.trim() !== id) throw new ConnectorError('That meeting ID is not allowed.');
  return id;
}

export interface IndexOptions {
  root: string;
  probe?: FileProbe;
  now?: () => number;
  refreshMs?: number;
  maxRereads?: number;
  maxBytes?: number;
  /** Biggest transcript or notes file get_transcript / get_meeting_notes will read. */
  maxFileBytes?: number;
}

export interface IndexStats {
  meetings: number;
  /** Files read during the last refresh. */
  reread: number;
  /** Changed files waiting for a later refresh (over the 20-per-refresh limit). */
  pending: number;
  cloudOnly: number;
  overCap: number;
  bytes: number;
}

export class MeetingIndex {
  private root: string;
  private readonly probe: FileProbe;
  private readonly now: () => number;
  private readonly refreshMs: number;
  private readonly maxRereads: number;
  private readonly maxBytes: number;
  private readonly maxFileBytes: number;
  private meetings = new Map<string, IndexedMeeting>();
  private lastRefresh = -Infinity;
  private running: Promise<void> | null = null;
  stats: IndexStats = { meetings: 0, reread: 0, pending: 0, cloudOnly: 0, overCap: 0, bytes: 0 };
  /** Every file this index has read (for tests: proves my-notes.md is never among them). */
  readonly readLog: string[] = [];

  constructor(opts: IndexOptions) {
    this.root = path.resolve(opts.root);
    this.probe = opts.probe ?? new FileProbe();
    this.now = opts.now ?? Date.now;
    this.refreshMs = opts.refreshMs ?? REFRESH_MS;
    this.maxRereads = opts.maxRereads ?? MAX_REREADS;
    this.maxBytes = opts.maxBytes ?? MAX_INDEX_BYTES;
    this.maxFileBytes = opts.maxFileBytes ?? MAX_FILE_BYTES;
  }

  get folder(): string {
    return this.root;
  }

  setRoot(root: string): void {
    const next = path.resolve(root);
    if (next === this.root) return;
    this.root = next;
    this.meetings = new Map();
    this.lastRefresh = -Infinity;
  }

  /** Newest first. */
  list(): IndexedMeeting[] {
    return [...this.meetings.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  /** Refreshes unless it did so in the last 30 s (or `force`). */
  async refresh(force = false): Promise<void> {
    if (this.running) return this.running;
    if (!force && this.now() - this.lastRefresh < this.refreshMs) return;
    this.lastRefresh = this.now();
    this.running = this.doRefresh().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async doRefresh(): Promise<void> {
    const root = this.root;
    let ids: string[];
    try {
      // Only real folders: a link inside the meetings folder could point anywhere.
      ids = (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      ids = [];
    }
    const next = new Map<string, IndexedMeeting>();
    const probes = await this.probe.probe(ids.flatMap((id) => [META_FILE, TRANSCRIPT_FILE, NOTES_FILE].map((f) => path.join(root, id, f))));
    ids.forEach((id, i) => {
      const [meta, transcript, notes] = probes.slice(i * 3, i * 3 + 3);
      if (!meta) return;
      const old = this.meetings.get(id);
      const metaKey = `${meta.size}:${meta.mtimeMs}:${meta.cloudOnly}`;
      let m: IndexedMeeting;
      if (old && old.metaKey === metaKey) m = { ...old, docs: { ...old.docs } };
      else if (meta.cloudOnly) m = { id, title: id, startedAt: '', durationMs: 0, status: 'unknown', metaCloudOnly: true, docs: old?.docs ?? { transcript: { kind: 'none' }, notes: { kind: 'none' } }, metaKey };
      else {
        try {
          const raw = readMeta(path.join(root, id));
          this.readLog.push(path.join(id, META_FILE));
          m = {
            id,
            title: typeof raw.title === 'string' ? raw.title : id,
            startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
            durationMs: Number(raw.durationMs) || 0,
            status: typeof raw.status === 'string' ? raw.status : 'unknown',
            metaCloudOnly: false,
            docs: old?.docs ?? { transcript: { kind: 'none' }, notes: { kind: 'none' } },
            metaKey,
          };
        } catch {
          return;
        }
      }
      m.docs = { transcript: this.plan(m.docs.transcript, transcript), notes: this.plan(m.docs.notes, notes) };
      next.set(id, m);
    });

    // Newest meetings get the text budget first, so the oldest are the ones left out.
    const ordered = [...next.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    let bytes = 0;
    let reread = 0;
    const stats: IndexStats = { meetings: ordered.length, reread: 0, pending: 0, cloudOnly: 0, overCap: 0, bytes: 0 };
    for (const m of ordered) {
      for (const name of ['transcript', 'notes'] as DocName[]) {
        const d = m.docs[name];
        if (d.kind === 'none') continue;
        if (d.kind === 'cloud') {
          stats.cloudOnly++;
          continue;
        }
        if (bytes + d.size > this.maxBytes) {
          m.docs[name] = { kind: 'over-cap', size: d.size, mtimeMs: d.mtimeMs };
          stats.overCap++;
          continue;
        }
        bytes += d.size;
        const fresh = d.kind === 'text' && !d.stale;
        if (fresh) continue;
        if (reread >= this.maxRereads) {
          if (d.kind !== 'text') m.docs[name] = { kind: 'pending', size: d.size, mtimeMs: d.mtimeMs };
          stats.pending++;
          continue;
        }
        reread++;
        m.docs[name] = await this.read(root, m.id, name, d.size, d.mtimeMs);
      }
    }
    stats.reread = reread;
    stats.bytes = bytes;
    // The folder may have changed while this ran; the next refresh will start over.
    if (root !== this.root) return;
    this.meetings = next;
    this.stats = stats;
  }

  /** What a document needs, given what was known and what's on disk now. Nothing is read here. */
  private plan(old: DocState, now: FileState | null): DocState {
    if (!now) return { kind: 'none' };
    if (now.cloudOnly) return { kind: 'cloud' };
    if (old.kind === 'text') {
      const same = old.size === now.size && old.mtimeMs === now.mtimeMs;
      return same ? old : { ...old, size: now.size, mtimeMs: now.mtimeMs, stale: true };
    }
    // Pending, over the cap last time, or new: read it if this refresh has room.
    return { kind: 'pending', size: now.size, mtimeMs: now.mtimeMs };
  }

  private async read(root: string, id: string, name: DocName, size: number, mtimeMs: number): Promise<DocState> {
    try {
      const text = await readPlainFile(path.join(root, id, DOC_FILES[name]), this.maxBytes);
      this.readLog.push(path.join(id, DOC_FILES[name]));
      return { kind: 'text', text, size, mtimeMs, stale: false };
    } catch {
      return { kind: 'none' };
    }
  }

  /**
   * The folder for a meeting ID, only if it is a real folder directly inside the meetings folder with a meeting.json.
   * Throws a ConnectorError otherwise.
   */
  async meetingFolder(rawId: unknown): Promise<string> {
    const id = plainMeetingId(rawId);
    const folder = path.join(this.root, id);
    if (path.dirname(folder) !== this.root) throw new ConnectorError('That meeting ID is not allowed.');
    try {
      // The meetings folder's own listing says whether this is a real folder (a link or junction is never one), so the
      // meeting folder itself is never opened. On Windows, opening it (lstat, realpath) updates its last-access time,
      // which makes the Meetings page's folder watch fire, and main then re-reads every meeting (0.3-1 s with 500).
      const entry = (await readdir(this.root, { withFileTypes: true })).find((d) => d.name === id);
      if (!entry || entry.isSymbolicLink() || !entry.isDirectory()) throw new ConnectorError(UNKNOWN_MEETING);
    } catch (err) {
      if (err instanceof ConnectorError) throw err;
      throw new ConnectorError(UNKNOWN_MEETING);
    }
    const [meta] = await this.probe.probe([path.join(folder, META_FILE)]);
    if (!meta) throw new ConnectorError(UNKNOWN_MEETING);
    return folder;
  }

  /** A meeting's transcript or AI notes, fresh from disk (or from the index when unchanged). Never my-notes.md. */
  async readDoc(rawId: unknown, name: DocName): Promise<{ id: string; title: string; text: string }> {
    const folder = await this.meetingFolder(rawId);
    const id = path.basename(folder);
    const file = path.join(folder, DOC_FILES[name]);
    const [state] = await this.probe.probe([file]);
    const known = this.meetings.get(id);
    const title = known?.title ?? id;
    const what = name === 'transcript' ? 'transcript' : 'AI notes';
    if (!state) throw new ConnectorError(`This meeting has no ${what} yet.`);
    if (state.cloudOnly) throw new ConnectorError(`This meeting's ${what} is not on this PC (it's only in your cloud folder). Open it in Updraft or your sync app to download it first.`);
    const tooBig = `This meeting's ${what} is too big to send (over ${Math.max(1, Math.round(this.maxFileBytes / 1024 / 1024))} MB).`;
    if (state.size > this.maxFileBytes) throw new ConnectorError(tooBig);
    const cached = known?.docs[name];
    if (cached?.kind === 'text' && cached.size === state.size && cached.mtimeMs === state.mtimeMs) return { id, title, text: cached.text };
    try {
      const text = await readPlainFile(file, this.maxFileBytes);
      this.readLog.push(path.join(id, DOC_FILES[name]));
      return { id, title, text };
    } catch (err) {
      if (err instanceof FileTooBigError) throw new ConnectorError(tooBig);
      throw new ConnectorError(`This meeting's ${what} couldn't be read.`);
    }
  }
}
