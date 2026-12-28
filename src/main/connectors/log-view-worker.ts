// Settings › Connectors › "What AI apps read": a short-lived worker thread (worker_threads) that turns the read log
// into rows, so main's event loop never parses it. It reads connectors-reads.jsonl and .old (the last 1 MB of each
// at most), keeps the last 30 days, lists the meetings folder and hashes each meeting ID with this install's salt
// (the same HMAC as read-log.ts) to find titles. A hash with no meeting is "Meeting deleted".
//
// Titles come from the meeting folder names (Updraft names each folder "<date> <time> <title>" and renames it with
// the title), so no file inside a meeting is opened and cloud-only files are never downloaded. Titles only go back
// to the page; they're never written anywhere and never logged.
import { open, readdir, stat } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { CLIPBOARD_TOOL_NAMES, DELETED_MEETING, HISTORY_TOOL_NAMES, LOG_DAYS, MAX_LOG_ROWS, clipCount, dictationCount, friendlyClient, friendlyRemoteClient, toolLabel, type AiAppId, type LogData, type LogRow } from '../../shared/connectors';
import { shortHash, type ReadEntry } from './read-log';

const MAX_READ_BYTES = 1024 * 1024;
const DAY_MS = 86_400_000;

export interface LogViewInput {
  logFile: string;
  root: string;
  salt: string;
  now: number;
  days?: number;
  maxRows?: number;
}

/** The last `max` bytes of a file as text (a cut first line is dropped), or '' if there's no file. */
export async function readTail(file: string, max = MAX_READ_BYTES): Promise<string> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(file, 'r');
    const { size } = await fh.stat();
    const start = Math.max(0, size - max);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } catch {
    return '';
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** Lines that are real read-log entries; anything else is skipped. */
export function parseEntries(text: string): ReadEntry[] {
  const out: ReadEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as Partial<ReadEntry>;
      if (typeof e.t !== 'string' || typeof e.client !== 'string' || typeof e.tool !== 'string') continue;
      const entry: ReadEntry = { t: e.t, client: e.client, tool: e.tool, ids: Array.isArray(e.ids) ? e.ids.filter((x): x is string => typeof x === 'string') : [] };
      if (typeof e.count === 'number' && Number.isInteger(e.count) && e.count >= 0) entry.count = e.count;
      if (e.via === 'remote') {
        entry.via = 'remote';
        entry.host = typeof e.host === 'string' ? e.host : '';
      }
      out.push(entry);
    } catch {
      /* a half-written line */
    }
  }
  return out;
}

/** "2026-11-01 10-00 Budget review (2)" -> "Budget review". */
export function titleFromFolder(id: string): string {
  const m = /^\d{4}-\d{2}-\d{2} \d{2}-\d{2} (.+?)(?: \(\d+\))?$/.exec(id);
  return m ? m[1] : id;
}

/** Meeting folder names in the meetings folder (real folders only, never links). */
export async function meetingIds(root: string): Promise<string[]> {
  try {
    return (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

/** The page's rows from log entries and the meeting IDs on disk. Pure, so it's tested directly. */
export function buildRows(entries: ReadEntry[], ids: string[], salt: string, now: number, days = LOG_DAYS, maxRows = MAX_LOG_ROWS): LogData {
  const titles = new Map<string, string>();
  for (const id of ids) titles.set(shortHash(id, salt), titleFromFolder(id));
  const since = now - days * DAY_MS;
  const kept = entries
    .map((e) => ({ e, ms: Date.parse(e.t) }))
    .filter(({ ms }) => Number.isFinite(ms) && ms >= since && ms <= now + DAY_MS)
    .sort((a, b) => b.ms - a.ms);
  const apps: string[] = [];
  const lastRead: Partial<Record<AiAppId, string>> = {};
  const rows: LogRow[] = [];
  for (const { e } of kept) {
    const who = e.via === 'remote' ? friendlyRemoteClient(e.client, e.host ?? '') : friendlyClient(e.client);
    if (!apps.includes(who.name)) apps.push(who.name);
    if (who.app && !lastRead[who.app]) lastRead[who.app] = e.t;
    if (rows.length >= maxRows) continue;
    // Dictation history: only how many were returned, never text, times or words.
    if (HISTORY_TOOL_NAMES.includes(e.tool)) {
      rows.push({ t: e.t, app: who.name, did: toolLabel(e.tool), meeting: dictationCount(e.count) });
      continue;
    }
    // Clipboard history: the same, only how many items.
    if (CLIPBOARD_TOOL_NAMES.includes(e.tool)) {
      rows.push({ t: e.t, app: who.name, did: toolLabel(e.tool), meeting: clipCount(e.count) });
      continue;
    }
    const names = e.ids.map((h) => titles.get(h) ?? DELETED_MEETING);
    const meeting = names.length === 0 ? '' : names.length === 1 ? names[0] : `${names[0]} and ${names.length - 1} more`;
    rows.push({ t: e.t, app: who.name, did: toolLabel(e.tool), meeting });
  }
  return { rows, apps, total: kept.length, lastRead };
}

async function buildLogView(input: LogViewInput): Promise<LogData> {
  const [current, old, ids] = await Promise.all([readTail(input.logFile), readTail(`${input.logFile}.old`), meetingIds(input.root)]);
  const entries = [...parseEntries(old), ...parseEntries(current)];
  return buildRows(entries, ids, input.salt, input.now, input.days, input.maxRows);
}

/** File state, for main's cache: changes when the file does. */
export async function fileKey(file: string): Promise<string> {
  try {
    const s = await stat(file);
    return `${s.size}:${s.mtimeMs}`;
  } catch {
    return '-';
  }
}

export const WORKER_KIND = 'updraft-connectors-log-view';

// Running as the worker thread: build the rows once, post them, and finish.
if (parentPort && (workerData as { kind?: string } | null)?.kind === WORKER_KIND) {
  const port = parentPort;
  buildLogView((workerData as { input: LogViewInput }).input).then(
    (data) => port.postMessage({ ok: true, data }),
    () => port.postMessage({ ok: false }),
  );
}
