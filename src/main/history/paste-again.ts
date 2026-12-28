import type { PasteResultMessage, PasteTarget } from '../../shared/helper-protocol';
import type { PasteAgainResult } from '../../shared/history';

export const COPIED_MESSAGE = 'Copied. Press Ctrl+V to paste.';
export const MAC_COPIED_MESSAGE = 'Copied. Press Cmd+V to paste.';
export const ADMIN_MESSAGE = 'Admin app: press Ctrl+V to paste';

export interface PasteAgainDeps {
  /** Hide the main window without stopping phone upload. */
  hideWindow(): void;
  wait(ms: number): Promise<void>;
  foreground(): Promise<PasteTarget | null>;
  paste(text: string, restoreDelayMs: number): Promise<PasteResultMessage>;
  copy(text: string): void;
  /** Shows a message on the pill. */
  notify(text: string): void;
  /** Updraft's own process id: its windows are never a paste target. */
  ownPid: number;
  restoreDelayMs: number;
  focusDelayMs: number;
  /** The message when the text was copied instead; COPIED_MESSAGE unless given. */
  copiedMessage?: string;
}

/** Not a real app to paste into: the desktop, taskbar or File Explorer, or an app the helper couldn't name. */
function notAnApp(target: PasteTarget | null, ownPid: number): boolean {
  if (!target || target.pid === ownPid) return true;
  const exe = target.exe.toLowerCase();
  return !exe || exe === 'unknown' || exe === 'explorer.exe' || exe === 'finder' || exe === 'loginwindow';
}

/**
 * Hides Updraft and pastes into whichever app comes to the front (normally the one used just before).
 * If there's no real app, or the paste fails, the text is copied instead and the pill says so.
 */
export async function pasteAgain(text: string, d: PasteAgainDeps): Promise<PasteAgainResult> {
  d.hideWindow();
  await d.wait(d.focusDelayMs);
  const target = await d.foreground().catch(() => null);
  if (notAnApp(target, d.ownPid)) {
    d.copy(text);
    d.notify(d.copiedMessage ?? COPIED_MESSAGE);
    return 'copied';
  }
  // Same as a live dictation: the text plus a trailing space. With elevated: null the helper decides.
  const result = await d.paste(`${text} `, d.restoreDelayMs);
  if (result.ok) return 'pasted';
  if (result.blocked === 'elevated') {
    // The helper already left the text on the clipboard (kept out of clipboard history): don't copy again.
    d.notify(ADMIN_MESSAGE);
    return 'blocked-admin';
  }
  d.copy(text);
  d.notify(d.copiedMessage ?? COPIED_MESSAGE);
  return 'copied';
}
