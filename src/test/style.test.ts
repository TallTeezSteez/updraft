import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DictationController } from '../main/dictation';
import { normalizeSettings } from '../main/settings';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { appKind, DEFAULT_STYLES, normalizeStyles, TONE_INFO, toneFor } from '../shared/style';
import { captureConsole, dictationRig, drain, holdHotkey } from './helpers';

// Step 14: Style (tone per kind of app, through Claude cleanup).

test('apps are sorted into kinds by exe name; browsers and unknown apps are Other', () => {
  assert.equal(appKind('WhatsApp.exe'), 'personal');
  assert.equal(appKind('ms-teams.exe'), 'work');
  assert.equal(appKind('slack.exe'), 'work');
  assert.equal(appKind('OUTLOOK.EXE'), 'email');
  assert.equal(appKind('olk.exe'), 'email', 'the new Outlook');
  assert.equal(appKind('chrome.exe'), 'other');
  assert.equal(appKind(null), 'other');
});

test('the default styles, and bad saved values are repaired', () => {
  assert.deepEqual(DEFAULT_SETTINGS.styles, DEFAULT_STYLES);
  assert.deepEqual(normalizeStyles({ personal: 'formal', work: 'shouty', extra: 'casual' }), { ...DEFAULT_STYLES, personal: 'formal' });
  assert.deepEqual(normalizeSettings({ ...DEFAULT_SETTINGS, styles: null as never }).styles, DEFAULT_STYLES);
  assert.equal(toneFor('OUTLOOK.EXE', DEFAULT_STYLES), TONE_INFO.formal.instruction);
});

test('cleanup is told the tone for the app the dictation goes into', async () => {
  const rig = dictationRig({ cleanupEnabled: true, styles: { ...DEFAULT_STYLES, work: 'casual' } });
  rig.inserter.target = { exe: 'Teams.exe', pid: 5, elevated: false };
  const controller = new DictationController(rig.deps);
  await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await drain(controller);
  });
  assert.equal(rig.cleaner.calls[0].context.app, 'Teams.exe');
  assert.equal(rig.cleaner.calls[0].context.tone, TONE_INFO.casual.instruction);
});

test('with cleanup off, Style changes nothing (no Claude call)', async () => {
  const rig = dictationRig({ cleanupEnabled: false });
  const controller = new DictationController(rig.deps);
  await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await drain(controller);
  });
  assert.equal(rig.cleaner.calls.length, 0);
  assert.deepEqual(rig.inserter.pastes, ['hello world ']);
});
