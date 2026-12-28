import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HistoryEntry } from '../shared/history';
import type { Settings } from '../shared/settings';
import { DictationController } from '../main/dictation';
import { captureConsole, dictationRig, drain, holdHotkey, settings } from './helpers';

const SAID = 'please send the quote to the customer by friday';

async function dictate(s: Partial<Settings>, setup: (rig: ReturnType<typeof dictationRig>) => void = () => {}) {
  const recorded: HistoryEntry[] = [];
  const rig = dictationRig(s, { history: { record: (e) => recorded.push(e) } });
  rig.stt.fallback = SAID;
  setup(rig);
  const controller = new DictationController(rig.deps);
  const current = rig.deps.settings();
  const lines = await captureConsole(async () => {
    await holdHotkey(controller, current);
    await drain(controller);
  });
  return { rig, controller, recorded, lines };
}

test('a successful paste is recorded as pasted, with the app from the paste result', async () => {
  const { recorded, rig } = await dictate({}, (r) => (r.inserter.target = { exe: 'OUTLOOK.EXE', pid: 7, elevated: false }));
  assert.equal(recorded.length, 1);
  const [e] = recorded;
  assert.equal(e.outcome, 'pasted');
  assert.equal(e.app, 'OUTLOOK.EXE');
  assert.equal(e.text, SAID);
  assert.equal(e.words, 9);
  assert.equal(e.audioMs, 1000);
  assert.deepEqual(rig.inserter.pastes, [`${SAID} `]);
});

test("a paste into the app's own window is recorded as Updraft, not electron", async () => {
  const pasted = await dictate({}, (r) => (r.inserter.target = { exe: 'electron.exe', pid: process.pid, elevated: false }));
  assert.equal(pasted.recorded[0].app, 'Updraft');
  const off = await dictate({ pasteEnabled: false }, (r) => (r.inserter.target = { exe: 'electron.exe', pid: process.pid, elevated: false }));
  assert.equal(off.recorded[0].app, 'Updraft');
  const other = await dictate({}, (r) => (r.inserter.target = { exe: 'electron.exe', pid: process.pid + 1, elevated: false }));
  assert.equal(other.recorded[0].app, 'electron.exe', 'another Electron app keeps its own name');
});

test('an admin block and a paste error are each recorded as not-pasted', async () => {
  const blocked = await dictate({}, (r) => (r.inserter.result = { ok: false, blocked: 'elevated' }));
  assert.equal(blocked.recorded[0].outcome, 'not-pasted');
  const failed = await dictate({}, (r) => (r.inserter.result = { ok: false, error: 'boom' }));
  assert.equal(failed.recorded[0].outcome, 'not-pasted');
});

test('paste turned off is recorded as paste-off, with the app from the foreground lookup', async () => {
  const { recorded, rig } = await dictate({ pasteEnabled: false }, (r) => (r.inserter.target = { exe: 'Teams.exe', pid: 9, elevated: false }));
  assert.equal(recorded[0].outcome, 'paste-off');
  assert.equal(recorded[0].app, 'Teams.exe');
  assert.deepEqual(rig.inserter.pastes, []);
});

test('a speech-engine error is recorded as transcription-failed and its audio is held', async () => {
  const { recorded, controller } = await dictate({}, (r) => r.stt.results.push(new Error('engine crashed')));
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].outcome, 'transcription-failed');
  assert.equal(recorded[0].text, '');
  assert.equal(controller.hasAudio(recorded[0].id), true);
});

test('cancelled, too-short, silent, too-quiet and no-speech dictations record nothing', async () => {
  // No speech recognized
  assert.equal((await dictate({}, (r) => r.stt.results.push(''))).recorded.length, 0);
  // Digital silence and too quiet
  assert.equal((await dictate({}, (r) => (r.recorder.peak = 0))).recorded.length, 0);
  assert.equal((await dictate({}, (r) => (r.recorder.peak = 0.0005))).recorded.length, 0);

  // Too short (a tap) and cancelled (another key pressed while holding)
  const recorded: HistoryEntry[] = [];
  const rig = dictationRig({}, { history: { record: (e) => recorded.push(e) } });
  const controller = new DictationController(rig.deps);
  const s = settings({ doubleTapHandsFree: false });
  await holdHotkey(controller, s, 50);
  await drain(controller);
  const keys = [163, 124]; // RCtrl + F13
  controller.onKeysChanged(new Set(keys));
  controller.onKeysChanged(new Set([...keys, 65])); // + A
  controller.onKeysChanged(new Set());
  await drain(controller);
  assert.equal(recorded.length, 0);
});

test('with history off nothing is recorded and no audio is held', async () => {
  const { recorded, rig, controller } = await dictate({ historyEnabled: false }, (r) => r.stt.results.push(new Error('engine crashed')));
  assert.equal(recorded.length, 0);
  assert.equal((controller as unknown as { failedAudio: Map<string, unknown> }).failedAudio.size, 0);
  assert.equal(rig.ui.shown.some((s) => s.kind === 'error' && s.text === 'Transcription failed'), true);
});

test('a history error never stops the paste', async () => {
  const rig = dictationRig({}, { history: { record: () => { throw new Error('disk full'); } } });
  const controller = new DictationController(rig.deps);
  await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await drain(controller);
  });
  assert.equal(rig.inserter.pastes.length, 1);
});

test('the log gets timings and word counts, never the dictated words', async () => {
  const { lines } = await dictate({ cleanupEnabled: true });
  assert.ok(lines.some((l) => /^\[dictation\] transcript \(\d+ ms, \d+ words\)$/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /^\[dictation\] cleaned \(\d+ ms, \d+ words\)$/.test(l)));
  for (const l of lines) {
    assert.doesNotMatch(l, /customer/, `dictated text in the log: ${l}`);
  }
});
