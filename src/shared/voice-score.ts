// Scoring for the improvement check, and finding repeated corrections. Pure functions, shared and tested.
import type { CheckResult, PhraseCategory, SampleResult, Score, Suggestion } from './voice-test.js';

// ---- Normalizing text for comparison ----

const ONES: Record<string, number> = {
  zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };

const isNumberWord = (t: string | undefined) => t !== undefined && (t in ONES || t in TENS || /^\d+$/.test(t));

/**
 * Spoken numbers become digits: "five hundred" -> "500", "twenty four" -> "24", "four thousand eight hundred fifty"
 * -> "4850". Digits said one by one stay separate ("five five five" -> 5 5 5) and are joined after. "oh" is zero
 * only next to another number.
 */
function numberWordsToDigits(input: string[]): string[] {
  const tokens = input.map((t, i) => (t === 'oh' && (isNumberWord(input[i - 1]) || isNumberWord(input[i + 1])) ? 'zero' : t));
  const out: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    let total = 0;
    let current = 0;
    let used = 0;
    let last: 'ones' | 'teen' | 'tens' | 'scale' | null = null;
    let j = i;
    for (; j < tokens.length; j++) {
      const t = tokens[j];
      if (t in ONES) {
        const teen = ONES[t] >= 10;
        // "five five" and "twenty fifteen" are separate numbers; "twenty four" and "hundred five" go together.
        if (last === 'ones' || last === 'teen' || (teen && last === 'tens')) break;
        current += ONES[t];
        last = teen ? 'teen' : 'ones';
      } else if (t in TENS) {
        if (last === 'ones' || last === 'teen' || last === 'tens') break;
        current += TENS[t];
        last = 'tens';
      } else if (t === 'hundred' && used > 0 && last !== 'scale') {
        current *= 100;
        last = 'scale';
      } else if (t === 'thousand' && used > 0 && last !== 'scale') {
        total += current * 1000;
        current = 0;
        last = 'scale';
      } else if (t === 'and' && last === 'scale' && j + 1 < tokens.length && (tokens[j + 1] in ONES || tokens[j + 1] in TENS)) {
        continue;
      } else break;
      used++;
    }
    if (used > 0) {
      out.push(String(total + current));
      i = j;
    } else {
      out.push(tokens[i]);
      i++;
    }
  }
  // Groups of digits next to each other are one number ("555 0142", "555-0142", "6 30" for 6:30).
  const joined: string[] = [];
  for (const t of out) {
    if (/^\d+$/.test(t) && joined.length && /^\d+$/.test(joined[joined.length - 1])) joined[joined.length - 1] += t;
    else joined.push(t);
  }
  return joined;
}

