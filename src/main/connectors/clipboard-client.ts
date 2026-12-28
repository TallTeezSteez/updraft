// The worker's side of clipboard history: asks main (clip-ask) and waits for its clip-reply over the message port.
// The same care as history-client.ts: about one call a second, one at a time, 15 s at most. Extras are told to try again.
import type { ClientTimers } from './history-client';
import { ConnectorError } from './index-cache';
import type { ClipAsk, ClipReply, FromWorker } from './protocol';
import { CLIPBOARD_TRY_AGAIN, type ClipboardSource } from './tools';

const CLIPBOARD_MIN_GAP_MS = 1000;
const CLIPBOARD_TIMEOUT_MS = 15_000;
export const CLIPBOARD_TIMED_OUT = 'Reading clipboard history took too long. Try again in a moment.';

const REAL_TIMERS: ClientTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

interface Pending {
  id: number;
  resolve(reply: ClipReply): void;
  reject(err: Error): void;
  timer: unknown;
}

export class ClipboardClient implements ClipboardSource {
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
    this.gapMs = opts.gapMs ?? CLIPBOARD_MIN_GAP_MS;
    this.timeoutMs = opts.timeoutMs ?? CLIPBOARD_TIMEOUT_MS;
    this.timers = opts.timers ?? REAL_TIMERS;
  }

  listed(): boolean {
    return this.on;
  }

  /** The clipboard switch. Turned off, a waiting call is answered "off" at once. */
  setOn(on: boolean): void {
    this.on = on;
    if (!on) this.finish(this.pending?.id ?? -1, { status: 'off', reason: 'switch-off' });
  }

  ask(ask: ClipAsk): Promise<ClipReply> {
    const t = this.clock();
    if (this.pending || t - this.lastStart < this.gapMs) return Promise.reject(new ConnectorError(CLIPBOARD_TRY_AGAIN));
    this.lastStart = t;
    const id = this.nextId++;
    return new Promise<ClipReply>((resolve, reject) => {
      // A normal timer, never unref'd (see history-client.ts); cleared on every other way out.
      const timer = this.timers.setTimeout(() => {
        if (this.pending?.id !== id) return;
        this.pending = null;
        try {
          this.post({ type: 'clip-cancel', id });
        } catch {
          /* main is gone */
        }
        reject(new ConnectorError(CLIPBOARD_TIMED_OUT));
      }, this.timeoutMs);
      this.pending = { id, resolve, reject, timer };
      try {
        this.post({ type: 'clip-ask', id, ask });
      } catch {
        this.pending = null;
        this.timers.clearTimeout(timer);
        reject(new ConnectorError(CLIPBOARD_TRY_AGAIN));
      }
    });
  }

  /** Main's answer. A late one (after the time limit) is ignored. */
  reply(id: number, reply: ClipReply): void {
    this.finish(id, reply);
  }

  /** Connectors is stopping. */
  stop(): void {
    this.setOn(false);
  }

  private finish(id: number, reply: ClipReply): void {
    const p = this.pending;
    if (!p || p.id !== id) return;
    this.pending = null;
    this.timers.clearTimeout(p.timer);
    p.resolve(reply);
  }
}
