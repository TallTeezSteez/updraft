import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { access, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { MeetingListItem, MeetingMeta, SpeakerNames } from '../../shared/meetings';
import type { MeetingAudioRetention } from '../../shared/settings';

// Meetings on disk. Each meeting is a folder in the meetings folder:
//   2026-11-03 09-30 Weekly sync/
//     meeting.json    status and details (MeetingMeta)
//     transcript.md   once transcribed
//     notes.md        once Claude has written notes
//     transcript.json the same lines with exact start/end times and track (playback.ts), since play buttons
//     audio/          raw audio chunks (unencrypted); kept after the transcript for "Keep meeting audio"
//                     (default 30 days), then deleted. Always kept if transcription fails.
// Everything that lists or reads meetings goes through here, so search or sync can build on it later.

export const META_FILE = 'meeting.json';
export const TRANSCRIPT_FILE = 'transcript.md';
export const NOTES_FILE = 'notes.md';
/** What you typed in the meeting note. Stays on this PC; never sent to Claude. */
export const MY_NOTES_FILE = 'my-notes.md';
export const AUDIO_DIR = 'audio';
/** transcript.md's lines with exact times and tracks, for the play buttons (playback.ts). */
export const TIMED_FILE = 'transcript.json';
const DAY_MS = 86_400_000;

/** When this meeting's kept audio is due to be deleted (epoch ms), or null if it's kept with no end date. */
export function audioExpiresAt(meta: Pick<MeetingMeta, 'endedAt' | 'startedAt' | 'durationMs'>, retention: MeetingAudioRetention): number | null {
  if (retention === 'forever') return null;
  const ended = meta.endedAt ? Date.parse(meta.endedAt) : Date.parse(meta.startedAt) + (meta.durationMs || 0);
  if (!Number.isFinite(ended)) return null;
  return retention === 'never' ? ended : ended + retention * DAY_MS;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Characters Windows (and macOS) don't allow in file names, plus trailing dots and spaces. */
export function safeFileName(name: string, max = 60): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .replace(/[. ]+$/, '');
  return cleaned || 'Meeting';
}

export function folderName(startedAt: Date, title: string): string {
  const d = startedAt;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())} ${safeFileName(title)}`;
}

function uniqueFolder(root: string, name: string): string {
  let candidate = name;
  for (let i = 2; existsSync(path.join(root, candidate)); i++) candidate = `${name} (${i})`;
  return candidate;
}

export function readMeta(folder: string): MeetingMeta {
  return JSON.parse(readFileSync(path.join(folder, META_FILE), 'utf8')) as MeetingMeta;
}

function writeMeta(folder: string, meta: MeetingMeta): void {
  const file = path.join(folder, META_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(meta, null, 2));
  renameSync(`${file}.tmp`, file);
}

export function updateMeta(folder: string, patch: Partial<MeetingMeta>): MeetingMeta {
  const meta = { ...readMeta(folder), ...patch };
  writeMeta(folder, meta);
  return meta;
}

/** Creates the folder and meeting.json; returns the folder's full path. */
export function createMeeting(root: string, init: { title: string; app: string | null; startedAt: Date; sampleRate: number }): string {
  mkdirSync(root, { recursive: true });
  const folder = path.join(root, uniqueFolder(root, folderName(init.startedAt, init.title)));
  mkdirSync(path.join(folder, AUDIO_DIR), { recursive: true });
  writeMeta(folder, {
    version: 1,
    title: init.title,
    defaultTitle: true,
    app: init.app,
    startedAt: init.startedAt.toISOString(),
    endedAt: null,
    durationMs: 0,
    sampleRate: init.sampleRate,
    status: 'recording',
    error: null,
    recovered: false,
    audioDeleted: false,
    tracks: { you: true, them: false },
    micLabel: null,
  });
  return folder;
}

/**
 * The only name createImportedMeeting ever writes. meeting.json can come from a shared or synced folder, so anything
 * else there (like "../../private.mov") is refused rather than read from outside the meeting's audio folder.
 */
export function isImportedFileName(name: string): boolean {
  return /^original(\.[a-z0-9]{0,7})?$/.test(name);
}

/**
 * Creates a meeting from a recording made elsewhere. The file goes into the meeting's audio/ folder
 * (moved when `move`, e.g. a phone upload; copied otherwise, so the user's own file is never touched)
 * and is turned into audio chunks when the meeting is processed.
 */
export function createImportedMeeting(
  root: string,
  init: { file: string; move: boolean; title: string; startedAt: Date; sampleRate: number },
): string {
  const folder = createMeeting(root, { title: init.title, app: null, startedAt: init.startedAt, sampleRate: init.sampleRate });
  const ext = path.extname(init.file).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 8);
  const name = `original${ext}`;
  const target = path.join(folder, AUDIO_DIR, name);
  try {
    if (init.move) renameSync(init.file, target);
    else copyFileSync(init.file, target);
  } catch (err) {
    rmSync(folder, { recursive: true, force: true });
    throw err;
  }
  updateMeta(folder, { status: 'recorded', importedFile: name, tracks: { room: true } });
  return folder;
}

/** Renames the meeting folder to match a new title; returns the new path (the old one if renaming failed). */
export function retitleMeeting(folder: string, title: string): string {
  const meta = updateMeta(folder, { title, defaultTitle: false });
  const root = path.dirname(folder);
  const wanted = folderName(new Date(meta.startedAt), title);
  if (path.basename(folder) === wanted) return folder;
  const target = path.join(root, uniqueFolder(root, wanted));
  try {
    renameSync(folder, target);
    return target;
  } catch (err) {
    // A file inside is probably open in another app; the title in meeting.json still changed.
    console.warn(`[meetings] could not rename ${path.basename(folder)}: ${err instanceof Error ? err.message : String(err)}`);
    return folder;
  }
}

/**
 * Renames a meeting the user chose a title for: meeting.json, the folder, and the heading of its transcript
 * and notes. Returns the new folder path.
 */
export function renameMeeting(folder: string, title: string): string {
  const clean = title.replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!clean) throw new Error('Type a name first');
  const oldTitle = readMeta(folder).title;
  const renamed = retitleMeeting(folder, clean);
  for (const file of [TRANSCRIPT_FILE, NOTES_FILE]) {
    const target = path.join(renamed, file);
    if (!existsSync(target)) continue;
    const text = readFileSync(target, 'utf8');
    const heading = `# ${oldTitle}\n`;
    if (text.startsWith(heading)) writeFileSync(target, `# ${clean}\n${text.slice(heading.length)}`);
  }
  return renamed;
}

