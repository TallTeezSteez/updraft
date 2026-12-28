import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  agentPlist,
  AGENT_LABEL,
  DictationKeyRemap,
  F5_KEY,
  hotkeyToRestore,
  isRemapped,
  MIC_KEY,
  mappingJson,
  parseMappings,
  undoCommands,
  withoutRemap,
  withRemap,
} from '../main/platform/mac/key-remap';

// Nothing here runs hidutil: a pretend one stands in, so tests never change this computer's keyboard.
function fakeHidutil(initial: { src: number; dst: number }[] = [], opts: { refuseSet?: boolean; failAt?: string } = {}) {
  let mappings = initial;
  const calls: string[][] = [];
  const run = async (program: string, args: string[]): Promise<string> => {
    calls.push([program, ...args]);
    if (program.endsWith('launchctl')) throw new Error('not loaded');
    if (args[1] === '--set') {
      if (!opts.refuseSet) {
        const parsed = JSON.parse(args[2]).UserKeyMapping as { HIDKeyboardModifierMappingSrc: number; HIDKeyboardModifierMappingDst: number }[];
        mappings = parsed.map((m) => ({ src: m.HIDKeyboardModifierMappingSrc, dst: m.HIDKeyboardModifierMappingDst }));
      }
      return '';
    }
    if (!mappings.length) return 'RegistryID  Key   Value\n1000007bd   UserKeyMapping   (null)\n';
    const blocks = mappings
      .map((m) => `    {\n        HIDKeyboardModifierMappingDst = ${m.dst};\n        HIDKeyboardModifierMappingSrc = ${m.src};\n    }`)
      .join(',\n');
    return `RegistryID  Key   Value\n1000007bd   UserKeyMapping   (\n${blocks}\n)\n10000090e   UserKeyMapping   (\n${blocks}\n)\n`;
  };
  return { run, calls, get mappings() { return mappings; } };
}

function rig(fake = fakeHidutil()) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'updraft-remap-'));
  const remap = new DictationKeyRemap({ run: fake.run, home, stateFile: path.join(home, 'data', 'state.json'), uid: 501 });
  return { remap, fake, home, done: () => rmSync(home, { recursive: true, force: true }) };
}

const CAPS_TO_CTRL = { src: 0x700000039, dst: 0x7000000e0 };

test('the remap uses the keys you asked for', () => {
  assert.equal(MIC_KEY, 0xc000000cf);
  assert.equal(F5_KEY, 0x70000003e);
  assert.equal(mappingJson([{ src: MIC_KEY, dst: F5_KEY }]), '{"UserKeyMapping":[{"HIDKeyboardModifierMappingSrc":51539607759,"HIDKeyboardModifierMappingDst":30064771134}]}');
});

test('reads no remaps, and collapses the same remap listed once per keyboard', () => {
  assert.deepEqual(parseMappings('RegistryID  Key  Value\n1000007bd  UserKeyMapping  (null)\n'), []);
  const out = '1 UserKeyMapping (\n {\n HIDKeyboardModifierMappingDst = 30064771134;\n HIDKeyboardModifierMappingSrc = 51539607759;\n }\n)\n2 UserKeyMapping (\n {\n HIDKeyboardModifierMappingSrc = 0xC000000CF;\n HIDKeyboardModifierMappingDst = 0x70000003E;\n }\n)\n';
  assert.deepEqual(parseMappings(out), [{ src: MIC_KEY, dst: F5_KEY }]);
});

test('your other key remaps survive turning this on and off', () => {
  const on = withRemap([CAPS_TO_CTRL]);
  assert.ok(on.some((m) => m.src === CAPS_TO_CTRL.src));
  assert.ok(isRemapped(on));
  assert.deepEqual(withoutRemap(on), [CAPS_TO_CTRL]);
});

test('the login item is valid and runs only hidutil', () => {
  const plist = agentPlist(withRemap([]));
  assert.match(plist, new RegExp(`<string>${AGENT_LABEL}</string>`));
  assert.match(plist, /<string>\/usr\/bin\/hidutil<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.doesNotMatch(plist, /KeepAlive/);
});

test('turning it on applies the remap, adds the login item, and remembers your hotkey', async () => {
  const r = rig();
  assert.equal(r.remap.isOn(), false, 'off on a new install');
  await r.remap.enable('RAlt');
  assert.ok(isRemapped(r.fake.mappings));
  assert.equal(r.remap.isOn(), true);
  assert.match(readFileSync(r.remap.agentFile, 'utf8'), /hidutil/);
  r.done();
});

test('turning it off removes everything and gives back the old hotkey', async () => {
  const r = rig(fakeHidutil([CAPS_TO_CTRL]));
  await r.remap.enable('RAlt');
  assert.equal(await r.remap.disable(), 'RAlt');
  assert.deepEqual(r.fake.mappings, [CAPS_TO_CTRL], 'only our remap is gone');
  assert.equal(existsSync(r.remap.agentFile), false);
  assert.equal(r.remap.isOn(), false);
  r.done();
});

test('if macOS refuses the change, no login item is left behind', async () => {
  const r = rig(fakeHidutil([], { refuseSet: true }));
  await assert.rejects(() => r.remap.enable('RAlt'), /did not accept/);
  assert.equal(r.remap.isOn(), false);
  r.done();
});

test('if macOS refuses the undo, the setting stays on rather than half undone', async () => {
  const r = rig(fakeHidutil([{ src: MIC_KEY, dst: F5_KEY }], { refuseSet: true }));
  r.fake.calls.length = 0;
  const { writeFileSync, mkdirSync } = await import('node:fs');
  mkdirSync(path.dirname(r.remap.agentFile), { recursive: true });
  writeFileSync(r.remap.agentFile, 'x');
  await assert.rejects(() => r.remap.disable(), /did not undo/);
  assert.equal(r.remap.isOn(), true);
  r.done();
});

test('at start it restores the remap only while the setting is on', async () => {
  const off = rig();
  await off.remap.ensureApplied();
  assert.equal(off.fake.calls.length, 0, 'never touches the keyboard when off');
  off.done();
  const on = rig();
  await on.remap.enable('RAlt');
  await on.fake.run('/usr/bin/hidutil', ['property', '--set', '{"UserKeyMapping":[]}']);
  await on.remap.ensureApplied();
  assert.ok(isRemapped(on.fake.mappings));
  on.done();
});

test('the hotkey to go back to is never F5 itself', () => {
  assert.equal(hotkeyToRestore('Ctrl+Win', 'RAlt'), 'Ctrl+Win');
  assert.equal(hotkeyToRestore('F5', 'RAlt'), 'RAlt');
  assert.equal(hotkeyToRestore(null, 'RAlt'), 'RAlt');
});

test('the written undo steps cover the remap and the login item', () => {
  const text = undoCommands(withRemap([]), '/Users/me');
  assert.match(text, /hidutil property --set '\{"UserKeyMapping":\[\]\}'/);
  assert.match(text, new RegExp(`launchctl bootout gui/\\$\\(id -u\\)/${AGENT_LABEL}`));
  assert.match(text, new RegExp(`rm "/Users/me/Library/LaunchAgents/${AGENT_LABEL}.plist"`));
});
