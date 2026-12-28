import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { HistoryEntry } from '../../shared/history';
import { startOfDay } from '../../shared/history';
import { writeFileAtomic } from '../fs-atomic';
import type { Cipher } from './cipher';

/** YYYY-MM-DD.json, or YYYY-MM-DD.N.json when that day's first file couldn't be read. */
const DAY_FILE = /^(\d{4})-(\d{2})-(\d{2})(?:\.(\d+))?\.json$/;

interface DayFile {
  file: string;
  entries: HistoryEntry[];
}

function localDay(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function dayStart(name: string): number | null {
  const m = DAY_FILE.exec(name);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : null;
}

export interface HistoryList {
  available: boolean;
  /** Newest first. */
  entries: HistoryEntry[];
  /** File names that couldn't be decrypted or parsed. They are kept on disk and never overwritten. */
  unreadableDays: string[];
}

/**
 * Dictation history on this PC: one file per local day, encrypted. Synchronous like SettingsStore, so two
 * changes can never interleave. Files are read the first time history is needed, not at startup.
 */
export class HistoryStore {
  private readonly dir: string;
  private readonly cipher: Cipher;
  private readonly now: () => number;
  private loaded = false;
  private readonly files = new Map<string, DayFile>();
  private readonly unreadable = new Set<string>();

  constructor(opts: { dir: string; cipher: Cipher; now?: () => number }) {
    this.dir = opts.dir;
    this.cipher = opts.cipher;
    this.now = opts.now ?? Date.now;
  }

  get available(): boolean {
    return this.cipher.available();
  }

  /** Saves a new entry. Returns false (and writes nothing) when secure storage isn't available. */
  add(entry: HistoryEntry): boolean {
    if (!this.cipher.available()) return false;
    this.load();
    const file = this.writableFile(localDay(Date.parse(entry.at)));
    const day = this.files.get(file) ?? { file, entries: [] };
    day.entries.push(entry);
    this.write(day);
    return true;
  }

  update(id: string, patch: Partial<Omit<HistoryEntry, 'id'>>): HistoryEntry | null {
    this.load();
    for (const day of this.files.values()) {
      const entry = day.entries.find((e) => e.id === id);
      if (entry) {
        Object.assign(entry, patch);
        this.write(day);
        return entry;
      }
    }
    return null;
  }

  get(id: string): HistoryEntry | null {
    this.load();
    for (const day of this.files.values()) {
      const entry = day.entries.find((e) => e.id === id);
      if (entry) return entry;
    }
    return null;
  }

  remove(id: string): boolean {
    this.load();
    for (const day of this.files.values()) {
      const i = day.entries.findIndex((e) => e.id === id);
      if (i >= 0) {
        day.entries.splice(i, 1);
        if (day.entries.length) this.write(day);
        else {
          rmSync(day.file, { force: true });
          this.files.delete(day.file);
        }
        return true;
      }
    }
    return false;
  }

  /** Deletes every history file. Only called after the user chose Delete. */
  clearAll(): void {
    for (const name of this.dayFileNames()) rmSync(path.join(this.dir, name), { force: true });
    this.files.clear();
    this.unreadable.clear();
  }

  /**
   * Auto-delete by file name (nothing is decrypted): removes day files dated more than `days` days before
   * today, so 1 keeps today and yesterday. 0 keeps everything. Returns how many files were deleted.
   */
  sweep(days: number): number {
    if (days <= 0) return 0;
    // Calendar days, not 24-hour blocks, so a daylight-saving change can't shift the cutoff by a day.
    const today = new Date(startOfDay(this.now()));
    const cutoff = new Date(today.getFullYear(), today.getMonth(), today.getDate() - days).getTime();
    let deleted = 0;
    for (const name of this.dayFileNames()) {
      const start = dayStart(name);
      if (start === null || start >= cutoff) continue;
      const file = path.join(this.dir, name);
      rmSync(file, { force: true });
      this.files.delete(file);
      this.unreadable.delete(name);
      deleted++;
    }
    return deleted;
  }

  list(): HistoryList {
    if (!this.cipher.available()) return { available: false, entries: [], unreadableDays: [] };
    this.load();
    const entries = [...this.files.values()].flatMap((d) => d.entries).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    return { available: true, entries, unreadableDays: [...this.unreadable].sort() };
  }

  /** Total words in entries dictated at or after `ms`. */
  wordsSince(ms: number): number {
    if (!this.cipher.available()) return 0;
    this.load();
    let words = 0;
    for (const day of this.files.values()) for (const e of day.entries) if (Date.parse(e.at) >= ms) words += e.words;
    return words;
  }

  private dayFileNames(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir).filter((name) => DAY_FILE.test(name));
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    for (const name of this.dayFileNames()) {
      const file = path.join(this.dir, name);
      try {
        const data = JSON.parse(this.cipher.decrypt(readFileSync(file))) as { version?: number; entries?: unknown };
        if (data.version !== 1 || !Array.isArray(data.entries)) throw new Error('unexpected format');
        this.files.set(file, { file, entries: data.entries as HistoryEntry[] });
      } catch {
        this.unreadable.add(name);
      }
    }
  }

  /** The file new entries for `day` go into: never one that couldn't be read. */
  private writableFile(day: string): string {
    for (let n = 1; ; n++) {
      const name = n === 1 ? `${day}.json` : `${day}.${n}.json`;
      if (!this.unreadable.has(name)) return path.join(this.dir, name);
    }
  }

  private write(day: DayFile): void {
    writeFileAtomic(day.file, this.cipher.encrypt(JSON.stringify({ version: 1, entries: day.entries })));
    this.files.set(day.file, day);
  }
}
