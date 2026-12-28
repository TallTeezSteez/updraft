// "Write numbers as digits" (Settings › Writing, off by default): turns spoken numbers in a transcript into digits.
// Pure and conservative: when a run of number words could mean more than one thing, it is left exactly as it was.
// English only. Runs after speech-to-text and before Claude cleanup and the Dictionary (see dictation.ts).
//
//   "seventy two degrees"        -> "72 degrees"
//   "three and a half ton"       -> "3.5 ton"
//   "two thousand four hundred"  -> "2400"        (commas only from 10,000 up)
//   "R thirty two"               -> "R-32"
//   "a hundred and twenty volts" -> "120 volts"
//   "at seven thirty"            -> "at 7:30"     (a time only with "at" before it or am/pm after it)
//   "twenty percent"             -> "20%"
// Left alone: one to nine on their own ("one of the guys", "two dogs"), "a couple", "no one", ordinals ("first",
// "twenty first"), runs that don't read as one number ("seven thirty" with no time clue, "twenty twenty six"), and
// anything already written in digits.

const UNITS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const SCALES: Record<string, number> = { thousand: 1_000, million: 1_000_000, billion: 1_000_000_000 };

const ORDINALS = new Set([
  'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'eleventh', 'twelfth',
  'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth', 'nineteenth', 'twentieth', 'thirtieth',
  'fortieth', 'fiftieth', 'sixtieth', 'seventieth', 'eightieth', 'ninetieth', 'hundredth', 'thousandth', 'millionth',
]);

/** Words after a small number (one to nine) that mean it's a measurement, so it's written as a digit too. */
const MEASURE_UNITS = new Set([
  'degree', 'degrees', 'percent', 'ton', 'tons', 'volt', 'volts', 'amp', 'amps', 'watt', 'watts', 'kilowatt', 'kilowatts',
  'kw', 'inch', 'inches', 'feet', 'psi', 'cfm', 'seer', 'seer2', 'eer', 'hspf', 'btu', 'btus', 'btuh', 'hp',
  'horsepower', 'gallon', 'gallons', 'pound', 'pounds', 'lb', 'lbs', 'gauge', 'micron', 'microns', 'mm', 'cm',
  'millimeter', 'millimeters', 'centimeter', 'centimeters', 'meter', 'meters',
]);

interface Word {
  raw: string;
  lower: string;
  start: number;
  end: number;
  /** Inside a Dictionary phrase: never changed here, so the Dictionary still finds it. */
  frozen: boolean;
}

interface Parsed {
  value: number;
  /** Word index just after the number. */
  next: number;
  /** Digits after the decimal point ("5" for "and a half"), or "". */
  frac: string;
  /** Said with more than one word (or a hyphen), so it's clearly a number. */
  compound: boolean;
  /** Started with "a" ("a hundred", "a million"). */
  article: boolean;
}

