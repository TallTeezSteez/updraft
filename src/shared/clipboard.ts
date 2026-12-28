// Clipboard history: what you copy or cut, kept on this PC only (never sent to Claude or anywhere else), apart from
// dictation history. Shared by the main process, the Clipboard page, the quick picker and the tests.

type ClipKind = 'text' | 'link' | 'image' | 'files';

/** One thing you copied. Images live in their own (encrypted) files; the list holds a small thumbnail. */
export interface ClipItem {
  id: string;
  kind: ClipKind;
  /** Text and links: the text. Files: the paths, one per line. Images: empty. */
  text: string;
  files?: string[];
  image?: { width: number; height: number; bytes: number };
  /** Size in bytes (text as UTF-8, or the image), for limits. */
  bytes: number;
  /** Same content -> same hash: copying it again moves it to the top instead of adding a duplicate. */
  hash: string;
  createdAt: string;
  /** Last copied (or used); the list is newest first by this. */
  copiedAt: string;
  /** The app it was copied from (exe name), when Windows says. */
  source: string | null;
  pinned: boolean;
  /** Pinned items' order (0 first). */
  pinOrder?: number;
  /** A short name you gave a pinned item. */
  name?: string;
  /** A global shortcut that pastes this pinned item. */
  shortcut?: string | null;
}

/** An item as the page and picker show it: no hash; images get a small thumbnail (data URL). */
export type ClipRow = Omit<ClipItem, 'hash'> & { thumb?: string };

export const CLIPBOARD_RETENTION_OPTIONS = [30, 90, 365, 'forever'] as const;
export type ClipboardRetention = (typeof CLIPBOARD_RETENTION_OPTIONS)[number];

/** Limits that keep Updraft fast: bigger things are skipped (and say so in the log, never their content). */
export const CLIP_LIMITS = {
  /** Text longer than this (about 200 KB) is skipped. */
  maxTextChars: 200_000,
  /** Images bigger than this as PNG, or with more pixels, are skipped. */
  maxImageBytes: 15_000_000,
  maxImagePixels: 40_000_000,
  maxFiles: 500,
  /** Unpinned items kept at most (oldest go first). Pinned items don't count and never expire. */
  maxItems: 2000,
};

/** Apps whose copies are never kept unless you remove them: password managers. */
export const DEFAULT_IGNORED_APPS = ['KeePass.exe', 'KeePassXC.exe', '1Password.exe', 'Bitwarden.exe', 'LastPass.exe', 'Dashlane.exe'];

const URL_RE = /^(https?:\/\/|www\.)[^\s]+$/i;

/** Text is a link when it is a single URL. */
export function classifyText(text: string): 'text' | 'link' {
  return URL_RE.test(text.trim()) ? 'link' : 'text';
}

