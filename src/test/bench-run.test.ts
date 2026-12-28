import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BenchError, dataFolder, defaultOutFile, parseBenchArgs } from '../bench/args';
import { formatComparison, formatResult } from '../bench/report';
import { fieldSummary, loadExtraClips, runBench, realEngine, type BenchEngine } from '../bench/run';
import { PACK_SAMPLE_RATE, PACK_SECONDS, silencePack } from '../bench/silence-pack';
import { formatTimingLine } from '../shared/bench-timings';
import { compareResults } from '../shared/bench-verdict';
import { VoiceStore } from '../main/improvement/voice-store';
import { decodeWav, encodeWav } from '../main/wav';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'bench-test-'));
const wavOf = (marker: number) => encodeWav(Buffer.alloc(32_000, marker), 16_000);

/** An engine that "hears" what a clip's table says. Clips are told apart by their first sample byte. */
class FakeBenchEngine implements BenchEngine {
  readonly name = 'fake engine (test)';
  readonly modelName = 'fake-model';
  calls = 0;
  started = false;
  stopped = false;
  constructor(private readonly hear: (wav: Buffer, call: number) => string, private readonly delay = () => 5) {}
  async start() {
    this.started = true;
  }
  async stop() {
    this.stopped = true;
  }
  async transcribe(wav: Buffer) {
    return { text: this.hear(wav, this.calls++), elapsedMs: this.delay() };
  }
}

function dataWithSamples(texts: string[]) {
  const dir = tmp();
  const store = new VoiceStore(dir);
  texts.forEach((text, i) => store.add({ text, category: 'hvac', phraseId: null, mic: 'Headset', place: 'Office', source: 'phrase', durationMs: 1000 }, wavOf(i + 1)));
  return dir;
}

const opts = (patch = {}) => ({ ...parseBenchArgs([]), runs: 3, label: 'test', ...patch });

test('the silence pack is six 5 second 16 kHz clips, and always the same bytes', () => {
  const a = silencePack();
  const b = silencePack();
  assert.deepEqual(a.map((c) => c.name), ['digital-silence', 'room-noise', 'pink-noise', 'fan-hum', 'keyboard-clicks', 'cough-burst']);
  for (const [i, clip] of a.entries()) {
    assert.ok(clip.wav.equals(b[i].wav), `${clip.name} must be identical every time`);
    const { pcm, sampleRate } = decodeWav(clip.wav);
    assert.equal(sampleRate, PACK_SAMPLE_RATE);
    assert.equal(pcm.length / 2, PACK_SAMPLE_RATE * PACK_SECONDS);
  }
  const peak = (wav: Buffer) => {
    const { pcm } = decodeWav(wav);
    let p = 0;
    for (let i = 0; i < pcm.length; i += 2) p = Math.max(p, Math.abs(pcm.readInt16LE(i)));
    return p / 32768;
  };
  assert.equal(peak(a[0].wav), 0);
  assert.ok(peak(a[1].wav) > 0 && peak(a[1].wav) < 0.02, 'room noise is quiet but not silent');
  assert.ok(peak(a[4].wav) > 0.1, 'clicks are loud');
  assert.ok(!a[1].wav.equals(a[2].wav));
  assert.ok(!silencePack(1)[1].wav.equals(a[1].wav), 'a different seed gives different noise');
});