/** Files a meeting under a group (a label in meeting.json only; nothing on disk moves). */
export function setMeetingGroup(folder: string, group: string | null): void {
  const clean = group?.replace(/\s+/g, ' ').trim().slice(0, 60) || null;
  updateMeta(folder, { group: clean });
}

const cleanName = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 60) : '');

function cleanSpeakers(raw: unknown): SpeakerNames {
  const out: SpeakerNames = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const k of ['you', 'them'] as const) {
    const name = cleanName((raw as Record<string, unknown>)[k]);
    if (name) out[k] = name;
  }
  const others = (raw as { others?: unknown }).others;
  if (others && typeof others === 'object') {
    const named = Object.entries(others as Record<string, unknown>)
      .filter(([k]) => /^S\d{1,2}$/.test(k))
      .map(([k, v]) => [k, cleanName(v)] as const)
      .filter(([, v]) => v);
    if (named.length) out.others = Object.fromEntries(named);
  }
  return out;
}

/** Saves the names typed for "You" and "Them" (meeting.json only). Names given to Speaker 1, 2, 3... are kept. */
export function setMeetingSpeakers(folder: string, names: SpeakerNames): void {
  const others = cleanSpeakers(readMeta(folder).speakers).others;
  updateMeta(folder, { speakers: { ...cleanSpeakers({ you: names?.you, them: names?.them }), ...(others ? { others } : {}) } });
}

/** Removes a meeting's whole folder: recording, transcript and notes. */
export function deleteMeeting(folder: string): void {
  if (!existsSync(path.join(folder, META_FILE))) throw new Error('Not a meeting folder');
  rmSync(folder, { recursive: true, force: true });
}

export function deleteAudio(folder: string): void {
  rmSync(path.join(folder, AUDIO_DIR), { recursive: true, force: true });
  updateMeta(folder, { audioDeleted: true });
}

function hasAudio(folder: string): boolean {
  try {
    return readdirSync(path.join(folder, AUDIO_DIR)).length > 0;
  } catch {
    return false;
  }
}

