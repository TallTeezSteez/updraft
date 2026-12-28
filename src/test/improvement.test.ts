import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { HistoryEntry } from '../shared/history';
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings';
import { clearlyBetter, correctionPairs, scoreSample, spellLikeDictionary, suggestionsFrom, summarize, words } from '../shared/voice-score';
import { BUILTIN_PHRASES, EXPORT_FORMAT, EXPORT_WARNING, namePhrases, type Score } from '../shared/voice-test';
import { DictationController, RECENT_AUDIO_MAX_AGE_MS } from '../main/dictation';
import { ImprovementService, REMINDER_DAYS, type CaptureResult, type CheckEngineHandle, type ImprovementDeps } from '../main/improvement/service';
import { parseExport, VoiceStore } from '../main/improvement/voice-store';
import { decodeWav, encodeWav } from '../main/wav';
import { dictationRig, drain, holdHotkey, RATE, settings as makeSettings, tempDir, tone } from './helpers';

// ---- Scoring ----

test('text is compared the way it would be written: spoken numbers, spelled model numbers, money, phone numbers, times', () => {
  assert.deepEqual(words('Pull a vacuum to five hundred microns before you release the R 410 A.'), ['pull', 'a', 'vacuum', 'to', '500', 'microns', 'before', 'you', 'release', 'the', 'r', '410', 'a']);
  assert.deepEqual(words('Pull a vacuum to 500 microns before you release the R-410A.'), ['pull', 'a', 'vacuum', 'to', '500', 'microns', 'before', 'you', 'release', 'the', 'r410a']);
  assert.deepEqual(words('The quote comes to $4,850'), ['the', 'quote', 'comes', 'to', '4850']);
  assert.deepEqual(words('four thousand eight hundred fifty'), ['4850']);
  assert.deepEqual(words('five five five oh one four two'), ['5550142']);
  assert.deepEqual(words('Call 555-0142 after 3 p.m.'), ['call', '5550142', 'after', '3', 'pm']);
  assert.deepEqual(words('six thirty'), ['630']);
  assert.deepEqual(words("It's not cooling, and the fan won't stop!"), ["it's", 'not', 'cooling', 'and', 'the', 'fan', "won't", 'stop']);
});

const sample = (expected: string, heard: string, extra: Partial<Parameters<typeof scoreSample>[0]> = {}) =>
  scoreSample({ id: 'x', expected, heard, mic: 'AirPods', place: 'Truck', category: 'daikin', delayMs: 400, ...extra }, ['Daikin', 'Brenda Okafor']);

test('a Daikin model number counts as right however Whisper spaces it; a wrong letter is a miss', () => {
  for (const heard of ['Order a Daikin FTXS18LVJU wall mount.', 'Order a Daikin F-T-X-S-18-L-V-J-U wall mount.', 'Order a Daikin FTXS 18 LVJU wall mount.']) {
    const s = sample('Order a Daikin FTXS18LVJU wall mount.', heard);
    assert.equal(s.wordErrors, 0, heard);
    assert.deepEqual(s.missedNumbers, [], heard);
  }
  const wrong = sample('Order a Daikin FTXS18LVJU wall mount.', 'Order a dakin FTXS80LVJU wall mount.');
  assert.equal(wrong.wordErrors, 2);
  assert.deepEqual(wrong.missedNames, ['Daikin'], 'names must be spelled exactly');
  assert.deepEqual(wrong.missedNumbers, ['ftxs18lvju']);
});

test('names, numbers and punctuation are counted; a failed sample counts every word wrong', () => {
  const s = sample('Brenda Okafor approved the quote, at 3 PM?', 'Brenda Okafor approved the quote at 3 PM.');
  assert.equal(s.wordErrors, 0);
  assert.equal(s.names, 1);
  assert.deepEqual(s.missedNames, []);
  assert.equal(s.punctuation, 2);
  assert.equal(s.punctuationErrors, 2, 'the comma and the question mark are missing (a period is not a question mark)');
  const failed = sample('Check the condenser.', '', { error: 'engine stopped' });
  assert.equal(failed.wordErrors, 3);
});

