// Connectors' read-only view of dictation history: answers the worker's history-ask (search_dictations,
// list_recent_dictations). Kept apart from HistoryStore on purpose: it never imports or touches the store, never
// calls its load()/list(), never changes its memory, and keeps nothing it read between calls.
//
// Kept cheap so it can't get in the way of dictation (R2-E2 found a full history load holds main about 100 ms):
// - only the day files in the asked range are opened (including YYYY-MM-DD.N.json), newest first, and reading stops
//   once older days can't change the answer;
// - files are read with async fs; main decrypts one file per turn, at most about 10 ms of main time per 100 ms (a file
//   that goes over pushes the next one to the next window);
// - nothing is decrypted while a dictation is running, nor in the 500 ms after one (or after any history change).
//
// What's left out: failed dictations, anything older than "Keep history for", and everything while History is off.
// Before answering, each file read is checked again (modified time and size): a changed one is read again, a missing
// one drops its dictations. So something you deleted is never sent. After 3 tries it answers "changed".
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { HistoryEntry } from '../../shared/history';
import type { Settings } from '../../shared/settings';
import { HISTORY_TEXT_CHARS, type HistoryAsk, type HistoryItem, type HistoryReply } from '../connectors/protocol';
import type { Cipher } from './cipher';

/** The same file names HistoryStore writes: YYYY-MM-DD.json, or YYYY-MM-DD.N.json. */
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.json$/;

export const BUDGET_MS = 10;
export const WINDOW_MS = 100;
export const QUIET_MS = 500;
export const BUSY_POLL_MS = 50;
const MAX_TRIES = 3;

export type ReaderSettings = Pick<Settings, 'connectorsEnabled' | 'connectorsHistoryEnabled' | 'historyEnabled' | 'historyRetentionDays'>;

export interface ReaderFs {
  readdir(dir: string): Promise<string[]>;
  readFile(file: string): Promise<Buffer>;
  stat(file: string): Promise<{ mtimeMs: number; size: number }>;
}

const realFs: ReaderFs = {
  readdir: (dir) => readdir(dir),
  readFile: (file) => readFile(file),
  stat: (file) => stat(file),
};

export interface ReaderDeps {
  dir: string;
  cipher: Cipher;
  settings(): ReaderSettings;
  /** A dictation is running (DictationController.busy). */
  busy(): boolean;
  fs?: ReaderFs;
  /** Main-time clock for the budget (performance.now). */
  clock?: () => number;
  /** Wall clock for "today" and retention (Date.now). */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  budgetMs?: number;
  windowMs?: number;
  quietMs?: number;
}

/** Local day YYYY-MM-DD of a time. */
export function localDay(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** The first day "Keep history for" still keeps (the same calendar-day rule as HistoryStore.sweep), or null for all. */
function retentionCutoffDay(days: number, now: number): string | null {
  if (days <= 0) return null;
  const d = new Date(now);
  return localDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() - days).getTime());
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const dayUtc = (d: string) => {
  const m = DAY.exec(d)!;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000;
};

/** The worker's ask, checked again on main: known kind, real days at most 31 apart, 1 to 50, at most 8 words. */
export function cleanAsk(raw: unknown): HistoryAsk | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  if (a.kind !== 'search' && a.kind !== 'list') return null;
  if (typeof a.from !== 'string' || typeof a.to !== 'string' || !DAY.test(a.from) || !DAY.test(a.to)) return null;
  const span = dayUtc(a.to) - dayUtc(a.from) + 1;
  if (!(span >= 1 && span <= 31)) return null;
  const limit = a.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50) return null;
  const words = Array.isArray(a.words) ? a.words.filter((w): w is string => typeof w === 'string' && w.length > 0 && w.length <= 200).slice(0, 8).map((w) => w.toLowerCase()) : [];
  if (a.kind === 'search' && !words.length) return null;
  return { kind: a.kind, words: a.kind === 'search' ? words : [], from: a.from, to: a.to, limit };
}

interface FileRead {
  name: string;
  day: string;
  mtimeMs: number;
  size: number;
  /** Matching dictations from this file (only for this call). */
  matches: HistoryEntry[];
}

class Cancelled extends Error {}

/** Electron-free so it can be tested: index.ts gives it safeStorageCipher and dictation.busy. */
export class HistoryReader {
  private readonly fs: ReaderFs;
  private readonly clock: () => number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly budgetMs: number;
  private readonly windowMs: number;
  private readonly quietMs: number;
  /** Bumped on every history change and on retention or switch changes. */
  private counter = 0;
  /** Bumped when history may no longer be shared at all (a switch off): running reads stop. */
  private epoch = 0;
  private running = false;
  private windowStart = -Infinity;
  private used = 0;
  private lastCost = 0;
  private quietUntil = -Infinity;