/** Lowercase words with punctuation removed (hyphens inside codes dropped: "R-410A" -> "r410a"; "4,850" -> "4850"). */
export function words(text: string): string[] {
  const t = text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/\b([ap])\.?\s?m\b\.?/g, '$1m')
    .replace(/(\d),(\d{3})/g, '$1$2')
    .replace(/([a-z0-9])-(?=[a-z0-9])/g, '$1')
    .replace(/\$(\d)/g, '$1')
    .replace(/(\d)\.(\d)/g, '$1\u0000$2')
    .replace(/[^a-z0-9'\u0000\s]/g, ' ')
    .replace(/\u0000/g, '.')
    .replace(/(^|\s)'+|'+(\s|$)/g, ' ');
  return numberWordsToDigits(t.split(/\s+/).filter(Boolean));
}

/** A model number or code: letters and digits mixed, at least 4 characters ("ftxs18lvju", "r410a"). */
const isCode = (w: string) => w.length >= 4 && /[a-z]/.test(w) && /\d/.test(w);

/**
 * Joins what was heard back into the codes that were expected: "f t x s 18 l v j u" or "ftxs 18 lvju" become
 * "ftxs18lvju" when that's a code in the expected text (Whisper writes spelled-out model numbers many ways).
 */
function joinCodes(heard: string[], expected: string[]): string[] {
  const codes = new Set(expected.filter(isCode));
  if (!codes.size) return heard;
  const out: string[] = [];
  for (let i = 0; i < heard.length; i++) {
    let matched = 0;
    let joined = '';
    for (let j = i; j < Math.min(heard.length, i + 12); j++) {
      joined += heard[j];
      if (codes.has(joined)) matched = j - i + 1;
    }
    if (matched > 1) {
      out.push(heard.slice(i, i + matched).join(''));
      i += matched - 1;
    } else out.push(heard[i]);
  }
  return out;
}

/** The fewest substitutions, deletions and insertions turning `ref` into `hyp`. */
function editDistance(ref: readonly string[], hyp: readonly string[]): number {
  let prev = Array.from({ length: hyp.length + 1 }, (_, j) => j);
  for (let i = 1; i <= ref.length; i++) {
    const row = [i];
    for (let j = 1; j <= hyp.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[hyp.length];
}

const PUNCT = [',', '.', '?', '!', ';', ':'] as const;
function punctuationCounts(text: string): Record<string, number> {
  const c: Record<string, number> = {};
  // A '.' between digits is a decimal point and a ',' between digits a thousands separator: not punctuation.
  const t = text.replace(/(\d)[.,](\d)/g, '$1$2');
  for (const ch of t) if ((PUNCT as readonly string[]).includes(ch)) c[ch] = (c[ch] ?? 0) + 1;
  return c;
}

/** Contains `needle` (a run of words) somewhere in `hay`. */
function containsRun(hay: readonly string[], needle: readonly string[]): boolean {
  if (!needle.length) return true;
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let k = 0; k < needle.length; k++) if (hay[i + k] !== needle[k]) continue outer;
    return true;
  }
  return false;
}

export interface SampleScoreInput {
  id: string;
  expected: string;
  heard: string;
  mic: string;
  place: string;
  category: PhraseCategory;
  delayMs: number;
  error?: string;
}

/**
 * Scores one sample. `names`: names and Dictionary words; each one in the expected text must be heard exactly
 * (spelling, not case). Numbers: every number in the expected text must be heard.
 */
export function scoreSample(s: SampleScoreInput, names: readonly string[]): SampleResult & { punctuation: number; punctuationErrors: number; names: number; numbers: number } {
  const ref = words(s.expected);
  const hyp = joinCodes(words(s.heard), ref);
  const wordErrors = s.error ? ref.length : editDistance(ref, hyp);
  const missedNames: string[] = [];
  let nameCount = 0;
  for (const name of names) {
    const n = words(name);
    if (!n.length || !containsRun(ref, n)) continue;
    nameCount++;
    if (!containsRun(hyp, n)) missedNames.push(name);
  }
  const expectedNumbers = ref.filter((w) => /\d/.test(w));
  const pool = [...hyp];
  const missedNumbers: string[] = [];
  for (const n of expectedNumbers) {
    const at = pool.indexOf(n);
    if (at >= 0) pool.splice(at, 1);
    else missedNumbers.push(n);
  }
  const pe = punctuationCounts(s.expected);
  const ph = punctuationCounts(s.heard);
  let punctuation = 0;
  let punctuationErrors = 0;
  for (const [ch, n] of Object.entries(pe)) {
    punctuation += n;
    punctuationErrors += Math.max(0, n - (ph[ch] ?? 0));
  }
  return {
    id: s.id,
    expected: s.expected,
    heard: s.heard,
    mic: s.mic,
    place: s.place,
    category: s.category,
    words: ref.length,
    wordErrors,
    missedNames,
    missedNumbers,
    delayMs: s.delayMs,
    ...(s.error ? { error: s.error } : {}),
    punctuation,
    punctuationErrors,
    names: nameCount,
    numbers: expectedNumbers.length,
  };
}

type Scored = ReturnType<typeof scoreSample>;

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

/** Adds scored samples up. */
export function aggregate(list: readonly Scored[]): Score {
  const sum = (f: (s: Scored) => number) => list.reduce((a, s) => a + f(s), 0);
  const delays = list.map((s) => s.delayMs).sort((a, b) => a - b);
  const words = sum((s) => s.words);
  return {
    samples: list.length,
    words,
    wordErrors: sum((s) => s.wordErrors),
    wer: words ? sum((s) => s.wordErrors) / words : 0,
    names: sum((s) => s.names),
    nameErrors: sum((s) => s.missedNames.length),
    numbers: sum((s) => s.numbers),
    numberErrors: sum((s) => s.missedNumbers.length),
    punctuation: sum((s) => s.punctuation),
    punctuationErrors: sum((s) => s.punctuationErrors),
    delayMedianMs: Math.round(percentile(delays, 0.5)),
    delayP95Ms: Math.round(percentile(delays, 0.95)),
  };
}

function groupBy(list: readonly Scored[], key: (s: Scored) => string): Record<string, Score> {
  const groups = new Map<string, Scored[]>();
  for (const s of list) groups.set(key(s), [...(groups.get(key(s)) ?? []), s]);
  return Object.fromEntries([...groups].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => [k, aggregate(v)]));
}