/** Instant search: every word must appear in the text, name, file paths or app (any case). */
export function searchClips<T extends Pick<ClipItem, 'text' | 'name' | 'source' | 'kind'>>(items: readonly T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...items];
  return items.filter((i) => {
    const hay = `${i.text}\n${i.name ?? ''}\n${i.source ?? ''}\n${i.kind === 'image' ? 'image picture screenshot' : ''}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** Pinned first (in your order), then the rest newest first. */
export function orderClips<T extends Pick<ClipItem, 'pinned' | 'pinOrder' | 'copiedAt'>>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.pinned) return (a.pinOrder ?? 0) - (b.pinOrder ?? 0);
    return b.copiedAt.localeCompare(a.copiedAt);
  });
}

/** An unpinned item older than the retention (by when it was last copied) is deleted. Pinned items never expire. */
export function isExpired(item: Pick<ClipItem, 'pinned' | 'copiedAt'>, retention: ClipboardRetention, now: number): boolean {
  if (item.pinned || retention === 'forever') return false;
  return now - Date.parse(item.copiedAt) > retention * 86_400_000;
}

/** A short one-line preview. */
export function clipTitle(item: Pick<ClipItem, 'kind' | 'text' | 'files' | 'image' | 'name'>): string {
  if (item.name) return item.name;
  if (item.kind === 'image') return item.image ? `Image ${item.image.width} × ${item.image.height}` : 'Image';
  if (item.kind === 'files') {
    const n = item.files?.length ?? 0;
    const first = (item.files?.[0] ?? '').split(/[\\/]/).pop() ?? '';
    return n > 1 ? `${first} and ${n - 1} more` : first;
  }
  const t = item.text.replace(/\s+/g, ' ').trim();
  return t.length > 140 ? `${t.slice(0, 139)}…` : t;
}

/** A shortcut check result: blocked (it would clash with Updraft) or a warning (Windows uses it). */
export interface ShortcutCheck {
  ok: boolean;
  /** Why it can't be used (another Updraft shortcut). */
  conflict?: string;
  /** It works, but Windows or most apps use it. */
  warning?: string;
}

export interface PhoneTransferState {
  active: boolean;
  url: string | null;
  qrSvg: string | null;
  otherUrls: string[];
  /** The item offered to the phone (its title), or null. */
  offered: string | null;
  status: string | null;
  error: string | null;
}

export interface ClipboardView {
  enabled: boolean;
  paused: boolean;
  /** Pinned first (your order), then newest first. */
  items: ClipRow[];
  pickerHotkey: string;
  phone: PhoneTransferState;
}

export const ClipboardChannel = {
  View: 'clip:view',
  Changed: 'clip:changed',
  Paste: 'clip:paste',
  Copy: 'clip:copy',
  Pin: 'clip:pin',
  Rename: 'clip:rename',
  Reorder: 'clip:reorder',
  Remove: 'clip:remove',
  Clear: 'clip:clear',
  SetPaused: 'clip:setPaused',
  SetShortcut: 'clip:setShortcut',
  CheckShortcut: 'clip:checkShortcut',
  Image: 'clip:image',
  PhoneStart: 'clip:phoneStart',
  PhoneStop: 'clip:phoneStop',
  PhoneState: 'clip:phoneState',
  // The quick picker window.
  PickerShow: 'clip:pickerShow',
  PickerPick: 'clip:pickerPick',
  PickerClose: 'clip:pickerClose',
} as const;

/** Exposed to the main window as `window.clipboardApi`. */
export interface ClipboardApi {
  view(): Promise<ClipboardView>;
  /** Pastes into the app you were in before Updraft (the window hides first). `plain`: text only. */
  paste(id: string, plain?: boolean): Promise<void>;
  copy(id: string): Promise<void>;
  pin(id: string, pinned: boolean): Promise<ClipboardView>;
  rename(id: string, name: string): Promise<ClipboardView>;
  /** Pinned items in their new order. */
  reorder(ids: string[]): Promise<ClipboardView>;
  remove(id: string): Promise<ClipboardView>;
  /** Clear history: everything except pinned items (only called after you confirm). */
  clear(): Promise<ClipboardView>;
  setPaused(paused: boolean): Promise<ClipboardView>;
  /** Sets (or clears, with null) a pinned item's shortcut; throws with the conflict. */
  setShortcut(id: string, shortcut: string | null): Promise<ClipboardView>;
  checkShortcut(id: string, shortcut: string): Promise<ShortcutCheck>;
  /** A full-size image as a data URL. */
  image(id: string): Promise<string | null>;
  /** Phone transfer: a local page with a QR code; `offer` sends that item to the phone. */
  phoneStart(offer?: string | null): Promise<PhoneTransferState>;
  phoneStop(): Promise<void>;
  onChanged(callback: () => void): void;
  onPhoneState(callback: (state: PhoneTransferState) => void): void;
}

/** The quick picker's own small window, as `window.pickerApi`. */
export interface PickerApi {
  /** The picker opens: the items, and the theme to show them in. */
  onShow(callback: (items: ClipRow[], theme: string) => void): void;
  /** `how`: 'paste' (Enter), 'plain' (Shift+Enter). */
  pick(id: string, how: 'paste' | 'plain'): void;
  pin(id: string, pinned: boolean): Promise<ClipRow[]>;
  close(): void;
}
