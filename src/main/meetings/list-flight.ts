import type { MeetingListItem } from '../../shared/meetings';
import type { MeetingAudioRetention } from '../../shared/settings';

// Speed experiment E1 (docs/optimization/scoreboard.md). With 500 meetings, one listMeetings() blocks the main
// process for 75-250 ms, and every "list changed" event made Home, the Meetings page and the note panel each ask
// for the list. This file makes callers share one scan and turns bursts of change events into one or two.
// Behind Settings.meetingsListSingleFlight; off means the old path (a sync scan per call, every event sent).

/**
 * Callers that arrive while a scan is running share that scan's result. Nothing is kept after it finishes (the
 * folder watch can't see edits inside meeting folders, so a kept list could go stale). A change reported while a scan
 * runs makes the next caller start a fresh scan; callers already waiting still get the scan they joined.
 */
export class SingleFlight<K, T> {
  private running: { key: K; generation: number; promise: Promise<T> } | null = null;
  private generation = 0;

  constructor(
    private readonly run: (key: K) => Promise<T>,
    private readonly sameKey: (a: K, b: K) => boolean = (a, b) => a === b,
  ) {}

  get(key: K): Promise<T> {
    const r = this.running;
    if (r && r.generation === this.generation && this.sameKey(r.key, key)) return r.promise;
    const flight = { key, generation: this.generation, promise: Promise.resolve().then(() => this.run(key)) };
    this.running = flight;
    const done = () => {
      if (this.running === flight) this.running = null;
    };
    flight.promise.then(done, done);
    return flight.promise;
  }

  /** Something changed on disk: the next get() starts a new scan. */
  invalidate(): void {
    this.generation++;
  }
}

/**
 * Sends the first change at once (leading edge), so a rename or delete shows straight away. Changes that follow
 * within `windowMs` are folded into one trailing send, at most `maxWaitMs` after the first of them.
 */
export class ChangeCoalescer {
  private timer: NodeJS.Timeout | null = null;
  private pendingSince: number | null = null;
  private readonly windowMs: number;
  private readonly maxWaitMs: number;

  constructor(
    private readonly send: () => void,
    opts: { windowMs?: number; maxWaitMs?: number } = {},
    private readonly now: () => number = Date.now,
  ) {
    this.windowMs = opts.windowMs ?? 250;
    this.maxWaitMs = opts.maxWaitMs ?? 1000;
  }

  notify(): void {
    if (!this.timer) {
      this.send();
      this.arm(this.windowMs);
      return;
    }
    const t = this.now();
    this.pendingSince ??= t;
    this.arm(Math.max(0, Math.min(this.windowMs, this.pendingSince + this.maxWaitMs - t)));
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pendingSince = null;
  }

  private arm(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fire(), ms);
    this.timer.unref?.();
  }

  private fire(): void {
    this.timer = null;
    if (this.pendingSince === null) return;
    this.pendingSince = null;
    this.send();
    // Keep folding: changes right after this send wait for the next window too.
    this.arm(this.windowMs);
  }
}

export interface MeetingsListDeps {
  /** The old path: one sync scan per call. */
  scanSync(root: string, retention: MeetingAudioRetention): MeetingListItem[];
  scanAsync(root: string, retention: MeetingAudioRetention): Promise<MeetingListItem[]>;
  /** Tells every window the list changed. */
  send(): void;
  /** Settings.meetingsListSingleFlight, read on every call so flipping it needs no restart. */
  enabled(): boolean;
  windowMs?: number;
  maxWaitMs?: number;
}

type ListKey = { root: string; retention: MeetingAudioRetention };

/** meetings:list and meetings:listChanged, with the new path on or off. */
export class MeetingsList {
  private readonly flight: SingleFlight<ListKey, MeetingListItem[]>;
  private readonly coalescer: ChangeCoalescer;

  constructor(private readonly deps: MeetingsListDeps) {
    this.flight = new SingleFlight(
      (k) => deps.scanAsync(k.root, k.retention),
      (a, b) => a.root === b.root && a.retention === b.retention,
    );
    this.coalescer = new ChangeCoalescer(() => deps.send(), { windowMs: deps.windowMs, maxWaitMs: deps.maxWaitMs });
  }

  list(root: string, retention: MeetingAudioRetention): MeetingListItem[] | Promise<MeetingListItem[]> {
    if (!this.deps.enabled()) return this.deps.scanSync(root, retention);
    return this.flight.get({ root, retention });
  }

  changed(): void {
    // Invalidate at once (not when the event goes out), so nobody joins a scan that started before the change.
    this.flight.invalidate();
    if (this.deps.enabled()) this.coalescer.notify();
    else this.deps.send();
  }

  stop(): void {
    this.coalescer.stop();
  }
}
