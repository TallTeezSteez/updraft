// Test copies only (UPDRAFT_EXPOSE_TEST_HOOKS=1 with UPDRAFT_USER_DATA_DIR): fills history with made-up dictations,
// through the real store, so the Dictation Guard can hammer the history tools on a full history. Never real text.
import { randomUUID } from 'node:crypto';
import type { HistoryEntry } from '../../shared/history';

const WORDS = ['the', 'plan', 'for', 'next', 'week', 'meeting', 'budget', 'notes', 'send', 'email', 'today', 'action', 'review', 'draft', 'call', 'team', 'update', 'thanks'];

/** `days` days (today and back) of `perDay` synthetic entries each. Returns how many were saved. */
export function seedHistory(store: { add(entry: HistoryEntry): boolean }, opts: { days: number; perDay: number; now?: number }): number {
  const days = Math.max(0, Math.min(365, Math.floor(opts.days)));
  const perDay = Math.max(0, Math.min(1000, Math.floor(opts.perDay)));
  const now = new Date(opts.now ?? Date.now());
  let saved = 0;
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) {
      // Spread over 08:00 to 20:00 that day, never later than now.
      const at = new Date(now.getFullYear(), now.getMonth(), now.getDate() - d, 8, 0, 0).getTime() + Math.floor((i * 12 * 3_600_000) / Math.max(1, perDay));
      const words = 12 + ((d * 7 + i * 13) % 40);
      const text = Array.from({ length: words }, (_, k) => WORDS[(d + i * 3 + k * 5) % WORDS.length]).join(' ');
      const ok = store.add({ id: randomUUID(), at: new Date(Math.min(at, now.getTime())).toISOString(), app: 'notepad.exe', text, words, audioMs: words * 400, outcome: 'pasted' });
      if (ok) saved++;
    }
  }
  return saved;
}
