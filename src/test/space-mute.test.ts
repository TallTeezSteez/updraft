import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { KeyMessage, MainToHelper } from '../shared/helper-protocol';
import type { OverlayState } from '../shared/overlay-protocol';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { SPACE_TAP_MAX_MS, SPACE_VK, SpaceMuteGate } from '../shared/space-mute';
import { DictationController } from '../main/dictation';
import { Helper } from '../main/helper';
import { normalizeSettings } from '../main/settings';
import { type AudioGate, HoldSpaceMute } from '../main/space-mute';
import { captureConsole, dictationRig, drain, sleep } from './helpers';

const repo = path.join(__dirname, '..', '..');

test('hold Space: a tap (up to 250 ms) types a space and keeps its audio, in order', () => {
  const g = new SpaceMuteGate<string>();
  assert.deepEqual(g.audio('a', 0), ['a']);
  assert.equal(g.down(100), true);
  assert.deepEqual(g.audio('b', 150), [], 'held back while it could still be a tap');
  assert.deepEqual(g.audio('c', 250), []);
  assert.deepEqual(g.up(100 + SPACE_TAP_MAX_MS), { tap: true }, 'exactly 250 ms is still a tap');
  assert.deepEqual(g.audio('d', 400), ['b', 'c', 'd'], 'the tap audio goes in ahead of the next piece');
  assert.deepEqual(g.timeline(), []);
});

test('hold Space: held longer, it mutes from key-down to release and types nothing', () => {
  const g = new SpaceMuteGate<string>();
  g.down(1000);
  assert.deepEqual(g.audio('held', 1100), []);
  assert.equal(g.tick(1200), false, 'not yet');
  assert.equal(g.tick(1251), true, 'past a tap: the mute starts');
  assert.equal(g.muted, true);
  assert.deepEqual(g.audio('cough', 1400), []);
  assert.deepEqual(g.up(1900), { tap: false });
  assert.equal(g.muted, false);
  assert.deepEqual(g.audio('talk', 2000), ['talk'], 'the held audio from before the mute started is dropped too');
  assert.deepEqual(g.timeline(), [{ from: 1000, to: 1900 }]);
  assert.deepEqual(g.finish(3000), { mutes: 1, mutedMs: 900 });
});

test('hold Space: let go at 251 ms with no tick in between is a hold, not a tap', () => {
  const g = new SpaceMuteGate<string>();
  g.down(0);
  assert.deepEqual(g.up(251), { tap: false });
  assert.deepEqual(g.timeline(), [{ from: 0, to: 251 }]);
});

test('hold Space: repeats are ignored; another key during a tap ends it as typed (no second space)', () => {
  const g = new SpaceMuteGate<string>();
  g.down(0);
  assert.equal(g.down(30), false, 'a key repeat');
  g.audio('x', 50);
  g.typed(80);
  assert.equal(g.down(90), false, 'still physically down');
  assert.deepEqual(g.audio('y', 100), ['x', 'y']);
  assert.deepEqual(g.up(400), { tap: false }, 'the helper already typed it');
  assert.equal(g.pressed, false);
});

test('hold Space: ending the dictation drops held audio; flush hands over kept tap audio', () => {
  const g = new SpaceMuteGate<string>();
  g.down(0);
  g.audio('a', 10);
  g.up(100);
  assert.deepEqual(g.flush(), ['a']);
  g.down(200);
  g.audio('b', 210);
  g.tick(600);
  assert.deepEqual(g.finish(700), { mutes: 1, mutedMs: 500 }, 'still muted at the end counts to the end');
  assert.deepEqual(g.flush(), []);
});

test('hold Space: the setting is off by default and only a real true turns it on', () => {
  assert.equal(DEFAULT_SETTINGS.holdSpaceMute, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, holdSpaceMute: 1 as unknown as boolean }).holdSpaceMute, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, holdSpaceMute: true }).holdSpaceMute, true);
});

test('hold Space: a switch in Settings › Speaking', () => {
  const html = readFileSync(path.join(repo, 'static', 'app.html'), 'utf8');
  const speaking = html.indexOf('data-section="speaking" aria-label="Speaking"');
  const at = html.indexOf('id="hold-space-mute"');
  assert.ok(speaking > 0 && at > speaking && at < html.indexOf('<section', speaking + 1), 'in the Speaking section');
});

test('hold Space: both helpers use the same 250 ms and know swallowKeys and tapSpace', () => {
  const rust = readFileSync(path.join(repo, 'helper', 'src', 'main.rs'), 'utf8');
  const swift = readFileSync(path.join(repo, 'helper', 'mac', 'main.swift'), 'utf8');
  assert.match(rust, new RegExp(`const SPACE_TAP_MAX_MS: u32 = ${SPACE_TAP_MAX_MS};`));
  assert.match(swift, new RegExp(`let spaceTapMaxMs = ${SPACE_TAP_MAX_MS}\\r?\\n`));
  assert.match(rust, /SwallowKeys \{ vks: Vec<u32> \}/);
  assert.match(rust, /TapSpace,/);
  assert.match(swift, /case "tapSpace":/);
  assert.match(swift, /let spaceVk = 0x20\r?\n/);
});