/** A whole check from scored samples: overall, by mic, by place, by kind of phrase, and the worst misses. */
export function summarize(list: readonly Scored[], worst = 5): Pick<CheckResult, 'score' | 'byMic' | 'byPlace' | 'byCategory' | 'worst'> {
  const rate = (s: Scored) => (s.words ? s.wordErrors / s.words : 0) + s.missedNames.length * 0.5 + s.missedNumbers.length * 0.25;
  return {
    score: aggregate(list),
    byMic: groupBy(list, (s) => s.mic),
    byPlace: groupBy(list, (s) => s.place),
    byCategory: groupBy(list, (s) => s.category),
    worst: [...list]
      .filter((s) => s.wordErrors > 0 || s.missedNames.length || s.missedNumbers.length)
      .sort((a, b) => rate(b) - rate(a))
      .slice(0, worst)
      .map(({ punctuation: _p, punctuationErrors: _e, names: _n, numbers: _m, ...rest }) => rest),
  };
}

/**
 * A candidate clearly beats the current setup only when, on at least 10 samples: word errors drop by at least
 * 2 points AND by at least 15%, names and numbers are no worse, and it's not much slower (median delay at most
 * twice the current, or under a second). Anything less keeps the current setup.
 */
export function clearlyBetter(current: Score, candidate: Score): { better: boolean; reason: string } {
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  if (candidate.samples < 10) return { better: false, reason: 'Needs at least 10 samples to judge.' };
  if (candidate.samples !== current.samples) return { better: false, reason: 'Not run on the same samples.' };
  const drop = current.wer - candidate.wer;
  if (drop < 0.02 || candidate.wer > current.wer * 0.85) {
    return { better: false, reason: `Word errors ${pct(candidate.wer)} vs ${pct(current.wer)}: not clearly better.` };
  }
  if (candidate.nameErrors > current.nameErrors) return { better: false, reason: `Misses more names (${candidate.nameErrors} vs ${current.nameErrors}).` };
  if (candidate.numberErrors > current.numberErrors) return { better: false, reason: `Misses more numbers (${candidate.numberErrors} vs ${current.numberErrors}).` };
  if (candidate.delayMedianMs > Math.max(1000, current.delayMedianMs * 2)) {
    return { better: false, reason: `Too slow: ${candidate.delayMedianMs} ms vs ${current.delayMedianMs} ms after you stop talking.` };
  }
  return { better: true, reason: `Word errors ${pct(candidate.wer)} vs ${pct(current.wer)}, names and numbers no worse.` };
}

// ---- Repeated corrections ----

export interface CorrectionPair {
  from: string;
  to: string;
}

const bare = (w: string) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

/**
 * What you changed, as short word spans: "the dacon unit" -> "the Daikin unit" gives { from: "dacon", to: "Daikin" }.
 * Only changes of up to 3 words each way count (a rewritten sentence isn't a Dictionary entry).
 */