test('a check sums up by mic and by place, and lists the worst misses first', () => {
  const list = [
    sample('Check the superheat.', 'Check the superheat.', { mic: 'AirPods', place: 'Truck', delayMs: 300 }),
    sample('Check the superheat.', 'Check the super heat.', { mic: 'AirPods', place: 'Office', delayMs: 500 }),
    sample('Replace the run capacitor.', 'Replace the rum capacitor.', { mic: 'Headset', place: 'Office', delayMs: 700 }),
    sample('Order a Daikin RXS24LVJU.', 'Order a dyke in RXS 24 LVJU.', { mic: 'Headset', place: 'Truck', delayMs: 900 }),
  ];
  const r = summarize(list);
  assert.equal(r.score.samples, 4);
  assert.equal(r.score.words, 14);
  assert.deepEqual(Object.keys(r.byMic), ['AirPods', 'Headset']);
  assert.deepEqual(Object.keys(r.byPlace), ['Office', 'Truck']);
  assert.equal(r.byMic.AirPods.wordErrors, 2);
  assert.equal(r.byMic.Headset.nameErrors, 1);
  assert.equal(r.score.delayMedianMs, 500);
  assert.equal(r.score.delayP95Ms, 900);
  assert.equal(r.worst[0].expected, 'Order a Daikin RXS24LVJU.', 'a missed name ranks worst');
  assert.equal(r.worst.length, 3, 'perfect samples are not misses');
});

const score = (p: Partial<Score>): Score => ({
  samples: 20, words: 200, wordErrors: 20, wer: 0.1, names: 10, nameErrors: 2, numbers: 10, numberErrors: 1, punctuation: 10, punctuationErrors: 2, delayMedianMs: 400, delayP95Ms: 700, ...p,
});

test('a switch is recommended only when it clearly beats the current setup', () => {
  const now = score({});
  assert.equal(clearlyBetter(now, score({ wer: 0.07 })).better, true);
  assert.equal(clearlyBetter(now, score({ wer: 0.09 })).better, false, 'one point better is not clearly better');
  assert.equal(clearlyBetter(now, score({ wer: 0.07, nameErrors: 3 })).better, false, 'worse at names');
  assert.equal(clearlyBetter(now, score({ wer: 0.07, numberErrors: 2 })).better, false, 'worse at numbers');
  assert.equal(clearlyBetter(now, score({ wer: 0.07, delayMedianMs: 1200 })).better, false, 'much slower');
  assert.equal(clearlyBetter(score({ samples: 6 }), score({ samples: 6, wer: 0 })).better, false, 'too few samples');
  assert.equal(clearlyBetter(score({ wer: 0.3 }), score({ wer: 0.27 })).better, false, 'three points, but only 10% better');
});

// ---- Corrections and suggestions ----

test('a correction keeps only the changed words', () => {
  assert.deepEqual(correctionPairs('send the dakin quote to brenda', 'Send the Daikin quote to Brenda Okafor.'), [
    { from: 'dakin', to: 'Daikin' },
    { from: 'brenda', to: 'Brenda Okafor' },
  ], 'capitalizing the first word of a sentence is not a correction');
  assert.deepEqual(correctionPairs('the dakin quote is ready', 'The Daikin quote is ready.'), [{ from: 'dakin', to: 'Daikin' }], 'word for word, each on its own');
  assert.deepEqual(correctionPairs('it is done. the daikin unit', 'It is done. The Daikin unit'), [{ from: 'daikin', to: 'Daikin' }]);
  assert.deepEqual(correctionPairs('all good here', 'all good here.'), [], 'punctuation only: nothing');
  assert.deepEqual(correctionPairs('a b c d e f', 'one two three four five six'), [], 'a rewritten sentence is not a Dictionary entry');
});

test('suggestions come from corrections made twice or more, and never repeat what the Dictionary has or you dismissed', () => {
  const tally = [
    { from: 'dakin', to: 'Daikin', count: 3, lastAt: '' },
    { from: 'okafor', to: 'Okafor', count: 2, lastAt: '' },
    { from: 'rum', to: 'run', count: 1, lastAt: '' },
    { from: 'sir', to: 'SEER', count: 2, lastAt: '' },
    { from: 'tx v', to: 'TXV', count: 2, lastAt: '' },
  ];
  const s = suggestionsFrom(tally, { vocabulary: [], replacements: [{ from: 'TX V', to: 'TXV' }] }, new Set(['sir\u0001SEER']));
  assert.deepEqual(s.map((x) => [x.kind, x.from, x.to, x.count]), [
    ['replacement', 'dakin', 'Daikin', 3],
    ['word', 'okafor', 'Okafor', 2],
  ]);
});

