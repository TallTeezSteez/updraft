// Dictionary replacements and snippets: applied to every dictation on this PC, after any Claude cleanup.
// Pure functions, shared by the main process (dictation), the window (import preview) and the tests.

/** "When I say `from`, write `to`" (e.g. a word speech recognition keeps getting wrong). */
export interface Replacement {
  from: string;
  to: string;
}

/** "When I say `trigger`, put in `text`" (a whole line or message you repeat). */
export interface Snippet {
  trigger: string;
  text: string;
}

const MAX_WORD = 80;
const MAX_TEXT = 4000;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The phrase as a regex: any whitespace between words, and no letter or digit right before or after it. */
function phrase(words: string): string {
  return `(?<![\\p{L}\\p{N}])${words.trim().split(/\s+/).map(escape).join('[\\s,]+')}(?![\\p{L}\\p{N}])`;
}

function cleanWord(s: unknown, max = MAX_WORD): string {
  return typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

/** Drops empty, duplicate (ignoring case) and over-long entries; keeps the first of each. */
export function normalizeWords(words: unknown): string[] {
  if (!Array.isArray(words)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of words) {
    const word = cleanWord(w);
    if (!word || seen.has(word.toLowerCase())) continue;
    seen.add(word.toLowerCase());
    out.push(word);
  }
  return out;
}

export function normalizeReplacements(list: unknown): Replacement[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: Replacement[] = [];
  for (const r of list as Partial<Replacement>[]) {
    const from = cleanWord(r?.from);
    const to = cleanWord(r?.to, MAX_TEXT);
    if (!from || !to || seen.has(from.toLowerCase())) continue;
    seen.add(from.toLowerCase());
    out.push({ from, to });
  }
  return out;
}

export function normalizeSnippets(list: unknown): Snippet[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: Snippet[] = [];
  for (const s of list as Partial<Snippet>[]) {
    const trigger = cleanWord(s?.trigger);
    const text = typeof s?.text === 'string' ? s.text.trim().slice(0, MAX_TEXT) : '';
    if (!trigger || !text || seen.has(trigger.toLowerCase())) continue;
    seen.add(trigger.toLowerCase());
    out.push({ trigger, text });
  }
  return out;
}

/** Longest first, so "Smith job" wins over "Smith". */
const byLength = <T>(key: (t: T) => string) => (a: T, b: T) => key(b).length - key(a).length;

/**
 * Replaces each `from` (whole words, any case) with `to`. A lowercase `to` is capitalized when the word it
 * replaces started a sentence with a capital. Returns how many replacements were made.
 */
export function applyReplacements(text: string, replacements: readonly Replacement[]): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const r of [...replacements].sort(byLength((x: Replacement) => x.from))) {
    out = out.replace(new RegExp(phrase(r.from), 'giu'), (match) => {
      count++;
      const capitalize = /^\p{Lu}/u.test(match) && /^\p{Ll}/u.test(r.to);
      return capitalize ? r.to.charAt(0).toUpperCase() + r.to.slice(1) : r.to;
    });
  }
  return { text: out, count };
}

/**
 * Puts each snippet's text in place of its trigger phrase (whole words, any case). Punctuation right after the
 * trigger is dropped when the snippet already ends a sentence, so "Start time." doesn't become "...day..".
 */
export function expandSnippets(text: string, snippets: readonly Snippet[]): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const s of [...snippets].sort(byLength((x: Snippet) => x.trigger))) {
    const endsSentence = /[.!?]["')\]]?$/.test(s.text);
    out = out.replace(new RegExp(`${phrase(s.trigger)}([.!?,;:]*)`, 'giu'), (_m, punct: string) => {
      count++;
      return endsSentence ? s.text : s.text + punct;
    });
  }
  return { text: out, count };
}

/** What dictation does after speech-to-text and cleanup: replacements, then snippets. */
export function applyDictionary(
  text: string,
  dict: { replacements: readonly Replacement[]; snippets: readonly Snippet[] },
): { text: string; replaced: number; snippets: number } {
  const r = applyReplacements(text, dict.replacements);
  const s = expandSnippets(r.text, dict.snippets);
  return { text: s.text, replaced: r.count, snippets: s.count };
}

/** Splits an import line on a tab, "->", "→", "=>", or the first comma. */
function splitPair(line: string): [string, string] | null {
  const m =
    /^"((?:[^"]|"")*)"\s*(?:,|\t|->|→|=>)\s*(.*)$/.exec(line) ??
    /^(.*?)\s*(?:\t|->|→|=>)\s*(.*)$/.exec(line) ??
    /^([^,]*?)\s*,\s*(.*)$/.exec(line);
  if (!m) return null;
  const unquote = (s: string) => s.trim().replace(/^"(.*)"$/s, '$1').replace(/""/g, '"');
  return [unquote(m[1]), unquote(m[2])];
}

/**
 * A text or CSV file of dictionary entries: one per line. A line with two parts ("tstat, thermostat",
 * "tstat -> thermostat", or tab-separated) is a replacement; a line with one is a word. A first line naming
 * the columns is skipped.
 */
export function parseDictionaryImport(text: string): { words: string[]; replacements: Replacement[] } {
  const words: string[] = [];
  const replacements: Replacement[] = [];
  for (const raw of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const pair = splitPair(line);
    if (pair && pair[0] && pair[1]) {
      if (/^(from|word|what you say)$/i.test(pair[0]) && /^(to|replacement|turns into)$/i.test(pair[1])) continue;
      replacements.push({ from: pair[0], to: pair[1] });
    } else {
      const word = pair ? pair[0] || pair[1] : line;
      if (!/^(word|words)$/i.test(word)) words.push(word);
    }
  }
  return { words: normalizeWords(words), replacements: normalizeReplacements(replacements) };
}

/** A text or CSV file of snippets: "trigger, text" (or tab or "->") on each line. */
export function parseSnippetImport(text: string): Snippet[] {
  const out: Snippet[] = [];
  for (const raw of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const pair = splitPair(line);
    if (!pair || !pair[0] || !pair[1]) continue;
    if (/^trigger$/i.test(pair[0]) && /^(text|turns into)$/i.test(pair[1])) continue;
    out.push({ trigger: pair[0], text: pair[1] });
  }
  return normalizeSnippets(out);
}

/** Adds new entries after existing ones; existing entries win on duplicates (ignoring case). */
export function mergeByKey<T>(existing: readonly T[], added: readonly T[], key: (t: T) => string): { list: T[]; added: number } {
  const seen = new Set(existing.map((e) => key(e).toLowerCase()));
  const list = [...existing];
  for (const a of added) {
    if (seen.has(key(a).toLowerCase())) continue;
    seen.add(key(a).toLowerCase());
    list.push(a);
  }
  return { list, added: list.length - existing.length };
}
