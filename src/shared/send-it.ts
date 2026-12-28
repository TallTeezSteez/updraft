// "Say 'send it' to press Enter" (Settings › Writing, setting `sendItEnter`, off by default).
//
// Rules, checked on the final text (after cleanup, Transforms and the Dictionary):
// 1. Trailing spaces and closing punctuation (. ! ? , ; : … quotes, brackets) are ignored.
// 2. The text must END with the words "send it", any case. "sent it" (a common mishearing) also counts, but only as
//    the very last words AND after a break (see 3), because "I already sent it." is ordinary English.
// 3. The phrase must stand on its own:
//    - it is the whole text ("Send it."), or
//    - a punctuation mark comes right before it ("Sounds good. Send it!", "Sounds good, send it"), or
//    - for "send it" only: just a space comes before it and the word before isn't one that makes it part of the
//      sentence ("see you soon send it" sends; "I'll send it", "can you send it?", "I want to send it" don't).
// 4. "send it" anywhere else ("I'll send it later"), or in quotes ('tell him "send it"'), never counts.
// When it counts, the phrase and the comma, semicolon, colon or dash and spaces before it are removed. A full stop,
// question mark or exclamation mark before it ends the sentence before, so it stays.

/** Words that, right before "send it" with no punctuation between, make it part of a normal sentence. */
const LEAD_INS = new Set([
  'i', 'you', 'we', 'they', 'he', 'she', 'it', 'who', 'that', 'which',
  'to', 'will', "'ll", 'shall', 'can', 'could', 'would', 'should', 'must', 'might', 'may',
  'not', "don't", "won't", "didn't", "can't", "couldn't", "wouldn't", "shouldn't", 'never',
  'please', 'just', 'and', 'or', 'then', 'gonna', 'wanna', 'let', "let's", 'did', 'do', 'does',
]);

/** Closing marks that may follow the phrase. */
const TRAILING = /[\s.!?,;:…"'”’»)\]]+$/u;
/** Marks before the phrase that are removed with it (they joined it to the sentence). */
const JOINERS = /[\s,;:\-–—]+$/u;
/** Marks before the phrase that end the sentence before it (they stay). */
const BREAK_BEFORE = /[.!?,;:…\-–—”’)\]]\s*$/u;

export interface SendIt {
  /** The text to paste, with the phrase taken off. Empty when only "send it" was said. */
  text: string;
}

/**
 * Returns what to paste when the text ends with a standalone "send it" (then press Enter after it), or null when it
 * doesn't (paste the text as it is, no Enter).
 */
export function parseSendIt(text: string): SendIt | null {
  const body = text.replace(TRAILING, '');
  const m = /(^|[^\p{L}\p{N}'’])(send|sent)\s+it$/iu.exec(body);
  if (!m) return null;
  // Right after an opening quote it's being quoted ('Tell him "send it"'), not said to Updraft.
  if (/["“«]/u.test(m[1])) return null;
  const before = body.slice(0, m.index + m[1].length);
  const word = m[2].toLowerCase();
  const alone = before.trim() === '';
  const afterBreak = BREAK_BEFORE.test(before);
  if (!alone && !afterBreak) {
    if (word === 'sent') return null;
    const prev = /([\p{L}\p{N}'’]+)\s*$/u.exec(before)?.[1].toLowerCase().replace(/’/g, "'") ?? '';
    const lead = prev.includes("'") ? prev.slice(prev.indexOf("'")) : '';
    if (LEAD_INS.has(prev) || (lead && LEAD_INS.has(lead))) return null;
  }
  return { text: before.replace(JOINERS, '') };
}
