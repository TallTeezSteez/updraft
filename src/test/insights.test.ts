import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { HistoryEntry } from '../shared/history';
import {
  addToStats,
  computeInsights,
  countFillers,
  dayKey,
  emptyStats,
  fillersRemoved,
  heatmap,
  normalizeStats,
  streaks,
  topWords,
} from '../shared/insights';
import { DictationController } from '../main/dictation';
import { HistoryService, type HistoryDictation } from '../main/history/history-service';
import { HistoryStore } from '../main/history/history-store';
import { InsightsStore } from '../main/history/insights-store';
import { captureConsole, dictationRig, drain, FakeCipher, FakeSettingsStore, holdHotkey, settings, tempDir } from './helpers';

// Step 6: Insights, counted on this PC.

let n = 0;
const entry = (extra: Partial<HistoryEntry> = {}): HistoryEntry => ({
  id: `i${++n}`,
  at: '2026-11-04T15:00:00.000Z',
  app: 'OUTLOOK.EXE',
  text: 'send the install schedule',
  words: 4,
  audioMs: 2000,
  outcome: 'pasted',
  ...extra,
});

const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).getTime();

test('totals add up words, audio, fixes and fillers per day and per app; failures are not counted', () => {
  let s = emptyStats();
  s = addToStats(s, entry({ at: new Date(at(2026, 11, 3)).toISOString(), cleaned: true, replaced: 2, fillers: 3 }));
  s = addToStats(s, entry({ at: new Date(at(2026, 11, 4)).toISOString(), app: 'Teams.exe', words: 6, audioMs: 4000 }));
  s = addToStats(s, entry({ outcome: 'transcription-failed', words: 0, text: '' }));
  assert.equal(s.dictations, 2);
  assert.equal(s.words, 10);
  assert.equal(s.audioMs, 6000);
  assert.equal(s.cleaned, 1);
  assert.equal(s.replaced, 2);
  assert.equal(s.fillers, 3);
  assert.deepEqual(s.apps, { OUTLOOK: 4, Teams: 6 });
  assert.deepEqual(s.days, { '2026-11-03': 4, '2026-11-04': 6 });
  assert.equal(s.since, new Date(at(2026, 11, 3)).toISOString());
  assert.ok(!JSON.stringify(s).includes('install'), 'no dictated words in the totals');
});

test('a damaged totals file is repaired, not trusted', () => {
  const s = normalizeStats({ words: -5, dictations: 'x', days: { '2026-11-04': 3, bad: -1 }, apps: null });
  assert.equal(s.words, 0);
  assert.equal(s.dictations, 0);
  assert.deepEqual(s.days, { '2026-11-04': 3 });
  assert.deepEqual(s.apps, {});
  assert.deepEqual(normalizeStats(null), emptyStats());
});

test('filler words: counted as whole words, and only what cleanup removed', () => {
  assert.equal(countFillers('Um, so uh I mean, you know, the umbrella hum.'), 4);
  assert.equal(fillersRemoved('um so uh we, you know, start', 'So we start'), 3);
  assert.equal(fillersRemoved('hello', 'um hello'), 0, 'never negative');
});

test('words you use most skip common words, fillers and one-offs', () => {
  const words = topWords(['The install is on Thursday.', 'Move the install to Thursday, um, okay?', "Check the furnace's filter", 'furnace parts']);
  assert.deepEqual(words, ['furnace', 'install', 'thursday']);
});

test('streaks: current run ends today or yesterday; best is the longest run', () => {
  const days = { '2026-11-01': 5, '2026-11-02': 5, '2026-11-03': 5, '2026-10-20': 1, '2026-10-21': 1, '2026-10-22': 1, '2026-10-23': 1 };
  assert.deepEqual(streaks(days, at(2026, 11, 4)), { current: 3, best: 4 }, 'yesterday still counts');
  assert.deepEqual(streaks(days, at(2026, 11, 3)), { current: 3, best: 4 });
  assert.deepEqual(streaks(days, at(2026, 11, 6)), { current: 0, best: 4 });
  assert.deepEqual(streaks({}, at(2026, 11, 6)), { current: 0, best: 0 });
});

