import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings';
import { SETTINGS_SECTIONS } from '../shared/app';
import { hotkeyName } from '../shared/platform-words';
import { groupShortcuts, shortcutMatches, SHORTCUT_GROUPS, type ShortcutRow } from '../shared/shortcuts';
import { listShortcuts, registerShortcutSource, type ShortcutContext } from '../main/shortcuts-list';
import { normalizeSettings } from '../main/settings';

const WIN: ShortcutContext = { platform: 'win32' };
const MAC: ShortcutContext = { platform: 'darwin' };
const settings = (patch: Partial<Settings> = {}): Settings => ({ ...DEFAULT_SETTINGS, transforms: DEFAULT_SETTINGS.transforms.map((t) => ({ ...t })), ...patch });
const byId = (rows: ShortcutRow[], id: string): ShortcutRow => {
  const row = rows.find((r) => r.id === id);
  assert.ok(row, `row ${id}`);
  return row;
};
const html = readFileSync(path.join(__dirname, '..', '..', 'static', 'app.html'), 'utf8');

test('shortcuts: every key you can change is listed, with where it is changed', () => {
  const rows = listShortcuts(settings(), WIN);
  const s = DEFAULT_SETTINGS;
  assert.deepEqual(byId(rows, 'dictate').keys, [s.hotkey]);
  assert.deepEqual(byId(rows, 'meeting').keys, [s.meetingHotkey]);
  assert.ok(!rows.some((r) => r.id.startsWith('screen-record')), 'screen recording was removed (Nov 18, 2026)');
  assert.deepEqual(byId(rows, 'clipboard-picker').keys, [s.clipboardPickerHotkey]);
  for (const t of s.transforms) assert.deepEqual(byId(rows, `transform-${t.id}`).keys, [t.hotkey]);
  // Pinned clipboard items: one summary row that leads to the Clipboard page.
  const pinned = byId(rows, 'clipboard-pinned');
  assert.deepEqual(pinned.keys, []);
  assert.equal(pinned.keysNote, 'Set per item');
  assert.deepEqual(pinned.owner, { page: 'clipboard', name: 'Clipboard' });
  for (const r of rows.filter((x) => x.rebindable)) assert.ok(r.owner, `${r.id} has a place to change it`);
  // Built-in keys have no place to change them (the page shows a lock).
  for (const r of rows.filter((x) => !x.rebindable && x.owner === null)) assert.equal(r.group === 'In the app' || r.group === 'Clipboard picker' || r.id === 'cancel-hands-free', true, r.id);
  // Labels are unique, so a clash names exactly one action.
  assert.equal(new Set(rows.map((r) => r.label)).size, rows.length);
  assert.equal(new Set(rows.map((r) => r.id)).size, rows.length);
});

test('shortcuts: Windows and Mac defaults and built-in keys', () => {
  const win = listShortcuts(settings(), WIN);
  assert.deepEqual(byId(win, 'dictate').defaultKeys, ['RCtrl+F13']);
  assert.deepEqual(byId(win, 'page-home').keys, ['Ctrl+1']);
  assert.deepEqual(byId(win, 'page-scratchpad').keys, ['Ctrl+3'], 'Captures became Scratchpad (Nov 18, 2026)');
  assert.deepEqual(byId(win, 'open-settings').keys, ['Ctrl+9']);
  const mac = listShortcuts(settings({ hotkey: 'RAlt' }), MAC);
  assert.deepEqual(byId(mac, 'dictate').defaultKeys, ['RAlt']);
  assert.deepEqual(byId(mac, 'dictate').keys.map((k) => hotkeyName(k, true)), ['Right Option']);
  assert.deepEqual(byId(mac, 'open-settings').keys.map((k) => hotkeyName(k, true)), ['Command+9', 'Command+,']);
  assert.deepEqual(byId(mac, 'page-voice').keys.map((k) => hotkeyName(k, true)), ['Command+5']);
  assert.deepEqual(byId(mac, 'meeting').keys.map((k) => hotkeyName(k, true)), ['Control+Option+M']);
  // The platform's own default wins when main knows it.
  assert.deepEqual(byId(listShortcuts(settings(), { ...WIN, defaultHotkey: 'F24' }), 'dictate').defaultKeys, ['F24']);
});

