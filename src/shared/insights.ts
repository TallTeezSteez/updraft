// Insights: usage counted on this PC only. The running totals (UsageStats) hold numbers and app names, never
// what you said; "Words you use most" is worked out from the history you keep. Pure, so it's tested directly.
import type { HistoryEntry } from './history';
import { displayAppName } from './app-identity.js';

export interface UsageStats {
  version: 1;
  /** ISO time counting began (the first dictation after this feature arrived). */
  since: string | null;
  dictations: number;
  words: number;
  audioMs: number;
  /** Dictations Claude cleanup changed. */
  cleaned: number;
  /** Dictionary replacements made. */
  replaced: number;
  snippets: number;
  /** Filler words ("um", "you know") cleanup removed. */
  fillers: number;
  /** Words per local day, "YYYY-MM-DD". */
  days: Record<string, number>;
  /** Words per app (exe name). */
  apps: Record<string, number>;
}

export function emptyStats(): UsageStats {
  return { version: 1, since: null, dictations: 0, words: 0, audioMs: 0, cleaned: 0, replaced: 0, snippets: 0, fillers: 0, days: {}, apps: {} };
}

/** Repairs a stats file from disk (missing or wrong fields become zero). */
export function normalizeStats(raw: unknown): UsageStats {
  const s = emptyStats();
  if (!raw || typeof raw !== 'object') return s;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  const map = (v: unknown) => {
    const out: Record<string, number> = {};
    if (v && typeof v === 'object') for (const [k, n] of Object.entries(v)) if (num(n)) out[k] = num(n);
    return out;
  };
  s.since = typeof r.since === 'string' ? r.since : null;
  for (const k of ['dictations', 'words', 'audioMs', 'cleaned', 'replaced', 'snippets', 'fillers'] as const) s[k] = num(r[k]);
  s.days = map(r.days);
  s.apps = map(r.apps);
  return s;
}

