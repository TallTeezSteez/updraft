import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HistoryEntry } from '../shared/history';
import { DictationController } from '../main/dictation';
import { captureConsole, dictationRig, drain, holdHotkey } from './helpers';

const DAY = 86_400_000;

/** A controller whose next dictation fails in the speech engine, so its audio is held. */
async function failedDictation(extra: { cleanup?: boolean; app?: string } = {}) {
  let now = 1_000_000;
  const recorded: HistoryEntry[] = [];
  const rig = dictationRig({ cleanupEnabled: extra.cleanup ?? false }, { history: { record: (e) => recorded.push(e) }, now: () => now });
  if (extra.app) rig.inserter.target = { exe: extra.app, pid: 1, elevated: false };
  rig.stt.results.push(new Error('engine crashed'));
  const controller = new DictationController(rig.deps);
  await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await drain(controller);
  });
  assert.equal(recorded[0]?.outcome, 'transcription-failed');
  return { rig, controller, recorded, id: recorded[0].id, advance: (ms: number) => (now += ms) };
}

test('a successful retry returns the text and drops the audio', async () => {
  const { controller, rig, id } = await failedDictation();
  rig.stt.results.push('hello again world');
  const result = await controller.retry(id);
  assert.deepEqual(result, { ok: true, text: 'hello again world', words: 3 });
  assert.equal(controller.hasAudio(id), false);
});

test('a retry queued during a live dictation runs after it', async () => {
  const { controller, rig, id } = await failedDictation();
  let release!: () => void;
  rig.stt.gate = new Promise<void>((resolve) => (release = resolve));
  rig.stt.results.push('the live one', 'the retried one');
  const live = captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await new Promise((resolve) => setImmediate(resolve));
  });
  await live;
  const retry = controller.retry(id);
  await new Promise((resolve) => setTimeout(resolve, 20));
  rig.stt.gate = null;
  release();
  const result = await retry;
  await drain(controller);
  assert.deepEqual(rig.stt.calls.slice(-2), ['the live one', 'the retried one']);
  assert.equal(result.ok, true);
  assert.equal(result.text, 'the retried one');
});

test('a retry that fails again keeps the audio and returns the error', async () => {
  const { controller, rig, id } = await failedDictation();
  rig.stt.results.push(new Error('still broken'));
  const result = await captureConsole(async () => void (await controller.retry(id)));
  assert.ok(result);
  const again = await (async () => {
    rig.stt.results.push(new Error('still broken'));
    let r;
    await captureConsole(async () => void (r = await controller.retry(id)));
    return r!;
  })();
  assert.deepEqual(again, { ok: false, error: 'still broken' });
  assert.equal(controller.hasAudio(id), true);
});

test('a retry with no speech says so and drops the audio', async () => {
  const { controller, rig, id } = await failedDictation();
  rig.stt.results.push('');
  let result;
  await captureConsole(async () => void (result = await controller.retry(id)));
  assert.deepEqual(result, { ok: false, error: 'No speech recognized' });
  assert.equal(controller.hasAudio(id), false);
});

test('after 24 hours the audio is gone and Retry says so', async () => {
  const { controller, id, advance } = await failedDictation();
  advance(DAY + 1);
  assert.equal(controller.hasAudio(id), false);
  assert.deepEqual(await controller.retry(id), { ok: false, error: 'Audio no longer available' });
});

test('an 11th failure drops the oldest held audio', async () => {
  const recorded: HistoryEntry[] = [];
  const rig = dictationRig({}, { history: { record: (e) => recorded.push(e) } });
  for (let i = 0; i < 11; i++) rig.stt.results.push(new Error(`fail ${i}`));
  const controller = new DictationController(rig.deps);
  await captureConsole(async () => {
    for (let i = 0; i < 11; i++) {
      await holdHotkey(controller, rig.deps.settings());
      await drain(controller);
    }
  });
  assert.equal(recorded.length, 11);
  assert.equal(controller.hasAudio(recorded[0].id), false);
  for (const e of recorded.slice(1)) assert.equal(controller.hasAudio(e.id), true);
});

test('retry cleans up for the app the dictation was meant for, not the app in front now', async () => {
  const { controller, rig, id } = await failedDictation({ cleanup: true, app: 'WINWORD.EXE' });
  rig.inserter.target = { exe: 'chrome.exe', pid: 2, elevated: false };
  rig.stt.results.push('make it formal');
  let result;
  await captureConsole(async () => void (result = await controller.retry(id)));
  assert.equal(rig.cleaner.calls.at(-1)?.context.app, 'WINWORD.EXE');
  assert.deepEqual(result, { ok: true, text: 'Cleaned: make it formal', words: 4 });
});
