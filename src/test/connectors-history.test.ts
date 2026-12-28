// Connectors step 4a: dictation history for AI apps (search_dictations, list_recent_dictations), off by default.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import type { HistoryEntry } from '../shared/history';
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings';
import { normalizeSettings } from '../main/settings';
import { HistoryStore } from '../main/history/history-store';
import { HistoryReader, cleanAsk, type ReaderFs, type ReaderSettings } from '../main/history/history-reader';
import { seedHistory } from '../main/history/history-seed';
import { HISTORY_TIMED_OUT, HISTORY_TIMEOUT_MS, HistoryClient, type ClientTimers } from '../main/connectors/history-client';
import { MeetingIndex } from '../main/connectors/index-cache';
import { KeyStore } from '../main/connectors/key-store';
import { ConnectorsManager, type ManagerDeps, type WorkerHandle } from '../main/connectors/manager';
import { HISTORY_TEXT_CHARS, type FromWorker, type HistoryAsk, type HistoryReply, type ToWorker } from '../main/connectors/protocol';
import { ReadLog } from '../main/connectors/read-log';
import { ConnectorServer } from '../main/connectors/server';
import {
  HISTORY_CHANGED,
  HISTORY_SWITCH_OFF,
  HISTORY_TOOLS,
  HISTORY_TRY_AGAIN,
  LOCAL_ONLY_TOOL_NAMES,
  TOOLS,
  UnknownToolError,
  callTool,
  historyRange,
  localTools,
  withoutLocalOnly,
  type HistorySource,
} from '../main/connectors/tools';
import { connectorWorker } from '../main/connectors/worker';
import { FakeCipher, sleep, tempDir } from './helpers';

const KEY = 'test-key-0123456789abcdefghijklmnopqrstuvwxyz';
// A fixed "now": Wednesday 2026-11-04, 15:00 local time.
const NOW = new Date(2026, 10, 4, 15, 0, 0).getTime();
const cipher = new FakeCipher();

let n = 0;
function entry(daysAgo: number, text: string, extra: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    id: `id-${++n}`,
    at: new Date(2026, 10, 4 - daysAgo, 12, 0, n % 60).toISOString(),
    app: 'notepad.exe',
    text,
    words: text.split(/\s+/).filter(Boolean).length,
    audioMs: 1000,
    outcome: 'pasted',
    ...extra,
  };
}

const dayName = (daysAgo: number) => {
  const d = new Date(2026, 10, 4 - daysAgo);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Writes a day file the way HistoryStore does (FakeCipher). */
function writeDay(dir: string, name: string, entries: HistoryEntry[]): void {
  writeFileSync(path.join(dir, name), cipher.encrypt(JSON.stringify({ version: 1, entries })));
}

/** Day files for 0..days-1 days ago, `per` entries each, text "day <k> entry <i> ..." */
function fill(dir: string, days: number, per = 2): void {
  for (let d = 0; d < days; d++) writeDay(dir, `${dayName(d)}.json`, Array.from({ length: per }, (_, i) => entry(d, `day ${d} entry ${i} common words`)));
}

class SpyCipher extends FakeCipher {
  decrypts = 0;
  onDecrypt: (() => void) | null = null;
  decrypt(data: Buffer): string {
    this.decrypts++;
    this.onDecrypt?.();
    return super.decrypt(data);
  }
}

function rig(dir: string, patch: Partial<ReaderSettings> = {}) {
  const s: ReaderSettings = { connectorsEnabled: true, connectorsHistoryEnabled: true, historyEnabled: true, historyRetentionDays: 30, ...patch };
  const opened: string[] = [];
  const hooks: { readFile?: (name: string, count: number) => void; stat?: (name: string) => void } = {};
  const fs: ReaderFs = {
    readdir: (d) => readdir(d),
    readFile: async (f) => {
      opened.push(path.basename(f));
      hooks.readFile?.(path.basename(f), opened.length);
      return readFile(f);
    },
    stat: async (f) => {
      hooks.stat?.(path.basename(f));
      return stat(f);
    },
  };
  const c = new SpyCipher();
  let t = 1000;
  const busy = { value: false };
  const reader = new HistoryReader({ dir, cipher: c, settings: () => s, busy: () => busy.value, fs, now: () => NOW, clock: () => t, sleep: async (ms) => {
    // Fake time moves on at once, but the event loop still gets a turn (as a real timer would give it).
    t += Math.max(1, ms);
    await new Promise((resolve) => setImmediate(resolve));
  } });
  return { s, opened, hooks, cipher: c, reader, busy, clock: { get: () => t, add: (ms: number) => void (t += ms) } };
}

const ask = (p: Partial<HistoryAsk> = {}): HistoryAsk => ({ kind: 'list', words: [], from: dayName(30), to: dayName(0), limit: 50, ...p });
const okOf = (r: HistoryReply) => {
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r as Extract<HistoryReply, { status: 'ok' }>;
};

// ---- Setting ----

test('connectors history: the switch is off by default and only a real true turns it on', () => {
  assert.equal(DEFAULT_SETTINGS.connectorsHistoryEnabled, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, connectorsHistoryEnabled: 'yes' as unknown as boolean }).connectorsHistoryEnabled, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, connectorsHistoryEnabled: 1 as unknown as boolean }).connectorsHistoryEnabled, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, connectorsHistoryEnabled: true }).connectorsHistoryEnabled, true);
  const { connectorsHistoryEnabled: _, ...without } = DEFAULT_SETTINGS;
  assert.equal(normalizeSettings(without as Settings).connectorsHistoryEnabled, false);
});