test('shortcuts: the Mac microphone key row shows only where the switch exists', () => {
  assert.equal(listShortcuts(settings(), WIN).some((r) => r.id === 'mac-mic-key'), false);
  assert.equal(listShortcuts(settings(), { ...MAC, macMicKey: null }).some((r) => r.id === 'mac-mic-key'), false);
  const off = byId(listShortcuts(settings(), { ...MAC, macMicKey: false }), 'mac-mic-key');
  assert.equal(off.enabled, false);
  assert.deepEqual(off.turnOn, { elementId: 'mac-dictation-key' });
  assert.equal(byId(listShortcuts(settings(), { ...MAC, macMicKey: true }), 'mac-mic-key').enabled, true);
});

test('shortcuts: no clashes by default; a clash names the other action on both rows', () => {
  for (const ctx of [WIN, MAC]) for (const r of listShortcuts(settings(), ctx)) assert.deepEqual(r.clashes, [], r.id);
  const rows = listShortcuts(settings({ clipboardPickerHotkey: 'Ctrl+Alt+1' }), WIN);
  assert.deepEqual(byId(rows, 'clipboard-picker').clashes, ['Transform: Clean it up']);
  assert.deepEqual(byId(rows, 'transform-clean').clashes, ['Open the clipboard picker']);
  assert.deepEqual(byId(rows, 'transform-shorten').clashes, []);
  // Ctrl matches Left or Right Ctrl, the way the key hook does.
  const lr = listShortcuts(settings({ meetingHotkey: 'LCtrl+Alt+1' }), WIN);
  assert.deepEqual(byId(lr, 'meeting').clashes, ['Transform: Clean it up']);
  // The dictation key itself is shared by the hands-free rows: that's not a clash.
  assert.deepEqual(byId(lr, 'tap-to-toggle').clashes, []);
});

test('shortcuts: keys the system uses get a warning', () => {
  const rows = listShortcuts(settings({ meetingHotkey: 'Alt+F4' }), WIN);
  assert.match(byId(rows, 'meeting').warning, /Windows reserves Alt\+F4/);
  assert.equal(byId(rows, 'dictate').warning, '');
  const mac = listShortcuts(settings({ hotkey: 'RAlt', meetingHotkey: 'Win+Space' }), MAC);
  assert.match(byId(mac, 'meeting').warning, /macOS uses Command\+Space/);
});

test('shortcuts: off features are greyed with a way to turn them on', () => {
  // Clipboard off: the picker and pinned rows point at the Clipboard switch.
  const clipOff = listShortcuts(settings({ clipboardEnabled: false }), WIN);
  for (const id of ['clipboard-picker', 'clipboard-pinned']) {
    assert.equal(byId(clipOff, id).enabled, false);
    assert.deepEqual(byId(clipOff, id).turnOn, { elementId: 'clip-enabled' });
  }
});

test('shortcuts: transforms are listed with their on/off state and a cleared key', () => {
  const off = listShortcuts(settings(), WIN).filter((r) => r.group === 'Transforms');
  assert.equal(off.length, DEFAULT_SETTINGS.transforms.length);
  assert.ok(off.every((r) => !r.enabled && r.turnOn !== null));
  const custom = settings({ transformsEnabled: true });
  custom.transforms[1].hotkey = null;
  custom.transforms.push({ id: 'mine', name: 'Make it friendly', instructions: 'x', hotkey: 'Ctrl+Alt+4' });
  const on = listShortcuts(custom, WIN).filter((r) => r.group === 'Transforms');
  assert.ok(on.every((r) => r.enabled));
  assert.deepEqual(byId(on, 'transform-shorten').keys, []);
  assert.equal(byId(on, 'transform-shorten').keysNote, 'None');
  assert.deepEqual(byId(on, 'transform-shorten').defaultKeys, ['Ctrl+Alt+2']);
  assert.equal(byId(on, 'transform-mine').label, 'Transform: Make it friendly');
  assert.deepEqual(byId(on, 'transform-mine').defaultKeys, []);
});

test('shortcuts: another feature can add its keys, and they are checked for clashes too', () => {
  const remove = registerShortcutSource(() => [
    {
      id: 'screenshot', group: 'Screenshots', label: 'Take a screenshot', description: '', keys: ['Ctrl+Alt+M'], keysNote: '',
      defaultKeys: [], rebindable: true, enabled: true, owner: { elementId: 'x' }, turnOn: null, global: true,
    },
  ]);
  try {
    const rows = listShortcuts(settings(), WIN);
    assert.deepEqual(byId(rows, 'screenshot').clashes, ['Start / stop a meeting']);
    assert.deepEqual(byId(rows, 'meeting').clashes, ['Take a screenshot']);
    // A heading the page doesn't know goes after the known ones.
    assert.deepEqual(groupShortcuts(rows).map((g) => g.group), [...SHORTCUT_GROUPS, 'Screenshots']);
  } finally {
    remove();
  }
  assert.equal(listShortcuts(settings(), WIN).some((r) => r.id === 'screenshot'), false);
});