  constructor(private readonly deps: ReaderDeps) {
    this.fs = deps.fs ?? realFs;
    this.clock = deps.clock ?? (() => performance.now());
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))));
    this.budgetMs = deps.budgetMs ?? BUDGET_MS;
    this.windowMs = deps.windowMs ?? WINDOW_MS;
    this.quietMs = deps.quietMs ?? QUIET_MS;
  }

  /** History changed (HistoryService's notifyChanged: a dictation saved, Delete, Delete all, auto-delete). */
  changed(): void {
    this.counter++;
    // Usually a dictation just finished: leave main alone for a moment.
    this.quietUntil = Math.max(this.quietUntil, this.clock() + this.quietMs);
  }

  /** Every settings change. A switch turned off stops running reads; a retention change counts as a change. */
  settingsChanged(s: ReaderSettings, prev: ReaderSettings): void {
    const turnedOff = (k: 'connectorsEnabled' | 'connectorsHistoryEnabled' | 'historyEnabled') => prev[k] && !s[k];
    if (turnedOff('connectorsEnabled') || turnedOff('connectorsHistoryEnabled') || turnedOff('historyEnabled')) {
      this.epoch++;
      this.counter++;
    } else if (s.historyRetentionDays !== prev.historyRetentionDays || s.historyEnabled !== prev.historyEnabled || s.connectorsHistoryEnabled !== prev.connectorsHistoryEnabled) {
      this.counter++;
    }
  }

  private offReason(): Extract<HistoryReply, { status: 'off' }>['reason'] | null {
    const s = this.deps.settings();
    if (!s.connectorsEnabled) return 'connectors-off';
    if (!s.connectorsHistoryEnabled) return 'switch-off';
    if (!s.historyEnabled) return 'history-off';
    if (!this.deps.cipher.available()) return 'unavailable';
    return null;
  }

  /** Answers one history-ask. Never throws. */
  async ask(raw: HistoryAsk): Promise<HistoryReply> {
    const off = this.offReason();
    if (off) return { status: 'off', reason: off };
    const ask = cleanAsk(raw);
    if (!ask) return { status: 'failed' };
    if (this.running) return { status: 'busy' };
    this.running = true;
    const epoch = this.epoch;
    try {
      return await this.run(ask, epoch);
    } catch (err) {
      if (err instanceof Cancelled) {
        const reason = this.offReason();
        return reason ? { status: 'off', reason } : { status: 'changed' };
      }
      console.warn(`[history-reader] a read failed: ${err instanceof Error ? err.name : 'error'}`);
      return { status: 'failed' };
    } finally {
      this.running = false;
    }
  }

  private check(epoch: number): void {
    if (epoch !== this.epoch || this.offReason()) throw new Cancelled();
  }

  /** Waits until main may spend time on history: no dictation, the quiet time over, room in this window. */
  private async slot(epoch: number): Promise<void> {
    for (;;) {
      this.check(epoch);
      const t = this.clock();
      if (this.deps.busy()) {
        this.quietUntil = t + this.quietMs;
        await this.sleep(BUSY_POLL_MS);
        continue;
      }
      if (t < this.quietUntil) {
        await this.sleep(this.quietUntil - t);
        continue;
      }
      if (t - this.windowStart >= this.windowMs) {
        this.windowStart = t;
        this.used = 0;
      }
      if (this.used > 0 && this.used + this.lastCost > this.budgetMs) {
        await this.sleep(this.windowStart + this.windowMs - t);
        continue;
      }
      return;
    }
  }

  /**
   * A file that took more than this window's budget (one file can't be split) uses up the windows after it too, so
   * the budget holds on average: a 30 ms file means the next one waits about 300 ms in all.
   */
  private carryOverrun(): void {
    if (this.used <= this.budgetMs) return;
    const windows = Math.ceil(this.used / this.budgetMs);
    this.windowStart += (windows - 1) * this.windowMs;
    this.used = this.budgetMs;
  }

  /** The worker gave up waiting (its 15 s limit): stop the running read instead of finishing it for nobody. */
  abandon(): void {
    if (this.running) this.epoch++;
  }

  /** The day files in range, kept by retention, newest day first. Only names are listed; nothing is opened. */
  private async dayFiles(ask: HistoryAsk, cutoff: string | null): Promise<{ name: string; day: string }[]> {
    let names: string[];
    try {
      names = await this.fs.readdir(this.deps.dir);
    } catch {
      return [];
    }
    const out: { name: string; day: string }[] = [];
    for (const name of names) {
      const m = DAY_FILE.exec(name);
      if (!m) continue;
      const day = m[1];
      if (day < ask.from || day > ask.to) continue;
      if (cutoff && day < cutoff) continue;
      out.push({ name, day });
    }
    return out.sort((a, b) => (a.day === b.day ? a.name.localeCompare(b.name) : a.day < b.day ? 1 : -1));
  }

  private keep(e: HistoryEntry, ask: HistoryAsk, cutoff: string | null): boolean {
    if (!e || typeof e !== 'object' || typeof e.at !== 'string' || typeof e.text !== 'string') return false;
    if (e.outcome === 'transcription-failed') return false;
    const ms = Date.parse(e.at);
    if (!Number.isFinite(ms)) return false;
    const day = localDay(ms);
    if (day < ask.from || day > ask.to) return false;
    if (cutoff && day < cutoff) return false;
    if (ask.kind === 'search') {
      const text = e.text.toLowerCase();
      if (!ask.words.length || !ask.words.every((w) => text.includes(w))) return false;
    }
    return true;
  }

  /** Reads and decrypts one file in its own turn. null = unreadable (kept on disk, just counted); 'missing' = gone. */
  private async readOne(name: string, day: string, ask: HistoryAsk, cutoff: string | null, epoch: number): Promise<FileRead | null | 'missing'> {
    const file = path.join(this.deps.dir, name);
    await this.slot(epoch);
    let info: { mtimeMs: number; size: number };
    let data: Buffer;
    try {
      info = await this.fs.stat(file);
      data = await this.fs.readFile(file);
    } catch {
      return 'missing';
    }
    await this.slot(epoch);
    const started = this.clock();
    try {
      const parsed = JSON.parse(this.deps.cipher.decrypt(data)) as { version?: number; entries?: unknown };
      if (parsed.version !== 1 || !Array.isArray(parsed.entries)) return null;
      const matches = (parsed.entries as HistoryEntry[]).filter((e) => this.keep(e, ask, cutoff));
      return { name, day, mtimeMs: info.mtimeMs, size: info.size, matches };
    } catch {
      return null;
    } finally {
      const cost = this.clock() - started;
      this.used += cost;
      this.lastCost = cost;
      this.carryOverrun();
    }
  }

  private async run(ask: HistoryAsk, epoch: number): Promise<HistoryReply> {
    const cutoff = retentionCutoffDay(this.deps.settings().historyRetentionDays, this.now());
    let seen = this.counter;
    const files = await this.dayFiles(ask, cutoff);
    this.check(epoch);
    const reads = new Map<string, FileRead>();
    let unreadable = 0;
    let found = 0;
    for (let i = 0; i < files.length; i++) {
      const { name, day } = files[i];
      const r = await this.readOne(name, day, ask, cutoff, epoch);
      if (r === null) unreadable++;
      else if (r !== 'missing') {
        reads.set(name, r);
        found += r.matches.length;
      }
      // Files are newest day first: once a whole day is done with enough found, older days can't make the cut.
      const dayDone = i + 1 >= files.length || files[i + 1].day !== day;
      if (dayDone && found > ask.limit) break;
    }

    // Check every file again just before answering, so nothing deleted meanwhile is sent.
    for (let tries = 0; ; tries++) {
      this.check(epoch);
      const changed: FileRead[] = [];
      for (const r of reads.values()) {
        const info = await this.fs.stat(path.join(this.deps.dir, r.name)).catch(() => null);
        if (!info || info.mtimeMs !== r.mtimeMs || info.size !== r.size) changed.push(r);
      }
      this.check(epoch);
      if (!changed.length && this.counter === seen) return this.answer(reads, ask, unreadable);
      if (tries + 1 >= MAX_TRIES) return { status: 'changed' };
      seen = this.counter;
      for (const r of changed) {
        reads.delete(r.name);
        const again = await this.readOne(r.name, r.day, ask, cutoff, epoch);
        if (again && again !== 'missing') reads.set(r.name, again);
      }
    }
  }

  private answer(reads: Map<string, FileRead>, ask: HistoryAsk, unreadable: number): HistoryReply {
    // Retention may have been shortened meanwhile: the current setting decides.
    const cutoff = retentionCutoffDay(this.deps.settings().historyRetentionDays, this.now());
    const all = [...reads.values()]
      .flatMap((r) => r.matches)
      .filter((e) => !cutoff || localDay(Date.parse(e.at)) >= cutoff)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    const items: HistoryItem[] = all.slice(0, ask.limit).map((e) => {
      const cut = e.text.length > HISTORY_TEXT_CHARS;
      return { at: e.at, app: typeof e.app === 'string' ? e.app : null, words: Number(e.words) || 0, text: cut ? e.text.slice(0, HISTORY_TEXT_CHARS) : e.text, cut };
    });
    return { status: 'ok', items, more: all.length > ask.limit, unreadable };
  }
}
