import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings';
import { numbersAsDigitsOn, numbersForDictation, spokenNumbersToDigits } from '../shared/spoken-numbers';
import { normalizeSettings } from '../main/settings';
import { DictationController } from '../main/dictation';
import { captureConsole, dictationRig, drain, holdHotkey } from './helpers';

const fix = (text: string, keep: string[] = []) => spokenNumbersToDigits(text, keep).text;

function cases(rows: [string, string][]): void {
  for (const [said, want] of rows) assert.equal(fix(said), want, JSON.stringify(said));
}

test('numbers: the examples from the plan', () => {
  cases([
    ['set it to seventy two degrees', 'set it to 72 degrees'],
    ['a three and a half ton condenser', 'a 3.5 ton condenser'],
    ['two thousand four hundred', '2400'],
    ['charge it with R thirty two', 'charge it with R-32'],
    ['a sixteen SEER unit', 'a 16 SEER unit'],
    ['a hundred and twenty volts', '120 volts'],
    ['meet me at seven thirty', 'meet me at 7:30'],
    ['seven thirty pm works', '7:30 pm works'],
    ['twenty percent off', '20% off'],
  ]);
});

test('numbers: whole numbers', () => {
  cases([
    ['ten', '10'],
    ['nineteen', '19'],
    ['forty', '40'],
    ['forty two', '42'],
    ['forty-two', '42'],
    ['ninety-nine', '99'],
    ['one hundred', '100'],
    ['a hundred', '100'],
    ['two hundred forty', '240'],
    ['two hundred and forty', '240'],
    ['three hundred one', '301'],
    ['twelve hundred CFM', '1200 CFM'],
    ['twenty five hundred', '2500'],
    ['a thousand', '1000'],
    ['two thousand and five', '2005'],
    ['nine thousand nine hundred ninety nine', '9999'],
    ['ten thousand', '10,000'],
    ['twenty four thousand BTU', '24,000 BTU'],
    ['two hundred fifty thousand', '250,000'],
    ['one hundred thousand and one', '100,001'],
    ['one million two hundred thousand', '1,200,000'],
    ['two million', '2 million'],
    ['three billion', '3 billion'],
  ]);
});

test('numbers: halves and decimals', () => {
  cases([
    ['one and a half ton', '1.5 ton'],
    ['two and a half years', '2.5 years'],
    ['three point five', '3.5'],
    ['zero point five', '0.5'],
    ['two point oh five', '2.05'],
    ['twelve point seven five', '12.75'],
    ['one point', 'one point'],
    ['at one point we stopped', 'at one point we stopped'],
  ]);
});

test('numbers: small numbers stay words unless they measure something', () => {
  cases([
    ['one of the guys', 'one of the guys'],
    ['no one is here', 'no one is here'],
    ['I have two dogs', 'I have two dogs'],
    ['a couple of things', 'a couple of things'],
    ['five', 'five'],
    ['zero', 'zero'],
    ['one ton', '1 ton'],
    ['three ton', '3 ton'],
    ['two inch pipe', '2 inch pipe'],
    ['five percent', '5%'],
    ['five per cent', '5%'],
    ['zero degrees', '0 degrees'],
    ['eight feet of line set', '8 feet of line set'],
    ['put one foot forward', 'put one foot forward'],
  ]);
});

test('numbers: sizes said with "by"', () => {
  cases([
    ['a sixteen by twenty five by one filter', 'a 16 by 25 by 1 filter'],
    ['a two by four', 'a 2 by 4'],
    ['one by one', 'one by one'],
    ['two by two', 'two by two'],
    ['divide it by two', 'divide it by two'],
  ]);
});

test('numbers: ordinals and grammar words are never touched', () => {
  cases([
    ['first', 'first'],
    ['the first one', 'the first one'],
    ['twenty first', 'twenty first'],
    ['the twenty-first', 'the twenty-first'],
    ['one hundred and first', 'one hundred and first'],
    ['the first twenty minutes', 'the first 20 minutes'],
    ['a second', 'a second'],
    ['once or twice', 'once or twice'],
    ['someone and anyone', 'someone and anyone'],
    ['hundreds of them', 'hundreds of them'],
    ['thousands', 'thousands'],
    ['hundred', 'hundred'],
    ['the one-on-one', 'the one-on-one'],
  ]);
});

test('numbers: runs that could mean more than one thing are left as said', () => {
  cases([
    ['seven thirty', 'seven thirty'],
    ['call me seven thirty tomorrow', 'call me seven thirty tomorrow'],
    ['twenty twenty six', 'twenty twenty six'],
    ['nineteen ninety', 'nineteen ninety'],
    ['two three four', 'two three four'],
    ['seven eleven', 'seven eleven'],
    ['twelve hundred thousand', 'twelve hundred thousand'],
    ['one point two million', 'one point two million'],
    ['a million thanks', 'a million thanks'],
  ]);
});

test('numbers: lists and punctuation keep numbers apart', () => {
  cases([
    ['ten, twenty, thirty', '10, 20, 30'],
    ['twenty. Thirty', '20. 30'],
    ['ten or twelve', '10 or 12'],
    ['between fifteen and twenty', 'between 15 and 20'],
    ['Twenty people came.', '20 people came.'],
    ['(forty two)', '(42)'],
  ]);
});

test('numbers: text already in digits is never touched', () => {
  cases([
    ['72 degrees', '72 degrees'],
    ['R-32 and R-410A', 'R-32 and R-410A'],
    ['2,400 and 3.5', '2,400 and 3.5'],
    ['5 thousand', '5 thousand'],
    ['3 hundred', '3 hundred'],
    ['twenty 5', 'twenty 5'],
    ['7:30 pm', '7:30 pm'],
    ['20%', '20%'],
  ]);
});

