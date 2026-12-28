import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { HistoryEntry } from '../../shared/history';
import { addToStats, emptyStats, normalizeStats, type UsageStats } from '../../shared/insights';
import { writeFileAtomic } from '../fs-atomic';
import type { Cipher } from './cipher';

/**
 * Insights' running totals: counts per day and per app, words, audio time, fixes. No dictated text.
 * Encrypted with the same Windows protection as history, kept beside it, and cleared with it.
 * Without secure storage nothing is saved, as with history.
 */
export class InsightsStore {
  private stats: UsageStats | null = null;
  private readonly file: string;

  constructor(private readonly opts: { dir: string; cipher: Cipher }) {
    this.file = path.join(opts.dir, 'insights.dat');
  }

  get(): UsageStats {
    if (!this.stats) this.stats = this.load();
    return this.stats;
  }

  add(entry: HistoryEntry): void {
    if (!this.opts.cipher.available()) return;
    this.stats = addToStats(this.get(), entry);
    mkdirSync(this.opts.dir, { recursive: true });
    writeFileAtomic(this.file, this.opts.cipher.encrypt(JSON.stringify(this.stats)));
  }

  clear(): void {
    this.stats = emptyStats();
    rmSync(this.file, { force: true });
  }

  private load(): UsageStats {
    if (!existsSync(this.file) || !this.opts.cipher.available()) return emptyStats();
    try {
      return normalizeStats(JSON.parse(this.opts.cipher.decrypt(readFileSync(this.file))));
    } catch (err) {
      // Start over rather than fail; the old file is kept beside it for troubleshooting.
      console.error(`[insights] could not read the totals, starting fresh: ${err instanceof Error ? err.message : String(err)}`);
      return emptyStats();
    }
  }
}
