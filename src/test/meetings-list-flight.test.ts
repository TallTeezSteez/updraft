import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { MeetingListItem, MeetingMeta } from '../shared/meetings';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { normalizeSettings } from '../main/settings';
import { AUDIO_DIR, listMeetings, listMeetingsAsync, META_FILE, NOTES_FILE, TIMED_FILE, TRANSCRIPT_FILE } from '../main/meetings/library';
import { ChangeCoalescer, MeetingsList, SingleFlight } from '../main/meetings/list-flight';
import { tempDir } from './helpers';

// Speed experiment E1: the meetings list read without blocking, shared by callers that ask at the same time,
// and bursts of "list changed" folded into one or two events.

const STATUSES: MeetingMeta['status'][] = ['done', 'notes-failed', 'transcription-failed', 'recorded', 'notes', 'transcribing'];

function seed(root: string, count: number): void {
  for (let i = 0; i < count; i++) {
    const folder = path.join(root, `m${String(i).padStart(4, '0')}`);
    mkdirSync(folder, { recursive: true });
    // Every 7th meeting shares a start time with another, so ties must keep the same order.
    const day = 1 + (i % 28);
    const minute = i % 7 === 0 ? 0 : i % 60;
    const meta: MeetingMeta = {
      version: 1,
      title: `Meeting ${i}`,
      defaultTitle: i % 2 === 0,
      app: i % 3 === 0 ? 'Zoom' : null,
      startedAt: new Date(Date.UTC(2026, i % 12, day, i % 24, minute)).toISOString(),
      endedAt: i % 5 === 0 ? null : new Date(Date.UTC(2026, i % 12, day, (i % 24) + 1, minute)).toISOString(),
      durationMs: i * 1000,
      sampleRate: 16_000,
      status: STATUSES[i % STATUSES.length],
      error: i % 11 === 0 ? 'boom' : null,
      recovered: i % 13 === 0,
      audioDeleted: false,
      tracks: i % 4 === 0 ? { room: true } : { you: true, them: true },
      micLabel: null,
      ...(i % 6 === 0 ? { group: i % 12 === 0 ? '  Clients ' : '   ' } : {}),
      ...(i % 9 === 0 ? { speakers: { you: ' Jamie  T ', them: 'Sam', others: { S1: 'Pat', bad: 'x' } } } : {}),
      ...(i % 10 === 0 ? { autoSpeakers: true } : {}),
    } as MeetingMeta;
    writeFileSync(path.join(folder, META_FILE), JSON.stringify(meta));
    if (i % 2 === 0) writeFileSync(path.join(folder, TRANSCRIPT_FILE), '# t\n');
    if (i % 3 === 0) writeFileSync(path.join(folder, NOTES_FILE), '# n\n');
    if (i % 4 === 1) writeFileSync(path.join(folder, TIMED_FILE), '[]');
    if (i % 5 !== 4) {
      mkdirSync(path.join(folder, AUDIO_DIR));
      if (i % 5 !== 3) writeFileSync(path.join(folder, AUDIO_DIR, 'you-0001.pcm'), 'x');
    }
  }
}

test('listMeetingsAsync returns exactly what listMeetings does on 500 meetings, and warns once for a broken one', async (t) => {
  const root = tempDir(t);
  seed(root, 500);
  mkdirSync(path.join(root, 'broken'));
  writeFileSync(path.join(root, 'broken', META_FILE), '{ not json');
  mkdirSync(path.join(root, 'not a meeting'));
  writeFileSync(path.join(root, 'stray.txt'), 'hello');

  const warn = t.mock.method(console, 'warn', () => {});
  for (const retention of [30, 'forever', 'never'] as const) {
    const sync = listMeetings(root, retention);
    const syncWarns = warn.mock.callCount();
    const async = await listMeetingsAsync(root, retention);
    assert.equal(sync.length, 500);
    assert.deepEqual(async, sync);
    assert.equal(warn.mock.callCount() - syncWarns, 1, 'the broken meeting is warned about once per scan');
    assert.match(String(warn.mock.calls.at(-1)?.arguments[0]), /skipping broken/);
  }
  assert.deepEqual(await listMeetingsAsync(path.join(root, 'missing')), []);
});