/**
 * Every meeting in the folder, newest first. Folders without a readable meeting.json are skipped.
 * `retention` (Keep meeting audio) only fills in when kept audio is due to be deleted.
 */
export function listMeetings(root: string, retention: MeetingAudioRetention = 'forever'): MeetingListItem[] {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  const items: MeetingListItem[] = [];
  for (const id of entries) {
    const folder = path.join(root, id);
    if (!existsSync(path.join(folder, META_FILE))) continue;
    try {
      const m = readMeta(folder);
      const audio = hasAudio(folder);
      const expires = audio && (m.status === 'done' || m.status === 'notes-failed') && !(m.status === 'done' && m.error) ? audioExpiresAt(m, retention) : null;
      items.push({
        id,
        title: m.title,
        app: m.app,
        startedAt: m.startedAt,
        durationMs: m.durationMs,
        status: m.status,
        error: m.error,
        recovered: m.recovered,
        hasTranscript: existsSync(path.join(folder, TRANSCRIPT_FILE)),
        hasNotes: existsSync(path.join(folder, NOTES_FILE)),
        hasAudio: audio,
        hasTimedTranscript: existsSync(path.join(folder, TIMED_FILE)),
        audioExpiresAt: expires === null ? null : new Date(expires).toISOString(),
        group: typeof m.group === 'string' && m.group.trim() ? m.group.trim() : null,
        speakers: cleanSpeakers(m.speakers),
        inPerson: Boolean(m.tracks?.room),
        autoSpeakers: Boolean(m.autoSpeakers),
      });
    } catch (err) {
      console.warn(`[meetings] skipping ${id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return items.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

const fileExists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

/** How many meeting folders listMeetingsAsync reads at once. */
const LIST_CONCURRENCY = 16;

/**
 * The same list as listMeetings (same rows, same order, same skip-and-warn), read with fs/promises so the main
 * process isn't blocked while hundreds of meeting folders are read. At most `concurrency` folders are read at once.
 * listMeetings stays for tests and the controller's start-up recovery.
 */
export async function listMeetingsAsync(
  root: string,
  retention: MeetingAudioRetention = 'forever',
  concurrency = LIST_CONCURRENCY,
): Promise<MeetingListItem[]> {
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return [];
  }
  // Rows keep readdir order before the (stable) sort, so ties come out exactly as listMeetings gives them.
  const rows: (MeetingListItem | null)[] = new Array<MeetingListItem | null>(entries.length).fill(null);
  const one = async (index: number): Promise<void> => {
    const id = entries[index];
    const folder = path.join(root, id);
    let text: string;
    try {
      text = await readFile(path.join(folder, META_FILE), 'utf8');
    } catch (err) {
      // No meeting.json (or not a folder at all): not a meeting, skipped quietly as listMeetings does.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        console.warn(`[meetings] skipping ${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    try {
      const m = JSON.parse(text) as MeetingMeta;
      const [audio, hasTranscript, hasNotes, hasTimedTranscript] = await Promise.all([
        readdir(path.join(folder, AUDIO_DIR)).then(
          (files) => files.length > 0,
          () => false,
        ),
        fileExists(path.join(folder, TRANSCRIPT_FILE)),
        fileExists(path.join(folder, NOTES_FILE)),
        fileExists(path.join(folder, TIMED_FILE)),
      ]);
      const expires = audio && (m.status === 'done' || m.status === 'notes-failed') && !(m.status === 'done' && m.error) ? audioExpiresAt(m, retention) : null;
      rows[index] = {
        id,
        title: m.title,
        app: m.app,
        startedAt: m.startedAt,
        durationMs: m.durationMs,
        status: m.status,
        error: m.error,
        recovered: m.recovered,
        hasTranscript,
        hasNotes,
        hasAudio: audio,
        hasTimedTranscript,
        audioExpiresAt: expires === null ? null : new Date(expires).toISOString(),
        group: typeof m.group === 'string' && m.group.trim() ? m.group.trim() : null,
        speakers: cleanSpeakers(m.speakers),
        inPerson: Boolean(m.tracks?.room),
        autoSpeakers: Boolean(m.autoSpeakers),
      };
    } catch (err) {
      console.warn(`[meetings] skipping ${id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  let next = 0;
  const worker = async () => {
    while (next < entries.length) await one(next++);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, entries.length)) }, worker));
  const items = rows.filter((r): r is MeetingListItem => r !== null);
  return items.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}
