import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DictationController } from '../main/dictation';
import { parseHotkey } from '../main/keys';
import { isTerminal, ReleaseHotkeys, runOnSelection, type SelectionDeps } from '../main/selection';
import { normalizeSettings } from '../main/settings';
import { transformRequest } from '../main/transformer';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { BUILTIN_TRANSFORMS, newTransformId, normalizeTransforms } from '../shared/transforms';
import { captureConsole, dictationRig, drain, holdHotkey } from './helpers';

// Step 15: Transforms.

test('the three built-in transforms are always there; your own are kept; bad entries are dropped', () => {
  const list = normalizeTransforms([
    { id: 'shorten', name: 'Make it short', instructions: 'Shorter.', hotkey: 'Ctrl+Alt+9' },
    { id: 'custom-1', name: 'Pirate', instructions: 'Say it like a pirate.', hotkey: 'Ctrl+Alt+9' },
    { id: 'custom-2', name: '', instructions: 'x' },
    { id: '../evil', name: 'x', instructions: 'y' },
  ]);
  assert.deepEqual(list.map((t) => t.id), ['clean', 'shorten', 'prompt', 'custom-1']);
  assert.equal(list[1].name, 'Make it short', 'built-ins can be edited');
  assert.equal(list[1].builtin, true);
  assert.equal(list[3].hotkey, null, 'a hotkey already used by another transform is dropped');
  assert.equal(newTransformId(list), 'custom-2');
  assert.deepEqual(DEFAULT_SETTINGS.transforms.map((t) => t.hotkey), BUILTIN_TRANSFORMS.map((t) => t.hotkey));
  assert.equal(DEFAULT_SETTINGS.transformsEnabled, false, 'off until you turn it on');
});

test('a transform hotkey that clashes with the dictation or meeting hotkey, or is invalid, is dropped', () => {
  const s = normalizeSettings({
    ...DEFAULT_SETTINGS,
    meetingHotkey: 'Ctrl+Alt+M',
    transforms: [
      { ...BUILTIN_TRANSFORMS[0], hotkey: 'Ctrl+Alt+M' },
      { ...BUILTIN_TRANSFORMS[1], hotkey: 'NotAKey+Q' },
      { ...BUILTIN_TRANSFORMS[2] },
    ],
    transformAutoId: 'gone',
  });
  assert.deepEqual(s.transforms.map((t) => t.hotkey), [null, null, 'Ctrl+Alt+3']);
  assert.equal(s.transformAutoId, 'clean');
});

test('hotkeys fire when let go, not when pressed; another key in between cancels', () => {
  const keys = new ReleaseHotkeys<string>();
  keys.set([{ spec: 'Ctrl+Alt+1', value: 'clean' }, { spec: 'bad+++', value: 'x' }]);
  const vk = parseHotkey('Ctrl+Alt+1').groups.map((g) => g[0]);
  const press = (...k: number[]) => keys.onKeysChanged(new Set(k));
  assert.equal(press(vk[0]), null);
  assert.equal(press(vk[0], vk[1]), null);
  assert.equal(press(vk[0], vk[1], vk[2]), null, 'pressed: not yet');
  assert.equal(press(vk[0], vk[1]), null, 'still holding Ctrl+Alt');
  assert.equal(press(), 'clean', 'all keys up: fire');
  press(vk[0], vk[1], vk[2]);
  assert.equal(press(vk[0], vk[1], vk[2], 0x41), null);
  assert.equal(press(), null, 'cancelled by the extra key');
});

function fakes(over: Partial<SelectionDeps> & { selection?: string; front?: { exe: string; pid: number }[] } = {}) {
  const events: string[] = [];
  let clip = 'your clipboard';
  const fronts = over.front ?? [{ exe: 'OUTLOOK.EXE', pid: 7 }];
  let f = 0;
  const deps: SelectionDeps = {
    pressCopy: async () => {
      events.push('ctrl+c');
      clip = over.selection ?? 'the selected text';
    },
    clipboard: {
      snapshot: async () => {
        const saved = clip;
        return async () => {
          clip = saved;
          events.push('restored');
        };
      },
      clear: () => void (clip = ''),
      readText: async () => clip,
      writeText: async (t) => void (clip = t),
    },
    foreground: async () => fronts[Math.min(f++, fronts.length - 1)],
    paste: async (t) => (events.push(`paste ${t}`), { ok: true }),
    transform: async (t) => t.toUpperCase(),
    notify: (s) => void events.push(`pill ${s.kind}${'text' in s ? ` ${s.text}` : ''}`),
    wait: async () => {},
    ...over,
  };
  return { deps, events, clip: () => clip };
}