test('three callers at the same time share one scan; a broken meeting is warned about once', async (t) => {
  const root = tempDir(t);
  seed(root, 20);
  mkdirSync(path.join(root, 'broken'));
  writeFileSync(path.join(root, 'broken', META_FILE), '{');
  const warn = t.mock.method(console, 'warn', () => {});
  let scans = 0;
  const list = new MeetingsList({
    scanSync: () => assert.fail('the old path should not run'),
    scanAsync: (r, retention) => {
      scans++;
      return listMeetingsAsync(r, retention);
    },
    send: () => {},
    enabled: () => true,
  });
  const results = await Promise.all([list.list(root, 30), list.list(root, 30), list.list(root, 30)]);
  assert.equal(scans, 1);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(results[0], results[1]);
  assert.equal(results[1], results[2]);
  assert.equal((results[0] as MeetingListItem[]).length, 20);

  // Nothing is kept after the scan: the next caller reads the folder again.
  await list.list(root, 30);
  assert.equal(scans, 2);
  // A different folder or retention never joins the running scan.
  await Promise.all([list.list(root, 30), list.list(root, 'forever')]);
  assert.equal(scans, 4);
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

test('a change during a scan makes the next caller start a fresh scan', async () => {
  const scans: ReturnType<typeof deferred<string[]>>[] = [];
  const flight = new SingleFlight<string, string[]>(() => {
    const d = deferred<string[]>();
    scans.push(d);
    return d.promise;
  });
  const a = flight.get('root');
  await Promise.resolve();
  assert.equal(scans.length, 1);
  flight.invalidate();
  const b = flight.get('root');
  const c = flight.get('root');
  await Promise.resolve();
  assert.equal(scans.length, 2, 'the caller after the change did not join the old scan');
  scans[0].resolve(['old']);
  scans[1].resolve(['new']);
  assert.deepEqual(await a, ['old'], 'a caller already waiting still gets the scan it joined');
  assert.deepEqual(await b, ['new']);
  assert.equal(await c, await b, 'callers after the change share the fresh scan');
});

test('a failed scan is not reused', async () => {
  let n = 0;
  const flight = new SingleFlight<string, number>(async () => {
    n++;
    if (n === 1) throw new Error('disk gone');
    return n;
  });
  await assert.rejects(flight.get('r'), /disk gone/);
  assert.equal(await flight.get('r'), 2);
});

test('the first change is sent at once; a burst of 15 becomes at most 2 events within 1 s', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const sent: number[] = [];
  const c = new ChangeCoalescer(() => sent.push(Date.now()), { windowMs: 250, maxWaitMs: 1000 });
  const start = Date.now();
  c.notify();
  assert.equal(sent.length, 1, 'leading edge: no wait');
  for (let i = 1; i < 15; i++) {
    t.mock.timers.tick(20);
    c.notify();
  }
  assert.equal(sent.length, 1);
  for (let i = 0; i < 100; i++) t.mock.timers.tick(10);
  assert.equal(sent.length, 2, 'one trailing event for the rest of the burst');
  assert.ok(sent[1] - start <= 1000, `trailing event within 1 s (was ${sent[1] - start} ms)`);
  // Quiet again: the next change goes out at once.
  t.mock.timers.tick(1000);
  c.notify();
  assert.equal(sent.length, 3);
  c.stop();
});

test('a steady stream of changes still sends at least once a second', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let sent = 0;
  const c = new ChangeCoalescer(() => sent++, { windowMs: 250, maxWaitMs: 1000 });
  c.notify();
  for (let i = 0; i < 100; i++) {
    t.mock.timers.tick(100);
    c.notify();
  }
  // 10 s of changes every 100 ms: the leading send plus one per second (max wait).
  assert.ok(sent >= 10 && sent <= 12, `sent ${sent}`);
  c.stop();
});

test('with the setting off, every call scans (sync) and every change is sent at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let sync = 0;
  let sent = 0;
  const list = new MeetingsList({
    scanSync: () => {
      sync++;
      return [];
    },
    scanAsync: () => assert.fail('the new path should not run'),
    send: () => sent++,
    enabled: () => false,
  });
  const results = [list.list('r', 30), list.list('r', 30), list.list('r', 30)];
  assert.equal(sync, 3);
  assert.ok(results.every(Array.isArray), 'answered straight away, as before');
  for (let i = 0; i < 15; i++) list.changed();
  assert.equal(sent, 15);
});

test('with the setting on, a burst of changes is folded and invalidates the running scan', async (t) => {
  let sent = 0;
  let scans = 0;
  const list = new MeetingsList({
    scanSync: () => assert.fail('the old path should not run'),
    scanAsync: async () => {
      scans++;
      return [];
    },
    send: () => sent++,
    enabled: () => true,
    windowMs: 5,
    maxWaitMs: 50,
  });
  for (let i = 0; i < 15; i++) list.changed();
  assert.equal(sent, 1, 'leading edge');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(sent, 2, 'one trailing event');

  const first = list.list('r', 30);
  list.changed();
  const second = list.list('r', 30);
  await Promise.all([first, second]);
  assert.equal(scans, 2, 'the change made the next caller scan again');
  list.stop();
});

test('meetingsListSingleFlight is on by default (R2-E1 KEEP) and a bad saved value falls back to on', () => {
  assert.equal(DEFAULT_SETTINGS.meetingsListSingleFlight, true);
  const bad = { ...DEFAULT_SETTINGS, meetingsListSingleFlight: 'yes' as unknown as boolean };
  assert.equal(normalizeSettings(bad).meetingsListSingleFlight, true);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, meetingsListSingleFlight: false }).meetingsListSingleFlight, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, meetingsListSingleFlight: true }).meetingsListSingleFlight, true);
});
