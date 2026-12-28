import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AppStatus } from '../shared/app';
import { computeReadiness, realMics, type ReadinessInput } from '../shared/readiness';
import { keySource } from '../main/app-ipc';

const okStatus: AppStatus = { engine: 'ready', modelName: 'large-v3-turbo-q5_0', helperRunning: true, micError: null, keySource: 'none' };
const mic = { deviceId: 'abc', label: 'USB Microphone' };

function input(patch: Partial<ReadinessInput> = {}, status: Partial<AppStatus> = {}): ReadinessInput {
  return {
    devices: [mic],
    savedMicId: null,
    hotkeyLabel: 'RCtrl+F13',
    cleanupOn: false,
    notesOn: true,
    ...patch,
    status: { ...okStatus, ...status },
  };
}

const tile = (r: ReturnType<typeof computeReadiness>, id: string) => r.tiles.find((t) => t.id === id)!;

test('everything ready: no setup card; the Claude key is optional', () => {
  const r = computeReadiness(input());
  assert.equal(r.setupNeeded, false);
  assert.deepEqual(
    r.tiles.map((t) => [t.id, t.status, t.value]),
    [
      ['mic', 'ready', 'Windows default'],
      ['model', 'ready', 'large-v3-turbo-q5_0'],
      ['hotkey', 'ready', 'RCtrl+F13'],
      ['claude', 'optional', 'Not set'],
    ],
  );
});

test('Microphone: a recorder error wins, then none found, then the saved mic unplugged', () => {
  assert.equal(tile(computeReadiness(input({ devices: [] }, { micError: 'NotAllowedError' })), 'mic').value, "Can't open the microphone");
  assert.equal(tile(computeReadiness(input({ devices: [] })), 'mic').value, 'None found');
  const unplugged = computeReadiness(input({ savedMicId: 'gone' }));
  assert.deepEqual([tile(unplugged, 'mic').status, tile(unplugged, 'mic').value], ['attention', 'Saved mic unplugged']);
  assert.equal(unplugged.setupNeeded, true);
  assert.equal(tile(computeReadiness(input({ savedMicId: 'abc' })), 'mic').value, 'USB Microphone');
});

test('Speech model: starting, ready, or attention when the engine failed', () => {
  assert.deepEqual(
    ['starting', 'ready', 'failed'].map((engine) => {
      const t = tile(computeReadiness(input({}, { engine: engine as AppStatus['engine'] })), 'model');
      return [t.status, t.value];
    }),
    [['starting', 'Starting…'], ['ready', 'large-v3-turbo-q5_0'], ['attention', "Engine didn't start"]],
  );
  assert.equal(computeReadiness(input({}, { engine: 'starting' })).setupNeeded, false, 'starting is not a problem');
  assert.equal(computeReadiness(input({}, { engine: 'failed' })).setupNeeded, true);
});

test('Hotkey: attention when the keyboard helper is not running', () => {
  const r = computeReadiness(input({}, { helperRunning: false }));
  assert.deepEqual([tile(r, 'hotkey').status, tile(r, 'hotkey').value], ['attention', 'Keyboard helper not running']);
  assert.equal(r.setupNeeded, true);
});

test('Claude key: saved, from the environment, not set, or not used, and never needs attention', () => {
  const value = (keySourceValue: AppStatus['keySource'], cleanupOn: boolean, notesOn: boolean) => {
    const r = computeReadiness(input({ cleanupOn, notesOn }, { keySource: keySourceValue }));
    assert.notEqual(tile(r, 'claude').status, 'attention');
    assert.equal(r.setupNeeded, false);
    return tile(r, 'claude').value;
  };
  assert.equal(value('saved', true, true), 'Saved');
  assert.equal(value('env', true, true), 'From ANTHROPIC_API_KEY');
  assert.equal(value('none', true, false), 'Not set');
  assert.equal(value('none', false, true), 'Not set');
  assert.equal(value('none', false, false), 'Not used');
});

test('where the key comes from', () => {
  assert.equal(keySource({ hasApiKey: () => true }, {}), 'saved');
  assert.equal(keySource({ hasApiKey: () => false }, { ANTHROPIC_API_KEY: 'sk-test' }), 'env');
  assert.equal(keySource({ hasApiKey: () => false }, { ANTHROPIC_API_KEY: '  ' }), 'none');
  assert.equal(keySource({ hasApiKey: () => false }, {}), 'none');
});

test('the mic list drops the default and communications aliases', () => {
  const devices = [
    { kind: 'audioinput', deviceId: 'default', label: 'Default - USB Microphone' },
    { kind: 'audioinput', deviceId: 'communications', label: 'Communications - USB Microphone' },
    { kind: 'audioinput', deviceId: 'abc', label: 'USB Microphone' },
    { kind: 'audiooutput', deviceId: 'spk', label: 'Speakers' },
  ];
  assert.deepEqual(realMics(devices), [mic]);
});
