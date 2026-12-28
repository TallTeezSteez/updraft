// The slim pill's idle window and its hover rules . Pure, so it's tested without a
// window; the page (src/overlay/overlay.ts) and the main process (main/pill-layout.ts, main/overlay.ts) share it.
//
// Between dictations the slim pill has ONE window that never changes size: big enough for the 112 x 30 hover pill and
// its whole shadow. The 46 x 7 line sits in it with room above and below, so hovering grows the pill up AND down
// around the line (the old 60 x 14 box had no room below it, so a mouse coming from below sat on its last pixel rows
// and a 1 px wobble closed it). The window lets clicks through; the main process polls the mouse position (no mouse
// hook), opens the pill when the mouse comes near the line, and closes it only once the mouse has been clearly off the
// pill for a moment.

export interface HoverRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface HoverPoint {
  x: number;
  y: number;
}

/** The idle window. Even width, so it centres on whole pixels like the other slim windows. */
export const SLIM_IDLE_WINDOW = { width: 144, height: 62 } as const;
/** The thin line. */
export const SLIM_LINE_SIZE = { width: 46, height: 7 } as const;
/** The hover pill. */
export const SLIM_PILL_SIZE = { width: 112, height: 30 } as const;
/** Room under the line inside the idle window (the pill grows 12 px down into it, its shadow takes the rest). */
export const SLIM_LINE_BELOW = 33;
/** How far the pill grows above the line's top (11 up, 12 down: 7 + 11 + 12 = 30). */
export const SLIM_PILL_UP = 11;
/** The buttons: 34 x 24 each, side by side, centred in the pill. */
export const SLIM_BUTTON = { width: 34, height: 24 } as const;
/** The pill's border. */
const BORDER = 1;

/** Pointing this close to the line (any side) opens the pill. */
export const HOVER_OPEN_MARGIN = 8;
/** The pill closes only once the mouse is more than this far outside it... */
export const HOVER_STAY_MARGIN = 6;
/** ...for this long. */
export const HOVER_CLOSE_AFTER_MS = 80;

// Motion (the boards). The CSS in static/overlay.html uses these same numbers; a test checks they match.
/** Grow and shrink. */
export const SLIM_GROW_MS = 320;
export const SLIM_EASE = 'cubic-bezier(.2,.9,.25,1)';
/** The buttons fade in after a short delay so they appear once the pill has room for them; they fade out at once. */
export const SLIM_BUTTONS_FADE_MS = 120;
export const SLIM_BUTTONS_DELAY_MS = 100;
/** The wave (dictating.dc.html): the bars fade in over 0.18 s, grow over 0.32 s, after 0.08 s. */
export const SLIM_WAVE_BARS_FADE_MS = 180;
export const SLIM_WAVE_BARS_DELAY_MS = 80;

/** The line inside the idle window (window pixels). */
export function idleLineRect(): HoverRect {
  const win = SLIM_IDLE_WINDOW;
  return {
    x: (win.width - SLIM_LINE_SIZE.width) / 2,
    y: win.height - SLIM_LINE_BELOW - SLIM_LINE_SIZE.height,
    width: SLIM_LINE_SIZE.width,
    height: SLIM_LINE_SIZE.height,
  };
}

/** The open pill inside the idle window. */
export function idlePillRect(): HoverRect {
  const line = idleLineRect();
  const win = SLIM_IDLE_WINDOW;
  const pill = SLIM_PILL_SIZE;
  return {
    x: (win.width - pill.width) / 2,
    y: line.y - SLIM_PILL_UP,
    width: pill.width,
    height: pill.height,
  };
}

/** The two buttons inside the idle window, left to right: Dictate, Meeting. */
export function idleButtonRects(): HoverRect[] {
  const count = 2;
  const pill = idlePillRect();
  const innerX = pill.x + BORDER;
  const innerY = pill.y + BORDER;
  const innerW = pill.width - 2 * BORDER;
  const innerH = pill.height - 2 * BORDER;
  const x0 = innerX + (innerW - count * SLIM_BUTTON.width) / 2;
  const y = innerY + (innerH - SLIM_BUTTON.height) / 2;
  return Array.from({ length: count }, (_, i) => ({ x: x0 + i * SLIM_BUTTON.width, y, width: SLIM_BUTTON.width, height: SLIM_BUTTON.height }));
}

export function grow(rect: HoverRect, by: number): HoverRect {
  return { x: rect.x - by, y: rect.y - by, width: rect.width + 2 * by, height: rect.height + 2 * by };
}

/** Is the point inside the rectangle? Left and top edges count, right and bottom don't (like screen pixels). */
export function insideRect(rect: HoverRect, p: HoverPoint): boolean {
  return p.x >= rect.x && p.x < rect.x + rect.width && p.y >= rect.y && p.y < rect.y + rect.height;
}

/** Where pointing opens the pill: the line and 8 px around it. */
export const HOVER_OPEN_ZONE = grow(idleLineRect(), HOVER_OPEN_MARGIN);
/** Where the open pill stays open: the pill and 6 px around it. */
export const HOVER_STAY_ZONE = grow(idlePillRect(), HOVER_STAY_MARGIN);

export type HoverChange = 'open' | 'close' | null;

/**
 * Opens and closes the hover pill from mouse positions (window pixels; null = the mouse left the window). The main
 * process feeds it the polled mouse position and runs a timer for `closeDueIn`. Hysteresis: it opens near the line, but closes only
 * after the mouse has been more than 6 px off the pill for 80 ms, so a 1 px wobble at an edge never closes it.
 */
export class PillHover {
  private opened = false;
  /** The last position was on the open pill (or near it). */
  private inside = false;
  private outsideSince: number | null = null;

  get isOpen(): boolean {
    return this.opened;
  }

  move(p: HoverPoint | null, now: number): HoverChange {
    if (!this.opened) {
      if (p && insideRect(HOVER_OPEN_ZONE, p)) {
        this.opened = true;
        this.inside = true;
        this.outsideSince = null;
        return 'open';
      }
      return null;
    }
    this.inside = p !== null && insideRect(HOVER_STAY_ZONE, p);
    if (this.inside) {
      this.outsideSince = null;
      return null;
    }
    this.outsideSince ??= now;
    return this.check(now);
  }

  /** The timer: closes if the mouse has been off the pill long enough. */
  check(now: number): HoverChange {
    const due = this.closeDueIn(now);
    if (due === null || due > 0) return null;
    this.opened = false;
    this.inside = false;
    this.outsideSince = null;
    return 'close';
  }

  /** Milliseconds until it closes if nothing changes, or null if it isn't going to close. */
  closeDueIn(now: number): number | null {
    if (!this.opened || this.inside || this.outsideSince === null) return null;
    return Math.max(0, this.outsideSince + HOVER_CLOSE_AFTER_MS - now);
  }

  /** Back to the closed line at once (a dictation started, or the mode changed). */
  reset(): void {
    this.opened = false;
    this.inside = false;
    this.outsideSince = null;
  }
}
