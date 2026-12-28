// GPU warm-up at key-down (gpuWarmOnKeyDown): when it starts, that it always stops before the speech request, and
// that dictation without it (or with the setting off) runs as before.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { DictationController } from '../main/dictation';
import { GPU_WARM_IDLE_MS, GpuWarmer, gpuWarmAllowed, type GpuNudge, type GpuWarmHooks } from '../main/gpu-warm';
import { normalizeSettings } from '../main/settings';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { captureConsole, dictationRig, drain, holdHotkey } from './helpers';

class FakeNudge implements GpuNudge {
  log: string[] = [];
  result: Promise<boolean> = Promise.resolve(true);
  start(): Promise<boolean> {
    this.log.push('start');
    return this.result;
  }
  stop(): void {
    this.log.push('stop');
  }
}

function warmer(opts: { enabled?: boolean; nudge?: GpuNudge | null } = {}) {
  const clock = { t: 100_000 };
  const nudge = opts.nudge === undefined ? new FakeNudge() : opts.nudge;
  let enabled = opts.enabled ?? true;
  const w = new GpuWarmer({ enabled: () => enabled, nudge: () => nudge, now: () => clock.t });
  return { w, clock, nudge: nudge as FakeNudge, setEnabled: (on: boolean) => (enabled = on) };
}

test('the setting is on by default (kept by speed round 1), and anything but true or false reads as the default', () => {
  assert.equal(DEFAULT_SETTINGS.gpuWarmOnKeyDown, true);
  const { gpuWarmOnKeyDown: _, ...older } = DEFAULT_SETTINGS;
  assert.equal(normalizeSettings({ ...older } as never).gpuWarmOnKeyDown, true, 'a settings file from before it');
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, gpuWarmOnKeyDown: 'yes' } as never).gpuWarmOnKeyDown, true);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, gpuWarmOnKeyDown: false }).gpuWarmOnKeyDown, false, 'the old path stays one switch away');
});

test('never with live dictation on: its preview uses the engine and the card while the key is held', () => {
  assert.equal(gpuWarmAllowed({ gpuWarmOnKeyDown: true, liveDictation: false }), true);
  assert.equal(gpuWarmAllowed({ gpuWarmOnKeyDown: true, liveDictation: true }), false);
  assert.equal(gpuWarmAllowed({ gpuWarmOnKeyDown: false, liveDictation: false }), false);
  const live = { ...DEFAULT_SETTINGS, gpuWarmOnKeyDown: true, liveDictation: true };
  let asked = 0;
  const w = new GpuWarmer({ enabled: () => gpuWarmAllowed(live), nudge: () => (asked++, new FakeNudge()) });
  assert.equal(w.keyDown(), null);
  assert.equal(asked, 0);
});

test('index.ts gates the warm-up with gpuWarmAllowed', () => {
  const src = readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'index.ts'), 'utf8');
  assert.match(src, /new GpuWarmer\(\{ enabled: \(\) => gpuWarmAllowed\(store\.get\(\)\)/);
});

test('off: key-down does nothing and never touches the workload', () => {
  let asked = 0;
  const w = new GpuWarmer({ enabled: () => false, nudge: () => (asked++, new FakeNudge()) });
  assert.equal(w.keyDown(), null);
  w.keyUp();
  assert.equal(asked, 0);
});

test('on: the first key-down warms, and key-up stops it', async () => {
  const { w, nudge } = warmer();
  const started = w.keyDown();
  assert.ok(started);
  assert.equal(await started, true);
  w.keyUp();
  assert.deepEqual(nudge.log, ['start', 'stop']);
  w.keyUp();
  assert.deepEqual(nudge.log, ['start', 'stop'], 'a second key-up has nothing to stop');
});

test('only after the engine has been idle long enough', () => {
  const { w, clock, nudge } = warmer();
  w.engineStarted();
  assert.equal(w.keyDown(), null, 'not while a request is running');
  w.engineFinished();
  clock.t += GPU_WARM_IDLE_MS - 1;
  assert.equal(w.keyDown(), null, 'not right after one');
  clock.t += 1;
  assert.ok(w.keyDown());
  assert.deepEqual(nudge.log, ['start']);
});