test('the live preview gets your Dictionary spelling (its engine takes no word list)', () => {
  assert.equal(spellLikeDictionary('the daikin unit for brenda okafor, daikinx', ['Daikin', 'Brenda Okafor']), 'the Daikin unit for Brenda Okafor, daikinx');
});

test('the built-in phrases cover HVAC terms, Daikin model numbers, numbers, punctuation and everyday sentences; names add their own', () => {
  const cats = new Set(BUILTIN_PHRASES.map((p) => p.category));
  for (const c of ['hvac', 'daikin', 'numbers', 'punctuation', 'sentences']) assert.ok(cats.has(c as never), c);
  assert.equal(new Set(BUILTIN_PHRASES.map((p) => p.id)).size, BUILTIN_PHRASES.length, 'unique ids');
  const names = namePhrases(['Brenda Okafor']);
  assert.equal(names.length, 2);
  assert.ok(names.every((p) => p.category === 'names' && p.text.includes('Brenda Okafor')));
});

// ---- The service, with stand-ins for the mic, the speech engine and settings ----

/** A recording `n` (0, 1, 2...) is n*50 ms longer than the last, so a stand-in engine knows which phrase it is. */
const clip = (n: number) => encodeWav(tone(0.6 + n * 0.05), RATE);
const clipIndex = (wav: Buffer) => Math.round((decodeWav(wav).pcm.length / 2 / RATE - 0.6) / 0.05);

class FakeSettings {
  s: Settings;
  constructor(patch: Partial<Settings> = {}) {
    this.s = makeSettings(patch);
  }
  get(): Settings {
    return this.s;
  }
  update(patch: Partial<Settings>): void {
    this.s = { ...this.s, ...patch };
  }
}

interface Rig {
  service: ImprovementService;
  store: VoiceStore;
  settings: FakeSettings;
  engines: { model: string; language: string; vocabulary: string[] }[];
  modelsDir: string;
  now: { t: number };
  mic: { busy: boolean; next: CaptureResult | null; started: number };
  recent: Map<string, { wav: Buffer; text: string }>;
  failStart: Set<string>;
  /** What each recording (by its order) really says, for the stand-in engine. */
  setTexts(list: string[]): void;
}

/** `heard[model][i]`: what that model hears for recording i. */
function rig(root: string, heard: Record<string, (expected: string, i: number) => string>, opts: { models?: string[]; current?: string; settings?: Partial<Settings> } = {}): Rig {
  const store = new VoiceStore(path.join(root, 'user-data'));
  const settings = new FakeSettings({ vocabulary: ['Daikin'], ...opts.settings });
  const engines: Rig['engines'] = [];
  const modelsDir = path.join(root, 'whisper', 'models');
  mkdirSync(modelsDir, { recursive: true });
  const models = opts.models ?? ['large-v3-turbo-q5_0', 'base.en'];
  for (const m of models) writeFileSync(path.join(modelsDir, `ggml-${m}.bin`), 'model');
  const now = { t: Date.parse('2026-11-04T12:00:00Z') };
  const mic = { busy: false, next: null as CaptureResult | null, started: 0 };
  const recent = new Map<string, { wav: Buffer; text: string }>();
  const failStart = new Set<string>();
  let texts: string[] = [];
  const deps: ImprovementDeps = {
    store,
    settings,
    createEngine: (setup) => {
      engines.push(setup);
      const hear = heard[setup.model] ?? heard['*'];
      return {
        transcribe: async (wav) => ({ text: hear(texts[clipIndex(wav)] ?? '', clipIndex(wav)), elapsedMs: 300 }),
        stop: async () => {},
      } satisfies CheckEngineHandle;
    },
    installedModels: () => models.filter((m) => existsSync(path.join(modelsDir, `ggml-${m}.bin`))),
    userModelsDir: () => modelsDir,
    currentModel: () => settings.get().whisperModel ?? opts.current ?? models[0],
    verifyEngine: async () => {
      const m = settings.get().whisperModel;
      if (m && failStart.has(m)) throw new Error(`whisper-server exited during startup:\n  bad model`);
    },
    liveEngine: () => 'Nemotron on your NVIDIA GPU',
    mic: {
      busy: () => mic.busy,
      start: async () => void mic.started++,
      stop: async () => mic.next,
      cancel: async () => {},
    },
    recentDictation: (id) => recent.get(id) ?? null,
    historyText: (id) => (id === 'h1' ? 'send the dakin quote' : null),
    forgetRecent: (id) => void recent.delete(id),
    notify: () => {},
    now: () => now.t,
  };
  const service = new ImprovementService(deps);
  return { service, store, settings, engines, modelsDir, now, mic, recent, failStart, setTexts: (list) => (texts = list) };
}

