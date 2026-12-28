import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HistoryEntry, PasteAgainResult } from '../shared/history';
import { HistoryService, type HistoryDictation } from '../main/history/history-service';
import { HistoryStore } from '../main/history/history-store';
import { FakeCipher, FakeSettingsStore, captureConsole, settings, tempDir } from './helpers';

function rig(t: { after(fn: () => void): void }, pasteResult: PasteAgainResult = 'pasted') {
  const calls: string[] = [];
  const historyStore = new HistoryStore({ dir: tempDir(t), cipher: new FakeCipher() });
  const settingsStore = new FakeSettingsStore(settings());
  const retryResults: Awaited<ReturnType<HistoryDictation['retry']>>[] = [];
  const dictation: HistoryDictation = {
    hasAudio: (id) => (calls.push(`hasAudio ${id}`), true),
    retry: async (id) => (calls.push(`retry ${id}`), retryResults.shift() ?? { ok: false, error: 'nothing queued' }),
    dropAudio: (id) => void calls.push(`dropAudio ${id}`),
    clearFailedAudio: () => void calls.push('clearFailedAudio'),
    dropExpiredAudio: () => void calls.push('dropExpiredAudio'),
  };
  let changed = 0;
  const service = new HistoryService({
    historyStore,
    settingsStore,
    dictation,
    pasteAgain: async (text) => (calls.push(`pasteAgain ${text}`), pasteResult),
    copy: (text) => void calls.push(`copy ${text}`),
    notifyChanged: () => void changed++,
  });
  return { service, historyStore, settingsStore, calls, retryResults, changes: () => changed };
}

let n = 0;
const entry = (extra: Partial<HistoryEntry> = {}): HistoryEntry => ({
  id: `e${++n}`,
  at: new Date().toISOString(),
  app: 'notepad.exe',
  text: 'some words here',
  words: 3,
  audioMs: 900,
  outcome: 'pasted',
  ...extra,
});

test('record saves nothing when history is off, and notifies when it saves', (t) => {
  const r = rig(t);
  r.settingsStore.set({ historyEnabled: false });
  r.service.record(entry());
  assert.equal(r.historyStore.list().entries.length, 0);
  r.settingsStore.set({ historyEnabled: true });
  const before = r.changes();
  r.service.record(entry());
  assert.equal(r.historyStore.list().entries.length, 1);
  assert.equal(r.changes(), before + 1);
});

test('Paste again marks paste-off and not-pasted entries as pasted', async (t) => {
  const r = rig(t, 'pasted');
  const a = entry({ outcome: 'paste-off' });
  const b = entry({ outcome: 'not-pasted' });
  r.service.record(a);
  r.service.record(b);
  assert.equal(await r.service.pasteAgain(a.id), 'pasted');
  assert.equal(await r.service.pasteAgain(b.id), 'pasted');
  assert.deepEqual(r.historyStore.list().entries.map((e) => e.outcome), ['pasted', 'pasted']);
});

test('a copy fallback or an admin block leaves the outcome unchanged', async (t) => {
  for (const result of ['copied', 'blocked-admin'] as const) {
    const r = rig(t, result);
    const e = entry({ outcome: 'not-pasted' });
    r.service.record(e);
    assert.equal(await r.service.pasteAgain(e.id), result);
    assert.equal(r.historyStore.get(e.id)?.outcome, 'not-pasted');
  }
});

test('a successful Retry fills in the text and marks it not-pasted; a failed one changes nothing', async (t) => {
  const r = rig(t);
  const e = entry({ outcome: 'transcription-failed', text: '', words: 0 });
  r.service.record(e);
  r.retryResults.push({ ok: false, error: 'still broken' });
  assert.deepEqual(await r.service.retry(e.id), { ok: false, error: 'still broken' });
  assert.deepEqual(r.historyStore.get(e.id), e);
  r.retryResults.push({ ok: true, text: 'recovered words', words: 2 });
  assert.deepEqual(await r.service.retry(e.id), { ok: true });
  assert.deepEqual(
    { text: r.historyStore.get(e.id)?.text, words: r.historyStore.get(e.id)?.words, outcome: r.historyStore.get(e.id)?.outcome },
    { text: 'recovered words', words: 2, outcome: 'not-pasted' },
  );
});

test('Delete drops held audio; Delete all clears it', (t) => {
  const r = rig(t);
  const e = entry();
  r.service.record(e);
  r.service.remove(e.id);
  assert.ok(r.calls.includes(`dropAudio ${e.id}`));
  r.service.clearAll();
  assert.ok(r.calls.includes('clearFailedAudio'));
});

test('turning history off drops held audio; changing retention runs auto-delete', async (t) => {
  const r = rig(t);
  r.settingsStore.set({ historyEnabled: false });
  assert.ok(r.calls.includes('clearFailedAudio'));
  r.calls.length = 0;
  await captureConsole(async () => r.settingsStore.set({ historyRetentionDays: 7 }));
  assert.ok(r.calls.includes('dropExpiredAudio'), 'a sweep ran');
});

test('every change tells Home to refresh', async (t) => {
  const r = rig(t);
  const e = entry({ outcome: 'not-pasted' });
  let before = r.changes();
  r.service.record(e);
  assert.equal(r.changes(), ++before);
  await r.service.pasteAgain(e.id);
  assert.equal(r.changes(), ++before);
  r.retryResults.push({ ok: false, error: 'x' });
  const f = entry({ outcome: 'transcription-failed' });
  r.service.record(f);
  before = r.changes();
  await r.service.retry(f.id);
  assert.equal(r.changes(), ++before);
  r.service.remove(e.id);
  assert.equal(r.changes(), ++before);
  r.service.clearAll();
  assert.equal(r.changes(), ++before);
});
