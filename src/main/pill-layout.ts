// Where the pill sits, and which pill state wins. Pure, so it's tested without Electron.

import type { OverlayState } from '../shared/overlay-protocol';
import { SLIM_IDLE_WINDOW, SLIM_LINE_BELOW, SLIM_LINE_SIZE, insideRect } from '../shared/pill-hover';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Gap between the pill and the bottom of the work area (above the taskbar). */
export const PILL_BOTTOM_MARGIN = 84;
/** The pill's window never grows past this, so a long message can't cover the screen. */
export const PILL_MAX_WIDTH = 440;

/** Bottom centre of a monitor's work area, in whole pixels, never off its edges. */
export function pillBounds(workArea: Rect, size: { width: number; height: number }): Rect {
  const width = Math.max(1, Math.min(PILL_MAX_WIDTH, Math.ceil(size.width), workArea.width));
  const height = Math.max(1, Math.min(Math.ceil(size.height), workArea.height));
  const x = Math.round(workArea.x + (workArea.width - width) / 2);
  const y = Math.max(workArea.y, Math.round(workArea.y + workArea.height - height - PILL_BOTTOM_MARGIN));
  return { x, y, width, height };
}

/** The pill's usual height (its window is 46 px tall in every state). */
export const PILL_HEIGHT = 46;
/** Gap between the live dictation box and the pill below it. */
export const LIVE_GAP = 10;
export const LIVE_MAX_WIDTH = 620;

/**
 * The live dictation box: centred just above the pill, never off the monitor's work area. `pillHeight` is the pill's
 * window height right now (the slim pill is shorter while you talk), so the gap stays the same.
 */
export function liveBounds(workArea: Rect, size: { width: number; height: number }, pillHeight = PILL_HEIGHT): Rect {
  const width = Math.max(1, Math.min(LIVE_MAX_WIDTH, Math.ceil(size.width), workArea.width));
  const height = Math.max(1, Math.min(Math.ceil(size.height), workArea.height));
  const x = Math.round(workArea.x + (workArea.width - width) / 2);
  const bottom = workArea.y + workArea.height - PILL_BOTTOM_MARGIN - pillHeight - LIVE_GAP;
  const y = Math.max(workArea.y, Math.round(bottom - height));
  return { x, y, width, height };
}

/** Same place? (Avoids moving the window, and the flicker that comes with it, when nothing changed.) */
export function sameRect(a: Rect | null, b: Rect): boolean {
  return !!a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

// The slim pill. Every width is even, so centring never lands on half a pixel and the line never shifts. The wave and
// text windows share a bottom edge with the line; the idle window reaches further down (room for the pill to grow
// down and for its shadow), placed so its line lands on exactly the same screen pixels.

/** The thin line itself. */
export const SLIM_LINE = SLIM_LINE_SIZE;

/** The slim pill's window in each of its shapes. */
export const SLIM_SIZES = {
  /**
   * Between dictations: one fixed window for the line AND the hover pill (112 x 30 plus its whole shadow). It never
   * changes size on hover; it lets clicks through until the page opens the pill (shared/pill-hover.ts).
   */
  idle: SLIM_IDLE_WINDOW,
  /** Dictating: the wave. Transcribing and polishing stay in it, frozen. */
  wave: { width: 78, height: 20 },
  /** Done, info, errors (after the paste): today's 46 px text pill, one fixed size so changing text never resizes the window. */
  text: { width: PILL_MAX_WIDTH, height: PILL_HEIGHT },
} as const;

export type SlimShape = keyof typeof SLIM_SIZES;

/** How far below the line each window reaches (the idle window has room under the line; the others end at it). */
const BELOW_LINE: Record<SlimShape, number> = { idle: SLIM_LINE_BELOW, wave: 0, text: 0 };

/** Which shape the slim pill's window has for a state (null: between dictations, nothing showing). Hover never resizes. */
export function slimShapeFor(kind: OverlayState['kind'] | null): SlimShape {
  if (kind === null || kind === 'idle') return 'idle';
  // Transcribing and polishing keep the wave's window: no resize while speech-to-text runs (Dictation Guard).
  if (kind === 'listening' || kind === 'transcribing' || kind === 'polishing') return 'wave';
  return 'text';
}

/** The slim pill's window on a monitor. The line is in the same place on screen in every shape. */
export function slimPillBounds(workArea: Rect, shape: SlimShape): Rect {
  const b = pillBounds(workArea, SLIM_SIZES[shape]);
  return { ...b, y: b.y + BELOW_LINE[shape] };
}

/** Where the 46 x 7 line is on screen inside a slim pill window of that shape (mirrors the page's CSS). */
export function slimLineRect(window: Rect, shape: SlimShape): Rect {
  return {
    x: window.x + (window.width - SLIM_LINE.width) / 2,
    y: window.y + window.height - BELOW_LINE[shape] - SLIM_LINE.height,
    width: SLIM_LINE.width,
    height: SLIM_LINE.height,
  };
}

/** A rectangle inside the window, on screen. */
export function onScreen(window: Rect, inner: Rect): Rect {
  return { x: window.x + inner.x, y: window.y + inner.y, width: inner.width, height: inner.height };
}

/** Is the point inside the rectangle? Left and top edges count, right and bottom don't (like screen pixels). */
export function containsPoint(rect: Rect, point: { x: number; y: number }): boolean {
  return insideRect(rect, point);
}