/** Records a sample for each phrase; the stand-in engine knows what was said from the clip's length. */
async function record(r: Rig, phrases: { text: string; mic?: string; place?: string }[]): Promise<void> {
  r.setTexts(phrases.map((p) => p.text));
  for (const [i, p] of phrases.entries()) {
    r.service.setLabels(p.mic ?? 'AirPods', p.place ?? 'Truck');
    await r.service.startRecording();
    const { pcm } = decodeWav(clip(i));
    r.mic.next = { pcm, sampleRate: RATE, durationMs: (pcm.length / 2 / RATE) * 1000, peak: 0.3 };
    await r.service.stopRecording({ id: `p-${i}`, text: p.text, category: 'hvac' });
  }
}

const PHRASES = BUILTIN_PHRASES.slice(0, 12).map((p, i) => ({ text: p.text, mic: i % 2 ? 'Headset' : 'AirPods', place: i % 3 ? 'Office' : 'Truck' }));

test('Voice Test recordings are saved with their text, mic and place, separate from dictation history', async (t) => {
  const root = tempDir(t);
  const r = rig(root, { '*': (e) => e });
  await record(r, [{ text: 'Check the superheat.', mic: 'Headset', place: 'Home' }]);
  const [s] = r.service.view().samples;
  assert.equal(s.text, 'Check the superheat.');
  assert.equal(s.mic, 'Headset');
  assert.equal(s.place, 'Home');
  assert.equal(s.source, 'phrase');
  assert.ok(existsSync(path.join(root, 'user-data', 'voice-test', 'audio', `${s.id}.wav`)));
  assert.equal(existsSync(path.join(root, 'user-data', 'history')), false, 'nothing goes into dictation history');
  // Dictation has the mic: Voice Test waits.
  r.mic.busy = true;
  await assert.rejects(r.service.startRecording(), /Dictation is using the microphone/);
  r.mic.busy = false;
  // Too short, or silent: not saved.
  await r.service.startRecording();
  r.mic.next = { pcm: Buffer.alloc(3200), sampleRate: RATE, durationMs: 100, peak: 0.3 };
  await assert.rejects(r.service.stopRecording({ id: 'p', text: 'x y', category: 'hvac' }), /too short/);
  await r.service.startRecording();
  r.mic.next = { pcm: Buffer.alloc(32000), sampleRate: RATE, durationMs: 1000, peak: 0 };
  await assert.rejects(r.service.stopRecording({ id: 'p', text: 'x y', category: 'hvac' }), /Nothing was heard/);
  assert.equal(r.service.view().samples.length, 1);
});

