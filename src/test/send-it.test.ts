import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { HistoryEntry } from '../shared/history';
import type { PasteResultMessage, PasteTarget } from '../shared/helper-protocol';
import type { Settings } from '../shared/settings';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { parseSendIt } from '../shared/send-it';
import { normalizeSettings } from '../main/settings';
import { DictationController } from '../main/dictation';
import { captureConsole, dictationRig, drain, FakeInserter, holdHotkey } from './helpers';

const repo = path.join(__dirname, '..', '..');

test('send it: these end with a standalone "send it" and are sent', () => {
  const cases: [string, string][] = [
    ['send it', ''],
    ['Send it.', ''],
    ['  SEND IT!  ', ''],
    ['Sent it.', ''],
    ['Sounds good, send it.', 'Sounds good'],
    ['Sounds good. Send it!', 'Sounds good.'],
    ['Running late; send it', 'Running late'],
    ['On my way - send it', 'On my way'],
    ['See you at 5 send it', 'See you at 5'],
    ['Thanks so much send it.', 'Thanks so much'],
    ['Okay, sent it.', 'Okay'],
    ['Done! Sent it', 'Done!'],
    ['Wait... send it', 'Wait...'],
    ['Lunch at noon?\nSend it.', 'Lunch at noon?'],
    ['Looks good, send   it…', 'Looks good'],
  ];
  for (const [said, rest] of cases) assert.deepEqual(parseSendIt(said), { text: rest }, said);
});

test('send it: ordinary sentences with "send it" in them are never sent', () => {
  for (const said of [
    "I'll send it later",
    "I'll send it.",
    'Can you send it?',
    'I want to send it',
    'Please send it',
    'We will send it',
    "Don't send it",
    'Just send it',
    'I already sent it.',
    'She sent it',
    'Resend it',
    'send it to Mike',
    'Tell him "send it"',
    'sending it',
    'send',
    '',
    'it',
  ]) {
    assert.equal(parseSendIt(said), null, said);
  }
});

test('send it: the setting is off by default and only a real true turns it on', () => {
  assert.equal(DEFAULT_SETTINGS.sendItEnter, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, sendItEnter: 'yes' as unknown as boolean }).sendItEnter, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, sendItEnter: true }).sendItEnter, true);
});

test('send it: a switch in Settings › Writing, beside Paste', () => {
  const html = readFileSync(path.join(repo, 'static', 'app.html'), 'utf8');
  const writing = html.indexOf('data-section="writing" aria-label="Writing"');
  const at = html.indexOf('id="send-it"');
  assert.ok(writing > 0 && at > writing && at < html.indexOf('<section', writing + 1), 'in the Writing section');
  assert.ok(at > html.indexOf('id="paste"'), 'after Paste');
});

test('send it: both helpers know the sendEnter command', () => {
  const rust = readFileSync(path.join(repo, 'helper', 'src', 'main.rs'), 'utf8');
  assert.match(rust, /SendEnter \{/);
  assert.match(readFileSync(path.join(repo, 'helper', 'src', 'input.rs'), 'utf8'), /VK_RETURN: u16 = 0x0D/);
  const swift = readFileSync(path.join(repo, 'helper', 'mac', 'main.swift'), 'utf8');
  assert.match(swift, /case "sendEnter":/);
  assert.match(swift, /keyReturn: CGKeyCode = 36/);
});

/** FakeInserter plus Enter, with a log of what happened in order. */
class EnterInserter extends FakeInserter {
  events: string[] = [];
  enterResult: Partial<PasteResultMessage> = { ok: true };
  /** What foreground() answers, in order (the last one repeats). */
  fronts: (PasteTarget | null)[] = [];
  override async paste(text: string): Promise<PasteResultMessage> {
    this.events.push(`paste:${text}`);
    return super.paste(text);
  }
  override async foreground(): Promise<PasteTarget | null> {
    return this.fronts.length > 1 ? this.fronts.shift()! : (this.fronts[0] ?? this.target);
  }
  async sendEnter(hwnd?: number): Promise<PasteResultMessage> {
    this.events.push(`enter:${hwnd ?? '-'}`);
    return { type: 'pasteResult', id: 'k', ok: false, target: this.target, ...this.enterResult } as PasteResultMessage;
  }
}

async function dictate(said: string, s: Partial<Settings>, setup: (i: EnterInserter) => void = () => {}, copied: string[] = []) {
  const recorded: HistoryEntry[] = [];
  const inserter = new EnterInserter();
  inserter.target = { exe: 'Slack.exe', pid: 77, elevated: false, hwnd: 1234 };
  setup(inserter);
  const rig = dictationRig({ sendItEnter: true, ...s }, { history: { record: (e) => recorded.push(e) }, inserter, copyText: (t) => copied.push(t) });
  rig.stt.fallback = said;
  const controller = new DictationController(rig.deps);
  const lines = await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await drain(controller);
  });
  return { inserter, recorded, ui: rig.ui, lines, copied };
}

