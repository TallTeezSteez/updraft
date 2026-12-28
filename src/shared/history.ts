// Dictation history: kept on this PC only, encrypted, shown on Home. Shared by main and the window.

export type HistoryOutcome = 'pasted' | 'not-pasted' | 'paste-off' | 'transcription-failed';

export interface HistoryEntry {
  /** randomUUID() */
  id: string;
  /** ISO time the dictation finished. */
  at: string;
  /** Exe name of the app it went into, for reference only. */
  app: string | null;
  /** '' for transcription-failed. */
  text: string;
  words: number;
  audioMs: number;
  outcome: HistoryOutcome;
  /** Claude cleanup changed this dictation (Insights' "cleaned up" count). Absent on older entries. */
  cleaned?: boolean;
  /** Dictionary replacements made in it. */
  replaced?: number;
  /** Snippets expanded in it. */
  snippets?: number;
  /** Filler words cleanup removed from it (a count only). */
  fillers?: number;
}

export interface HistoryRow extends HistoryEntry {
  /** The failed audio is still held in memory, so Retry can run. */
  canRetry: boolean;
  /** Its audio is still held in memory (2 hours), so Save This Mistake can keep it as a Voice Test sample. */
  canSaveMistake?: boolean;
}

export interface HistoryView {
  enabled: boolean;
  /** False when Windows secure storage isn't working: history is then not saved at all. */
  available: boolean;
  /** Newest first. */
  entries: HistoryRow[];
  /** Day files that couldn't be read (kept on disk, never overwritten). */
  unreadableDays: string[];
  wordsToday: number;
  wordsThisWeek: number;
}

export type PasteAgainResult = 'pasted' | 'copied' | 'blocked-admin';
export type RetryResult = { ok: true } | { ok: false; error: string };

export const HistoryChannel = {
  List: 'history:list',
  Copy: 'history:copy',
  PasteAgain: 'history:pasteAgain',
  Retry: 'history:retry',
  Remove: 'history:remove',
  ClearAll: 'history:clearAll',
  Changed: 'history:changed',
} as const;

/** Exposed to the main window by its preload script as `window.historyApi`. */
export interface HistoryApi {
  list(): Promise<HistoryView>;
  copy(id: string): Promise<void>;
  pasteAgain(id: string): Promise<PasteAgainResult>;
  retry(id: string): Promise<RetryResult>;
  remove(id: string): Promise<HistoryView>;
  clearAll(): Promise<HistoryView>;
  onChanged(callback: () => void): void;
}

/** Start of the local day containing `ms`. */
export function startOfDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Monday 00:00 local time of the week containing `ms`. */
export function startOfWeek(ms: number): number {
  const d = new Date(startOfDay(ms));
  const sinceMonday = (d.getDay() + 6) % 7;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - sinceMonday).getTime();
}
