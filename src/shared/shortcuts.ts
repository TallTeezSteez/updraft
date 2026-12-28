// The Shortcuts page (Settings › Shortcuts, behind the shortcutsPage setting): every key combo in Updraft in one
// list. Main builds the rows (src/main/shortcuts-list.ts); the window shows them and filters them as you type.
// Shared by both, so the search rules are tested without a window.
import type { AppPage } from './app.js';

/** Headings, in the order the page shows them. A group not listed here goes after these, in the order it arrives. */
export const SHORTCUT_GROUPS = ['Dictating', 'Meetings and recording', 'Clipboard', 'Transforms', 'In the app', 'Clipboard picker'] as const;

/** Where a shortcut is changed or its feature turned on: a Settings row (by an element id inside it) or a page. */
export type ShortcutPlace = { elementId: string } | { page: AppPage; name: string };

export interface ShortcutRow {
  id: string;
  group: string;
  /** What it does, e.g. "Start / stop a meeting". */
  label: string;
  description: string;
  /** The keys as saved (e.g. "Ctrl+Alt+M"), one entry per alternative. Empty: show keysNote instead. */
  keys: string[];
  /** Shown when there are no keys: "None", "Set per item". */
  keysNote: string;
  /** How the keys are joined on the page: "or" (alternatives, the default) or "to" (a range, Ctrl+1 to Ctrl+9). */
  keysJoin?: 'or' | 'to';
  /** More keys the search finds but the page doesn't show (the middle of a range: Ctrl+2 … Ctrl+8). */
  searchKeys?: string[];
  /** The keys a new install gets (for a later "Reset"). */
  defaultKeys: string[];
  /** It can be changed somewhere in Updraft (false: built in, shown with a lock). */
  rebindable: boolean;
  /** Its feature is on. Off rows are shown greyed with a "Turn on in …" link. */
  enabled: boolean;
  /** Where its keys are changed; null for built-in keys. */
  owner: ShortcutPlace | null;
  /** Where its feature is turned on, for off rows. */
  turnOn: ShortcutPlace | null;
  /** The labels of other shortcuts with the same keys. */
  clashes: string[];
  /** The system or nearly every app uses these keys too (shown in amber), or "". */
  warning: string;
}

/** Text in lower case with the Mac's key words folded into the Windows ones, so "control option" finds "ctrl alt". */
function foldKeyWords(text: string): string {
  return text
    .toLowerCase()
    .replace(/control/g, 'ctrl')
    .replace(/option/g, 'alt')
    .replace(/command/g, 'cmd')
    .replace(/\+/g, ' ');
}

/**
 * The row matches when every word typed is found in its name, description or keys (as shown on this computer,
 * `keyText`). Words can be partial and in any order: "ctrl alt" finds Ctrl+Alt+M. A single letter or digit must be
 * a whole word or key, so "ctrl alt m" finds Ctrl+Alt+M and not every Ctrl+Alt row with an "m" in its name. Headings
 * aren't searched, so "meeting" doesn't bring up every row under "Meetings and recording".
 */
export function shortcutMatches(row: ShortcutRow, query: string, keyText: (spec: string) => string): boolean {
  const words = foldKeyWords(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = foldKeyWords([row.label, row.description, ...[...row.keys, ...(row.searchKeys ?? [])].map(keyText), row.keysNote].join(' '));
  const tokens = new Set(hay.split(/\s+/).map((t) => (t.length > 1 ? t.replace(/[.:;!?]+$/, '') : t)));
  return words.every((w) => (w.length === 1 ? tokens.has(w) : hay.includes(w)));
}

/** Rows sorted by heading (SHORTCUT_GROUPS order), keeping their order inside a heading. */
export function groupShortcuts(rows: readonly ShortcutRow[]): { group: string; rows: ShortcutRow[] }[] {
  const order: string[] = [...SHORTCUT_GROUPS];
  for (const r of rows) if (!order.includes(r.group)) order.push(r.group);
  return order.map((group) => ({ group, rows: rows.filter((r) => r.group === group) })).filter((g) => g.rows.length > 0);
}