test('a speech request starting stops the warm-up at once', () => {
  const { w, nudge } = warmer();
  w.keyDown();
  w.engineStarted();
  assert.deepEqual(nudge.log, ['start', 'stop']);
  w.engineFinished();
});

test('a failing workload never gets in the way', async () => {
  const failing = new FakeNudge();
  failing.result = Promise.reject(new Error('device lost'));
  assert.equal(await warmer({ nudge: failing }).w.keyDown(), false);
  const throwing: GpuNudge = {
    start: () => {
      throw new Error('boom');
    },
    stop: () => {
      throw new Error('boom');
    },
  };
  const t = warmer({ nudge: throwing });
  assert.equal(t.w.keyDown(), null);
  t.w.keyUp();
  assert.equal(warmer({ nudge: null }).w.keyDown(), null, 'no workload (not Windows)');
});

/** Hooks that log the order of calls next to the speech engine's. */
function loggingHooks(log: string[], started: Promise<boolean> | null = Promise.resolve(true)): GpuWarmHooks {
  return {
    keyDown: () => (log.push('keyDown'), started),
    keyUp: () => void log.push('keyUp'),
    engineStarted: () => void log.push('engineStarted'),
    engineFinished: () => void log.push('engineFinished'),
  };
}

test('dictation: warm at key-down, stopped before the audio goes to the engine', async () => {
  const log: string[] = [];
  const rig = dictationRig({}, { gpuWarm: loggingHooks(log) });
  const transcribe = rig.stt.transcribe.bind(rig.stt);
  rig.stt.transcribe = (wav: Buffer) => (log.push('transcribe'), transcribe(wav));
  const controller = new DictationController(rig.deps);
  await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await drain(controller);
  });
  assert.deepEqual(log, ['keyDown', 'keyUp', 'engineStarted', 'transcribe', 'engineFinished']);
  assert.equal(rig.inserter.pastes.length, 1);
});

test('dictation: a failed request still counts as finished', async () => {
  const log: string[] = [];
  const rig = dictationRig({}, { gpuWarm: loggingHooks(log) });
  rig.stt.results = [new Error('engine down')];
  const controller = new DictationController(rig.deps);
  await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await drain(controller);
  });
  assert.deepEqual(log, ['keyDown', 'keyUp', 'engineStarted', 'engineFinished']);
});

test('dictation: no warm-up while an earlier dictation is still waiting for the engine', async () => {
  const log: string[] = [];
  const rig = dictationRig({}, { gpuWarm: loggingHooks(log) });
  let open!: () => void;
  rig.stt.gate = new Promise((r) => (open = r));
  const controller = new DictationController(rig.deps);
  await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await new Promise((r) => setImmediate(r));
    await holdHotkey(controller, rig.deps.settings());
    open();
    await drain(controller);
  });
  assert.equal(log.filter((x) => x === 'keyDown').length, 1, 'only the first key-down warms');
  assert.equal(rig.inserter.pastes.length, 2);
});

test('dictation: a cancelled recording stops the warm-up too', async () => {
  const log: string[] = [];
  const rig = dictationRig({}, { gpuWarm: loggingHooks(log) });
  const controller = new DictationController(rig.deps);
  await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings(), 50); // a tap: too short, discarded
    await drain(controller);
  });
  assert.deepEqual(log, ['keyDown', 'keyUp']);
});

test('the dictation path calls the warm-up only through the optional hook', () => {
  const src = readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'dictation.ts'), 'utf8');
  for (const line of src.split(/\r?\n/)) {
    if (/gpuWarm\b/.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line) && !/gpuWarm\?: GpuWarmHooks/.test(line)) {
      assert.match(line, /this\.deps\.gpuWarm\?\./, `unguarded: ${line.trim()}`);
    }
  }
});