test('the improvement check reports word errors, names, numbers, delay, the worst misses, and scores for each mic and place', async (t) => {
  const root = tempDir(t);
  // With AirPods (every other recording), the current model mishears "Daikin" and drops numbers.
  const r = rig(root, { '*': (e, i) => (i % 2 === 0 ? e.replace(/Daikin/g, 'Dakin').replace(/\d+/g, '') : e) });
  await record(r, PHRASES);
  const result = await r.service.runCheck();
  assert.equal(result.score.samples, 12);
  assert.ok(result.score.wer > 0);
  assert.equal(result.byMic.Headset.wordErrors, 0);
  assert.ok(result.byMic.AirPods.wordErrors > 0);
  assert.deepEqual(Object.keys(result.byPlace).sort(), ['Office', 'Truck']);
  assert.ok(result.score.nameErrors > 0, 'Daikin (a Dictionary word) was misspelled');
  assert.ok(result.score.numberErrors > 0);
  assert.ok(result.worst.length > 0 && result.worst.every((w) => w.mic === 'AirPods'));
  assert.equal(result.score.delayMedianMs, 300);
  assert.equal(r.engines.length, 1, 'its own engine, with your Dictionary words');
  assert.deepEqual(r.engines[0].vocabulary, ['Daikin']);
  const v = r.service.improvementView();
  assert.equal(v.lastCheck?.id, result.id);
  assert.equal(v.history.length, 1);
  assert.equal(v.history[0].model, 'large-v3-turbo-q5_0');
});

test('comparing setups changes nothing, and recommends a switch only when another local model clearly wins', async (t) => {
  const root = tempDir(t);
  const r = rig(root, {
    'large-v3-turbo-q5_0': (e, i) => (i < 4 ? e.replace(/the/g, 'a') : e),
    'base.en': (e) => e,
    'small.en': (e) => e.replace(/the/g, 'a'),
  }, { models: ['large-v3-turbo-q5_0', 'base.en', 'small.en'] });
  await record(r, PHRASES);
  const before = JSON.stringify(r.settings.get());
  const c = await r.service.compare();
  assert.equal(JSON.stringify(r.settings.get()), before, 'nothing changed');
  assert.deepEqual(c.candidates.map((x) => x.label), ['Model base.en', 'Model small.en']);
  assert.equal(c.recommended, 0);
  assert.equal(c.candidates[0].better, true);
  assert.equal(c.candidates[1].better, false);
  assert.match(c.candidates[1].reason, /not clearly better/);
  // Before and after are both there.
  assert.ok(c.current.score.wer > c.candidates[0].result.score.wer);
  // Fewer than 10 samples: no comparison.
  const small = rig(tempDir(t), { '*': (e) => e });
  await record(small, PHRASES.slice(0, 5));
  await assert.rejects(small.service.compare(), /at least 10/);
});

