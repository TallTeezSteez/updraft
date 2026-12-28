import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseHotkey, ToggleHotkey } from '../main/keys';

const CTRL = 0xa2;
const ALT = 0xa4;
const M = 0x4d;
const ENTER = 0x0d;

function run(hotkey: ToggleHotkey, steps: number[][]): boolean[] {
  return steps.map((held) => hotkey.onKeysChanged(new Set(held)));
}

test('meeting hotkey fires once per press', () => {
  const h = new ToggleHotkey(parseHotkey('Ctrl+Alt+M'));
  assert.deepEqual(run(h, [[CTRL], [CTRL, ALT], [CTRL, ALT, M], [CTRL, ALT], [CTRL], []]), [false, false, true, false, false, false]);
  assert.deepEqual(run(h, [[CTRL], [CTRL, ALT], [CTRL, ALT, M], []]), [false, false, true, false]);
});

test('a stray key held during the press does not swallow it', () => {
  // Enter was still down when Ctrl+Alt+M went down (seen in a live test), then released.
  const h = new ToggleHotkey(parseHotkey('Ctrl+Alt+M'));
  assert.deepEqual(run(h, [[ENTER], [ENTER, CTRL], [ENTER, CTRL, ALT], [ENTER, CTRL, ALT, M], [CTRL, ALT, M], [CTRL, ALT], []]), [
    false, false, false, false, true, false, false,
  ]);
});

test('other shortcuts that include the combo do not fire it repeatedly', () => {
  const h = new ToggleHotkey(parseHotkey('Ctrl+Alt+M'));
  // Fires once, then holding it and tapping Enter does not fire again.
  assert.deepEqual(run(h, [[CTRL, ALT, M], [CTRL, ALT, M, ENTER], [CTRL, ALT, M], []]), [true, false, false, false]);
});