export function dayKey(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Adds one finished dictation (one with text) to the totals. */
export function addToStats(stats: UsageStats, e: HistoryEntry): UsageStats {
  if (e.outcome === 'transcription-failed' || !e.words) return stats;
  const day = dayKey(Date.parse(e.at));
  const app = e.app ? e.app.replace(/\.exe$/i, '') : 'Unknown app';
  return {
    ...stats,
    since: stats.since ?? e.at,
    dictations: stats.dictations + 1,
    words: stats.words + e.words,
    audioMs: stats.audioMs + (e.audioMs || 0),
    cleaned: stats.cleaned + (e.cleaned ? 1 : 0),
    replaced: stats.replaced + (e.replaced ?? 0),
    snippets: stats.snippets + (e.snippets ?? 0),
    fillers: stats.fillers + (e.fillers ?? 0),
    days: { ...stats.days, [day]: (stats.days[day] ?? 0) + e.words },
    apps: { ...stats.apps, [app]: (stats.apps[app] ?? 0) + e.words },
  };
}

const FILLER = /(?<![\p{L}'])(?:u+m+|u+h+|e+r+m*|a+h+|h+m+|m+h+m+|you know|i mean)(?![\p{L}'])/giu;

/** Filler words in a piece of text. */
export function countFillers(text: string): number {
  return (text.match(FILLER) ?? []).length;
}

/** Fillers that were in the transcript and are gone after cleanup. */
export function fillersRemoved(raw: string, cleaned: string): number {
  return Math.max(0, countFillers(raw) - countFillers(cleaned));
}

// Common English words that say nothing about what you talk about.
const STOP = new Set(
  `a about above after again against all also am an and any are aren't as at be because been before being below between both but by can
  can't cannot could couldn't did didn't do does doesn't doing don't down during each few for from further get got had hadn't has hasn't have
  haven't having he he'd he'll he's her here here's hers herself him himself his how how's i i'd i'll i'm i've if in into is isn't it it's its
  itself just let's like me more most mustn't my myself no nor not now of off on once only or other ought our ours ourselves out over own
  really same shan't she she'd she'll she's should shouldn't so some such than that that's the their theirs them themselves then there
  there's these they they'd they'll they're they've this those through to too under until up very was wasn't we we'd we'll we're we've were
  weren't what what's when when's where where's which while who who's whom why why's will with won't would wouldn't yeah yes you you'd you'll
  you're you've your yours yourself yourselves okay ok um uh oh thing things going gonna want wanna know think make sure one two well see
  need also still back right go say said tell way much many even
`.split(/\s+/),
);

/** The words you use most in the dictations you keep, most used first. */
export function topWords(texts: readonly string[], n = 12): string[] {
  const counts = new Map<string, { word: string; count: number }>();
  for (const text of texts) {
    for (const raw of text.match(/[\p{L}][\p{L}'’-]*/gu) ?? []) {
      const word = raw.replace(/[’]/g, "'").replace(/'s$/i, '');
      const key = word.toLowerCase();
      if (key.length < 3 || STOP.has(key) || countFillers(key)) continue;
      const c = counts.get(key);
      if (c) c.count++;
      else counts.set(key, { word: key, count: 1 });
    }
  }
  return [...counts.values()]
    .filter((c) => c.count >= 2)
    .sort((a, b) => b.count - a.count || a.word.localeCompare(b.word))
    .slice(0, n)
    .map((c) => c.word);
}

/** Days in a row with dictation, ending today (or yesterday, so the streak isn't lost before you start today). */
export function streaks(days: Record<string, number>, todayMs: number): { current: number; best: number } {
  const active = new Set(Object.keys(days).filter((k) => days[k] > 0));
  const back = (ms: number, n: number) => {
    const d = new Date(ms);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() - n, 12).getTime();
  };
  const start = active.has(dayKey(todayMs)) ? 0 : 1;
  let current = 0;
  while (active.has(dayKey(back(todayMs, start + current)))) current++;
  let best = 0;
  for (const key of active) {
    const [y, m, d] = key.split('-').map(Number);
    const ms = new Date(y, m - 1, d, 12).getTime();
    if (active.has(dayKey(back(ms, 1)))) continue; // not the first day of a run
    let run = 1;
    while (active.has(dayKey(back(ms, -run)))) run++;
    best = Math.max(best, run);
  }
  return { current, best: Math.max(best, current) };
}

/** Streak calendar: `weeks` columns of Monday-to-Sunday days ending this week, each 0 (none) to 3 (busiest). */
export function heatmap(days: Record<string, number>, todayMs: number, weeks = 18): { day: string; level: number; future: boolean }[] {
  const today = new Date(todayMs);
  const sinceMonday = (today.getDay() + 6) % 7;
  const firstMonday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - sinceMonday - (weeks - 1) * 7, 12);
  const cells: { day: string; level: number; future: boolean }[] = [];
  const max = Math.max(0, ...Object.values(days));
  for (let i = 0; i < weeks * 7; i++) {
    const d = new Date(firstMonday.getFullYear(), firstMonday.getMonth(), firstMonday.getDate() + i, 12);
    const key = dayKey(d.getTime());
    const words = days[key] ?? 0;
    // Shades relative to your busiest day: up to a third, up to two thirds, more.
    const level = words <= 0 ? 0 : words <= max / 3 ? 1 : words <= (2 * max) / 3 ? 2 : 3;
    cells.push({ day: key, level, future: d.getTime() > todayMs + 86_400_000 / 2 });
  }
  return cells;
}

export interface InsightsView {
  /** History is off, or Windows secure storage isn't working: nothing is counted. */
  counting: boolean;
  since: string | null;
  wordsPerMinute: number;
  fixes: number;
  cleaned: number;
  replaced: number;
  snippets: number;
  totalWords: number;
  dictations: number;
  /** Top apps by words, with their share in percent (at most 5; the rest are "Other"). */
  apps: { app: string; pct: number }[];
  streak: { current: number; best: number };
  heat: { day: string; level: number; future: boolean }[];
  topWords: string[];
  fillers: number;
  cleanupOn: boolean;
}

export function computeInsights(stats: UsageStats, entries: readonly HistoryEntry[], opts: { now: number; counting: boolean; cleanupOn: boolean }): InsightsView {
  const minutes = stats.audioMs / 60_000;
  const total = Object.values(stats.apps).reduce((a, b) => a + b, 0);
  // Words dictated into this app's own window before the rename ("Wisper") count with Updraft's.
  const merged: Record<string, number> = {};
  for (const [app, words] of Object.entries(stats.apps)) {
    const name = displayAppName(app) ?? app;
    merged[name] = (merged[name] ?? 0) + words;
  }
  const sorted = Object.entries(merged).sort((a, b) => b[1] - a[1]);
  const top = sorted.slice(0, 5).map(([app, words]) => ({ app, pct: total ? Math.round((words / total) * 100) : 0 }));
  const rest = sorted.slice(5).reduce((a, [, w]) => a + w, 0);
  if (rest && total) top.push({ app: 'Other', pct: Math.round((rest / total) * 100) });
  return {
    counting: opts.counting,
    since: stats.since,
    wordsPerMinute: minutes >= 0.1 ? Math.round(stats.words / minutes) : 0,
    fixes: stats.cleaned + stats.replaced,
    cleaned: stats.cleaned,
    replaced: stats.replaced,
    snippets: stats.snippets,
    totalWords: stats.words,
    dictations: stats.dictations,
    apps: top,
    streak: streaks(stats.days, opts.now),
    heat: heatmap(stats.days, opts.now),
    topWords: topWords(entries.filter((e) => e.outcome !== 'transcription-failed').map((e) => e.text)),
    fillers: stats.fillers,
    cleanupOn: opts.cleanupOn,
  };
}

export const InsightsChannel = {
  Get: 'insights:get',
} as const;

/** Exposed to the main window by its preload script as `window.insightsApi`. */
export interface InsightsApi {
  get(): Promise<InsightsView>;
}
