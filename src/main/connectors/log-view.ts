// Main's side of "What AI apps read": runs log-view-worker.ts in a short-lived worker thread when the page asks, and
// keeps the rows until the log files or the meetings folder change. Main itself only stats files (async) here.
// With no read log at all (a fresh install, or Connectors never used), no worker is started and nothing is written.
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { EMPTY_LOG, type LogData } from '../../shared/connectors';
import { WORKER_KIND, fileKey, type LogViewInput } from './log-view-worker';

const LOG_VIEW_TIMEOUT_MS = 10_000;

/** Builds the rows in a worker thread, off main's event loop. */
export function runLogViewWorker(input: LogViewInput, timeoutMs = LOG_VIEW_TIMEOUT_MS, script = path.join(__dirname, 'log-view-worker.js')): Promise<LogData> {
  return new Promise((resolve, reject) => {
    let done = false;
    const worker = new Worker(script, { workerData: { kind: WORKER_KIND, input }, resourceLimits: { maxOldGenerationSizeMb: 256 }, stdout: true, stderr: true });
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void worker.terminate().catch(() => {});
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new Error('The read log took too long to read.'))), timeoutMs);
    worker.on('message', (msg: { ok: boolean; data?: LogData }) => finish(() => (msg.ok && msg.data ? resolve(msg.data) : reject(new Error("The read log couldn't be read.")))));
    worker.on('error', () => finish(() => reject(new Error("The read log couldn't be read."))));
    worker.on('exit', () => finish(() => reject(new Error("The read log couldn't be read."))));
  });
}

export interface LogViewDeps {
  logFile: string;
  meetingsFolder(): string;
  salt(): string | null;
  now?(): number;
  run?(input: LogViewInput): Promise<LogData>;
}

export class LogView {
  private cache: { key: string; data: LogData } | null = null;
  private pending: { key: string; promise: Promise<LogData> } | null = null;
  /** How many times the worker ran (for tests). */
  runs = 0;

  constructor(private readonly deps: LogViewDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** The rows, from the cache if nothing changed (the hour is part of it, so old reads drop off). */
  async read(): Promise<LogData> {
    const root = this.deps.meetingsFolder();
    const [cur, old, dir] = await Promise.all([fileKey(this.deps.logFile), fileKey(`${this.deps.logFile}.old`), fileKey(root)]);
    if (cur === '-' && old === '-') {
      this.cache = null;
      return EMPTY_LOG;
    }
    const salt = this.deps.salt() ?? '';
    const now = this.now();
    const key = [cur, old, dir, root, salt ? 'salted' : 'plain', Math.floor(now / 3_600_000)].join('|');
    if (this.cache?.key === key) return this.cache.data;
    if (this.pending?.key === key) return this.pending.promise;
    this.runs++;
    const promise = (this.deps.run ?? runLogViewWorker)({ logFile: this.deps.logFile, root, salt, now }).then((data) => {
      this.cache = { key, data };
      return data;
    });
    this.pending = { key, promise };
    try {
      return await promise;
    } finally {
      if (this.pending?.promise === promise) this.pending = null;
    }
  }

  /** Clear log: deletes both log files. */
  async clear(): Promise<void> {
    this.cache = null;
    await Promise.all([this.deps.logFile, `${this.deps.logFile}.old`].map((f) => unlink(f).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    })));
  }
}
