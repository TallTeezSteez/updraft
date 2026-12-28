import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { HistoryEntry } from '../shared/history';
import { startOfDay, startOfWeek } from '../shared/history';
import { HistoryStore } from '../main/history/history-store';
import { FakeCipher, tempDir } from './helpers';

const DAY = 86_400_000;
// A fixed "now": Wednesday 2026-11-04, 15:00 local time.
const NOW = new Date(2026, 10, 4, 15, 0, 0).getTime();

let n = 0;
/** An entry `daysAgo` calendar days before NOW (fractions move back within the day). */
function entry(daysAgo: number, text: string, extra: Partial<HistoryEntry> = {}): HistoryEntry {
  const whole = Math.floor(daysAgo);
  const base = new Date(2026, 10, 4 - whole, 15, 0, 0).getTime();
  return {
    id: `id-${++n}`,
    at: new Date(base - (daysAgo - whole) * DAY).toISOString(),
    app: 'notepad.exe',
    text,
    words: text.split(/\s+/).filter(Boolean).length,
    audioMs: 1000,
    outcome: 'pasted',
    ...extra,
  };
}

function store(dir: string, cipher = new FakeCipher(), now = NOW): HistoryStore {
  return new HistoryStore({ dir, cipher, now: () => now });
}

test('entries across two days list newest first; update and remove work', (t) => {
  const dir = tempDir(t);
  const s = store(dir);
  const a = entry(1, 'yesterday morning');
  const b = entry(0, 'today one');
  const c = entry(0.01, 'today zero');
  for (const e of [a, b, c]) assert.equal(s.add(e), true);
  assert.deepEqual(s.list().entries.map((e) => e.text), ['today one', 'today zero', 'yesterday morning']);
  assert.equal(readdirSync(dir).filter((f) => f.endsWith('.json')).length, 2);

  s.update(b.id, { outcome: 'not-pasted' });
  s.remove(a.id);
  // A fresh store reads the files back from disk.
  const again = store(dir).list().entries;
  assert.deepEqual(again.map((e) => [e.text, e.outcome]), [['today one', 'not-pasted'], ['today zero', 'pasted']]);
});

test('the files on disk never contain the text', (t) => {
  const dir = tempDir(t);
  const s = store(dir);
  s.add(entry(0, 'please send the quote to the customer'));
  for (const f of readdirSync(dir)) assert.doesNotMatch(readFileSync(path.join(dir, f)).toString('latin1'), /customer/);
});

test('nothing is read from disk before history is first needed', (t) => {
  const dir = tempDir(t);
  store(dir).add(entry(0, 'saved earlier'));
  let reads = 0;
  const cipher = new FakeCipher();
  const decrypt = cipher.decrypt.bind(cipher);
  cipher.decrypt = (data) => (reads++, decrypt(data));
  const s = store(dir, cipher);
  s.sweep(30); // works from file names only
  assert.equal(reads, 0);
  s.list();
  assert.equal(reads, 1);
});

test('auto-delete keeps the right days', (t) => {
  const dir = tempDir(t);
  const s = store(dir);
  s.add(entry(31, 'thirty-one days ago'));
  s.add(entry(30, 'thirty days ago'));
  s.add(entry(1, 'yesterday'));
  s.add(entry(0, 'today'));
  assert.equal(store(dir).sweep(0), 0, '0 keeps everything');
  assert.equal(s.sweep(30), 1);
  assert.deepEqual(s.list().entries.map((e) => e.text), ['today', 'yesterday', 'thirty days ago']);
  assert.equal(s.sweep(1), 1, '1 day keeps today and yesterday');
  assert.deepEqual(s.list().entries.map((e) => e.text), ['today', 'yesterday']);
});

test('an unreadable day file is reported, kept byte-for-byte, and never overwritten', (t) => {
  const dir = tempDir(t);
  store(dir).add(entry(0, 'first'));
  const today = readdirSync(dir).find((f) => f.endsWith('.json'))!;
  const garbage = Buffer.from([1, 2, 3, 4, 5, 250, 251]);
  writeFileSync(path.join(dir, today), garbage);

  const s = store(dir);
  assert.deepEqual(s.list().unreadableDays, [today]);
  s.add(entry(0, 'after the damage'));
  assert.deepEqual(readFileSync(path.join(dir, today)), garbage);
  const second = today.replace('.json', '.2.json');
  assert.ok(readdirSync(dir).includes(second), 'new entries go to the next free file');
  assert.deepEqual(store(dir).list().entries.map((e) => e.text), ['after the damage']);
});

test('with secure storage unavailable nothing is written', (t) => {
  const dir = tempDir(t);
  const cipher = new FakeCipher();
  cipher.ok = false;
  const s = store(dir, cipher);
  assert.equal(s.add(entry(0, 'secret')), false);
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(s.list().available, false);
});

test('clearAll empties the folder', (t) => {
  const dir = tempDir(t);
  const s = store(dir);
  s.add(entry(0, 'a'));
  s.add(entry(3, 'b'));
  s.clearAll();
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(s.list().entries, []);
});

test('word counts for today and this week (week starts Monday)', (t) => {
  const dir = tempDir(t);
  const s = store(dir);
  // NOW is Wednesday 15:00. Monday 00:00 is the week start; last Sunday is outside it.
  const monday = startOfWeek(NOW);
  assert.equal(new Date(monday).getDay(), 1);
  s.add(entry(0, 'one two three'));
  s.add({ ...entry(0, 'four five'), at: new Date(startOfDay(NOW) - 60_000).toISOString() }); // Tuesday 23:59
  s.add({ ...entry(0, 'six'), at: new Date(monday + 60_000).toISOString() }); // Monday 00:01
  s.add({ ...entry(0, 'seven eight'), at: new Date(monday - 60_000).toISOString() }); // Sunday 23:59
  assert.equal(s.wordsSince(startOfDay(NOW)), 3);
  assert.equal(s.wordsSince(monday), 6);
});
