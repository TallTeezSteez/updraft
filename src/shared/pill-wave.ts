// The slim pill's wave: 13 bars that follow the mic level dictation already measures (~10 levels a second), drawn
// up to 30 times a second. Pure, so it's tested without a window. No second mic stream, nothing on the dictation path.

import type { OverlayState } from './overlay-protocol.js';

export const WAVE_BARS = 13;
/** A bar's height in silence: the bars sit flat, like a line. */
export const WAVE_MIN_PX = 2;
/** The middle bar's height at full voice. */
export const WAVE_MAX_PX = 14;
/** Drawn at most this often. */
export const WAVE_FRAME_MS = 1000 / 30;
/** Per 30 fps frame: how much of the gap to the new level is closed. Fast rise, slower fall. */
export const WAVE_RISE = 0.6;
export const WAVE_FALL = 0.25;
/** Levels this quiet (after the curve below) count as silence, so room noise doesn't wiggle the bars. */
const NOISE_GATE = 0.12;
/** Below this the envelope is treated as zero and drawing stops. */
const FLAT = 0.005;

/** A mic peak (0..1) as the wave's target (0..1). Speech peaks sit around 0.05-0.5; a square root shows quiet speech. */
export function levelToTarget(peak: number): number {
  if (!Number.isFinite(peak) || peak <= 0) return 0;
  const curved = Math.min(1, Math.sqrt(peak) * 1.4);
  if (curved <= NOISE_GATE) return 0;
  return Math.min(1, (curved - NOISE_GATE) / (1 - NOISE_GATE));
}

/**
 * Moves the envelope toward the target. This is what fills the gaps between the ~10 levels a second: each frame
 * closes part of the distance, quickly going up and slowly coming down. The same speed at any frame rate.
 */
export function stepEnvelope(env: number, target: number, dtMs: number): number {
  const t = clamp01(target);
  const e = clamp01(env);
  const frames = Math.max(0, Math.min(10, dtMs / WAVE_FRAME_MS));
  const k = t > e ? WAVE_RISE : WAVE_FALL;
  const next = e + (t - e) * (1 - Math.pow(1 - k, frames));
  return Math.abs(next - t) < FLAT && t === 0 ? 0 : clamp01(next);
}

/**
 * Bar heights in px for an envelope, tallest in the middle. `timeMs` adds a gentle ripple to the outer bars so the wave
 * looks alive; the middle bar never ripples, so it's always the tallest. Silence: every bar is WAVE_MIN_PX.
 */
export function barHeights(env: number, timeMs = 0): number[] {
  const e = clamp01(env);
  const mid = (WAVE_BARS - 1) / 2;
  const heights: number[] = [];
  for (let i = 0; i < WAVE_BARS; i++) {
    const away = Math.abs(i - mid) / mid; // 0 in the middle, 1 at the ends
    const shape = 1 - away * 0.8;
    const ripple = 1 - 0.3 * away * (0.5 + 0.5 * Math.sin(timeMs / 110 + i * 1.7));
    heights.push(WAVE_MIN_PX + (WAVE_MAX_PX - WAVE_MIN_PX) * e * shape * ripple);
  }
  return heights;
}

/** Nothing left to animate: the bars are flat and no voice is coming in. */
export function waveIsFlat(env: number, target: number): boolean {
  return target <= 0 && env <= 0;
}

/**
 * Key release until the text is in: speech-to-text (and cleanup) is running. The slim pill keeps still then: it stays
 * in the wave's window with flat bars and no animation, and its window doesn't move (Dictation Guard: release
 * -> text p95 got slower, all of it inside speech-to-text, while the pill resized and animated at release).
 */
export function isBusyKind(kind: OverlayState['kind'] | null): boolean {
  return kind === 'transcribing' || kind === 'polishing';
}

/**
 * What the slim pill page shows for a state: `talk` = the wave is open, `busy` = it's open but still (no transition,
 * no level updates, flat dimmed bars), `pulse` = the flat bars pulse gently (opacity only) while busy, like today's
 * pill's dot; a fully frozen pill let the GPU idle down and made speech-to-text slower. `waveShowing` = the wave is
 * open right now. A busy state keeps the wave if it was open and the line if it wasn't (a very short tap), so nothing
 * grows or shrinks at release.
 */
export function slimLook(kind: OverlayState['kind'], waveShowing: boolean): { talk: boolean; busy: boolean; pulse: boolean } {
  if (kind === 'listening') return { talk: true, busy: false, pulse: false };
  if (isBusyKind(kind) && waveShowing) return { talk: true, busy: true, pulse: true };
  return { talk: false, busy: false, pulse: false };
}

function clamp01(v: number): number {
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
}
