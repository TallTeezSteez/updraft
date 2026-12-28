import type { HistoryEntry, HistoryView, PasteAgainResult, RetryResult } from '../../shared/history';
import { startOfDay, startOfWeek } from '../../shared/history';
import type { Settings } from '../../shared/settings';
import { config } from '../config';
import type { HistoryStore } from './history-store';

/** The parts of DictationController that history uses (failed audio is held there, in memory). */
export interface HistoryDictation {
  hasAudio(id: string): boolean;
  retry(id: string): Promise<RetryResult & { text?: string; words?: number }>;
  dropAudio(id: string): void;
  clearFailedAudio(): void;
  dropExpiredAudio(): void;
  /** A finished dictation's audio is still held in memory, so Save This Mistake can keep it. */
  hasRecent?(id: string): boolean;
}

/** The parts of SettingsStore that history uses. */
interface HistorySettings {
  get(): Settings;
  on(event: 'change', listener: (current: Settings, previous: Settings) => void): unknown;
}

export interface HistoryServiceDeps {
  historyStore: HistoryStore;
  settingsStore: HistorySettings;
  dictation: HistoryDictation;
  pasteAgain(text: string): Promise<PasteAgainResult>;
  copy(text: string): void;
  /** Tells an open Home to refresh. */
  notifyChanged(): void;
  /** Insights' running totals: every saved dictation is counted, and Delete all clears them too. */
  insights?: { add(entry: HistoryEntry): void; clear(): void };
  now?: () => number;
}

/** History's rules, free of Electron so they can be tested. HistoryIpc only binds these to IPC channels. */
export class HistoryService {
  private timer: NodeJS.Timeout | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: HistoryServiceDeps) {
    this.now = deps.now ?? Date.now;
    deps.settingsStore.on('change', (s, prev) => {
      if (s.historyRetentionDays !== prev.historyRetentionDays) this.sweep();
      if (prev.historyEnabled && !s.historyEnabled) {
        deps.dictation.clearFailedAudio();
        deps.notifyChanged();
      } else if (!prev.historyEnabled && s.historyEnabled) deps.notifyChanged();
    });
  }

  /** Runs auto-delete now and then once a day. */
  start(): void {
    this.sweep();
    this.timer = setInterval(() => this.sweep(), config.historySweepMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Saves one finished dictation. A history problem is logged and never affects the dictation. */
  record(entry: HistoryEntry): void {
    if (!this.deps.settingsStore.get().historyEnabled) return;
    try {
      if (this.deps.historyStore.add(entry)) {
        this.count(entry);
        this.deps.notifyChanged();
      }
    } catch (err) {
      console.error(`[history] could not save a dictation: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  view(): HistoryView {
    const enabled = this.deps.settingsStore.get().historyEnabled;
    const list = this.deps.historyStore.list();
    const now = this.now();
    return {
      enabled,
      available: list.available,
      entries: list.entries.map((e) => ({
        ...e,
        canRetry: e.outcome === 'transcription-failed' && this.deps.dictation.hasAudio(e.id),
        canSaveMistake: e.outcome !== 'transcription-failed' && Boolean(this.deps.dictation.hasRecent?.(e.id)),
      })),
      unreadableDays: list.unreadableDays,
      wordsToday: this.deps.historyStore.wordsSince(startOfDay(now)),
      wordsThisWeek: this.deps.historyStore.wordsSince(startOfWeek(now)),
    };
  }

  /** A dictation's text, or null when it's no longer in history. */
  textOf(id: string): string | null {
    return this.deps.historyStore.get(id)?.text ?? null;
  }

  copy(id: string): void {
    const entry = this.require(id);
    this.deps.copy(entry.text);
  }

  async pasteAgain(id: string): Promise<PasteAgainResult> {
    const entry = this.require(id);
    const result = await this.deps.pasteAgain(entry.text);
    if (result === 'pasted' && entry.outcome !== 'pasted') {
      this.deps.historyStore.update(id, { outcome: 'pasted' });
      this.deps.notifyChanged();
    }
    return result;
  }

  async retry(id: string): Promise<RetryResult> {
    this.require(id);
    const result = await this.deps.dictation.retry(id);
    if (result.ok) {
      const updated = this.deps.historyStore.update(id, { text: result.text ?? '', words: result.words ?? 0, outcome: 'not-pasted' });
      if (updated) this.count(updated);
    }
    this.deps.notifyChanged();
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  }

  remove(id: string): HistoryView {
    this.deps.historyStore.remove(id);
    this.deps.dictation.dropAudio(id);
    this.deps.notifyChanged();
    return this.view();
  }

  /** Deletes all history. Only called after the user chose Delete. */
  clearAll(): HistoryView {
    this.deps.historyStore.clearAll();
    this.deps.insights?.clear();
    this.deps.dictation.clearFailedAudio();
    this.deps.notifyChanged();
    return this.view();
  }

  sweep(): void {
    this.deps.dictation.dropExpiredAudio();
    const deleted = this.deps.historyStore.sweep(this.deps.settingsStore.get().historyRetentionDays);
    if (deleted) {
      console.log(`[history] auto-delete removed ${deleted} old day file${deleted === 1 ? '' : 's'}`);
      this.deps.notifyChanged();
    }
  }

  /** Insights problems are logged and never affect history or dictation. */
  private count(entry: HistoryEntry): void {
    try {
      this.deps.insights?.add(entry);
    } catch (err) {
      console.error(`[insights] could not count a dictation: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private require(id: string): HistoryEntry {
    const entry = this.deps.historyStore.get(id);
    if (!entry) throw new Error('That dictation is no longer in history');
    return entry;
  }
}
