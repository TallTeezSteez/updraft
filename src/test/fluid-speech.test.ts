import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseBenchArgs } from '../bench/args';
import { normalizeSettings } from '../main/settings';
import { CATALOG, FLUID_ITEM_ID } from '../main/models/catalog';
import {
  chooseFinalEngine,
  FLUID_LANGUAGES,
  RESTART_COOLDOWN_MS,
  shouldStart,
  SpeechEngineSwitch,
  type ChoiceInput,
  type FinalEngine,
} from '../main/stt/engine-switch';
import {
  FLUID_DIR_NAME,
  FLUID_FILES,
  fluidModelDir,
  hotwordsFor,
  MAX_HOTWORDS,
  PARAKEET_MAX_SECONDS,
  ParakeetProvider,
  parseFinalLine,
  transcribeRequest,
  unfitAudio,
  type ParakeetState,
} from '../main/stt/parakeet';
import type { SttProvider, Transcript } from '../main/stt/provider';
import { encodeWav } from '../main/wav';
import { DEFAULT_SETTINGS, type SpeechEngine } from '../shared/settings';
import { tempDir, tone } from './helpers';

// Fluid Speech Pro (speechEngine 'parakeet', off by default) for the final text, with Whisper as the way back.

const wav16k = (seconds: number) => encodeWav(tone(seconds), 16_000);

test('the speech engine setting is Whisper by default, and only a known name is kept', () => {
  assert.equal(DEFAULT_SETTINGS.speechEngine, 'whisper');
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS }).speechEngine, 'whisper');
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, speechEngine: 'parakeet' }).speechEngine, 'parakeet');
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, speechEngine: 'fast' as unknown as SpeechEngine }).speechEngine, 'whisper');
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, speechEngine: undefined as unknown as SpeechEngine }).speechEngine, 'whisper');
});

test('engine lines are parsed and checked', () => {
  assert.deepEqual(parseFinalLine('{"type":"ready","mode":"final","provider":"cuda","threads":2,"loadMs":812,"warmMs":40}'), { type: 'ready', provider: 'cuda', loadMs: 812, warmMs: 40 });
  assert.deepEqual(parseFinalLine('{"type":"ready","provider":"weird"}'), { type: 'ready', provider: 'cpu', loadMs: 0, warmMs: 0 });
  assert.deepEqual(parseFinalLine('{"type":"result","id":"3","text":"Hello there.","ms":61}'), { type: 'result', id: '3', text: 'Hello there.', ms: 61 });
  assert.deepEqual(parseFinalLine('{"type":"error","id":"4","stage":"transcribe","message":"boom"}'), { type: 'error', id: '4', stage: 'transcribe', message: 'boom' });
  assert.deepEqual(parseFinalLine('{"type":"error","stage":"input","message":"bad"}'), { type: 'error', id: null, stage: 'input', message: 'bad' });
  assert.equal(parseFinalLine('{"type":"result","id":3,"text":"x"}'), null, 'an id must be a string');
  assert.equal(parseFinalLine('{"type":"text","text":"x"}'), null);
  assert.equal(parseFinalLine('not json'), null);
  assert.equal(parseFinalLine('null'), null);
  assert.equal(parseFinalLine(JSON.stringify({ type: 'error', message: 'x'.repeat(1000) }))!.type, 'error');
  assert.equal((parseFinalLine(JSON.stringify({ type: 'error', message: 'x'.repeat(1000) })) as { message: string }).message.length, 300);
});

test('a request is one JSON line with base64 PCM and the words to boost', () => {
  const pcm = Buffer.from([1, 2, 3, 4]);
  const line = transcribeRequest('9', pcm, ['Updraft']);
  assert.ok(line.endsWith('\n'));
  assert.equal(line.indexOf('\n'), line.length - 1, 'exactly one line');
  const msg = JSON.parse(line) as { type: string; id: string; pcm: string; hotwords: string[] };
  assert.deepEqual(msg, { type: 'transcribe', id: '9', pcm: pcm.toString('base64'), hotwords: ['Updraft'] });
});

test('the hotword list is the Dictionary words: trimmed, no blanks or repeats, capped', () => {
  assert.deepEqual(hotwordsFor(['  Updraft ', '', 'updraft', 'Nemotron', 'New\n York', '   ']), ['Updraft', 'Nemotron', 'New York']);
  assert.deepEqual(hotwordsFor([]), []);
  const many = Array.from({ length: MAX_HOTWORDS + 50 }, (_, i) => `word${i}`);
  assert.equal(hotwordsFor(many).length, MAX_HOTWORDS);
  assert.equal(hotwordsFor(many)[0], 'word0');
});