test('numbers: refrigerants', () => {
  cases([
    ['R twenty two', 'R-22'],
    ['R thirty-two', 'R-32'],
    ['R four ten A', 'R-410A'],
    ['R four fifty four B', 'R-454B'],
    ['R four oh four A', 'R-404A'],
    ['R four ten a.', 'R-410A.'],
    ['R four ten a unit', 'R-410 a unit'],
    ['R and B', 'R and B'],
    ['R one hundred', 'R 100'],
  ]);
});

test('numbers: clock times only with a clue', () => {
  cases([
    ['at seven thirty', 'at 7:30'],
    ['at ten fifteen', 'at 10:15'],
    ['at twelve forty five', 'at 12:45'],
    ['at seven oh five', 'at 7:05'],
    ['seven thirty am', '7:30 am'],
    ['seven thirty a.m. sharp', '7:30 a.m. sharp'],
    ['nine forty-five PM', '9:45 PM'],
    ['seven pm', '7 pm'],
    ['at seven', 'at seven'],
    ['at seven o\'clock', 'at seven o\'clock'],
    ['at twenty five degrees', 'at 25 degrees'],
    ['at two hundred', 'at 200'],
    ['set at seventy two', 'set at 72'],
    ['seven amps', '7 amps'],
  ]);
});

test('numbers: Dictionary phrases with number words are left for the Dictionary', () => {
  assert.equal(fix('use template two thousand today', ['template two thousand']), 'use template two thousand today');
  assert.equal(fix('sign off twenty and then twenty more', ['sign off twenty']), 'sign off twenty and then 20 more');
  assert.equal(fix('ten guys', ['Daikin']), '10 guys', 'phrases without number words change nothing');
});

test('numbers: the count is how many numbers changed', () => {
  assert.deepEqual(spokenNumbersToDigits('seventy two degrees and twenty percent'), { text: '72 degrees and 20%', count: 2 });
  assert.deepEqual(spokenNumbersToDigits('one of the guys'), { text: 'one of the guys', count: 0 });
  assert.deepEqual(spokenNumbersToDigits(''), { text: '', count: 0 });
});

test('numbers: the setting is off by default, needs a real true, and works only for English', () => {
  assert.equal(DEFAULT_SETTINGS.writeNumbersAsDigits, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, writeNumbersAsDigits: 'yes' as unknown as boolean }).writeNumbersAsDigits, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, writeNumbersAsDigits: true }).writeNumbersAsDigits, true);
  assert.equal(numbersAsDigitsOn({ writeNumbersAsDigits: true, language: 'en' }), true);
  assert.equal(numbersAsDigitsOn({ writeNumbersAsDigits: false, language: 'en' }), false);
  assert.equal(numbersAsDigitsOn({ writeNumbersAsDigits: true, language: 'auto' }), false);
  assert.equal(numbersAsDigitsOn({ writeNumbersAsDigits: true, language: 'es' }), false);
  const said = 'seventy two degrees';
  assert.deepEqual(numbersForDictation(said, { ...DEFAULT_SETTINGS }), { text: said, count: 0 }, 'off: no change at all');
  assert.deepEqual(numbersForDictation(said, { ...DEFAULT_SETTINGS, writeNumbersAsDigits: true, language: 'fr' }), { text: said, count: 0 });
  assert.equal(numbersForDictation(said, { ...DEFAULT_SETTINGS, writeNumbersAsDigits: true }).text, '72 degrees');
  const dict = { ...DEFAULT_SETTINGS, writeNumbersAsDigits: true, snippets: [{ trigger: 'sign off two thousand', text: 'Thanks' }] };
  assert.equal(numbersForDictation('sign off two thousand', dict).text, 'sign off two thousand');
});

async function dictate(s: Partial<Settings>, said: string) {
  const rig = dictationRig(s);
  rig.stt.fallback = said;
  const controller = new DictationController(rig.deps);
  const lines = await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await drain(controller);
  });
  return { rig, lines };
}

test('dictation: off by default, the transcript is pasted exactly as heard', async () => {
  const { rig, lines } = await dictate({}, 'set it to seventy two degrees');
  assert.deepEqual(rig.inserter.pastes, ['set it to seventy two degrees ']);
  assert.ok(!lines.some((l) => l.includes('[dictation] numbers')));
});

test('dictation: on, numbers become digits before cleanup and the Dictionary, and the log has a count only', async () => {
  const { rig, lines } = await dictate({ writeNumbersAsDigits: true, replacements: [{ from: '72 degrees', to: '72°F' }] }, 'set it to seventy two degrees');
  assert.deepEqual(rig.inserter.pastes, ['set it to 72°F '], 'the Dictionary sees the digits');
  const log = lines.find((l) => l.includes('[dictation] numbers'));
  assert.equal(log, '[dictation] numbers: 1 written as digits');
  const cleaned = await dictate({ writeNumbersAsDigits: true, cleanupEnabled: true }, 'a three and a half ton condenser');
  assert.equal(cleaned.rig.cleaner.calls[0]?.text, 'a 3.5 ton condenser', 'cleanup gets the digits');
});

test('dictation: on, but another language: no change', async () => {
  const { rig } = await dictate({ writeNumbersAsDigits: true, language: 'auto' }, 'seventy two degrees');
  assert.deepEqual(rig.inserter.pastes, ['seventy two degrees ']);
});