const WORD_RE = /[\p{L}\p{N}]+(?:[-'’][\p{L}\p{N}]+)*/gu;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function wordsOf(text: string, keep: readonly string[]): Word[] {
  const words: Word[] = [];
  for (const m of text.matchAll(WORD_RE)) {
    const raw = m[0];
    words.push({ raw, lower: raw.toLowerCase(), start: m.index, end: m.index + raw.length, frozen: false });
  }
  // Dictionary phrases (replacement "from"s, snippet triggers) that have number words in them stay as said.
  for (const phrase of keep) {
    const parts = phrase.trim().split(/\s+/).filter(Boolean);
    if (!parts.some((p) => p.toLowerCase().split(/[-'’]/).some((w) => w in UNITS || w in TENS || w === 'hundred' || w in SCALES))) continue;
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${parts.map(escape).join('[\\s,]+')}(?![\\p{L}\\p{N}])`, 'giu');
    for (const m of text.matchAll(re)) {
      const from = m.index;
      const to = m.index + m[0].length;
      for (const w of words) if (w.start < to && w.end > from) w.frozen = true;
    }
  }
  return words;
}

/** Writes an integer, with commas only from 10,000 up ("2400", "12,000"). */
function digits(n: number): string {
  const s = String(n);
  return n >= 10_000 ? s.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : s;
}

class Reader {
  constructor(
    private readonly text: string,
    private readonly w: Word[],
  ) {}

  /** Word i exists and follows word i-1 with only spaces between (no comma, full stop or line break). */
  joined(i: number): boolean {
    if (i <= 0 || i >= this.w.length) return false;
    return /^[ \t]+$/.test(this.text.slice(this.w[i - 1].end, this.w[i].start));
  }

  /** Word i, if it can be read as part of a number. */
  word(i: number): Word | null {
    const w = this.w[i];
    return w && !w.frozen ? w : null;
  }

  /** A digit token or a number word (not an ordinal) sits right before word i. */
  numberBefore(i: number): boolean {
    if (!this.joined(i)) return false;
    const w = this.w[i - 1];
    return /\p{N}/u.test(w.raw) || (this.numberish(i - 1) && !w.lower.split('-').some((p) => ORDINALS.has(p)));
  }

  is(i: number, lower: string): boolean {
    return this.word(i)?.lower === lower;
  }

  /** Any number word, ordinal or digit token: something that would make a run ambiguous. */
  numberish(i: number): boolean {
    const w = this.w[i];
    if (!w) return false;
    if (/\p{N}/u.test(w.raw)) return true;
    const parts = w.lower.split('-');
    return parts.every((p) => p in UNITS || p in TENS || p === 'hundred' || p in SCALES || ORDINALS.has(p));
  }

  /** zero to ninety-nine: "seventeen", "seventy", "seventy two", "seventy-two". */
  small(i: number): { value: number; next: number; compound: boolean } | null {
    const w = this.word(i);
    if (!w) return null;
    const parts = w.lower.split('-');
    if (parts.length === 2) {
      const [t, u] = parts;
      if (t in TENS && u in UNITS && UNITS[u] >= 1 && UNITS[u] <= 9) return { value: TENS[t] + UNITS[u], next: i + 1, compound: true };
      return null;
    }
    if (parts.length !== 1) return null;
    if (w.lower in UNITS) return { value: UNITS[w.lower], next: i + 1, compound: false };
    if (w.lower in TENS) {
      const u = this.word(i + 1);
      if (u && this.joined(i + 1) && u.lower in UNITS && UNITS[u.lower] >= 1 && UNITS[u.lower] <= 9) {
        return { value: TENS[w.lower] + UNITS[u.lower], next: i + 2, compound: true };
      }
      return { value: TENS[w.lower], next: i + 1, compound: false };
    }
    return null;
  }

  /** Under a thousand, or "twelve hundred" style: "a hundred and twenty", "two hundred forty", "twelve hundred". */
  belowThousand(i: number): Parsed | null {
    let head: { value: number; next: number; compound: boolean } | null;
    let article = false;
    if (this.is(i, 'a') && this.joined(i + 1) && this.is(i + 1, 'hundred')) {
      head = { value: 1, next: i + 1, compound: true };
      article = true;
    } else head = this.small(i);
    if (!head) return null;
    if (!(this.joined(head.next) && this.is(head.next, 'hundred')) || head.value < 1) {
      return { value: head.value, next: head.next, frac: '', compound: head.compound, article };
    }
    let value = head.value * 100;
    let next = head.next + 1;
    const afterAnd = this.joined(next) && this.is(next, 'and') && this.joined(next + 1) ? this.small(next + 1) : null;
    const direct = afterAnd ? null : this.joined(next) ? this.small(next) : null;
    const rest = afterAnd ?? direct;
    if (rest && rest.value >= 1) {
      value += rest.value;
      next = rest.next;
    }
    return { value, next, frac: '', compound: true, article };
  }

  /** A whole number with thousands, millions and billions. */
  scaled(i: number, limit: number): Parsed | null {
    let head: Parsed | null;
    if (this.is(i, 'a') && this.joined(i + 1) && (this.word(i + 1)?.lower ?? '') in SCALES) {
      head = { value: 1, next: i + 1, frac: '', compound: true, article: true };
    } else head = this.belowThousand(i);
    if (!head) return null;
    const s = this.word(head.next);
    const scale = s && this.joined(head.next) ? SCALES[s.lower] : undefined;
    if (!scale || scale >= limit || head.value < 1 || head.value >= 1000) return head;
    let value = head.value * scale;
    let next = head.next + 1;
    const andRest = this.joined(next) && this.is(next, 'and') && this.joined(next + 1) ? this.scaled(next + 1, scale) : null;
    const rest = andRest ?? (this.joined(next) ? this.scaled(next, scale) : null);
    if (rest && rest.value >= 1 && rest.value < scale && !rest.article) {
      value += rest.value;
      next = rest.next;
    }
    return { value, next, frac: '', compound: true, article: head.article };
  }

  /** A number with an optional "and a half" or "point five" after it. */
  number(i: number): Parsed | null {
    const n = this.scaled(i, Infinity);
    if (!n) return null;
    const j = n.next;
    if (n.value < 1_000_000 && this.joined(j) && this.is(j, 'and') && this.joined(j + 1) && this.is(j + 1, 'a') && this.joined(j + 2) && this.is(j + 2, 'half')) {
      return { ...n, next: j + 3, frac: '5', compound: true };
    }
    if (n.value < 1_000_000 && this.joined(j) && this.is(j, 'point')) {
      let k = j + 1;
      let frac = '';
      while (this.joined(k)) {
        const w = this.word(k);
        if (!w) break;
        if (w.lower === 'oh') frac += '0';
        else if (w.lower in UNITS && UNITS[w.lower] <= 9) frac += String(UNITS[w.lower]);
        else break;
        k++;
      }
      if (frac) return { ...n, next: k, frac, compound: true };
    }
    return n;
  }

  /** Minutes after an hour: "oh five", "fifteen", "thirty", "forty five", "forty-five". */
  minutes(i: number): { value: number; next: number } | null {
    if (!this.joined(i)) return null;
    const w = this.word(i);
    if (!w) return null;
    if (w.lower === 'oh') {
      const u = this.word(i + 1);
      if (u && this.joined(i + 1) && u.lower in UNITS && UNITS[u.lower] >= 1 && UNITS[u.lower] <= 9) return { value: UNITS[u.lower], next: i + 2 };
      return null;
    }
    const s = this.small(i);
    if (!s || s.value < 10 || s.value > 59) return null;
    return { value: s.value, next: s.next };
  }

  /** The text right after word i (exclusive) starts with am or pm. */
  amPmAfter(i: number): boolean {
    const w = this.w[i - 1];
    return Boolean(w) && /^[ \t]+[ap]\.?[ \t]?m\b\.?/i.test(this.text.slice(w.end));
  }
}

export interface DigitsResult {
  text: string;
  /** How many numbers were rewritten (for the log; never the words). */
  count: number;
}

/**
 * Turns spoken numbers into digits. `keep`: Dictionary phrases (replacement "from"s and snippet triggers); any
 * number words inside them are left alone so the Dictionary still matches them afterwards.
 */
export function spokenNumbersToDigits(text: string, keep: readonly string[] = []): DigitsResult {
  const words = wordsOf(text, keep);
  const r = new Reader(text, words);
  const edits: { start: number; end: number; to: string }[] = [];
  let i = 0;
  while (i < words.length) {
    const w = r.word(i);
    if (!w) {
      i++;
      continue;
    }

    // Refrigerants: "R thirty two" -> "R-32", "R four ten A" -> "R-410A", "R four fifty four B" -> "R-454B".
    if ((w.raw === 'R' || w.raw === 'r') && r.joined(i + 1)) {
      let k = i + 1;
      let code = '';
      let ok = true;
      while (r.joined(k) && code.length < 4) {
        const z = r.word(k);
        if (z?.lower === 'oh' && code) {
          code += '0';
          k++;
          continue;
        }
        const s = r.small(k);
        if (!s || (s.value === 0 && !code)) break;
        if (r.joined(s.next) && r.is(s.next, 'hundred')) {
          ok = false;
          break;
        }
        code += String(s.value);
        k = s.next;
      }
      if (ok && code && code.length <= 4 && !(r.joined(k) && r.numberish(k))) {
        let end = words[k - 1].end;
        const letter = r.joined(k) ? r.word(k) : null;
        if (letter && (letter.raw === 'A' || letter.raw === 'B' || ((letter.raw === 'a' || letter.raw === 'b') && !r.joined(k + 1)))) {
          code += letter.raw.toUpperCase();
          end = letter.end;
          k++;
        }
        edits.push({ start: w.start, end, to: `R-${code}` });
        i = k;
        continue;
      }
    }

    // Clock times, only with a clue: "at seven thirty" -> "at 7:30", "seven thirty pm" -> "7:30 pm", "seven pm" -> "7 pm".
    const hour = w.lower in UNITS && UNITS[w.lower] >= 1 && UNITS[w.lower] <= 12 ? UNITS[w.lower] : null;
    if (hour !== null && !r.numberBefore(i)) {
      const mins = r.minutes(i + 1);
      const end = mins ? mins.next : i + 1;
      const atBefore = i > 0 && r.joined(i) && words[i - 1].lower === 'at';
      const clear = !(r.joined(end) && r.numberish(end));
      if (clear && mins && (atBefore || r.amPmAfter(end))) {
        edits.push({ start: w.start, end: words[end - 1].end, to: `${hour}:${String(mins.value).padStart(2, '0')}` });
        i = end;
        continue;
      }
      if (clear && !mins && r.amPmAfter(end)) {
        edits.push({ start: w.start, end: w.end, to: String(hour) });
        i = end;
        continue;
      }
    }

    const n = r.number(i);
    if (!n) {
      i++;
      continue;
    }
    const j = n.next;
    // A digit right before, or more number words / an ordinal right after: it could mean several things. Leave the run.
    const ambiguous =
      r.numberBefore(i) ||
      (r.joined(j) && r.numberish(j)) ||
      (r.joined(j) && r.is(j, 'and') && r.joined(j + 1) && ORDINALS.has(words[j + 1]?.lower ?? ''));
    if (ambiguous) {
      let k = j;
      while (r.joined(k) && (r.numberish(k) || r.is(k, 'and'))) k++;
      i = Math.max(k, i + 1);
      continue;
    }
    // "a million" / "a billion" are figures of speech more often than numbers.
    if (n.article && n.value >= 1_000_000) {
      i = j;
      continue;
    }
    const after = r.joined(j) ? r.word(j) : null;
    const unit = after !== null && MEASURE_UNITS.has(after.lower);
    const perCent = after?.lower === 'per' && r.joined(j + 1) && r.is(j + 1, 'cent');
    const byNeighbour = (): boolean => {
      const before = i >= 2 && r.joined(i) && r.joined(i - 1) && words[i - 1].lower === 'by' && r.numberish(i - 2) ? words[i - 2] : null;
      const next = after?.lower === 'by' && r.joined(j + 1) && r.numberish(j + 1) ? words[j + 1] : null;
      const other = before ?? next;
      // "one by one", "two by two": sayings, not sizes.
      return other !== null && other.lower !== w.lower;
    };
    const convert = n.value >= 10 || n.compound || n.frac !== '' || unit || perCent || byNeighbour();
    if (!convert) {
      i = j;
      continue;
    }
    let to: string;
    if (n.frac) to = `${digits(n.value)}.${n.frac}`;
    else if (n.value >= 1_000_000_000 && n.value % 1_000_000_000 === 0) to = `${n.value / 1_000_000_000} billion`;
    else if (n.value >= 1_000_000 && n.value % 1_000_000 === 0) to = `${n.value / 1_000_000} million`;
    else to = digits(n.value);
    let end = words[j - 1].end;
    let next = j;
    if (after?.lower === 'percent') {
      to += '%';
      end = after.end;
      next = j + 1;
    } else if (perCent) {
      to += '%';
      end = words[j + 1].end;
      next = j + 2;
    }
    edits.push({ start: w.start, end, to });
    i = next;
  }
  let out = text;
  for (const e of edits.reverse()) out = out.slice(0, e.start) + e.to + out.slice(e.end);
  return { text: out, count: edits.length };
}

/** The setting is on and the dictation language is English. */
export function numbersAsDigitsOn(s: { writeNumbersAsDigits: boolean; language: string }): boolean {
  return s.writeNumbersAsDigits === true && s.language === 'en';
}

/**
 * What dictation calls: the text unchanged (count 0) unless the setting is on and the language is English. The
 * Dictionary's own phrases are kept as said.
 */
export function numbersForDictation(
  text: string,
  s: { writeNumbersAsDigits: boolean; language: string; replacements?: readonly { from: string }[]; snippets?: readonly { trigger: string }[] },
): DigitsResult {
  if (!numbersAsDigitsOn(s)) return { text, count: 0 };
  const keep = [...(s.replacements ?? []).map((r) => r.from), ...(s.snippets ?? []).map((x) => x.trigger)];
  return spokenNumbersToDigits(text, keep);
}