export function correctionPairs(original: string, corrected: string): CorrectionPair[] {
  const a = original.split(/\s+/).map(bare).filter(Boolean);
  const rawB = corrected.split(/\s+/).filter((w) => bare(w));
  const b = rawB.map(bare);
  // Words that start a sentence in the corrected text: capitalizing them isn't a Dictionary matter.
  const sentenceStart = new Set(b.map((_, k) => k).filter((k) => k === 0 || /[.!?]["')\]]*$/.test(rawB[k - 1])));
  // Alignment table on exact words (so a spelling or case change is a substitution).
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  // Walk back, collecting runs of differences between matching words.
  const pairs: CorrectionPair[] = [];
  let ra: string[] = [];
  let rb: string[] = [];
  /** Where the current run starts in `b`. */
  let rbAt = 0;
  const flush = () => {
    const found: CorrectionPair[] = [];
    if (ra.length && ra.length === rb.length && ra.length <= 3) {
      // Word for word ("the dakin" -> "The Daikin"): each word is its own correction.
      ra.forEach((w, k) => found.push({ from: w, to: rb[k] }));
      found.forEach((p, k) => {
        if (p.from.toLowerCase() === p.to.toLowerCase() && sentenceStart.has(rbAt + k)) p.to = p.from;
      });
    } else if (ra.length && rb.length && ra.length <= 3 && rb.length <= 3) found.push({ from: ra.join(' '), to: rb.join(' ') });
    pairs.unshift(...found);
    ra = [];
    rb = [];
  };
  let i = a.length;
  let j = b.length;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1] && d[i][j] === d[i - 1][j - 1]) {
      flush();
      i--;
      j--;
    } else if (i > 0 && j > 0 && d[i][j] === d[i - 1][j - 1] + 1) {
      ra.unshift(a[--i]);
      rb.unshift(b[--j]);
      rbAt = j;
    } else if (i > 0 && d[i][j] === d[i - 1][j] + 1) ra.unshift(a[--i]);
    else {
      rb.unshift(b[--j]);
      rbAt = j;
    }
  }
  flush();
  return pairs.filter((p) => p.from !== p.to);
}

export interface CorrectionTally {
  from: string;
  to: string;
  count: number;
  lastAt: string;
}

/** The key two corrections share: the same wrong words (any case) fixed to the same words. */
export const correctionKey = (p: CorrectionPair) => `${p.from.toLowerCase()}\u0001${p.to}`;

/**
 * Suggestions from corrections made at least `min` times that aren't in the Dictionary yet (or dismissed). A fix
 * that only changed the capitals ("daikin" -> "Daikin") suggests a Dictionary word; anything else a replacement.
 */
export function suggestionsFrom(
  tally: readonly CorrectionTally[],
  dictionary: { vocabulary: readonly string[]; replacements: readonly { from: string; to: string }[] },
  dismissed: ReadonlySet<string>,
  min = 2,
): Suggestion[] {
  const vocab = new Set(dictionary.vocabulary);
  const reps = new Set(dictionary.replacements.map((r) => r.from.toLowerCase()));
  return tally
    .filter((t) => t.count >= min && !dismissed.has(correctionKey(t)))
    .map((t): Suggestion => {
      const caseOnly = t.from.toLowerCase() === t.to.toLowerCase();
      return { id: correctionKey(t), kind: caseOnly ? 'word' : 'replacement', from: t.from, to: t.to, count: t.count };
    })
    .filter((s) => (s.kind === 'word' ? !vocab.has(s.to) : !reps.has(s.from.toLowerCase())))
    .sort((a, b) => b.count - a.count || a.from.localeCompare(b.from));
}

/**
 * Live preview only (its engine can't take a word list): your Dictionary applied to the live text. Dictionary
 * words get your spelling and capitals ("daikin" -> "Daikin"), then replacements run, as they do on the final text.
 */
export function spellLikeDictionary(text: string, vocabulary: readonly string[]): string {
  let out = text;
  for (const word of vocabulary) {
    if (!word || word.length > 60) continue;
    const esc = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, 'giu'), word);
  }
  return out;
}
