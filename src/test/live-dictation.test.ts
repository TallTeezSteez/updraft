import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tailOf } from '../shared/live-protocol';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { DictationController, type LiveHooks } from '../main/dictation';
import { liveBounds, pillBounds } from '../main/pill-layout';
import { chooseEngine, type ChooseDeps } from '../main/live/choose';
import { keepsUp, type LiveEngine, type LiveSession, type ReadyInfo } from '../main/live/engines';
import { LiveDictation, type LiveView } from '../main/live/live-dictation';
import { lastPause, WhisperPieces } from '../main/live/whisper-pieces';
import { normalizeSettings } from '../main/settings';
import { encodeWav } from '../main/wav';
import { dictationRig, drain, holdHotkey, RATE, sleep, tone } from './helpers';

// ---- The setting ----

test('live dictation is off by default; the current dictation flow is unchanged', () => {
  assert.equal(DEFAULT_SETTINGS.liveDictation, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, liveDictation: 'yes' as unknown as boolean }).liveDictation, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, liveDictation: true }).liveDictation, true);
});

// ---- Choosing the engine ----

class FakeEngine implements LiveEngine {
  closed = false;
  sessions: { pcm: number; stopped: boolean; cancelled: boolean; onText: (t: string) => void }[] = [];
  constructor(
    readonly kind: LiveEngine['kind'],
    readonly label: string = kind,
  ) {}
  begin(onText: (text: string) => void): LiveSession {
    const s = { pcm: 0, stopped: false, cancelled: false, onText };
    this.sessions.push(s);
    return {
      push: (pcm) => (s.pcm += pcm.length),
      stop: () => (s.stopped = true),
      cancel: () => (s.cancelled = true),
    };
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

const READY_GPU: ReadyInfo = { provider: 'cuda', loadMs: 2000, chunkMs: 560, computeMs: 26, computeMaxMs: 57 };
const READY_CPU_FAST: ReadyInfo = { provider: 'cpu', loadMs: 1500, chunkMs: 560, computeMs: 120, computeMaxMs: 200 };
const READY_CPU_SLOW: ReadyInfo = { provider: 'cpu', loadMs: 1500, chunkMs: 560, computeMs: 400, computeMaxMs: 650 };

function chooser(over: Partial<ChooseDeps> & { cpu?: ReadyInfo | Error; gpu?: ReadyInfo | Error } = {}) {
  const started: string[] = [];
  const engines: FakeEngine[] = [];
  const deps: ChooseDeps = {
    hasNvidiaGpu: () => true,
    exe: () => 'live-engine.exe',
    modelDir: () => 'model',
    cudaDir: () => 'cuda',
    startNemotron: async (provider) => {
      started.push(provider);
      const r = provider === 'cuda' ? (over.gpu ?? READY_GPU) : (over.cpu ?? READY_CPU_FAST);
      if (r instanceof Error) throw r;
      const engine = new FakeEngine(provider === 'cuda' ? 'nemotron-cuda' : 'nemotron-cpu');
      engines.push(engine);
      return { engine, info: r };
    },
    startPieces: async () => {
      started.push('pieces');
      const engine = new FakeEngine('whisper-pieces');
      engines.push(engine);
      return engine;
    },
    ...over,
  };
  return { deps, started, engines };
}

test('an NVIDIA GPU with the model and runtime installed gets Nemotron on the GPU', async () => {
  const { deps, started } = chooser();
  const c = await chooseEngine(deps);
  assert.equal(c.engine.kind, 'nemotron-cuda');
  assert.deepEqual(started, ['cuda']);
  assert.match(c.why, /NVIDIA GPU: 26 ms per 560 ms/);
});

test('without NVIDIA, Nemotron runs on the CPU when it keeps up; otherwise Whisper pieces', async () => {
  const fast = chooser({ hasNvidiaGpu: () => false });
  assert.equal((await chooseEngine(fast.deps)).engine.kind, 'nemotron-cpu');
  assert.deepEqual(fast.started, ['cpu']);

  const slow = chooser({ hasNvidiaGpu: () => false, cpu: READY_CPU_SLOW });
  const c = await chooseEngine(slow.deps);
  assert.equal(c.engine.kind, 'whisper-pieces');
  assert.equal(slow.engines[0].closed, true, 'the too-slow CPU engine is closed, not left running');
  assert.match(c.why, /CPU is too slow for Nemotron \(400 ms, up to 650 ms, per 560 ms of speech\).*Whisper pieces/);
});

test('a GPU that fails to start, or no NVIDIA runtime, falls back to the CPU', async () => {
  const broken = chooser({ gpu: new Error('cublasLt64_13.dll is missing') });
  const c = await chooseEngine(broken.deps);
  assert.equal(c.engine.kind, 'nemotron-cpu');
  assert.deepEqual(broken.started, ['cuda', 'cpu']);
  assert.match(c.why, /GPU didn't start \(cublasLt64_13\.dll is missing\)/);

  const noRuntime = chooser({ cudaDir: () => null });
  assert.equal((await chooseEngine(noRuntime.deps)).engine.kind, 'nemotron-cpu');
  assert.deepEqual(noRuntime.started, ['cpu']);
});

test('no Nemotron model or engine: Whisper pieces, and it says why', async () => {
  const noModel = chooser({ modelDir: () => null });
  const c = await chooseEngine(noModel.deps);
  assert.equal(c.engine.kind, 'whisper-pieces');
  assert.deepEqual(noModel.started, ['pieces']);
  assert.match(c.why, /model is not installed \(download Live Preview on the Speech Models page\)/);
  const noExe = chooser({ exe: () => null });
  assert.equal((await chooseEngine(noExe.deps)).engine.kind, 'whisper-pieces');
});

test('keeping up means a chunk takes well under its own length', () => {
  assert.equal(keepsUp(READY_CPU_FAST), true);
  assert.equal(keepsUp(READY_CPU_SLOW), false);
  assert.equal(keepsUp({ chunkMs: 560, computeMs: 200, computeMaxMs: 500 }), false, 'one slow chunk is too slow');
});

// ---- The coordinator and the box ----

class FakeView implements LiveView {
  shown: { text: string; finishing: boolean }[] = [];
  hidden = 0;
  visible = false;
  show(text: string, finishing: boolean): void {
    this.shown.push({ text, finishing });
    this.visible = true;
  }
  hide(): void {
    this.hidden++;
    this.visible = false;
  }
  get last() {
    return this.shown[this.shown.length - 1];
  }
}

function coordinator(enabled = true) {
  const engine = new FakeEngine('nemotron-cuda', 'Nemotron on your NVIDIA GPU');
  const view = new FakeView();
  const state = { enabled };
  const live = new LiveDictation({ enabled: () => state.enabled, choose: async () => ({ engine, why: 'test' }), view, finishTimeoutMs: 50 });
  return { live, view, engine, state };
}

test('the box shows words as they come, corrects them, dims them on release, and goes when the text is pasted', async () => {
  const { live, view, engine } = coordinator();
  await live.apply();
  assert.deepEqual(live.status, { state: 'ready', label: 'Nemotron on your NVIDIA GPU', why: 'test' });
  live.begin();
  assert.deepEqual(view.last, { text: '', finishing: false }, 'shown straight away, "Listening…"');
  live.audio(Buffer.alloc(3200));
  live.audio(Buffer.alloc(3200));
  assert.equal(engine.sessions[0].pcm, 6400, 'it gets the microphone audio');
  engine.sessions[0].onText('Hi there');
  engine.sessions[0].onText('Hi, there and');
  assert.deepEqual(view.last, { text: 'Hi, there and', finishing: false }, 'words can correct themselves');
  live.end(true);
  assert.equal(engine.sessions[0].stopped, true);
  assert.deepEqual(view.last, { text: 'Hi, there and', finishing: true });
  engine.sessions[0].onText('Hi, there and welcome.');
  assert.deepEqual(view.last, { text: 'Hi, there and welcome.', finishing: true }, 'the last words still arrive, dimmed');
  live.finished();
  assert.equal(view.visible, false);
  engine.sessions[0].onText('late');
  assert.equal(view.visible, false, 'nothing after it is done');
});

test('a cancelled or too-short dictation hides the box at once; it also goes by itself if no answer comes', async () => {
  const { live, view, engine } = coordinator();
  await live.apply();
  live.begin();
  live.end(false);
  assert.equal(engine.sessions[0].cancelled, true);
  assert.equal(view.visible, false);
  live.begin();
  live.end(true);
  assert.equal(view.visible, true);
  await sleep(80);
  assert.equal(view.visible, false, 'finish timeout');
});

test('a new dictation ignores late words from the one before', async () => {
  const { live, view, engine } = coordinator();
  await live.apply();
  live.begin();
  live.end(true);
  live.begin();
  engine.sessions[0].onText('old words');
  assert.notEqual(view.last.text, 'old words');
  engine.sessions[1].onText('new words');
  assert.equal(view.last.text, 'new words');
});

test('off: no engine, no box; turning it off closes the engine', async () => {
  const off = coordinator(false);
  await off.live.apply();
  off.live.begin();
  assert.equal(off.view.shown.length, 0);
  assert.equal(off.engine.sessions.length, 0);
  const on = coordinator();
  await on.live.apply();
  on.state.enabled = false;
  await on.live.apply();
  assert.equal(on.engine.closed, true);
  assert.deepEqual(on.live.status, { state: 'off' });
});

test('if the engine fails to start, it says why and dictation carries on with no box', async () => {
  const view = new FakeView();
  const live = new LiveDictation({ enabled: () => true, choose: async () => { throw new Error('no speech engine'); }, view });
  const orig = console.error;
  console.error = () => {};
  try {
    await live.apply();
  } finally {
    console.error = orig;
  }
  assert.deepEqual(live.status, { state: 'failed', error: 'no speech engine' });
  live.begin();
  assert.equal(view.shown.length, 0);
});

// ---- The dictation still pastes Whisper's text, with or without the preview ----

class SpyLive implements LiveHooks {
  calls: string[] = [];
  throws = false;
  begin(): void {
    this.calls.push('begin');
    if (this.throws) throw new Error('preview broke');
  }
  end(save: boolean): void {
    this.calls.push(`end:${save}`);
    if (this.throws) throw new Error('preview broke');
  }
  finished(): void {
    this.calls.push('finished');
  }
}

test('a dictation tells the preview when it starts, ends and is done; Whisper\'s text is what is pasted', async () => {
  const live = new SpyLive();
  const rig = dictationRig({}, { live });
  rig.stt.fallback = 'the final whisper text';
  const c = new DictationController(rig.deps);
  await holdHotkey(c, rig.deps.settings());
  await drain(c);
  assert.deepEqual(live.calls, ['begin', 'end:true', 'finished']);
  assert.deepEqual(rig.inserter.pastes, ['the final whisper text ']);
});

test('a quick tap ends the preview without saving; a broken preview never stops the paste', async () => {
  const live = new SpyLive();
  const rig = dictationRig({}, { live });
  const c = new DictationController(rig.deps);
  await holdHotkey(c, rig.deps.settings(), 50);
  await drain(c);
  assert.deepEqual(live.calls, ['begin', 'end:false']);

  const broken = new SpyLive();
  broken.throws = true;
  const rig2 = dictationRig({}, { live: broken });
  const c2 = new DictationController(rig2.deps);
  const warn = console.warn;
  console.warn = () => {};
  try {
    await holdHotkey(c2, rig2.deps.settings());
    await drain(c2);
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(rig2.inserter.pastes, ['hello world ']);
});

// ---- Overlapping Whisper pieces (the fallback) ----

/** Speech-like tone bursts separated by pauses: [seconds of sound, seconds of quiet], ... */
function speech(pattern: [number, number][]): Buffer {
  return Buffer.concat(pattern.flatMap(([s, q]) => [tone(s, 0.2), Buffer.alloc(Math.round(q * RATE) * 2)]));
}

test('a pause is found from the audio, cut in its middle', () => {
  const pcm = speech([[2, 0.6], [2, 0]]);
  const cut = lastPause(pcm, RATE, pcm.length / 2, 0.3)!;
  assert.ok(Math.abs(cut / RATE - 2.3) < 0.05, `cut at ${cut / RATE}`);
  assert.equal(lastPause(tone(5, 0.2), RATE, 5 * RATE, 0.3), null, 'no pause in steady sound');
});

test('pieces: words update while you talk, older parts are committed at pauses, and no request grows without end', async () => {
  const sent: number[] = [];
  const engine = {
    transcribe: async (wav: Buffer) => {
      const seconds = (wav.length - 44) / 2 / RATE;
      sent.push(seconds);
      return { text: `[${seconds.toFixed(1)}s]` };
    },
  };
  const pieces = new WhisperPieces(engine, { sampleRate: RATE, encodeWav, windowSeconds: 6, holdBackSeconds: 1, maxWindowSeconds: 10 });
  // 40 s of talk: 3.5 s phrases with 0.5 s pauses, fed a second at a time with a step after each.
  const audio = speech(Array.from({ length: 10 }, () => [3.5, 0.5] as [number, number]));
  for (let at = 0; at < audio.length; at += RATE * 2) {
    pieces.push(audio.subarray(at, at + RATE * 2));
    await pieces.step();
  }
  assert.ok(Math.max(...sent) <= 10.05, `largest request ${Math.max(...sent)} s`);
  assert.ok(pieces.text.split('[').length > 3, 'committed pieces are kept, in order: ' + pieces.text);
  assert.equal(pieces.seconds, 40);
});

// ---- Layout and text ----

test('the box sits centred just above the pill, on the same monitor, never off it', () => {
  const work = { x: 1920, y: 0, width: 1920, height: 1040 };
  const pill = pillBounds(work, { width: 200, height: 46 });
  const box = liveBounds(work, { width: 400, height: 60 });
  assert.equal(box.x + box.width / 2, work.x + work.width / 2);
  assert.ok(box.y + box.height <= pill.y, 'above the pill, not over it');
  assert.ok(pill.y - (box.y + box.height) <= 12, 'right above it');
  assert.equal(liveBounds(work, { width: 5000, height: 60 }).width, 620, 'never wider than 620 px');
  assert.ok(liveBounds({ x: 0, y: 0, width: 300, height: 120 }, { width: 400, height: 90 }).y >= 0);
});

test('a long dictation shows its end, cut at a word', () => {
  const long = Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ');
  const t = tailOf(long, 100);
  assert.ok(t.startsWith('…word'));
  assert.ok(t.endsWith('word199'));
  assert.ok(t.length <= 101);
  assert.equal(tailOf('short'), 'short');
});

test('your Dictionary reaches the live text: Dictionary spelling and replacements (the engine takes no word list)', async () => {
  const engine = new FakeEngine('nemotron-cuda', 'Nemotron on your NVIDIA GPU');
  const view = new FakeView();
  const live = new LiveDictation({
    enabled: () => true,
    choose: async () => ({ engine, why: 'test' }),
    view,
    polish: (t) => t.replace(/daikin/gi, 'Daikin').replace(/\bsir\b/g, 'SEER'),
  });
  await live.apply();
  live.begin();
  engine.sessions[0].onText('the daikin unit is 16 sir');
  assert.equal(view.last.text, 'the Daikin unit is 16 SEER');
});

test('new Dictionary words restart only the Whisper fallback (it takes them when it starts), never Nemotron', async () => {
  for (const kind of ['whisper-pieces', 'nemotron-cuda'] as const) {
    let chosen = 0;
    const live = new LiveDictation({ enabled: () => true, choose: async () => (chosen++, { engine: new FakeEngine(kind), why: 'test' }), view: new FakeView() });
    await live.apply();
    await live.restart();
    assert.equal(chosen, kind === 'whisper-pieces' ? 2 : 1, kind);
  }
});