test('selected text is copied, transformed, pasted over itself, and your clipboard is put back', async () => {
  const { deps, events, clip } = fakes();
  assert.equal(await runOnSelection(deps, 'Shorten it'), 'replaced');
  assert.deepEqual(events, ['ctrl+c', 'pill polishing', 'paste THE SELECTED TEXT', 'pill done Shorten it', 'restored']);
  assert.equal(clip(), 'your clipboard');
});

test('nothing selected: says so, nothing is sent or pasted, clipboard put back', async () => {
  let sent = false;
  const { deps, events, clip } = fakes({ selection: '', transform: async (t) => ((sent = true), t) });
  assert.equal(await runOnSelection(deps, 'Clean it up'), 'no-selection');
  assert.equal(sent, false);
  assert.ok(events.includes('pill info Clean it up: select some text first'));
  assert.equal(clip(), 'your clipboard');
});

test('switched apps while Claude worked: the result is left on the clipboard, not pasted', async () => {
  const { deps, events, clip } = fakes({ front: [{ exe: 'OUTLOOK.EXE', pid: 7 }, { exe: 'chrome.exe', pid: 9 }] });
  assert.equal(await runOnSelection(deps, 'x'), 'copied');
  assert.ok(!events.some((e) => e.startsWith('paste')));
  assert.equal(clip(), 'THE SELECTED TEXT');
});

test('an admin app keeps the result on the clipboard; a failure puts your clipboard back', async () => {
  const admin = fakes({ paste: async () => ({ ok: false, blocked: 'elevated' as const }) });
  assert.equal(await runOnSelection(admin.deps, 'x'), 'admin');
  assert.ok(!admin.events.includes('restored'));
  const broken = fakes({ transform: async () => Promise.reject(new Error('rate limited')) });
  await captureConsole(async () => assert.equal(await runOnSelection(broken.deps, 'x'), 'failed'));
  assert.equal(broken.clip(), 'your clipboard');
});

test('never in a terminal, where Ctrl+C would stop a running program', async () => {
  assert.ok(isTerminal('WindowsTerminal.exe') && isTerminal('pwsh.exe') && !isTerminal('notepad.exe') && !isTerminal(null));
  const { deps, events } = fakes({ front: [{ exe: 'WindowsTerminal.exe', pid: 3 }] });
  assert.equal(await runOnSelection(deps, 'x'), 'failed');
  assert.deepEqual(events, ["pill info Transforms don't run in terminals"]);
});

test('"Run after every dictation" rewrites it before the dictionary, only when Transforms is on', async () => {
  for (const enabled of [true, false]) {
    const calls: string[] = [];
    const rig = dictationRig(
      { transformsEnabled: enabled, transformAuto: true, transformAutoId: 'shorten', snippets: [{ trigger: 'sig', text: 'Bye.' }] },
      { transformer: { run: async (instructions, text) => (calls.push(instructions), `${text.toUpperCase()} sig`) } },
    );
    rig.stt.fallback = 'hello there';
    const controller = new DictationController(rig.deps);
    await captureConsole(async () => {
      await holdHotkey(controller, rig.deps.settings());
      await drain(controller);
    });
    if (enabled) {
      assert.deepEqual(calls, [BUILTIN_TRANSFORMS[1].instructions]);
      assert.deepEqual(rig.inserter.pastes, ['HELLO THERE Bye. '], 'snippets still apply after the transform');
    } else {
      assert.deepEqual(calls, []);
      assert.deepEqual(rig.inserter.pastes, ['hello there ']);
    }
  }
});

test('a failed transform pastes the dictation as it was', async () => {
  const rig = dictationRig({ transformsEnabled: true, transformAuto: true }, { transformer: { run: async () => Promise.reject(new Error('offline')) } });
  const controller = new DictationController(rig.deps);
  await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await drain(controller);
  });
  assert.deepEqual(rig.inserter.pastes, ['hello world ']);
});

test('the request: low effort, fallback only for Opus and Sonnet', () => {
  const haiku = transformRequest('claude-haiku-5-5', 'Shorter.', 'some text', 'OUTLOOK.EXE');
  assert.ok(!('fallbacks' in haiku));
  assert.deepEqual(haiku.output_config, { effort: 'low' });
  assert.match(haiku.messages[0].content, /Destination app: OUTLOOK.EXE[\s\S]*<instruction>\nShorter.\n<\/instruction>[\s\S]*<text>\nsome text\n<\/text>/);
  const opus = transformRequest('claude-opus-5-5', 'x', 'y') as ReturnType<typeof transformRequest> & { fallbacks?: string };
  assert.equal(opus.fallbacks, 'default');
});
