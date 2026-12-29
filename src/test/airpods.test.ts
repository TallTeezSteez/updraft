import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { AirpodsGestures } from '../main/airpods';

function rig(platform: NodeJS.Platform, enabled = true) {
  const sent: boolean[] = [];
  let listener: ((g: 'jaw' | 'nod' | 'shake') => void) | null = null;
  const calls: string[] = [];
  const dictation = { capturing: false, busy: false, toggleHandsFree: () => calls.push('toggle'), cancelFromGesture: () => calls.push('cancel') };
  const state = { enabled };
  const a = new AirpodsGestures({
    helper: { headMotion: (on) => sent.push(on), on: (_e, fn) => (listener = fn) },
    dictation,
    enabled: () => state.enabled,
    platform,
  });
  return { a, sent, calls, dictation, state, gesture: (g: 'jaw' | 'nod' | 'shake') => listener!(g) };
}

test('AirPods gestures: off by default; nothing is ever sent on Windows or while it was never on', () => {
  assert.equal(DEFAULT_SETTINGS.airpodsGestures, false);
  const win = rig('win32');
  win.a.apply(true);
  win.gesture('jaw');
  assert.deepEqual([win.sent, win.calls], [[], []]);
  const off = rig('darwin', false);
  off.a.apply(true);
  assert.deepEqual(off.sent, []);
});

test('AirPods gestures: jaw starts hands-free when idle, nod pastes and shake scraps while recording', () => {
  const r = rig('darwin');
  r.a.apply(true);
  assert.deepEqual(r.sent, [true]);
  r.gesture('nod');
  r.gesture('shake');
  assert.deepEqual(r.calls, [], 'nothing to paste or scrap when idle');
  r.gesture('jaw');
  assert.deepEqual(r.calls, ['toggle']);
  r.dictation.capturing = true;
  r.dictation.busy = true;
  r.gesture('jaw');
  assert.deepEqual(r.calls, ['toggle'], 'jaw never stops a recording');
  r.gesture('nod');
  r.gesture('shake');
  assert.deepEqual(r.calls, ['toggle', 'toggle', 'cancel']);
  // Turned off: the helper is told, and gestures are ignored.
  r.state.enabled = false;
  r.a.apply();
  assert.deepEqual(r.sent, [true, false]);
  r.gesture('jaw');
  assert.equal(r.calls.length, 3);
});

test('AirPods gestures: the Swift helper handles headMotion and the Mac app asks for motion permission', () => {
  const root = path.join(__dirname, '..', '..');
  const main = readFileSync(path.join(root, 'helper', 'mac', 'main.swift'), 'utf8');
  assert.match(main, /case "headMotion":/);
  const swift = readFileSync(path.join(root, 'helper', 'mac', 'HeadGestures.swift'), 'utf8');
  assert.match(swift, /CMHeadphoneMotionManager/);
  assert.match(swift, /@available\(macOS 14\.0, \*\)/);
  assert.match(readFileSync(path.join(root, 'scripts', 'package-mac.mjs'), 'utf8'), /NSMotionUsageDescription/);
});
