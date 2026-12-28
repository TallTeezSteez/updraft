// Test copies only: the Dictation Guard's forced-collision side for clipboard pictures. While it runs, every key-down
// that starts a dictation and the key-up that ends its recording fire one full-picture fetch of the biggest allowed
// picture in clipboard history right away, with no pacing at all (ClipboardReader.pictureNow), so the bench sees the
// worst case on purpose. setup.ts installs it only with UPDRAFT_EXPOSE_TEST_HOOKS=1, its own UPDRAFT_USER_DATA_DIR and
// an unpackaged app; installed builds never have it. It only listens to the helper's key events (never changes them)
// and records timings, never the picture.
import type { ClipRow } from '../../shared/clipboard';
import { ClipboardReader } from './clipboard-reader';

export interface KeyEvents {
  on(event: 'key', fn: (msg: { event: 'down' | 'up'; injected?: boolean }) => void): unknown;
  off(event: 'key', fn: (msg: { event: 'down' | 'up'; injected?: boolean }) => void): unknown;
}

export interface CollisionTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const REAL_TIMERS: CollisionTimers = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as NodeJS.Timeout),
};

export interface CollisionStatus {
  running: boolean;
  /** Dictations seen (a key-down fetch each). */
  dictations: number;
  target: number;
  fetches: { at: 'down' | 'up'; readMs: number; decodeMs: number; shrinkMs: number; ok: boolean }[];
  /** Why it couldn't start (no picture, no key events). */
  problem: string | null;
}

/**
 * The biggest picture (by pixels) that an `id` fetch is allowed to read, or null. `offMain`: the reader's current
 * limit (8 MB / 4K off the main thread, 1 MB / 1 MP on it), so the forced collision picks what a real fetch would.
 */
export function biggestAllowedPicture(rows: readonly ClipRow[], offMain = false): string | null {
  let best: ClipRow | null = null;
  for (const r of rows) {
    if (r.kind !== 'image' || !ClipboardReader.pictureAllowed(r.image, offMain)) continue;
    if (!best || r.image!.width * r.image!.height > best.image!.width * best.image!.height) best = r;
  }
  return best?.id ?? null;
}

export class ClipCollision {
  private status: CollisionStatus = { running: false, dictations: 0, target: 0, fetches: [], problem: null };
  private id: string | null = null;
  private keys: KeyEvents | null = null;
  private lastDown = -Infinity;
  private firedUp = true;

  constructor(
    private readonly deps: {
      reader: Pick<ClipboardReader, 'pictureNow'> & { readonly offMain?: boolean };
      rows(): ClipRow[];
      busy(): boolean;
      /** The helper's key events (__updraftTest.helper in a test copy). */
      keys(): KeyEvents | null;
      clock?: () => number;
      /** The 5 ms busy check (tests drive it by hand). */
      timers?: CollisionTimers;
    },
  ) {}

  private poll: unknown = null;
  private wasBusy = false;

  /** A new dictation: one fetch now (counted once, whether the key event or the busy flip saw it first). */
  private startOne(): void {
    this.lastDown = (this.deps.clock ?? Date.now)();
    this.firedUp = false;
    this.status.dictations++;
    this.fire('down');
  }

  /**
   * A one-key hotkey: Updraft's own key handler runs first, so the dictation is already busy when this sees the
   * key-down. Then the flip to busy (checked every 5 ms while this runs) counts as the key-down.
   */
  private readonly onTick = () => {
    const busy = this.deps.busy();
    if (this.status.running && this.id && busy && !this.wasBusy && this.firedUp) this.startOne();
    this.wasBusy = busy;
  };

  private readonly onKey = (msg: { event: 'down' | 'up'; injected?: boolean }) => {
    if (!this.status.running || !this.id || msg.injected) return;
    const t = (this.deps.clock ?? Date.now)();
    if (msg.event === 'down' && !this.deps.busy() && t - this.lastDown > 1000) {
      // The first key of a two-key hotkey: the dictation is about to start.
      this.startOne();
    } else if (msg.event === 'up' && !this.firedUp && this.deps.busy()) {
      // The first key let go while recording: the release.
      this.firedUp = true;
      this.fire('up');
      if (this.status.dictations >= this.status.target) this.stop();
    }
  };

  private fire(at: 'down' | 'up'): void {
    this.status.fetches.push({ at, ...this.deps.reader.pictureNow(this.id!) });
  }

  start(dictations = 20): CollisionStatus {
    this.stop();
    const id = biggestAllowedPicture(this.deps.rows(), this.deps.reader.offMain ?? false);
    const keys = this.deps.keys();
    this.status = { running: false, dictations: 0, target: Math.max(1, Math.min(200, Math.floor(dictations))), fetches: [], problem: null };
    if (!id) this.status.problem = 'No picture within the size limit is in clipboard history.';
    else if (!keys) this.status.problem = 'No key events (is this a test copy with the helper running?).';
    if (this.status.problem) return this.view();
    this.id = id;
    this.keys = keys;
    this.lastDown = -Infinity;
    this.firedUp = true;
    keys!.on('key', this.onKey);
    this.wasBusy = this.deps.busy();
    const timers = this.deps.timers ?? REAL_TIMERS;
    this.poll = timers.setInterval(this.onTick, 5);
    this.status.running = true;
    return this.view();
  }

  stop(): CollisionStatus {
    if (this.poll !== null) (this.deps.timers ?? REAL_TIMERS).clearInterval(this.poll);
    this.poll = null;
    this.keys?.off('key', this.onKey);
    this.keys = null;
    this.status.running = false;
    return this.view();
  }

  view(): CollisionStatus {
    return { ...this.status, fetches: [...this.status.fetches] };
  }
}
