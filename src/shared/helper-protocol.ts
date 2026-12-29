// Messages exchanged with helper.exe as newline-delimited JSON over stdio.
// Keep in sync with helper/src/main.rs.

export type KeyEventKind = 'down' | 'up';

export interface KeyMessage {
  type: 'key';
  event: KeyEventKind;
  /** Windows virtual-key code (e.g. 162 = left Ctrl). */
  vk: number;
  scan: number;
  /** True when the event was synthesized (SendInput), including our own pastes. */
  injected: boolean;
  /** Milliseconds since system start, from the hook. */
  time: number;
  /** The helper kept this key from the app in front (it's in the swallowKeys list). Absent means false. */
  swallowed?: boolean;
  /**
   * Hold Space to mute: a kept Space was down for less than a tap when this key went down, so the helper typed the
   * space just before this key (and this key after it). The Space press is over as a tap.
   */
  spaceFirst?: boolean;
}

export interface ReadyMessage {
  type: 'ready';
  version: string;
  /** The helper runs as administrator (it can then paste into admin windows too). */
  elevated: boolean;
}

export interface PongMessage {
  type: 'pong';
  id: string;
}

export interface LogMessage {
  type: 'log';
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface PasteTarget {
  exe: string;
  pid: number;
  elevated: boolean | null;
  /** Its window (a number), to bring it back to the front; absent from older helpers. */
  hwnd?: number;
}

/** Something was copied or cut (formats only; the app reads the content itself when it keeps it). */
export interface ClipboardMessage {
  type: 'clipboard';
  sequence: number;
  /** Written by the helper itself: a dictation paste, or the clipboard put back after one. */
  own: boolean;
  /** The copying app asked clipboard managers not to keep it (password managers), or marked it private. */
  private: boolean;
  text: boolean;
  image: boolean;
  /** Paths of copied files (Explorer's Copy). */
  files: string[];
  /** The app that copied, when known. */
  source: PasteTarget | null;
}

export interface FocusedMessage {
  type: 'focused';
  id: string;
  ok: boolean;
}

export interface FilesSetMessage {
  type: 'filesSet';
  id: string;
  ok: boolean;
  error?: string | null;
}

export interface PasteResultMessage {
  type: 'pasteResult';
  id: string;
  ok: boolean;
  error?: string;
  /**
   * "elevated": the foreground app runs as admin, so input would be dropped; text is left on the clipboard.
   * "permission": Mac only. Accessibility is off, so the keypress would be dropped; text is left on the clipboard.
   */
  blocked?: 'elevated' | 'permission';
  target: PasteTarget | null;
  /** The previous clipboard contents were put back. */
  restored?: boolean;
  /** Modifier keys still held after the wait, which the helper released synthetically. */
  forcedRelease?: string[];
}

export interface ForegroundMessage {
  type: 'foreground';
  id: string;
  target: PasteTarget | null;
}

/** Pause music and videos: how many players were paused for a dictation (counts only; for the log). */
export interface MediaPausedMessage {
  type: 'mediaPaused';
  id: string;
  count: number;
}

export interface MediaResumedMessage {
  type: 'mediaResumed';
  ids: string[];
  count: number;
}

/** Mac only: an AirPods head gesture (HeadGestures.swift), sent only while headMotion is on. */
export interface HeadGestureMessage {
  type: 'headGesture';
  gesture: 'jaw' | 'nod' | 'shake';
}

/** Mac only: AirPods motion state (listening, connected, disconnected, unavailable, denied, off). */
export interface HeadStatusMessage {
  type: 'headStatus';
  status: string;
}

export type HelperToMain =
  | HeadGestureMessage
  | HeadStatusMessage
  | KeyMessage
  | ReadyMessage
  | PongMessage
  | LogMessage
  | PasteResultMessage
  | ForegroundMessage
  | ClipboardMessage
  | FocusedMessage
  | FilesSetMessage
  | MediaPausedMessage
  | MediaResumedMessage;

export type MainToHelper =
  | { type: 'ping'; id: string }
  | { type: 'paste'; id: string; text: string; restoreDelayMs: number }
  | { type: 'getForeground'; id: string }
  /** Clipboard picker: bring a window back to the front. */
  | { type: 'focus'; id: string; hwnd: number }
  /** Clipboard page: Ctrl+V only (the app already set the clipboard). */
  | { type: 'sendPaste'; id: string }
  /**
   * Say "send it" (sendItEnter): press Enter in the app in front, after the hotkey's modifiers are let go. With
   * `hwnd`, only if that window is still in front (on a Mac, the app's process id); otherwise nothing is pressed.
   * Answered with a pasteResult (ok false with `error` when it wasn't pressed).
   */
  | { type: 'sendEnter'; id: string; hwnd?: number }
  /** Clipboard page: put files on the clipboard. */
  | { type: 'setFiles'; id: string; paths: string[] }
  /** Pause music and videos (setting pauseMediaWhileDictating): pause what's playing, remembered under id. */
  | { type: 'mediaPause'; id: string }
  /** Key up: no more pausing for id, even if the helper is still looking. */
  | { type: 'mediaStop'; id: string }
  /** Play again only what was paused for these ids (if it's still paused). */
  | { type: 'mediaResume'; ids: string[] }
  /** Tap an unassigned key so releasing a held Win key doesn't open the Start menu. */
  | { type: 'maskWinKey' }
  /** Mac only: start checking for clipboard changes. Windows' helper is told by the system, so it always reports them. */
  | { type: 'watchClipboard' }
  /** Mac only: press Command+C in the app in front (Transforms). */
  | { type: 'sendCopy'; id: string }
  /** Mac only: bring forward the app you were in before Updraft. */
  | { type: 'activatePrevious'; id: string }
  /**
   * Keep these keys from reaching other apps (not while Ctrl, Alt or Win/Command is held; for Space, Shift too). Their
   * key messages say `swallowed`. Mac: the remapped microphone key. Both: Space during a hands-free dictation with
   * Hold Space to mute on.
   */
  | { type: 'swallowKeys'; vks: number[] }
  /** Hold Space to mute: type one space in the app in front (a tap of a kept Space). */
  | { type: 'tapSpace' }
  /** Mac only: AirPods head gestures on or off (Settings › Speaking › AirPods gestures). */
  | { type: 'headMotion'; on: boolean }
  | { type: 'shutdown' };
