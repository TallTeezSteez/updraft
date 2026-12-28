// Main <-> the pill (overlay window). The pill sends back clicks on its buttons and its size; main tells it (slim pill)
// when the hover pill opens and closes.

export type OverlayState =
  /**
   * Nothing going on: two buttons, hands-free dictation and start/stop a meeting. Shown only when
   * "Show the pill when idle" is on; otherwise the pill hides between dictations.
   */
  | { kind: 'idle'; meetingRecording: boolean; hotkey: string; meetingHotkey: string }
  /**
   * `handsFree`: locked on by a double tap or the pill's mic button; the next tap (or a click) stops it.
   * `muted`: Space is held to mute (Hold Space to mute); nothing is being recorded until it's let go.
   */
  | { kind: 'listening'; handsFree?: boolean; muted?: boolean }
  | { kind: 'transcribing' }
  | { kind: 'polishing' }
  | { kind: 'done'; text: string }
  | { kind: 'info'; text: string }
  | { kind: 'error'; text: string };

/** What a click on the pill asks for. */
export type OverlayAction = 'handsFree' | 'meeting' | 'stop';

export const OverlayChannel = {
  State: 'overlay:state',
  Level: 'overlay:level',
  Click: 'overlay:click',
  Size: 'overlay:size',
  /** Main -> pill: slim pill on (true) or off. Sent only between dictations. */
  Mode: 'overlay:mode',
  /**
   * Main -> pill (slim pill): open the hover pill (true; the window now catches clicks) or close it (false; clicks go
   * through again). Main decides from a mouse position poll; the window never changes size for it.
   */
  Hover: 'overlay:hover',
} as const;

/** Exposed to the overlay window by its preload script as `window.overlayApi`. */
export interface OverlayApi {
  onState(callback: (state: OverlayState) => void): void;
  /** Mic peak level in [0, 1], ~10x per second while listening. */
  onLevel(callback: (peak: number) => void): void;
  /** Slim pill on or off. Today's pill until told otherwise. */
  onMode(callback: (slim: boolean) => void): void;
  /** Slim pill: open (true) or close the hover pill. */
  onHover(callback: (open: boolean) => void): void;
  click(action: OverlayAction): void;
  /** The pill's size in CSS pixels, so its window fits it exactly (nothing around it catches clicks). Not in slim mode. */
  size(width: number, height: number): void;
}