// ---- Reader ----

test('history reader: opens only the day files in the asked range, newest first, including .N.json', async (t) => {
  const dir = tempDir(t);
  fill(dir, 20);
  writeDay(dir, `${dayName(3)}.2.json`, [entry(3, 'second file of day three')]);
  writeFileSync(path.join(dir, 'notes.txt'), 'not a day file');
  const r = rig(dir);
  const res = okOf(await r.reader.ask(ask({ from: dayName(4), to: dayName(2) })));
  assert.deepEqual(r.opened.sort(), [`${dayName(2)}.json`, `${dayName(3)}.2.json`, `${dayName(3)}.json`, `${dayName(4)}.json`].sort());
  assert.equal(res.items.length, 7);
  const times = res.items.map((i) => Date.parse(i.at));
  assert.deepEqual(times, [...times].sort((a, b) => b - a), 'newest first');
});

test('history reader: stops at older days once the newest days fill the limit', async (t) => {
  const dir = tempDir(t);
  fill(dir, 10, 5);
  const r = rig(dir);
  const res = okOf(await r.reader.ask(ask({ limit: 7 })));
  assert.equal(res.items.length, 7);
  assert.equal(res.more, true);
  assert.deepEqual(r.opened, [`${dayName(0)}.json`, `${dayName(1)}.json`], 'only two days were needed');
});

test('history reader: all words must match (any case); failed and too-old dictations are left out', async (t) => {
  const dir = tempDir(t);
  writeDay(dir, `${dayName(0)}.json`, [entry(0, 'Pineapple budget for Friday'), entry(0, 'pineapple only'), entry(0, '', { outcome: 'transcription-failed' })]);
  writeDay(dir, `${dayName(1)}.json`, [entry(1, 'The BUDGET and the pineapple')]);
  writeDay(dir, `${dayName(9)}.json`, [entry(9, 'old pineapple budget')]);
  const r = rig(dir, { historyRetentionDays: 7 });
  const res = okOf(await r.reader.ask(ask({ kind: 'search', words: ['pineapple', 'budget'] })));
  assert.deepEqual(res.items.map((i) => i.text), ['Pineapple budget for Friday', 'The BUDGET and the pineapple']);
  assert.ok(!r.opened.includes(`${dayName(9)}.json`), 'a file past "Keep history for" is never opened');
  const list = okOf(await rig(dir, { historyRetentionDays: 7 }).reader.ask(ask()));
  assert.ok(list.items.every((i) => i.text !== ''), 'failed dictations never listed');
  assert.equal(list.items.length, 3);
});

test('history reader: text over 2,000 characters is cut and flagged', async (t) => {
  const dir = tempDir(t);
  writeDay(dir, `${dayName(0)}.json`, [entry(0, 'a'.repeat(HISTORY_TEXT_CHARS + 50)), entry(0, 'short')]);
  const res = okOf(await rig(dir).reader.ask(ask()));
  const long = res.items.find((i) => i.cut)!;
  assert.equal(long.text.length, HISTORY_TEXT_CHARS);
  assert.equal(res.items.find((i) => i.text === 'short')!.cut, false);
});

test('history reader: History off, the switch off or Connectors off reads no file at all', async (t) => {
  const dir = tempDir(t);
  fill(dir, 3);
  for (const [patch, reason] of [
    [{ historyEnabled: false }, 'history-off'],
    [{ connectorsHistoryEnabled: false }, 'switch-off'],
    [{ connectorsEnabled: false }, 'connectors-off'],
  ] as const) {
    const r = rig(dir, patch);
    assert.deepEqual(await r.reader.ask(ask()), { status: 'off', reason });
    assert.equal(r.opened.length, 0);
    assert.equal(r.cipher.decrypts, 0);
  }
});