test('send it: pastes the rest without a trailing space, then presses Enter in the window it pasted into', async () => {
  const { inserter, recorded, lines } = await dictate('Sounds good, send it.', {});
  assert.deepEqual(inserter.events, ['paste:Sounds good', 'enter:1234']);
  assert.equal(recorded[0].text, 'Sounds good');
  assert.equal(recorded[0].outcome, 'pasted');
  assert.equal(recorded[0].words, 2);
  assert.ok(lines.some((l) => l.includes('send it: pressed Enter in Slack.exe')));
  assert.ok(!lines.some((l) => l.includes('Sounds good')), 'the words are never logged');
});

test('send it: only "send it" said presses Enter alone, in the window you started in, and records nothing', async () => {
  const { inserter, recorded, ui } = await dictate('Send it.', {});
  assert.deepEqual(inserter.events, ['enter:1234']);
  assert.equal(recorded.length, 0);
  assert.deepEqual(ui.shown.at(-1), { kind: 'done', text: 'Enter pressed' });
});

test('send it: off, not said, or paste off: pasted exactly as before and no Enter', async () => {
  const off = await dictate('Sounds good, send it.', { sendItEnter: false });
  assert.deepEqual(off.inserter.events, ['paste:Sounds good, send it. ']);
  const plain = await dictate("I'll send it later", {});
  assert.deepEqual(plain.inserter.events, ["paste:I'll send it later "]);
  const pasteOff = await dictate('Sounds good, send it.', { pasteEnabled: false });
  assert.deepEqual(pasteOff.inserter.events, []);
  assert.equal(pasteOff.recorded[0].text, 'Sounds good, send it.');
});

test('send it: no Enter when the paste failed or was blocked', async () => {
  const failed = await dictate('Hi, send it', {}, (i) => (i.result = { ok: false, error: 'boom' }));
  assert.deepEqual(failed.inserter.events, ['paste:Hi']);
  assert.equal(failed.recorded[0].outcome, 'not-pasted');
  const blocked = await dictate('Hi, send it', {}, (i) => (i.result = { ok: false, blocked: 'elevated' }));
  assert.deepEqual(blocked.inserter.events, ['paste:Hi']);
});

test('send it: no Enter when you switched apps (the text is copied instead)', async () => {
  const slack = { exe: 'Slack.exe', pid: 77, elevated: false, hwnd: 1234 };
  const chrome = { exe: 'chrome.exe', pid: 88, elevated: false, hwnd: 999 };
  const moved = await dictate('Hi, send it', {}, (i) => (i.fronts = [slack, chrome]));
  assert.deepEqual(moved.inserter.events, []);
  assert.deepEqual(moved.copied, ['Hi ']);
  const alone = await dictate('send it', {}, (i) => (i.fronts = [slack, chrome]));
  assert.deepEqual(alone.inserter.events, [], 'Enter alone is not pressed in another app either');
  assert.deepEqual(alone.ui.shown.at(-1), { kind: 'info', text: 'You switched apps: Enter not pressed' });
});

test('send it: when the helper refuses Enter (window changed), the pill says so', async () => {
  const { inserter, ui, lines } = await dictate('Hi, send it', {}, (i) => (i.enterResult = { ok: false, error: 'the window in front changed' }));
  assert.deepEqual(inserter.events, ['paste:Hi', 'enter:1234']);
  assert.deepEqual(ui.shown.at(-1), { kind: 'info', text: 'Enter not pressed' });
  assert.ok(lines.some((l) => l.includes('Enter not pressed in Slack.exe: the window in front changed')));
});

test('send it: does nothing with a helper that has no Enter command', async () => {
  const recorded: HistoryEntry[] = [];
  const rig = dictationRig({ sendItEnter: true }, { history: { record: (e) => recorded.push(e) } });
  rig.stt.fallback = 'Hi, send it';
  const controller = new DictationController(rig.deps);
  await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await drain(controller);
  });
  assert.deepEqual(rig.inserter.pastes, ['Hi, send it ']);
});
