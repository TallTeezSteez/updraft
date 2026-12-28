// Main <-> the live dictation box (a small window above the pill that shows your words while you talk).
// The box never takes focus and lets every click through; it only shows text.

export interface LiveText {
  /** Your words so far (they can still change). Empty while it's listening for the first words. */
  text: string;
  /** You've let go: the final text is being made by the usual flow; the box shows the last words, dimmed. */
  finishing: boolean;
}

export const LiveChannel = {
  Text: 'live:text',
  Size: 'live:size',
} as const;

/** Exposed to the live box by its preload script as `window.liveApi`. */
export interface LiveOverlayApi {
  onText(callback: (state: LiveText) => void): void;
  /** The box's size in CSS pixels, so its window fits it exactly. */
  size(width: number, height: number): void;
}

/** The longest text the box is sent: only the end of a long dictation is shown anyway. */
export const LIVE_TEXT_MAX = 600;

/** The end of a long text, cut at a word, with "…" in front. */
export function tailOf(text: string, max = LIVE_TEXT_MAX): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const cut = t.slice(t.length - max);
  const space = cut.indexOf(' ');
  return `…${space > 0 && space < 40 ? cut.slice(space + 1) : cut}`;
}