test('history reader: an unreadable file is skipped and counted, never changed', async (t) => {
  const dir = tempDir(t);
  fill(dir, 2);
  writeFileSync(path.join(dir, `${dayName(1)}.2.json`), Buffer.from('garbage that is not encrypted json'));
  const before = readFileSync(path.join(dir, `${dayName(1)}.2.json`));
  const res = okOf(await rig(dir).reader.ask(ask()));
  assert.equal(res.unreadable, 1);
  assert.equal(res.items.length, 4);
  assert.deepEqual(readFileSync(path.join(dir, `${dayName(1)}.2.json`)), before);
});

test('history reader: nothing is decrypted while a dictation runs, nor in the 500 ms after', async (t) => {
  const dir = tempDir(t);
  fill(dir, 2);
  const r = rig(dir);
  r.busy.value = true;
  const startedAt = r.clock.get();
  let busyEndedAt = 0;
  // The dictation ends after 300 ms of fake time.
  const decryptTimes: number[] = [];
  r.cipher.onDecrypt = () => decryptTimes.push(r.clock.get());
  const pending = r.reader.ask(ask());
  for (let i = 0; i < 200 && r.clock.get() - startedAt < 300; i++) await sleep(1);
  assert.equal(r.cipher.decrypts, 0, 'no decrypt while busy');
  r.busy.value = false;
  busyEndedAt = r.clock.get();
  okOf(await pending);
  assert.ok(decryptTimes.length >= 2);
  assert.ok(decryptTimes.every((x) => x >= busyEndedAt + 450), `decrypts at ${decryptTimes} after busy ended at ${busyEndedAt}`);
});

test('history reader: a history change (a dictation just saved) also waits 500 ms', async (t) => {
  const dir = tempDir(t);
  fill(dir, 1);
  const r = rig(dir);
  const times: number[] = [];
  r.cipher.onDecrypt = () => times.push(r.clock.get());
  r.reader.changed();
  const at = r.clock.get();
  okOf(await r.reader.ask(ask()));
  assert.ok(times[0] >= at + 500);
});

test('history reader: at most about 10 ms of decrypting per 100 ms window (fake clock)', async (t) => {
  for (const cost of [4, 15, 30]) {
    const dir = tempDir(t);
    fill(dir, 12, 1);
    const r = rig(dir);
    const starts: number[] = [];
    r.cipher.onDecrypt = () => {
      starts.push(r.clock.get());
      r.clock.add(cost);
    };
    okOf(await r.reader.ask(ask()));
    assert.equal(starts.length, 12);
    if (cost <= 5) {
      for (const s of starts) {
        const inWindow = starts.filter((x) => x >= s && x < s + 100).length;
        assert.ok(inWindow * cost <= 10, `cost ${cost}: ${inWindow} decrypts in 100 ms from ${s}`);
      }
    }
    // On average over the run: at most 10 ms of decrypting per 100 ms, even when one file takes longer than that.
    const span = starts.at(-1)! - starts[0];
    const share = ((starts.length - 1) * cost) / span;
    assert.ok(share <= 0.1 + 1e-9, `cost ${cost}: ${(share * 100).toFixed(1)}% of main over ${span} ms`);
    // A file over budget pushes the next one back by about cost/10 windows.
    if (cost > 10) for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= (cost / 10) * 100 - 1e-9, `cost ${cost}: gap ${starts[i] - starts[i - 1]}`);
  }
});

test('history reader: abandon() stops a running read (the worker gave up)', async (t) => {
  const dir = tempDir(t);
  fill(dir, 5);
  const r = rig(dir);
  r.hooks.readFile = (_name, count) => {
    if (count === 2) r.reader.abandon();
  };
  assert.deepEqual(await r.reader.ask(ask()), { status: 'changed' });
  assert.ok(r.cipher.decrypts <= 1);
  r.hooks.readFile = undefined;
  r.reader.abandon(); // nothing running: the next read is unaffected
  okOf(await r.reader.ask(ask()));
});

test('history reader: a dictation deleted during a search is never sent', async (t) => {
  const dir = tempDir(t);
  writeDay(dir, `${dayName(0)}.json`, [entry(0, 'keep this'), entry(0, 'delete this')]);
  writeDay(dir, `${dayName(1)}.json`, [entry(1, 'yesterday')]);
  const r = rig(dir);
  r.hooks.readFile = (_name, count) => {
    if (count !== 2) return;
    // While yesterday's file is being read, today's "delete this" is removed (HistoryStore rewrites the file).
    writeDay(dir, `${dayName(0)}.json`, [entry(0, 'keep this')]);
    r.reader.changed();
  };
  const res = okOf(await r.reader.ask(ask()));
  assert.deepEqual(res.items.map((i) => i.text).sort(), ['keep this', 'yesterday']);
});