test('hold Space: the helper gets every owner’s kept keys at once', () => {
  const helper = new Helper('not-started');
  const sent: MainToHelper[] = [];
  helper.send = (msg) => (sent.push(msg), true);
  helper.swallowKeys([0x74]);
  helper.swallowKeys([SPACE_VK], 'space');
  helper.swallowKeys([], 'space');
  helper.swallowKeys([]);
  assert.deepEqual(sent, [
    { type: 'swallowKeys', vks: [0x74] },
    { type: 'swallowKeys', vks: [0x74, SPACE_VK] },
    { type: 'swallowKeys', vks: [0x74] },
    { type: 'swallowKeys', vks: [] },
  ]);
});

const key = (event: 'down' | 'up', vk: number, extra: Partial<KeyMessage> = {}): KeyMessage => ({ type: 'key', event, vk, scan: 0, injected: false, time: 0, ...extra });

function rig(enabled = true) {
  const calls: string[] = [];
  const shown: OverlayState[] = [];
  let gate: AudioGate | null = null;
  let clock = 0;
  const mute = new HoldSpaceMute({
    enabled: () => enabled,
    swallowKeys: (vks) => calls.push(`swallow:${vks.join(',')}`),
    tapSpace: () => calls.push('tap'),
    setAudioGate: (g) => (gate = g),
    show: (s) => shown.push(s),
    now: () => clock,
  });
  return { mute, calls, shown, gate: () => gate, at: (ms: number) => (clock = ms) };
}

test('hold Space: off, it never keeps Space or touches the audio', () => {
  const r = rig(false);
  r.mute.begin();
  r.mute.onKey(key('down', SPACE_VK, { swallowed: true }));
  r.mute.end();
  assert.deepEqual(r.calls, []);
  assert.equal(r.gate(), null);
});

test('hold Space: on, a kept tap types one space; a Space the helper let through (Shift held) does nothing', async () => {
  const r = rig();
  r.mute.begin();
  assert.deepEqual(r.calls, [`swallow:${SPACE_VK}`]);
  assert.ok(r.gate());
  r.mute.onKey(key('down', SPACE_VK, { swallowed: true }));
  r.at(120);
  r.mute.onKey(key('up', SPACE_VK, { swallowed: true }));
  r.mute.onKey(key('down', SPACE_VK));
  r.mute.onKey(key('up', SPACE_VK));
  assert.deepEqual(r.calls, [`swallow:${SPACE_VK}`, 'tap']);
  const lines = await captureConsole(async () => r.mute.end());
  assert.deepEqual(r.calls.at(-1), 'swallow:');
  assert.equal(r.gate(), null);
  assert.deepEqual(lines, [], 'nothing muted, nothing logged');
});

test('hold Space: a hold shows the pill muted, drops the audio, and shows it listening again on release', async () => {
  const r = rig();
  r.mute.begin();
  const gate = r.gate()!;
  const piece = (n: number) => ({ pcm: Buffer.alloc(n), peak: 0.2 });
  assert.equal(gate.pass(piece(1)).length, 1);
  r.mute.onKey(key('down', SPACE_VK, { swallowed: true }));
  assert.equal(gate.pass(piece(2)).length, 0);
  r.at(300);
  await sleep(SPACE_TAP_MAX_MS + 40);
  assert.deepEqual(r.shown, [{ kind: 'listening', handsFree: true, muted: true }]);
  r.at(900);
  r.mute.onKey(key('up', SPACE_VK, { swallowed: true }));
  assert.deepEqual(r.shown.at(-1), { kind: 'listening', handsFree: true });
  assert.deepEqual(gate.pass(piece(3)).map((p) => p.pcm.length), [3], 'only audio after release');
  assert.ok(!r.calls.includes('tap'), 'a hold types nothing');
  const lines = await captureConsole(async () => r.mute.end());
  assert.ok(lines.some((l) => l.includes('hold Space: muted 1 time, 900 ms in all')), lines.join('\n'));
});

test('hold Space: a key the helper typed after the space ends the tap without a second space', () => {
  const r = rig();
  r.mute.begin();
  r.mute.onKey(key('down', SPACE_VK, { swallowed: true }));
  r.at(60);
  r.mute.onKey(key('down', 0x57, { swallowed: true, spaceFirst: true }));
  r.at(200);
  r.mute.onKey(key('up', SPACE_VK, { swallowed: true }));
  assert.ok(!r.calls.includes('tap'));
  r.mute.end();
});

test('hold Space: only hands-free dictations turn it on, and every recording end turns it off', async () => {
  const hooks: string[] = [];
  const { deps } = dictationRig({}, { handsFree: { begin: () => hooks.push('begin'), end: () => hooks.push('end') } });
  const controller = new DictationController(deps);
  await captureConsole(async () => {
    controller.toggleHandsFree();
    assert.deepEqual(hooks, ['begin']);
    await sleep(350);
    controller.toggleHandsFree();
    await drain(controller);
  });
  assert.deepEqual(hooks, ['begin', 'end']);
});

test('hold Space: a hook that throws never breaks the dictation', async () => {
  const { deps, inserter } = dictationRig({}, { handsFree: { begin: () => { throw new Error('boom'); }, end: () => { throw new Error('boom'); } } });
  const controller = new DictationController(deps);
  const lines = await captureConsole(async () => {
    controller.toggleHandsFree();
    await sleep(350);
    controller.toggleHandsFree();
    await drain(controller);
  });
  assert.equal(inserter.pastes.length, 1);
  assert.ok(lines.some((l) => l.includes('hold Space: boom')));
});
