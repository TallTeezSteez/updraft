import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HistoryEntry } from '../shared/history';
import type { Settings } from '../shared/settings';
import {
  applyDictionary,
  applyReplacements,
  expandSnippets,
  mergeByKey,
  normalizeReplacements,
  normalizeSnippets,
  normalizeWords,
  parseDictionaryImport,
  parseSnippetImport,
} from '../shared/dictionary';
import { DictationController } from '../main/dictation';
import { normalizeSettings } from '../main/settings';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { captureConsole, dictationRig, drain, holdHotkey } from './helpers';

// Step 5: Dictionary words and replacements, and Snippets.

test('replacements: whole words, any capitals, capitalized at a sentence start', () => {
  const reps = [{ from: 'tstat', to: 'thermostat' }, { from: 'bd', to: 'Blue Ridge Experts' }];
  assert.deepEqual(applyReplacements('Tstat is broken. Call bd about the tstat.', reps), {
    text: 'Thermostat is broken. Call Blue Ridge Experts about the thermostat.',
    count: 3,
  });
  assert.equal(applyReplacements('The tstats and abd stay.', reps).count, 0, 'never inside another word');
  assert.equal(applyReplacements('Pay $5 (cash)', [{ from: '$5 (cash)', to: 'five dollars' }]).text, 'Pay five dollars', 'special characters are literal');
  assert.equal(applyReplacements('x', [{ from: 'x', to: '$& $1' }]).text, '$& $1', 'replacement text is literal');
});

test('longer phrases win over shorter ones that overlap', () => {
  const reps = [{ from: 'smith', to: 'Smith' }, { from: 'smith job', to: 'Smith & Sons job' }];
  assert.equal(applyReplacements('the smith job', reps).text, 'the Smith & Sons job');
});

test('snippets: the trigger becomes the text, and duplicate punctuation is dropped', () => {
  const snippets = [{ trigger: 'start time', text: "I'll send your start time by end of day." }, { trigger: 'sign off', text: 'Thanks, Jamie' }];
  assert.equal(expandSnippets('Start time.', snippets).text, "I'll send your start time by end of day.");
  assert.equal(expandSnippets('Hi Bob, start time. See you.', snippets).text, "Hi Bob, I'll send your start time by end of day. See you.");
  assert.equal(expandSnippets('Sign off.', snippets).text, 'Thanks, Jamie.', 'punctuation kept when the snippet has none');
  assert.equal(expandSnippets('Start, time', snippets).count, 1, 'a comma the transcriber added between the words still matches');
  assert.equal(expandSnippets('restart time', snippets).count, 0);
});

test('replacements run before snippets', () => {
  const r = applyDictionary('my addr', { replacements: [{ from: 'addr', to: 'address' }], snippets: [{ trigger: 'my address', text: '1 Main St.' }] });
  assert.deepEqual(r, { text: '1 Main St.', replaced: 1, snippets: 1 });
});

test('saved lists are cleaned up: blanks, duplicates and bad entries dropped', () => {
  assert.deepEqual(normalizeWords(['Daikin', ' daikin ', '', 'R-32', 5]), ['Daikin', 'R-32']);
  assert.deepEqual(normalizeReplacements([{ from: 'a', to: 'b' }, { from: 'A', to: 'c' }, { from: '', to: 'x' }, null]), [{ from: 'a', to: 'b' }]);
  assert.deepEqual(normalizeSnippets('nope'), []);
  const s = normalizeSettings({ ...DEFAULT_SETTINGS, replacements: 'bad' as unknown as Settings['replacements'], snippets: [{ trigger: 'x', text: 'y' }] });
  assert.deepEqual(s.replacements, []);
  assert.deepEqual(s.snippets, [{ trigger: 'x', text: 'y' }]);
  assert.deepEqual(DEFAULT_SETTINGS.replacements, []);
  assert.deepEqual(DEFAULT_SETTINGS.snippets, []);
});

test('import: words, replacements in several formats, header rows skipped', () => {
  const r = parseDictionaryImport('﻿word\nDaikin\nServiceTitan\nfrom,to\ntstat, thermostat\nbd -> Blue Ridge\nhvac\tHVAC\n# comment\n"a, b",c\n');
  assert.deepEqual(r.words, ['Daikin', 'ServiceTitan']);
  assert.deepEqual(r.replacements, [
    { from: 'tstat', to: 'thermostat' },
    { from: 'bd', to: 'Blue Ridge' },
    { from: 'hvac', to: 'HVAC' },
    { from: 'a, b', to: 'c' },
  ]);
  assert.deepEqual(parseSnippetImport('trigger,text\nstart time, I will send it by five.\nbad line\n'), [{ trigger: 'start time', text: 'I will send it by five.' }]);
  assert.deepEqual(mergeByKey(['Daikin'], ['daikin', 'R-32'], (w) => w), { list: ['Daikin', 'R-32'], added: 1 });
});

test('dictation applies replacements and snippets before pasting, and history counts them', async () => {
  const recorded: HistoryEntry[] = [];
  const rig = dictationRig(
    { replacements: [{ from: 'tstat', to: 'thermostat' }], snippets: [{ trigger: 'sign off', text: 'Thanks, Jamie.' }] },
    { history: { record: (e) => recorded.push(e) } },
  );
  rig.stt.fallback = 'the tstat is in. sign off.';
  const controller = new DictationController(rig.deps);
  const lines = await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await drain(controller);
  });
  assert.deepEqual(rig.inserter.pastes, ['the thermostat is in. Thanks, Jamie. ']);
  assert.equal(recorded[0].text, 'the thermostat is in. Thanks, Jamie.');
  assert.equal(recorded[0].replaced, 1);
  assert.equal(recorded[0].snippets, 1);
  assert.equal(recorded[0].cleaned, false);
  assert.ok(lines.some((l) => /dictionary: 1 replaced, 1 snippets/.test(l)));
  assert.ok(!lines.some((l) => /thermostat|Jamie/.test(l)), 'the words never reach the log');
});

test('cleanup runs first; a cleaned dictation is marked for Insights', async () => {
  const recorded: HistoryEntry[] = [];
  const rig = dictationRig({ cleanupEnabled: true, snippets: [{ trigger: 'sign off', text: 'Bye.' }] }, { history: { record: (e) => recorded.push(e) } });
  rig.stt.fallback = 'um sign off';
  const controller = new DictationController(rig.deps);
  await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await drain(controller);
  });
  assert.equal(rig.cleaner.calls[0].text, 'um sign off', 'Claude sees the transcript, not the snippet');
  assert.equal(recorded[0].text, 'Cleaned: um Bye.');
  assert.equal(recorded[0].cleaned, true);
});