test('history reader: a deleted day file and Delete all mean nothing from them is sent', async (t) => {
  const dir = tempDir(t);
  fill(dir, 3);
  const r = rig(dir);
  r.hooks.readFile = (_name, count) => {
    if (count === 2) {
      rmSync(path.join(dir, `${dayName(0)}.json`));
      r.reader.changed();
    }
  };
  const res = okOf(await r.reader.ask(ask()));
  assert.ok(res.items.every((i) => !i.text.startsWith('day 0 ')));
  assert.equal(res.items.length, 4);

  const dir2 = tempDir(t);
  fill(dir2, 3);
  const store = new HistoryStore({ dir: dir2, cipher: new FakeCipher(), now: () => NOW });
  const r2 = rig(dir2);
  r2.hooks.readFile = (_name, count) => {
    if (count === 2) {
      store.clearAll();
      r2.reader.changed();
    }
  };
  assert.deepEqual(okOf(await r2.reader.ask(ask())).items, []);
});

test('history reader: turning a switch off during a search cancels it', async (t) => {
  for (const key of ['historyEnabled', 'connectorsHistoryEnabled', 'connectorsEnabled'] as const) {
    const dir = tempDir(t);
    fill(dir, 5);
    const r = rig(dir);
    r.hooks.readFile = (_name, count) => {
      if (count !== 2) return;
      const prev = { ...r.s };
      r.s[key] = false;
      r.reader.settingsChanged(r.s, prev);
    };
    const res = await r.reader.ask(ask());
    assert.equal(res.status, 'off', key);
    assert.ok(r.cipher.decrypts <= 1, 'stops reading at once');
  }
});

test('history reader: history that keeps changing gets "changed" after 3 tries; one at a time', async (t) => {
  const dir = tempDir(t);
  fill(dir, 2);
  const r = rig(dir);
  r.hooks.stat = () => r.reader.changed();
  assert.deepEqual(await r.reader.ask(ask()), { status: 'changed' });
  r.hooks.stat = undefined;
  const a = r.reader.ask(ask());
  assert.deepEqual(await r.reader.ask(ask()), { status: 'busy' });
  okOf(await a);
});

