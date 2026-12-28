import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DictationController } from '../main/dictation';
import { normalizeSettings } from '../main/settings';
import { pickMic } from '../shared/mic-pick';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { dictationRig, drain, holdHotkey, settings } from './helpers';

const SAID = 'the condenser is set on the pad';

// --- Tap to start, tap to stop (like Apple's dictation key) ---

test('tap to toggle: a quick tap starts hands-free, the next tap stops and pastes', async () => {
  const rig = dictationRig({ tapToToggle: true });
  rig.stt.fallback = SAID;
  const controller = new DictationController(rig.deps);
  const s = rig.deps.settings();
  await holdHotkey(controller, s, 50); // quick tap: starts
  await new Promise((r) => setTimeout(r, 600)); // longer than the double-tap window: still listening
  assert.equal((controller as unknown as { state: string }).state, 'handsFree');
  assert.ok(rig.ui.shown.some((u) => u.kind === 'listening' && u.handsFree));
  await holdHotkey(controller, s, 50); // tap again: stops
  await drain(controller);
  assert.deepEqual(rig.inserter.pastes, [`${SAID} `]);
});

test('tap to toggle: holding still works as push-to-talk', async () => {
  const rig = dictationRig({ tapToToggle: true });
  rig.stt.fallback = SAID;
  const controller = new DictationController(rig.deps);
  await holdHotkey(controller, rig.deps.settings(), 400);
  await drain(controller);
  assert.deepEqual(rig.inserter.pastes, [`${SAID} `]);
});

test('tap to toggle off: a single quick tap is still thrown away (old behavior)', async () => {
  const rig = dictationRig({ tapToToggle: false, doubleTapHandsFree: true });
  rig.stt.fallback = SAID;
  const controller = new DictationController(rig.deps);
  await holdHotkey(controller, rig.deps.settings(), 50);
  await new Promise((r) => setTimeout(r, 600));
  await drain(controller);
  assert.deepEqual(rig.inserter.pastes, []);
});

test('older settings files get the new switches filled in', () => {
  const old = { ...settings() } as Partial<typeof DEFAULT_SETTINGS>;
  delete old.tapToToggle;
  delete old.avoidBluetoothMic;
  const s = normalizeSettings(old as typeof DEFAULT_SETTINGS);
  assert.equal(s.tapToToggle, false);
  assert.equal(s.avoidBluetoothMic, true);
});

// --- Don't use the AirPods mic ---

const MACBOOK = { deviceId: 'mbp', label: 'MacBook Pro Microphone (Built-in)' };
const AIRPODS = { deviceId: 'pods', label: "Jamie's AirPods Pro (Bluetooth)" };

test('AirPods as the default mic: dictation uses the MacBook mic instead', () => {
  assert.equal(pickMic([{ deviceId: 'default', label: `Default - ${AIRPODS.label}` }, MACBOOK, AIRPODS]), 'mbp');
});

test('MacBook mic already the default: leave it alone', () => {
  assert.equal(pickMic([{ deviceId: 'default', label: `Default - ${MACBOOK.label}` }, MACBOOK, AIRPODS]), undefined);
});

test('AirPods on a Mac with no mic of its own (Mac Studio): keep the AirPods', () => {
  assert.equal(pickMic([{ deviceId: 'default', label: `Default - ${AIRPODS.label}` }, AIRPODS]), undefined);
});

test('a USB mic as the default is never swapped', () => {
  const usb = { deviceId: 'usb', label: 'Blue Yeti (USB)' };
  assert.equal(pickMic([{ deviceId: 'default', label: `Default - ${usb.label}` }, usb, MACBOOK]), undefined);
});
