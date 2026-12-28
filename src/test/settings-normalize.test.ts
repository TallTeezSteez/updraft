import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings';
import { normalizeSettings } from '../main/settings';

const quiet = <T>(fn: () => T): T => {
  const error = console.error;
  console.error = () => {};
  try {
    return fn();
  } finally {
    console.error = error;
  }
};

test('new settings default to the Mocha theme', () => {
  assert.equal(DEFAULT_SETTINGS.theme, 'mocha');
});

test('an unknown theme falls back to Mocha', () => {
  const s = quiet(() => normalizeSettings({ ...DEFAULT_SETTINGS, theme: 'neon' as Settings['theme'] }));
  assert.equal(s.theme, 'mocha');
  for (const theme of ['mocha', 'latte', 'dark', 'black', 'system'] as const) {
    assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, theme }).theme, theme);
  }
  // The light look saved before the shared theme carries over to Latte.
  assert.equal(quiet(() => normalizeSettings({ ...DEFAULT_SETTINGS, theme: 'light' as Settings['theme'] })).theme, 'latte');
});

test('history is on by default and kept 30 days; a retention not in the list falls back to 30', () => {
  assert.equal(DEFAULT_SETTINGS.historyEnabled, true);
  assert.equal(DEFAULT_SETTINGS.historyRetentionDays, 30);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, historyRetentionDays: 45 }).historyRetentionDays, 30);
  for (const days of [1, 7, 30, 90, 365, 0]) {
    assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, historyRetentionDays: days }).historyRetentionDays, days);
  }
});

test("hotkey fallbacks are unchanged", () => {
  const bad = quiet(() => normalizeSettings({ ...DEFAULT_SETTINGS, hotkey: 'NotAKey' }));
  assert.equal(bad.hotkey, DEFAULT_SETTINGS.hotkey);
  const clash = quiet(() => normalizeSettings({ ...DEFAULT_SETTINGS, hotkey: 'Ctrl+Alt+M', meetingHotkey: 'Ctrl+Alt+M' }));
  assert.equal(clash.meetingHotkey, DEFAULT_SETTINGS.meetingHotkey);
  const ok = normalizeSettings({ ...DEFAULT_SETTINGS, hotkey: 'Ctrl+Win' });
  assert.equal(ok.hotkey, 'Ctrl+Win');
});

test('a Mac falls back to its own default hotkey, and Windows keeps its own', () => {
  assert.equal(quiet(() => normalizeSettings({ ...DEFAULT_SETTINGS, hotkey: 'NotAKey' }, 'RAlt')).hotkey, 'RAlt');
  assert.equal(DEFAULT_SETTINGS.hotkey, 'RCtrl+F13');
});