test('history reader: keeps nothing between calls and never imports the store', async (t) => {
  const dir = tempDir(t);
  fill(dir, 1);
  const r = rig(dir);
  okOf(await r.reader.ask(ask()));
  const decrypts = r.cipher.decrypts;
  okOf(await r.reader.ask(ask()));
  assert.equal(r.cipher.decrypts, decrypts * 2, 'read again, not from memory');
  const compiled = readFileSync(path.join(__dirname, '..', 'main', 'history', 'history-reader.js'), 'utf8');
  assert.ok(!/require\(["'][^"']*history-store/.test(compiled), 'does not import history-store');
  assert.ok(!/require\(["'][^"']*history-service/.test(compiled), 'does not import history-service');
  assert.ok(!/require\(["']electron["']\)/.test(compiled), 'Electron-free');
  const own = Object.values(r.reader as unknown as Record<string, unknown>);
  assert.ok(!own.some((v) => v instanceof Map || Array.isArray(v)), 'no cached entries on the reader');
});

test('history reader: the worker\'s ask is checked again on main', () => {
  assert.equal(cleanAsk(null), null);
  assert.equal(cleanAsk({ kind: 'delete', words: [], from: '2026-11-01', to: '2026-11-02', limit: 5 }), null);
  assert.equal(cleanAsk({ kind: 'list', words: [], from: '2026-10-01', to: '2026-11-02', limit: 5 }), null, 'over 31 days');
  assert.equal(cleanAsk({ kind: 'list', words: [], from: '2026-11-03', to: '2026-11-02', limit: 5 }), null);
  assert.equal(cleanAsk({ kind: 'list', words: [], from: '2026-11-01', to: '2026-11-02', limit: 51 }), null);
  assert.equal(cleanAsk({ kind: 'search', words: [], from: '2026-11-01', to: '2026-11-02', limit: 5 }), null);
  assert.deepEqual(cleanAsk({ kind: 'search', words: ['A', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'], from: '2026-11-01', to: '2026-11-02', limit: 5 })!.words, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
});

test('history seed: writes N days of M made-up entries through the real store', (t) => {
  const dir = tempDir(t);
  const store = new HistoryStore({ dir, cipher: new FakeCipher(), now: () => NOW });
  assert.equal(seedHistory(store, { days: 3, perDay: 4, now: NOW }), 12);
  const list = store.list();
  assert.equal(list.entries.length, 12);
  assert.equal(new Set(list.entries.map((e) => e.at.slice(0, 10))).size >= 2, true);
  assert.ok(list.entries.every((e) => Date.parse(e.at) <= NOW));
});

// ---- Tools ----

function fakeSource(reply: HistoryReply = { status: 'ok', items: [], more: false, unreadable: 0 }, listed = true) {
  const asks: HistoryAsk[] = [];
  const source: HistorySource = { listed: () => listed, ask: async (a) => (asks.push(a), reply), now: () => NOW };
  return { source, asks };
}

const index = () => new MeetingIndex({ root: path.join(__dirname, 'no-such-meetings') });

test('history tools: read-only, local-only, listed only while the switch is on', () => {
  for (const tool of HISTORY_TOOLS) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.ok(LOCAL_ONLY_TOOL_NAMES.has(tool.name));
  }
  assert.deepEqual(HISTORY_TOOLS.map((t) => t.name), ['search_dictations', 'list_recent_dictations']);
  assert.deepEqual(localTools(false).map((t) => t.name), TOOLS.map((t) => t.name));
  assert.deepEqual(localTools(true).map((t) => t.name), [...TOOLS, ...HISTORY_TOOLS].map((t) => t.name));
});

test('history tools: a remote (web access) tool list can never include them', () => {
  const all = [...TOOLS, ...HISTORY_TOOLS];
  assert.deepEqual(withoutLocalOnly(all).map((t) => t.name), TOOLS.map((t) => t.name));
  // Once web access (feat/connectors-remote-auth) is merged, its own list must leave them out too.
  const remoteFile = path.join(__dirname, '..', 'main', 'connectors', 'remote-server.js');
  if (existsSync(remoteFile)) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const remote = require(remoteFile) as { remoteTools?: (tools: readonly unknown[]) => { name: string }[] };
    assert.ok(remote.remoteTools, 'remote-server exports remoteTools');
    const names = remote.remoteTools!(all).map((t) => t.name);
    for (const name of LOCAL_ONLY_TOOL_NAMES) assert.ok(!names.includes(name), `${name} is never on the web address`);
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const protocol = require('../main/connectors/protocol') as { REMOTE_TOOL_NAMES?: readonly string[] };
  for (const name of LOCAL_ONLY_TOOL_NAMES) assert.ok(!(protocol.REMOTE_TOOL_NAMES ?? []).includes(name));
});

test('history tools: without a history source (any non-local server) they are unknown tools', async () => {
  await assert.rejects(callTool(index(), 'search_dictations', { query: 'x' }), UnknownToolError);
  await assert.rejects(callTool(index(), 'list_recent_dictations', {}), UnknownToolError);
});

test('history tools: called while the switch is off give a clear message and ask nothing', async () => {
  const f = fakeSource(undefined, false);
  await assert.rejects(callTool(index(), 'list_recent_dictations', {}, f.source), (e: Error) => e.message === HISTORY_SWITCH_OFF);
  assert.equal(f.asks.length, 0);
});

test('history tools: dates default to the last 7 days, at most 31; limits are capped', async () => {
  assert.deepEqual(historyRange({}, NOW), { from: dayName(6), to: dayName(0) });
  assert.deepEqual(historyRange({ from: '2026-10-05', to: '2026-11-04' }, NOW), { from: '2026-10-05', to: '2026-11-04' });
  assert.throws(() => historyRange({ from: '2026-10-04', to: '2026-11-04' }, NOW), /at most 31 days/);
  assert.throws(() => historyRange({ from: '2026-11-05', to: '2026-11-04' }, NOW), /on or before/);
  assert.throws(() => historyRange({ from: '2026-02-30' }, NOW), /date like/);
  assert.throws(() => historyRange({ to: 20261104 }, NOW), /date like/);
  // Only "to": the 7 days ending then.
  assert.deepEqual(historyRange({ to: '2026-03-10' }, NOW), { from: '2026-03-04', to: '2026-03-10' });

  const f = fakeSource();
  await callTool(index(), 'list_recent_dictations', {}, f.source);
  await callTool(index(), 'list_recent_dictations', { limit: 500 }, f.source);
  await callTool(index(), 'search_dictations', { query: 'one two three four five six seven eight nine ten' }, f.source);
  await callTool(index(), 'search_dictations', { query: 'x', limit: 99 }, f.source);
  assert.deepEqual(f.asks.map((a) => a.limit), [20, 50, 10, 20]);
  assert.equal(f.asks[2].words.length, 8);
  assert.equal(f.asks[2].kind, 'search');
  await assert.rejects(callTool(index(), 'search_dictations', { query: 'a'.repeat(201) }, f.source), /at most 200/);
  await assert.rejects(callTool(index(), 'search_dictations', { query: '   ' }, f.source), /some words/);
});

test('history tools: answers carry time, app, words and text; History off gives nothing', async () => {
  const item = { at: '2026-11-04T12:00:00.000Z', app: 'notepad.exe', words: 3, text: 'hello there you', cut: false };
  const ok = await callTool(index(), 'list_recent_dictations', {}, fakeSource({ status: 'ok', items: [item, { ...item, cut: true }], more: true, unreadable: 2 }).source);
  const r = ok.result as { dictations: Record<string, unknown>[]; more?: string; unreadable?: string; cutNote?: string };
  assert.deepEqual(r.dictations[0], { time: item.at, app: 'notepad.exe', words: 3, text: 'hello there you' });
  assert.equal(r.dictations[1].cut, true);
  assert.ok(r.more && r.unreadable && r.cutNote);
  assert.equal(ok.count, 2);
  assert.deepEqual(ok.ids, []);
  const off = await callTool(index(), 'list_recent_dictations', {}, fakeSource({ status: 'off', reason: 'history-off' }).source);
  assert.deepEqual((off.result as { dictations: unknown[] }).dictations, []);
  await assert.rejects(callTool(index(), 'list_recent_dictations', {}, fakeSource({ status: 'changed' }).source), (e: Error) => e.message === HISTORY_CHANGED);
  await assert.rejects(callTool(index(), 'list_recent_dictations', {}, fakeSource({ status: 'busy' }).source), (e: Error) => e.message === HISTORY_TRY_AGAIN);
});

// ---- Server and read log ----

function rpc(port: number, body: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'User-Agent': 'claude-code/2 (test)' } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve(JSON.parse(text)));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('history server: hidden in tools/list while off; the read log keeps only a count', async (t) => {
  const dir = tempDir(t);
  const logFile = path.join(dir, 'reads.jsonl');
  let listed = false;
  const items = [{ at: '2026-11-04T12:00:00.000Z', app: 'notepad.exe', words: 4, text: 'the secret kumquat plan', cut: false }];
  const source: HistorySource = { listed: () => listed, ask: async () => ({ status: 'ok', items, more: false, unreadable: 0 }), now: () => NOW };
  const server = new ConnectorServer({ port: 0, key: KEY, index: index(), log: new ReadLog(logFile), version: 'test', history: source });
  const port = await server.start();
  t.after(() => server.stop());
  const names = async () => ((await rpc(port, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools as { name: string }[]).map((x) => x.name);
  assert.ok(!(await names()).includes('search_dictations'));
  const offCall = await rpc(port, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_dictations', arguments: { query: 'kumquat' } } });
  assert.equal(offCall.result.isError, true);
  assert.equal(offCall.result.content[0].text, HISTORY_SWITCH_OFF);
  listed = true;
  assert.ok((await names()).includes('search_dictations'));
  assert.ok((await names()).includes('list_recent_dictations'));
  const on = await rpc(port, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_dictations', arguments: { query: 'kumquat zebra' } } });
  assert.equal(on.result.isError, false);
  assert.match(on.result.content[0].text, /kumquat plan/);
  await sleep(50);
  const log = readFileSync(logFile, 'utf8');
  assert.ok(!/kumquat|zebra|secret|notepad/.test(log), 'never text, search words or apps');
  const last = JSON.parse(log.trim().split('\n').at(-1)!);
  assert.equal(last.tool, 'search_dictations');
  assert.equal(last.count, 1);
  assert.deepEqual(last.ids, []);
});

test('history server: an unexpected failure says it was dictation history, not a meeting', async (t) => {
  const dir = tempDir(t);
  const source: HistorySource = { listed: () => true, ask: async () => { throw new Error('boom'); }, now: () => NOW };
  const server = new ConnectorServer({ port: 0, key: KEY, index: index(), log: new ReadLog(path.join(dir, 'r.jsonl')), version: 'test', history: source });
  const port = await server.start();
  t.after(() => server.stop());
  const r = await rpc(port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_recent_dictations', arguments: {} } });
  assert.equal(r.result.isError, true);
  assert.equal(r.result.content[0].text, 'Something went wrong reading your dictation history.');
  const unavailable = await callTool(index(), 'list_recent_dictations', {}, fakeSource({ status: 'off', reason: 'unavailable' }).source);
  assert.equal((unavailable.result as { note: string }).note, "This computer's secure storage isn't working, so history can't be read.");
});

// ---- Worker and main ----

/** Timers on a fake clock: nothing fires until the test moves time on. */
class FakeTimers implements ClientTimers {
  t = 0;
  private next = 1;
  readonly live = new Map<number, { at: number; fn: () => void }>();
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.next++;
    this.live.set(id, { at: this.t + ms, fn });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.live.delete(handle as number);
  }
  advance(ms: number): void {
    this.t += ms;
    for (const [id, timer] of [...this.live]) {
      if (timer.at > this.t) continue;
      this.live.delete(id);
      timer.fn();
    }
  }
}

test('history client: one at a time, about once a second, 15 s limit; late replies ignored (fake clock)', async () => {
  const posted: FromWorker[] = [];
  const timers = new FakeTimers();
  const c = new HistoryClient((m) => void posted.push(m), { now: () => 10_000 + timers.t, timers });
  c.setOn(true);
  const a = ask();
  const first = c.ask(a);
  assert.deepEqual(posted, [{ type: 'history-ask', id: 1, ask: a }]);
  assert.equal(timers.live.size, 1, 'the 15 s limit is running');
  await assert.rejects(c.ask(a), (e: Error) => e.message === HISTORY_TRY_AGAIN, 'one at a time');
  c.reply(1, { status: 'ok', items: [], more: false, unreadable: 0 });
  assert.equal((await first).status, 'ok');
  assert.equal(timers.live.size, 0, 'cleared by the reply');
  timers.advance(500);
  await assert.rejects(c.ask(a), (e: Error) => e.message === HISTORY_TRY_AGAIN, 'too soon');
  timers.advance(600);
  const slow = c.ask(a);
  timers.advance(HISTORY_TIMEOUT_MS - 1);
  assert.equal(posted.at(-1)?.type, 'history-ask', 'not yet at 14.999 s');
  timers.advance(1);
  await assert.rejects(slow, (e: Error) => e.message === HISTORY_TIMED_OUT);
  assert.deepEqual(posted.at(-1), { type: 'history-cancel', id: 2 }, 'main is told to stop reading');
  c.reply(2, { status: 'ok', items: [], more: false, unreadable: 0 }); // late: ignored
  timers.advance(1100);
  const third = c.ask(a);
  c.setOn(false);
  assert.deepEqual(await third, { status: 'off', reason: 'switch-off' });
  assert.equal(c.listed(), false);
  assert.equal(timers.live.size, 0, 'cleared by the switch off');
  timers.advance(1100);
  const fourth = c.ask(a);
  c.stop();
  assert.deepEqual(await fourth, { status: 'off', reason: 'switch-off' });
  assert.equal(timers.live.size, 0, 'cleared by stop');
});

test('history client: the time limit fires in a plain Node process with nothing else running', () => {
  // With an unref'd timer, Node would end here with the call still waiting (as on Windows CI). It must time out.
  const client = path.join(__dirname, '..', 'main', 'connectors', 'history-client.js');
  const script = [
    `const { HistoryClient } = require(${JSON.stringify(client)});`,
    "const c = new HistoryClient(() => {}, { timeoutMs: 50 });",
    "c.setOn(true);",
    "c.ask({ kind: 'list', words: [], from: '2026-11-01', to: '2026-11-02', limit: 5 }).then(",
    "  () => console.log('answered'),",
    "  (e) => console.log('timed-out: ' + e.message),",
    ");",
  ].join('\n');
  const out = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(out.trim(), `timed-out: ${HISTORY_TIMED_OUT}`);
});

test('history worker: asks main over the port and answers the tool call with main\'s reply', async (t) => {
  const dir = tempDir(t);
  const posted: FromWorker[] = [];
  const worker = connectorWorker((m) => void posted.push(m));
  await worker.handle({ type: 'start', root: dir, key: KEY, salt: 's', port: 0, logFile: path.join(dir, 'log.jsonl'), version: 'test', history: true });
  t.after(() => worker.handle({ type: 'stop' }));
  const listening = posted.find((m) => m.type === 'listening') as Extract<FromWorker, { type: 'listening' }>;
  const port = listening.port;
  const list = await rpc(port, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.ok(list.result.tools.some((x: { name: string }) => x.name === 'list_recent_dictations'));
  const answer = rpc(port, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_recent_dictations', arguments: { limit: 5 } } });
  let asked: Extract<FromWorker, { type: 'history-ask' }> | undefined;
  for (let i = 0; i < 100 && !asked; i++) {
    await sleep(5);
    asked = posted.find((m) => m.type === 'history-ask') as typeof asked;
  }
  assert.ok(asked);
  assert.equal(asked!.ask.limit, 5);
  await worker.handle({ type: 'history-reply', id: asked!.id, reply: { status: 'ok', items: [{ at: '2026-11-04T12:00:00.000Z', app: null, words: 1, text: 'hi', cut: false }], more: false, unreadable: 0 } });
  const r = await answer;
  assert.equal(JSON.parse(r.result.content[0].text).dictations[0].text, 'hi');
  // Switched off: no longer listed.
  await worker.handle({ type: 'history-switch', on: false });
  const after = await rpc(port, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.ok(!after.result.tools.some((x: { name: string }) => x.name === 'list_recent_dictations'));
});

class FakeWorker extends EventEmitter implements WorkerHandle {
  pid: number | undefined = 4242;
  sent: ToWorker[] = [];
  postMessage(msg: ToWorker): void {
    this.sent.push(msg);
  }
  kill(): boolean {
    return true;
  }
}

test('history manager: answers history-ask with main\'s reader; sends the switch; off answers "off"', async (t) => {
  const dir = tempDir(t);
  const keys = new KeyStore(dir, new FakeCipher());
  const workers: FakeWorker[] = [];
  const s = { shared: true };
  const asks: HistoryAsk[] = [];
  const deps: ManagerDeps = {
    fork: () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    setPriority: () => {},
    keys: { load: () => keys.load(), create: () => keys.create(), loadOrCreate: () => keys.load() ?? keys.create(), salt: () => keys.salt() },
    enabled: () => true,
    meetingsFolder: () => dir,
    logFile: path.join(dir, 'log.jsonl'),
    version: 'test',
    historyShared: () => s.shared,
    askHistory: async (a) => (asks.push(a), { status: 'ok', items: [], more: false, unreadable: 0 }),
  };
  const manager = new ConnectorsManager(deps);
  manager.apply();
  const w = workers[0];
  const start = w.sent.find((m) => m.type === 'start') as Extract<ToWorker, { type: 'start' }>;
  assert.equal(start.history, true);
  w.emit('message', { type: 'history-ask', id: 7, ask: ask() } satisfies FromWorker);
  await sleep(5);
  assert.deepEqual(w.sent.at(-1), { type: 'history-reply', id: 7, reply: { status: 'ok', items: [], more: false, unreadable: 0 } });
  s.shared = false;
  manager.applyHistory();
  assert.deepEqual(w.sent.at(-1), { type: 'history-switch', on: false });
  w.emit('message', { type: 'history-ask', id: 8, ask: ask() } satisfies FromWorker);
  await sleep(5);
  assert.deepEqual(w.sent.at(-1), { type: 'history-reply', id: 8, reply: { status: 'off', reason: 'switch-off' } });
  assert.equal(asks.length, 1);
  manager.stop();
});

test('history manager: a cancel for the running ask stops main\'s read; others are ignored', async (t) => {
  const dir = tempDir(t);
  const keys = new KeyStore(dir, new FakeCipher());
  const w = new FakeWorker();
  let abandoned = 0;
  let finish: (r: HistoryReply) => void = () => {};
  const manager = new ConnectorsManager({
    fork: () => w,
    setPriority: () => {},
    keys: { load: () => keys.load(), create: () => keys.create(), loadOrCreate: () => keys.load() ?? keys.create(), salt: () => keys.salt() },
    enabled: () => true,
    meetingsFolder: () => dir,
    logFile: path.join(dir, 'log.jsonl'),
    version: 'test',
    historyShared: () => true,
    askHistory: () => new Promise<HistoryReply>((resolve) => (finish = resolve)),
    abandonHistory: () => void abandoned++,
  });
  manager.apply();
  w.emit('message', { type: 'history-ask', id: 3, ask: ask() } satisfies FromWorker);
  w.emit('message', { type: 'history-cancel', id: 99 } satisfies FromWorker);
  assert.equal(abandoned, 0, 'not the running ask');
  w.emit('message', { type: 'history-cancel', id: 3 } satisfies FromWorker);
  assert.equal(abandoned, 1);
  finish({ status: 'changed' });
  await sleep(5);
  w.emit('message', { type: 'history-cancel', id: 3 } satisfies FromWorker);
  assert.equal(abandoned, 1, 'already finished');
  manager.stop();
});

test('history manager: with the switch off (the default), start says nothing about history', (t) => {
  const dir = tempDir(t);
  const keys = new KeyStore(dir, new FakeCipher());
  const w = new FakeWorker();
  const manager = new ConnectorsManager({
    fork: () => w,
    setPriority: () => {},
    keys: { load: () => keys.load(), create: () => keys.create(), loadOrCreate: () => keys.load() ?? keys.create(), salt: () => keys.salt() },
    enabled: () => true,
    meetingsFolder: () => dir,
    logFile: path.join(dir, 'log.jsonl'),
    version: 'test',
  });
  manager.apply();
  const start = w.sent.find((m) => m.type === 'start')!;
  assert.ok(!('history' in start));
  manager.applyHistory();
  assert.equal(w.sent.filter((m) => m.type === 'history-switch').length, 0);
  manager.stop();
});