test('only 16 kHz WAVs up to 30 seconds go to Fluid Speech Pro', () => {
  assert.equal(unfitAudio(wav16k(2)), null);
  assert.equal(unfitAudio(wav16k(PARAKEET_MAX_SECONDS)), null);
  assert.match(unfitAudio(wav16k(PARAKEET_MAX_SECONDS + 1))!, /longer than 30 s/);
  assert.match(unfitAudio(encodeWav(Buffer.alloc(4800), 48_000))!, /48000 Hz/);
  assert.match(unfitAudio(Buffer.from('nope'))!, /isn't a WAV/);
});

const base: ChoiceInput = { setting: 'parakeet', language: 'en', installed: true, state: 'ready', unfit: null };

test('the fallback choice: Whisper unless Fluid Speech Pro is chosen, installed, ready and fits', () => {
  assert.deepEqual(chooseFinalEngine(base), { use: 'parakeet' });
  assert.deepEqual(chooseFinalEngine({ ...base, setting: 'whisper' }), { use: 'whisper', why: null }, 'the default says nothing in the log');
  const why = (patch: Partial<ChoiceInput>) => {
    const c = chooseFinalEngine({ ...base, ...patch });
    assert.equal(c.use, 'whisper');
    return (c as { why: string }).why;
  };
  assert.match(why({ installed: false }), /not installed/);
  assert.match(why({ state: 'starting' }), /still loading/);
  assert.match(why({ state: 'failed' }), /failed to start/);
  assert.match(why({ state: 'off' }), /not running/);
  assert.match(why({ unfit: 'the dictation is longer than 30 s (41 s)' }), /longer than 30 s/);
  assert.match(why({ language: 'ja' }), /language "ja"/);
  assert.match(why({ language: 'auto' }), /language "auto"/);
  for (const language of ['es', 'de', 'fr', 'uk']) assert.deepEqual(chooseFinalEngine({ ...base, language }), { use: 'parakeet' });
  assert.equal(FLUID_LANGUAGES.length, 25);
});

test('a failed start is tried again only after the cooldown', () => {
  assert.equal(shouldStart('off', 0, 1000), true);
  assert.equal(shouldStart('starting', 0, 1000), false);
  assert.equal(shouldStart('ready', 0, 1000), false);
  assert.equal(shouldStart('failed', 1000, 1000 + RESTART_COOLDOWN_MS - 1), false);
  assert.equal(shouldStart('failed', 1000, 1000 + RESTART_COOLDOWN_MS), true);
});

class FakeWhisper implements SttProvider {
  name = 'whisper.cpp (fake)';
  calls = 0;
  started = 0;
  async start(): Promise<void> {
    this.started++;
  }
  async transcribe(): Promise<Transcript> {
    this.calls++;
    return { text: 'from whisper', elapsedMs: 1 };
  }
  async stop(): Promise<void> {}
}

class FakeFluid implements FinalEngine {
  name = 'Fluid Speech Pro (fake)';
  state: ParakeetState = 'off';
  failedAt = 0;
  calls = 0;
  starts = 0;
  stops = 0;
  fail = false;
  startFails = false;
  async start(): Promise<void> {
    this.starts++;
    if (this.startFails) {
      this.state = 'failed';
      throw new Error('no model');
    }
    this.state = 'ready';
  }
  async transcribe(): Promise<Transcript> {
    this.calls++;
    if (this.fail) throw new Error('engine said no');
    return { text: 'from fluid', elapsedMs: 1 };
  }
  async stop(): Promise<void> {
    this.stops++;
    this.state = 'off';
  }
}

function rig(setting: SpeechEngine, opts: { installed?: boolean; language?: string } = {}) {
  const whisper = new FakeWhisper();
  const fluid = new FakeFluid();
  const logs: string[] = [];
  const sw = new SpeechEngineSwitch({
    whisper,
    parakeet: fluid,
    setting: () => setting,
    language: () => opts.language ?? 'en',
    installed: () => opts.installed ?? true,
  });
  return { whisper, fluid, sw, logs };
}

/** Runs fn with console.log/warn captured. */
async function quietly<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const { log, warn } = console;
  const lines: string[] = [];
  console.log = (...a: unknown[]) => lines.push(a.join(' '));
  console.warn = (...a: unknown[]) => lines.push(a.join(' '));
  try {
    return { result: await fn(), lines };
  } finally {
    console.log = log;
    console.warn = warn;
  }
}