test('switching keeps the old model for one-click rollback; a model that fails to start is undone', async (t) => {
  const root = tempDir(t);
  const r = rig(root, { 'large-v3-turbo-q5_0': (e) => e.replace(/the/g, 'a'), 'base.en': (e) => e });
  await record(r, PHRASES);
  await r.service.compare();
  let v = await r.service.switchTo(0);
  assert.equal(r.settings.get().whisperModel, 'base.en');
  assert.equal(v.previous?.label, 'large-v3-turbo-q5_0');
  assert.equal(v.previous?.model, null, 'it was "best installed"');
  assert.ok(v.installed.find((m) => m.name === 'large-v3-turbo-q5_0')?.previous, 'kept, marked for rollback');
  assert.ok(existsSync(path.join(r.modelsDir, 'ggml-large-v3-turbo-q5_0.bin')), 'the old model is never deleted by a switch');
  v = await r.service.rollback();
  assert.equal(r.settings.get().whisperModel, null);
  assert.equal(v.model, 'large-v3-turbo-q5_0');
  // A model that doesn't start: the setting goes back by itself.
  r.failStart.add('base.en');
  await assert.rejects(r.service.switchTo(0), /didn't start, so large-v3-turbo-q5_0 is still in use/);
  assert.equal(r.settings.get().whisperModel, null);
});

test('removing a model: only when you ask, never the one in use; the rollback goes with it', async (t) => {
  const root = tempDir(t);
  const r = rig(root, { 'large-v3-turbo-q5_0': (e) => e.replace(/the/g, 'a'), 'base.en': (e) => e });
  await record(r, PHRASES);
  await r.service.compare();
  await r.service.switchTo(0);
  assert.throws(() => r.service.removeModel('base.en'), /in use/);
  const v = r.service.removeModel('large-v3-turbo-q5_0');
  assert.equal(existsSync(path.join(r.modelsDir, 'ggml-large-v3-turbo-q5_0.bin')), false);
  assert.equal(v.previous, null);
  assert.throws(() => r.service.removeModel('../settings'), /Invalid/);
});

test('the monthly reminder: due a month after the last check (or first use), quiet after Remind me later, and it runs nothing', async (t) => {
  const root = tempDir(t);
  const r = rig(root, { '*': (e) => e });
  assert.equal(r.service.reminderDue(), false, 'not on day one');
  r.now.t += REMINDER_DAYS * 86_400_000;
  assert.equal(r.service.reminderDue(), true);
  assert.equal(r.engines.length, 0, 'being due starts no engine');
  r.service.snooze();
  assert.equal(r.service.reminderDue(), false);
  r.now.t += 8 * 86_400_000;
  assert.equal(r.service.reminderDue(), true);
  await record(r, PHRASES.slice(0, 2));
  await r.service.runCheck();
  assert.equal(r.service.reminderDue(), false, 'a check resets it');
});

test('Dictionary suggestions are saved only when you approve them', async (t) => {
  const root = tempDir(t);
  const r = rig(root, { '*': (e) => e });
  r.service.fixText('h1', 'send the Daikin quote');
  assert.equal(r.service.suggestions().length, 0, 'once is not a pattern');
  r.service.fixText('h1', 'send the Daikin quote');
  const [s] = r.service.suggestions();
  assert.deepEqual([s.kind, s.from, s.to], ['replacement', 'dakin', 'Daikin']);
  assert.deepEqual(r.settings.get().replacements, [], 'not saved yet');
  r.service.approve(s.id);
  assert.deepEqual(r.settings.get().replacements, [{ from: 'dakin', to: 'Daikin' }]);
  assert.equal(r.service.suggestions().length, 0);
  assert.equal(r.store.corrections().approved.length, 1);
  // Dismissed ones never come back.
  r.service.fixText('h1', 'send the Daikin quotes');
  r.service.fixText('h1', 'send the Daikin quotes');
  const [q] = r.service.suggestions();
  r.service.dismiss(q.id);
  r.service.fixText('h1', 'send the Daikin quotes');
  assert.equal(r.service.suggestions().length, 0);
  // Only the changed words are stored, never the dictation.
  const file = readFileSync(path.join(root, 'user-data', 'voice-test', 'corrections.json'), 'utf8');
  assert.doesNotMatch(file, /send the/);
});

test('Save This Mistake keeps a recent dictation only after you confirm, with your text', async (t) => {
  const root = tempDir(t);
  const r = rig(root, { '*': (e) => e });
  r.recent.set('h2', { wav: clip(3), text: 'order the dakin unit' });
  assert.equal(r.service.view().samples.length, 0, 'nothing is saved by just dictating');
  const s = r.service.saveMistake('h2', 'Order the Daikin unit.', 'Headset', 'Truck');
  assert.equal(s.source, 'mistake');
  assert.equal(s.heard, 'order the dakin unit');
  assert.equal(s.category, 'mistake');
  assert.equal(s.mic, 'Headset');
  assert.ok(s.durationMs > 700);
  assert.equal(r.recent.has('h2'), false, 'no longer held in memory');
  assert.equal(r.store.corrections().tally.find((x) => x.from === 'dakin')?.to, 'Daikin');
  assert.throws(() => r.service.saveMistake('gone', 'x', 'AirPods', 'Truck'), /no longer held/);
});

test('the library: edit, delete one, delete all; deleted samples leave future checks and exports', async (t) => {
  const root = tempDir(t);
  const r = rig(root, { '*': (e) => e });
  await record(r, PHRASES.slice(0, 3));
  const [a, b] = r.service.view().samples;
  r.service.edit(a.id, { text: 'Fixed text.', mic: 'Phone', place: 'Job site' });
  assert.deepEqual(r.service.view().samples.find((x) => x.id === a.id)!.mic, 'Phone');
  r.service.remove(b.id);
  assert.equal(existsSync(path.join(r.store.dir, 'audio', `${b.id}.wav`)), false);
  assert.ok(!r.service.exportFile().samples.some((x) => x.id === b.id), 'not exported');
  const check = await r.service.runCheck();
  assert.equal(check.score.samples, 2, 'not checked');
  r.service.removeAll();
  assert.equal(r.service.view().samples.length, 0);
  assert.equal(r.service.exportFile().samples.length, 0);
  assert.deepEqual(readdirSync(r.store.dir).includes('audio') ? readdirSync(path.join(r.store.dir, 'audio')) : [], []);
});

test('export and import move the Dictionary, approved corrections and Voice Test data to another PC, with the warning', async (t) => {
  const a = rig(tempDir(t), { '*': (e) => e }, { settings: { vocabulary: ['Daikin', 'Okafor'], replacements: [{ from: 'sir', to: 'SEER' }], snippets: [{ trigger: 'my sig', text: 'Thanks, Jamie' }] } });
  await record(a, PHRASES.slice(0, 3));
  a.service.setNames(['Brenda Okafor']);
  a.service.fixText('h1', 'send the Daikin quote');
  a.service.fixText('h1', 'send the Daikin quote');
  a.service.approve(a.service.suggestions()[0].id);
  const file = a.service.exportFile();
  assert.equal(file.format, EXPORT_FORMAT);
  assert.equal(file.warning, EXPORT_WARNING);
  assert.match(file.warning, /voice recordings/);
  const text = JSON.stringify(file);

  const b = rig(tempDir(t), { '*': (e) => e }, { settings: { vocabulary: ['Lennox'] } });
  const { summary } = b.service.previewImport(text);
  assert.deepEqual(summary, { samples: 3, words: 2, replacements: 2, snippets: 1, corrections: 1, names: 1 });
  assert.equal(b.service.view().samples.length, 0, 'a preview adds nothing');
  const added = b.service.importFile(parseExport(text));
  assert.equal(added.samples, 3);
  assert.deepEqual(b.settings.get().vocabulary, ['Lennox', 'Daikin', 'Okafor']);
  assert.deepEqual(b.settings.get().replacements.map((x) => x.from).sort(), ['dakin', 'sir']);
  assert.equal(b.service.view().names[0], 'Brenda Okafor');
  const [s] = b.service.view().samples;
  assert.deepEqual(b.store.audio(s.id), a.store.audio(s.id), 'the recordings come across exactly');
  assert.equal(b.service.importFile(parseExport(text)).samples, 0, 'importing twice adds nothing twice');
  assert.throws(() => parseExport('{"hello":1}'), /isn't an Updraft voice data file/);
});

// ---- Dictation: recent audio for Save This Mistake ----

test('recent dictations are held in memory only (2 hours) for Save This Mistake, and dropped with their history', async () => {
  const recorded: HistoryEntry[] = [];
  let clock = Date.parse('2026-11-04T12:00:00Z');
  const r = dictationRig({}, { history: { record: (e) => recorded.push(e) }, now: () => clock });
  r.stt.fallback = 'order the dakin unit';
  const c = new DictationController(r.deps);
  await holdHotkey(c, r.deps.settings());
  await drain(c);
  const [e] = recorded;
  const held = c.recent(e.id);
  assert.equal(held?.text, 'order the dakin unit');
  assert.equal(held?.wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(c.hasRecent(e.id), true);
  c.dropAudio(e.id);
  assert.equal(c.hasRecent(e.id), false, 'deleted from history: gone');
  await holdHotkey(c, r.deps.settings());
  await drain(c);
  clock += RECENT_AUDIO_MAX_AGE_MS + 1;
  assert.equal(c.recent(recorded[1].id), null, 'over 2 hours: gone');
});

test('while Voice Test records, the dictation hotkey waits instead of fighting over the mic', async () => {
  let voiceTest = true;
  const r = dictationRig({}, { micInUse: () => voiceTest });
  const c = new DictationController(r.deps);
  await holdHotkey(c, r.deps.settings());
  await drain(c);
  assert.equal(r.stt.calls.length, 0, 'no dictation was made');
  assert.ok(r.ui.shown.some((s) => s.kind === 'info' && /Voice Test/.test(s.text)));
  voiceTest = false;
  await holdHotkey(c, r.deps.settings());
  await drain(c);
  assert.equal(r.stt.calls.length, 1);
});

test('the improvement system changes no setting by itself', () => {
  // Nothing new in Settings is switched on; the model setting stays "best installed" until you switch.
  assert.equal(DEFAULT_SETTINGS.whisperModel, null);
  assert.equal(DEFAULT_SETTINGS.meetingSpeakerLabels, false);
});
