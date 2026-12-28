// "Hold Space to mute (hands-free)" (Settings › Speaking, setting `holdSpaceMute`, off by default). Pure: no timers,
// no Electron. Times are milliseconds from any one clock.
//
// Only during a hands-free dictation, and only for a Space the helper kept from the app (no Ctrl, Alt, Win/Command or
// Shift held; the helper decides and says so with `swallowed` on the key message):
// - A tap (let go within SPACE_TAP_MAX_MS) types one space, as normal. The audio of the tap is kept.
// - A longer hold mutes the mic from the moment Space went down until it's let go, and types nothing. Muted audio is
//   left out of the recording and the live preview.
// - Another key pressed during a tap ends it as a tap: the helper types the space just before that key, so fast
//   typing keeps its order (`spaceFirst` on that key's message).
// While Space is down and it could still be a tap, its audio is held back (not yet in the recording or the preview),
// then kept for a tap or dropped for a hold.

/** Windows' number for Space (the Mac helper reports it under the same number). */
export const SPACE_VK = 0x20;
/** A Space let go within this is a tap (types a space); held longer, it mutes. The helpers use the same number. */
export const SPACE_TAP_MAX_MS = 250;

type Phase = 'up' | 'pending' | 'muted' | 'typed';

export interface MuteSummary {
  /** How many times it was held to mute. */
  mutes: number;
  /** Total time muted. */
  mutedMs: number;
}

/**
 * One hands-free dictation's Space: tap or hold, and which audio to keep. `T` is a piece of audio (opaque here).
 * Audio pieces must be passed in the order they arrive.
 */
export class SpaceMuteGate<T> {
  private phase: Phase = 'up';
  private downAt = 0;
  /** Audio that arrived while Space was down and it could still be a tap. */
  private held: T[] = [];
  /** Audio from a tap, kept: it goes out ahead of the next piece (or with flush()). */
  private ready: T[] = [];
  /** Muted stretches, [from, to]; `to` is null while still muted. */
  private readonly spans: { from: number; to: number | null }[] = [];

  /** True while muted (Space held past a tap). */
  get muted(): boolean {
    return this.phase === 'muted';
  }

  /** True while Space is down (pressed through this gate). */
  get pressed(): boolean {
    return this.phase !== 'up';
  }

  /** A kept Space went down. Returns false for a repeat (it's already down). */
  down(now: number): boolean {
    if (this.phase !== 'up') return false;
    this.phase = 'pending';
    this.downAt = now;
    return true;
  }

  /** Turns a press held past a tap into a mute. Returns true when this call started the mute. */
  tick(now: number): boolean {
    if (this.phase !== 'pending' || now - this.downAt <= SPACE_TAP_MAX_MS) return false;
    this.phase = 'muted';
    this.held = [];
    this.spans.push({ from: this.downAt, to: null });
    return true;
  }

  /** Space let go. `tap`: type one space now. */
  up(now: number): { tap: boolean } {
    this.tick(now);
    const was = this.phase;
    this.phase = 'up';
    if (was === 'pending') {
      this.keepHeld();
      return { tap: true };
    }
    if (was === 'muted') this.endSpan(now);
    return { tap: false };
  }

  /** Another key went down during a tap and the helper typed the space before it: it was a tap, already typed. */
  typed(now: number): void {
    this.tick(now);
    if (this.phase === 'muted') this.endSpan(now);
    else if (this.phase === 'pending') this.keepHeld();
    if (this.phase !== 'up') this.phase = 'typed';
  }

  /** A piece of audio arrived: returns what to keep now, in order (nothing while Space is down). */
  audio(piece: T, now: number): T[] {
    this.tick(now);
    if (this.phase === 'pending') {
      this.held.push(piece);
      return [];
    }
    if (this.phase === 'muted') return [];
    const out = [...this.ready, piece];
    this.ready = [];
    return out;
  }

  /** The recording is ending: audio kept from a tap that hasn't gone out yet. */
  flush(): T[] {
    const out = this.ready;
    this.ready = [];
    return out;
  }

  /** The dictation ended: drops anything still held back and says how much was muted. */
  finish(now: number): MuteSummary {
    if (this.phase === 'muted') this.endSpan(now);
    this.phase = 'up';
    this.held = [];
    this.ready = [];
    return { mutes: this.spans.length, mutedMs: this.spans.reduce((sum, s) => sum + ((s.to ?? now) - s.from), 0) };
  }

  /** The muted stretches so far (for tests and logs). */
  timeline(): readonly { from: number; to: number | null }[] {
    return this.spans;
  }

  private keepHeld(): void {
    this.ready.push(...this.held);
    this.held = [];
  }

  private endSpan(now: number): void {
    const last = this.spans.at(-1);
    if (last && last.to === null) last.to = now;
  }
}