test('with Whisper chosen the switch never touches Fluid Speech Pro', async () => {
  const r = rig('whisper');
  await r.sw.start();
  const { result, lines } = await quietly(() => r.sw.transcribe(wav16k(1)));
  assert.equal(result.text, 'from whisper');
  assert.equal(r.whisper.started, 1);
  assert.deepEqual([r.fluid.starts, r.fluid.calls], [0, 0]);
  assert.deepEqual(lines, [], 'nothing new in the log');
  assert.equal(r.sw.name, 'whisper.cpp (fake)');
});

test('with Fluid Speech Pro chosen: it loads in the background, the first dictation never waits for it', async () => {
  const r = rig('parakeet');
  r.fluid.start = async function () {
    this.starts++;
    this.state = 'starting'; // still loading
  };
  const { result, lines } = await quietly(async () => {
    await r.sw.start();
    return r.sw.transcribe(wav16k(1));
  });
  assert.equal(result.text, 'from whisper');
  assert.equal(r.fluid.calls, 0);
  assert.ok(lines.some((l) => /using Whisper for this dictation: Fluid Speech Pro is still loading/.test(l)));
  assert.ok(lines.every((l) => !l.includes('from whisper')), 'no text in the log');
});

test('once ready it makes the text; an error sends that dictation to Whisper', async () => {
  const r = rig('parakeet');
  await quietly(() => r.sw.start());
  assert.equal(r.fluid.state, 'ready');
  assert.equal((await r.sw.transcribe(wav16k(1))).text, 'from fluid');
  assert.equal(r.sw.name, 'Fluid Speech Pro (fake)');
  r.fluid.fail = true;
  const { result, lines } = await quietly(() => r.sw.transcribe(wav16k(1)));
  assert.equal(result.text, 'from whisper');
  assert.ok(lines.some((l) => /Fluid Speech Pro failed \(engine said no\); using Whisper/.test(l)));
  assert.equal(r.sw.name, 'whisper.cpp (fake)');
});

test('a crash mid-dictation: Whisper answers at once, and Fluid Speech Pro restarts in the background', async () => {
  const r = rig('parakeet');
  await quietly(() => r.sw.start());
  const starts = r.fluid.starts;
  r.fluid.transcribe = async function () {
    this.calls++;
    this.state = 'off'; // the engine went away
    throw new Error('Fluid Speech Pro stopped mid-request (code 1)');
  };
  const { result, lines } = await quietly(() => r.sw.transcribe(wav16k(1)));
  assert.equal(result.text, 'from whisper');
  assert.equal(r.whisper.calls, 1);
  assert.equal(r.fluid.starts, starts + 1, 'a fresh copy is loading for the next dictation');
  assert.ok(lines.some((l) => /stopped mid-request/.test(l)));
});

test('too long, not installed, or another language: Whisper, and Fluid Speech Pro is not loaded for nothing', async () => {
  const long = rig('parakeet');
  await quietly(() => long.sw.start());
  assert.equal((await quietly(() => long.sw.transcribe(wav16k(PARAKEET_MAX_SECONDS + 2)))).result.text, 'from whisper');
  assert.equal(long.fluid.calls, 0);

  const missing = rig('parakeet', { installed: false });
  await quietly(() => missing.sw.start());
  assert.equal((await quietly(() => missing.sw.transcribe(wav16k(1)))).result.text, 'from whisper');
  assert.equal(missing.fluid.starts, 0);

  const japanese = rig('parakeet', { language: 'ja' });
  await quietly(() => japanese.sw.start());
  assert.equal((await quietly(() => japanese.sw.transcribe(wav16k(1)))).result.text, 'from whisper');
  assert.equal(japanese.fluid.starts, 0);
});

test('a failed start falls back to Whisper and is not retried on every dictation', async () => {
  const r = rig('parakeet');
  r.fluid.startFails = true;
  r.fluid.failedAt = Date.now();
  await quietly(async () => {
    await r.sw.start();
    await new Promise((res) => setImmediate(res));
  });
  r.fluid.failedAt = Date.now();
  const starts = r.fluid.starts;
  const { result } = await quietly(() => r.sw.transcribe(wav16k(1)));
  assert.equal(result.text, 'from whisper');
  assert.equal(r.fluid.starts, starts, 'inside the cooldown: no new start');
});