test('shortcuts search: name, description and keys, with the Mac key words', () => {
  const win = listShortcuts(settings(), WIN);
  const find = (rows: ShortcutRow[], q: string, mac = false) => rows.filter((r) => shortcutMatches(r, q, (k) => hotkeyName(k, mac))).map((r) => r.id);
  assert.deepEqual(find(win, 'meeting'), ['meeting', 'page-meetings']);
  assert.deepEqual(find(win, 'ctrl alt m'), ['meeting']);
  assert.deepEqual(find(win, 'CONTROL OPTION M'), ['meeting']);
  assert.deepEqual(find(win, 'picker ctrl+alt'), ['clipboard-picker']);
  assert.deepEqual(find(win, 'set per item'), ['clipboard-pinned']);
  assert.equal(find(win, '').length, win.length);
  assert.deepEqual(find(win, 'nothing like this'), []);
  const mac = listShortcuts(settings({ hotkey: 'RAlt' }), MAC);
  assert.deepEqual(find(mac, 'control option m', true), ['meeting']);
  assert.deepEqual(find(mac, 'ctrl alt m', true), ['meeting']);
  for (const q of ['command 9', 'cmd 9', 'Command+9']) {
    assert.ok(find(mac, q, true).includes('open-settings'), q);
    assert.equal(find(mac, q, true).includes('page-home'), false, q);
  }
  assert.deepEqual(find(mac, 'settings command ,', true), ['open-settings']);
  // The picker's "Paste item 1 to 9" shows Ctrl+1 to Ctrl+9, and any key in between finds it.
  const nth = byId(win, 'picker-nth');
  assert.deepEqual(nth.keys, ['Ctrl+1', 'Ctrl+9']);
  assert.equal(nth.keysJoin, 'to');
  for (const q of ['ctrl 5', 'Ctrl+1', 'ctrl 9', 'paste item 7']) assert.ok(find(win, q).includes('picker-nth'), q);
  assert.ok(find(mac, 'command 5', true).includes('picker-nth'));
  assert.equal(find(win, 'ctrl 5').includes('page-home'), false);
  assert.ok(find(mac, 'right option', true).includes('dictate'));
});

test('shortcuts page: off by default, a switch in About & updates, a hidden menu item and a section', () => {
  assert.equal(DEFAULT_SETTINGS.shortcutsPage, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, shortcutsPage: 'yes' as unknown as boolean }).shortcutsPage, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, shortcutsPage: true }).shortcutsPage, true);
  assert.ok(SETTINGS_SECTIONS.includes('shortcuts'));
  // In the menu, hidden until the switch is on.
  assert.match(html, /<button class="nav navbtn" data-section="shortcuts" id="settings-nav-shortcuts" hidden><svg class="icon"[^]*?<\/svg><span>Shortcuts<\/span> <span class="pill accent newtag">New<\/span><\/button>/);
  assert.match(html, /<section class="setgroup scpage" data-section="shortcuts" aria-label="Shortcuts" hidden>/);
  for (const id of ['sc-search', 'sc-all', 'sc-clashes', 'sc-count', 'sc-list', 'sc-empty']) assert.ok(html.includes(`id="${id}"`), id);
  // The chip's label is one piece of text, so it reads "Clashes (2)" without gaps.
  assert.match(html, /<button id="sc-clashes"[^>]*>Clashes \(0\)<\/button>/);
  // The switch sits in Settings › About & updates.
  const appAt = html.indexOf('data-section="about" aria-label="About and updates"');
  const app = html.slice(appAt, html.indexOf('</section>', appAt));
  assert.match(app, /<label for="shortcuts-page">Shortcuts page \(new\)<\/label>/);
  assert.match(app, /<input id="shortcuts-page" type="checkbox" \/>/);
});

test('shortcuts page: every "Go to setting" and "Turn on in" target exists in Settings', () => {
  const custom = settings({ clipboardEnabled: false });
  const rows = [
    ...listShortcuts(custom, WIN),
    ...listShortcuts(settings(), { ...MAC, macMicKey: false }),
    ...listShortcuts(settings(), WIN),
  ];
  for (const r of rows) {
    for (const place of [r.owner, r.turnOn]) {
      if (place && 'elementId' in place) assert.ok(html.includes(`id="${place.elementId}"`), `${r.id}: ${place.elementId}`);
    }
  }
});