test('a fake engine that hears everything right scores zero errors and no made-up text', async () => {
  const dir = dataWithSamples(['check the condenser', 'replace the capacitor']);
  try {
    const texts = ['check the condenser', 'replace the capacitor'];
    const engine = new FakeBenchEngine((wav) => (wav.length === 32_044 ? texts[wav[44] - 1] ?? '' : ''));
    const { result } = await runBench(opts(), dir, { createEngine: () => engine });
    assert.equal(result.median.samples, 2);
    assert.equal(result.median.wordErrors, 0);
    assert.equal(result.median.silentClipFailures, 0);
    assert.equal(result.median.silence.clips, 6);
    assert.equal(result.runs.length, 3);
    assert.ok(engine.started && engine.stopped);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('text out of the silence clips is counted as made-up text and the clips are named', async () => {
  const dir = dataWithSamples(['check the condenser']);
  try {
    const silent = new Set(silencePack().map((c) => c.wav.length));
    const names = silencePack();
    const engine = new FakeBenchEngine((wav) => {
      if (!silent.has(wav.length)) return 'check the condenser';
      const clip = names.find((c) => c.wav.equals(wav))!;
      if (clip.name === 'keyboard-clicks') return 'Thank you.';
      if (clip.name === 'fan-hum') return '   '; // blank after trimming: fine
      return '';
    });
    const { result } = await runBench(opts({ runs: 1 }), dir, { createEngine: () => engine });
    assert.equal(result.median.silentClipFailures, 1);
    assert.deepEqual(result.median.silence.failed, ['keyboard-clicks']);
    assert.match(formatResult(result), /1 made up text: keyboard-clicks/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the saved result has scores and timings only: no expected text, no heard text', async () => {
  const phrase = 'Quote the Zebrowski job for the quokka';
  const dir = dataWithSamples([phrase]);
  try {
    const engine = new FakeBenchEngine(() => 'quote the zebra job for the quokka');
    const { result, localWorst } = await runBench(opts({ runs: 1 }), dir, { createEngine: () => engine });
    const json = JSON.stringify(result) + formatResult(result);
    for (const word of ['Zebrowski', 'quokka', 'zebra', 'Quote']) assert.ok(!json.includes(word), `result must not hold "${word}"`);
    assert.ok(result.median.wordErrors > 0);
    assert.ok(localWorst.length > 0 && localWorst[0].expected.includes('Zebrowski'), 'worst misses (with words) exist only as the local extra');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the middle of three runs is reported, and the spread across runs', async () => {
  const dir = dataWithSamples(['alpha bravo charlie delta echo foxtrot golf hotel india juliet']);
  try {
    // Run 1: 3 wrong words, run 2: 1 wrong, run 3: 2 wrong. The middle is run 3 (2 wrong).
    const wrong = [3, 1, 2];
    let call = -1;
    const engine = new FakeBenchEngine((wav) => {
      if (wav.length !== 32_044) return '';
      call++;
      // call 0 is the warm-up; calls 1..3 are the three runs' real clips (each run also warms up first).
      const run = Math.floor(call / 2);
      if (call % 2 === 0) return 'ignored';
      return ['alpha bravo charlie delta echo foxtrot golf hotel india juliet'.split(' ').map((w, i) => (i < wrong[run] ? 'x' : w)).join(' ')][0];
    });
    const { result } = await runBench(opts(), dir, { createEngine: () => engine });
    assert.deepEqual(result.runs.map((r) => r.wordErrors), [3, 1, 2]);
    assert.equal(result.median.wordErrors, 2);
    assert.equal(result.spread.werPoints, 20);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('engine errors on real clips count as failed clips', async () => {
  const dir = dataWithSamples(['check the condenser', 'replace the capacitor']);
  try {
    const engine = new FakeBenchEngine((wav) => {
      if (wav.length === 32_044 && wav[44] === 2) throw new Error('engine stopped');
      return 'check the condenser';
    });
    const { result } = await runBench(opts({ runs: 1 }), dir, { createEngine: () => engine });
    assert.equal(result.median.failedSamples, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--extra WAV + .txt pairs are used; a WAV with no text is skipped; the kind comes from the file name prefix', async () => {
  const data = tmp();
  const extra = tmp();
  try {
    writeFileSync(path.join(extra, 'numbers-01.wav'), wavOf(7));
    writeFileSync(path.join(extra, 'numbers-01.txt'), 'it is 72 degrees\n');
    writeFileSync(path.join(extra, 'plain.wav'), wavOf(8));
    writeFileSync(path.join(extra, 'plain.txt'), 'hello there');
    writeFileSync(path.join(extra, 'lonely.wav'), wavOf(9));
    const loaded = loadExtraClips(extra);
    assert.equal(loaded.clips.length, 2);
    assert.equal(loaded.skipped, 1);
    assert.deepEqual(loaded.clips.map((c) => c.sample.category), ['numbers', 'sentences']);
    const engine = new FakeBenchEngine(() => 'it is 72 degrees');
    const { result } = await runBench(opts({ runs: 1, extra }), data, { createEngine: () => engine });
    assert.equal(result.median.samples, 2);
    assert.deepEqual(Object.keys(result.median.byCategory).sort(), ['numbers', 'sentences']);
    assert.throws(() => loadExtraClips(path.join(extra, 'nope')), BenchError);
  } finally {
    rmSync(data, { recursive: true, force: true });
    rmSync(extra, { recursive: true, force: true });
  }
});

test('settings.json supplies the model, language and Dictionary; --setting changes them for one run', async () => {
  const dir = dataWithSamples(['check the condenser']);
  try {
    writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ whisperModel: 'small.en', language: 'en', vocabulary: ['Daikin', 'Okafor'], replacements: [{ from: 'dakin', to: 'Daikin' }] }));
    let seen: unknown;
    const make = (setup: unknown) => {
      seen = setup;
      return new FakeBenchEngine(() => 'check the condenser');
    };
    const { result } = await runBench(opts({ runs: 1 }), dir, { createEngine: make });
    assert.deepEqual(seen, { dir: null, model: 'small.en', language: 'en', threads: 4, vocabulary: ['Daikin', 'Okafor'], retryOnCrash: true, speechEngine: 'whisper' });
    assert.equal(result.engine.dictionaryWords, 2);
    assert.equal(result.engine.replacements, 1);
    await runBench(opts({ runs: 1, settings: { model: 'base.en', threads: '8', vocabulary: 'A, B' } }), dir, { createEngine: make });
    assert.deepEqual(seen, { dir: null, model: 'base.en', language: 'en', threads: 8, vocabulary: ['A', 'B'], retryOnCrash: true, speechEngine: 'whisper' });
    await runBench(opts({ runs: 1, settings: { whisperRetryOnCrash: 'false' } }), dir, { createEngine: make });
    assert.equal((seen as { retryOnCrash?: boolean }).retryOnCrash, false);
    // Fluid Speech Pro: from the --setting switch (the bench measures it alone, no Whisper fallback).
    await runBench(opts({ runs: 1, settings: { speechEngine: 'parakeet' } }), dir, { createEngine: make });
    assert.equal((seen as { speechEngine?: string }).speechEngine, 'parakeet');
    await assert.rejects(runBench(opts({ runs: 1, settings: { speechEngine: 'fast' } }), dir, { createEngine: make }), /speechEngine needs whisper or parakeet/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('with no recordings the bench says what to do, in words', async () => {
  const dir = tmp();
  try {
    await assert.rejects(runBench(opts(), dir, { createEngine: () => new FakeBenchEngine(() => '') }), (e: Error) => e instanceof BenchError && /No Voice Test recordings found/.test(e.message) && /--extra/.test(e.message));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing engine fails with a clear message, not a stack trace', () => {
  const dir = tmp();
  try {
    assert.throws(
      () => realEngine({ dir, model: null, language: 'en', threads: 4, vocabulary: [] }),
      (e: Error) => e instanceof BenchError && e.message.startsWith(`Speech engine not found at ${dir}`) && !/\n\s+at /.test(e.message),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('command-line options: defaults, repeatable --setting, and clear errors', () => {
  const o = parseBenchArgs(['--label', 'flash attention!', '--setting', 'threads=8', '--setting', 'language=en', '--model', 'base.en', '--field-days', '14']);
  assert.equal(o.runs, 3);
  assert.equal(o.label, 'flash-attention');
  assert.deepEqual(o.settings, { threads: '8', language: 'en', model: 'base.en' });
  assert.equal(o.fieldDays, 14);
  assert.throws(() => parseBenchArgs(['--setting', 'flash=on']), /doesn't know a setting called "flash"/);
  assert.throws(() => parseBenchArgs(['--setting', 'nonsense']), /key=value/);
  assert.throws(() => parseBenchArgs(['--runs', '0']), /whole number of at least 1/);
  assert.throws(() => parseBenchArgs(['--bogus']), BenchError);
  assert.throws(() => parseBenchArgs(['--against', 'x.json']), /--compare/);
});

test('the data folder and the default result file are where the app and the docs say', () => {
  const none = () => false;
  assert.equal(dataFolder({ APPDATA: 'C:\\Users\\w\\AppData\\Roaming' }, 'win32', 'C:\\Users\\w', none), 'C:\\Users\\w\\AppData\\Roaming\\updraft');
  assert.equal(dataFolder({}, 'darwin', '/Users/w', none), '/Users/w/Library/Application Support/updraft');
  // Before the app has moved it, the bench reads the old folder.
  const onlyOld = (p: string) => p.endsWith('wisper-clone');
  assert.equal(dataFolder({ APPDATA: 'C:\\Users\\w\\AppData\\Roaming' }, 'win32', 'C:\\Users\\w', onlyOld), 'C:\\Users\\w\\AppData\\Roaming\\wisper-clone');
  assert.equal(dataFolder({}, 'darwin', '/Users/w', onlyOld), '/Users/w/Library/Application Support/wisper-clone');
  assert.equal(dataFolder({ UPDRAFT_USER_DATA_DIR: '/x' }, 'linux', '/h'), '/x');
  assert.equal(defaultOutFile('/d', 'base', new Date('2026-11-06T10:20:30Z')), path.join('/d', 'bench', '2026-11-06_102030-base.json'));
});

test('the real-dictation summary reads the log, only the last N days', () => {
  const dir = tmp();
  try {
    mkdirSync(path.join(dir, 'logs'));
    const t = { outcome: 'pasted' as const, engine: 'e', keyDownToMicMs: 1, recordMs: 1, recorderStopMs: 1, wavEncodeMs: 1, transcribeMs: 300, cleanupMs: null, transformMs: null, pasteMs: 1, pasteRestoreDelayMs: 250, releaseToDoneMs: 700, releaseToTextMsEstimate: 450, words: 5 };
    writeFileSync(
      path.join(dir, 'logs', 'main.log'),
      [`2026-10-01T09:00:00.000Z INFO  ${formatTimingLine(t)}`, `2026-11-05T09:00:00.000Z INFO  ${formatTimingLine({ ...t, transcribeMs: 500 })}`].join('\n'),
    );
    const f = fieldSummary(dir, 14, new Date('2026-11-06T00:00:00Z'));
    assert.equal(f.summary.dictations, 1);
    assert.equal(f.summary.stages.transcribeMs.p50, 500);
    assert.equal(fieldSummary(dir, 60, new Date('2026-11-06T00:00:00Z')).summary.dictations, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the comparison table prints the verdict', async () => {
  const dir = dataWithSamples(['check the condenser']);
  try {
    const mk = async (said: string) => (await runBench(opts({ runs: 1 }), dir, { createEngine: () => new FakeBenchEngine(() => said) })).result;
    const good = await mk('check the condenser');
    const bad = await mk('check the');
    const text = formatComparison(good, bad, compareResults(good, bad));
    assert.match(text, /VERDICT: DROP \(rule: word errors\)/);
    assert.match(text, /npm run typecheck/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