test('switching back to Whisper stops Fluid Speech Pro', async () => {
  let setting: SpeechEngine = 'parakeet';
  const whisper = new FakeWhisper();
  const fluid = new FakeFluid();
  const sw = new SpeechEngineSwitch({ whisper, parakeet: fluid, setting: () => setting, language: () => 'en', installed: () => true });
  await quietly(() => sw.start());
  assert.equal(fluid.state, 'ready');
  setting = 'whisper';
  sw.apply();
  assert.equal(fluid.stops, 1);
  assert.equal(fluid.state, 'off');
});

test('the catalog item matches the folder and files the engine needs, with the credit FluidVoice asks for', () => {
  const item = CATALOG.find((i) => i.id === FLUID_ITEM_ID)!;
  assert.ok(item);
  assert.deepEqual(item.platforms.sort(), ['darwin', 'win32']);
  assert.equal(item.selectable, false);
  assert.deepEqual(item.present.map((p) => p.path), FLUID_FILES.map((f) => `${FLUID_DIR_NAME}/${f}`));
  assert.ok(item.files.every((f) => f.root === 'live' && f.to.startsWith(`${FLUID_DIR_NAME}/`)));
  for (const f of FLUID_FILES.filter((x) => x.endsWith('.data'))) {
    assert.ok(item.files.some((x) => x.to === `${FLUID_DIR_NAME}/${f}`), `${f} sits next to its graph`);
  }
  assert.match(item.notice!.text, /Fluid Speech Pro by FluidVoice/);
  assert.match(item.notice!.text, /CC BY 4\.0/);
  assert.match(item.files[0].url, /\/resolve\/fa588e9f87f1b9ad0ca2e2d8f7eaf84dc3803581\//);
});

test('the model folder counts as installed only with every file', (t) => {
  const dir = tempDir(t);
  const d = path.join(dir, FLUID_DIR_NAME);
  mkdirSync(d);
  for (const f of FLUID_FILES.slice(1)) writeFileSync(path.join(d, f), 'x');
  assert.equal(fluidModelDir(dir), null);
  writeFileSync(path.join(d, FLUID_FILES[0]), 'x');
  assert.equal(fluidModelDir(dir), d);
});

test('the bench takes speechEngine as a setting', () => {
  assert.equal(parseBenchArgs(['--setting', 'speechEngine=parakeet']).settings.speechEngine, 'parakeet');
});

// --- The provider against a stand-in engine (a Node script that speaks the same protocol). ---

type Mode = 'ok' | 'crash-once' | 'error' | 'die-at-start' | 'crash-always' | 'hang';

function fakeEngine(t: TestContext, mode: Mode): { exe: string; model: string; seen(): { hotwords: string[]; samples: number }[]; starts(): number } {
  const dir = tempDir(t);
  const model = path.join(dir, 'model');
  mkdirSync(model);
  const seenFile = path.join(dir, 'seen.jsonl');
  const startsFile = path.join(dir, 'starts');
  const script = `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const mode = ${JSON.stringify(mode)};
fs.appendFileSync(${JSON.stringify(startsFile)}, 'x');
const args = process.argv.slice(2);
if (!args.includes('--final') || args[args.indexOf('--model') + 1] !== ${JSON.stringify(model)}) process.exit(9);
if (mode === 'die-at-start') {
  console.log(JSON.stringify({ type: 'error', stage: 'load', message: 'no model here' }));
  process.exit(2);
}
console.log(JSON.stringify({ type: 'ready', mode: 'final', provider: args[args.indexOf('--provider') + 1], loadMs: 5, warmMs: 1 }));
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(seenFile)}, JSON.stringify({ hotwords: m.hotwords, samples: Buffer.from(m.pcm, 'base64').length / 2 }) + '\\n');
  const n = fs.readFileSync(${JSON.stringify(seenFile)}, 'utf8').trim().split('\\n').length;
  if (mode === 'crash-always' || (mode === 'crash-once' && n === 1)) process.exit(1);
  if (mode === 'hang') return;
  if (mode === 'error') return console.log(JSON.stringify({ type: 'error', id: m.id, stage: 'transcribe', message: 'bad audio' }));
  console.log(JSON.stringify({ type: 'result', id: m.id, text: ' Hello there. ', ms: 7 }));
});
`;
  const exe = path.join(dir, 'live-engine');
  writeFileSync(exe, script);
  chmodSync(exe, 0o755);
  return {
    exe,
    model,
    seen: () => (existsSync(seenFile) ? readFileSync(seenFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { hotwords: string[]; samples: number }) : []),
    starts: () => (existsSync(startsFile) ? readFileSync(startsFile, 'utf8').length : 0),
  };
}

const skip = process.platform === 'win32' ? 'uses a script as the engine' : false;

function provider(t: TestContext, e: { exe: string; model: string }, words: string[] = ['Updraft', 'updraft', ' Nemotron '], retryOnCrash?: boolean) {
  const p = new ParakeetProvider({
    retryOnCrash,
    exe: () => e.exe,
    modelDir: () => e.model,
    device: () => ({ provider: 'cpu', cudaDir: null, threads: 2 }),
    hotwords: () => words,
    label: 'fluid-test',
  });
  t.after(() => p.stop());
  return p;
}

test('the provider loads, sends the audio and the Dictionary words, and returns cleaned text', { skip }, async (t) => {
  const e = fakeEngine(t, 'ok');
  const p = provider(t, e);
  const { result } = await quietly(() => p.transcribe(wav16k(1)));
  assert.equal(result.text, 'Hello there.');
  assert.equal(p.state, 'ready');
  assert.match(p.name, /Fluid Speech Pro \(CPU/);
  assert.deepEqual(e.seen(), [{ hotwords: ['Updraft', 'Nemotron'], samples: 16_000 }]);
});

test('in the app a crash is not retried: the error comes back at once, and the engine is ready to restart', { skip }, async (t) => {
  const e = fakeEngine(t, 'crash-once');
  const p = provider(t, e);
  await assert.rejects(quietly(() => p.transcribe(wav16k(1))), /stopped mid-request/);
  assert.equal(e.starts(), 1, 'no reload while the dictation waits');
  assert.equal(p.state, 'off');
  assert.equal((await quietly(() => p.transcribe(wav16k(1)))).result.text, 'Hello there.', 'the next one starts a fresh copy');
});

test('a stuck engine is stopped at the timeout and can be started again right away', { skip }, async (t) => {
  const e = fakeEngine(t, 'hang');
  const p = new ParakeetProvider({ exe: () => e.exe, modelDir: () => e.model, device: () => ({ provider: 'cpu', cudaDir: null, threads: 2 }), hotwords: () => [], requestTimeoutMs: 300 });
  t.after(() => p.stop());
  await assert.rejects(quietly(() => p.transcribe(wav16k(1))), /took too long/);
  assert.equal(p.state, 'off');
});

test('with retryOnCrash (the bench), a crashed engine is restarted and the same audio sent once more', { skip }, async (t) => {
  const e = fakeEngine(t, 'crash-once');
  const p = provider(t, e, undefined, true);
  const { result, lines } = await quietly(() => p.transcribe(wav16k(1)));
  assert.equal(result.text, 'Hello there.');
  assert.equal(e.starts(), 2);
  assert.equal(e.seen().length, 2);
  assert.ok(lines.some((l) => /restarting it and sending once more/.test(l)));
});

test('the provider resends only once, and never after an error answer', { skip }, async (t) => {
  const crashing = fakeEngine(t, 'crash-always');
  await assert.rejects(quietly(() => provider(t, crashing, undefined, true).transcribe(wav16k(1))), /stopped mid-request/);
  assert.equal(crashing.seen().length, 2);

  const refusing = fakeEngine(t, 'error');
  await assert.rejects(quietly(() => provider(t, refusing, undefined, true).transcribe(wav16k(1))), /transcribe error: bad audio/);
  assert.equal(refusing.seen().length, 1);
  assert.equal(refusing.starts(), 1);
});

test('a start that fails is reported with the engine\'s reason, and marks the provider failed', { skip }, async (t) => {
  const e = fakeEngine(t, 'die-at-start');
  const p = provider(t, e);
  await assert.rejects(p.start(), /load: no model here/);
  assert.equal(p.state, 'failed');
  assert.ok(p.failedAt > 0);
});

test('missing program or model: a plain reason, and nothing is started', async (t) => {
  const none = new ParakeetProvider({ exe: () => null, modelDir: () => '/x', device: () => ({ provider: 'cpu', cudaDir: null, threads: 2 }), hotwords: () => [] });
  t.after(() => none.stop());
  await assert.rejects(none.start(), /live engine program is not installed/);
  const noModel = new ParakeetProvider({ exe: () => '/x', modelDir: () => null, device: () => ({ provider: 'cpu', cudaDir: null, threads: 2 }), hotwords: () => [] });
  t.after(() => noModel.stop());
  await assert.rejects(noModel.start(), /not installed/);
});
