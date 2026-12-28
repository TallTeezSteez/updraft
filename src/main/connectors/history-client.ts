// The worker's side of dictation history: asks main (history-ask) and waits for its history-reply over the message
// port. Kept gentle on main: about one call a second, one at a time, 15 s at most. Extras are told to try again.
import { ConnectorError } from './index-cache';
import type { FromWorker, HistoryAsk, HistoryReply } from './protocol';
import { HISTORY_TRY_AGAIN, type HistorySource } from './tools';

const HISTORY_MIN_GAP_MS = 1000;
export const HISTORY_TIMEOUT_MS = 15_000;
export const HISTORY_TIMED_OUT = 'Reading dictation history took too long. Try again in a moment.';

/** setTimeout and clearTimeout, so tests can run the 15 s limit on a fake clock. */
export interface ClientTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const REAL_TIMERS: ClientTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

interface Pending {
  id: number;
  resolve(reply: HistoryReply): void;
  reject(err: Error): void;
  timer: unknown;
}

export class HistoryClient implements HistorySource {
  private on = false;
  private nextId = 1;
  private pending: Pending | null = null;
  private lastStart = -Infinity;
  private readonly clock: () => number;
  private readonly gapMs: number;
  private readonly timeoutMs: number;
  private readonly timers: ClientTimers;

  constructor(
    private readonly post: (msg: FromWorker) => void,
    opts: { now?: () => number; gapMs?: number; timeoutMs?: number; timers?: ClientTimers } = {},
  ) {
    this.clock = opts.now ?? Date.now;
    this.gapMs = opts.gapMs ?? HISTORY_MIN_GAP_MS;
    this.timeoutMs = opts.timeoutMs ?? HISTORY_TIMEOUT_MS;
    this.timers = opts.timers ?? REAL_TIMERS;
  }

  listed(): boolean {
    return this.on;
  }

  /** The history switch. Turned off, a waiting call is answered "off" at once. */
  setOn(on: boolean): void {
    this.on = on;
    if (!on) this.finish(this.pending?.id ?? -1, { status: 'off', reason: 'switch-off' });
  }

  ask(ask: HistoryAsk): Promise<HistoryReply> {
    const t = this.clock();
    if (this.pending || t - this.lastStart < this.gapMs) return Promise.reject(new ConnectorError(HISTORY_TRY_AGAIN));
    this.lastStart = t;
    const id = this.nextId++;
    return new Promise<HistoryReply>((resolve, reject) => {
      // A normal timer, never unref'd: the tool call awaits it, so it must keep the process alive until it fires.
      // It is cleared on every other way out (a reply, the switch off, stop, a failed post).
      const timer = this.timers.setTimeout(() => {
        if (this.pending?.id !== id) return;
        this.pending = null;
        try {
          this.post({ type: 'history-cancel', id });
        } catch {
          /* main is gone */
        }
        reject(new ConnectorError(HISTORY_TIMED_OUT));
      }, this.timeoutMs);
      this.pending = { id, resolve, reject, timer };
      try {
        this.post({ type: 'history-ask', id, ask });
      } catch {
        this.pending = null;
        this.timers.clearTimeout(timer);
        reject(new ConnectorError(HISTORY_TRY_AGAIN));
      }
    });
  }

  /** Main's answer. A late one (after the time limit) is ignored. */
  reply(id: number, reply: HistoryReply): void {
    this.finish(id, reply);
  }

  /** Connectors is stopping. */
  stop(): void {
    this.setOn(false);
  }

  private finish(id: number, reply: HistoryReply): void {
    const p = this.pending;
    if (!p || p.id !== id) return;
    this.pending = null;
    this.timers.clearTimeout(p.timer);
    p.resolve(reply);
  }
}