test('the streak calendar is 18 Monday-to-Sunday weeks ending this week', () => {
  const today = at(2026, 11, 4); // a Wednesday
  const cells = heatmap({ [dayKey(today)]: 100, '2026-11-02': 1 }, today);
  assert.equal(cells.length, 126);
  assert.equal(new Date(`${cells[0].day}T12:00:00`).getDay(), 1, 'starts on a Monday');
  assert.equal(cells.find((c) => c.day === '2026-11-04')?.level, 3);
  assert.equal(cells.find((c) => c.day === '2026-11-02')?.level, 1);
  assert.ok(cells.find((c) => c.day === '2026-11-06')?.future, 'later days this week are blank');
});

test('the Insights view: speed, fixes, app shares', () => {
  let s = emptyStats();
  for (let i = 0; i < 7; i++) s = addToStats(s, entry({ app: `app${i}.exe`, words: 10 * (i + 1), audioMs: 6000, cleaned: i === 0, replaced: 1 }));
  const v = computeInsights(s, [entry({ text: 'coil coil quote quote' })], { now: at(2026, 11, 4), counting: true, cleanupOn: false });
  assert.equal(v.wordsPerMinute, Math.round(280 / 0.7));
  assert.equal(v.fixes, 8);
  assert.equal(v.apps.length, 6, 'five apps and Other');
  assert.equal(v.apps[0].app, 'app6');
  assert.equal(v.apps[5].app, 'Other');
  assert.deepEqual(v.topWords, ['coil', 'quote']);
  assert.equal(computeInsights(emptyStats(), [], { now: 0, counting: true, cleanupOn: true }).wordsPerMinute, 0);
});

test('the totals file is encrypted; nothing is written without secure storage', (t) => {
  const dir = tempDir(t);
  const cipher = new FakeCipher();
  const store = new InsightsStore({ dir, cipher });
  store.add(entry({ app: 'SecretApp.exe' }));
  const file = path.join(dir, 'insights.dat');
  assert.ok(!readFileSync(file).toString('utf8').includes('SecretApp'));
  assert.equal(new InsightsStore({ dir, cipher }).get().words, 4, 'read back after a restart');
  store.clear();
  assert.equal(existsSync(file), false);
  cipher.ok = false;
  const off = new InsightsStore({ dir, cipher });
  off.add(entry());
  assert.equal(existsSync(file), false);
});

test('history counts each saved dictation, not ones with history off; Delete all clears the totals', (t) => {
  const counted: HistoryEntry[] = [];
  let cleared = 0;
  const settingsStore = new FakeSettingsStore(settings());
  const dictation: HistoryDictation = { hasAudio: () => false, retry: async () => ({ ok: false, error: 'x' }), dropAudio() {}, clearFailedAudio() {}, dropExpiredAudio() {} };
  const service = new HistoryService({
    historyStore: new HistoryStore({ dir: tempDir(t), cipher: new FakeCipher() }),
    settingsStore,
    dictation,
    pasteAgain: async () => 'pasted',
    copy() {},
    notifyChanged() {},
    insights: { add: (e) => void counted.push(e), clear: () => void cleared++ },
  });
  service.record(entry());
  settingsStore.set({ historyEnabled: false });
  service.record(entry());
  assert.equal(counted.length, 1);
  service.clearAll();
  assert.equal(cleared, 1);
});

test('dictation records how many fillers cleanup removed', async () => {
  const recorded: HistoryEntry[] = [];
  const rig = dictationRig({ cleanupEnabled: true }, { history: { record: (e) => recorded.push(e) } });
  rig.stt.fallback = 'um so uh the coil came in';
  rig.cleaner.clean = async () => ({ text: 'So the coil came in.', elapsedMs: 1 });
  const controller = new DictationController(rig.deps);
  await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await drain(controller);
  });
  assert.equal(recorded[0].fillers, 2);
  assert.equal(recorded[0].cleaned, true);
});
