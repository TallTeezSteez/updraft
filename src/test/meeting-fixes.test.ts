import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { transcriptView } from '../shared/meeting-text';
import { liveLineReady, type MeetingsState, type TrackId } from '../shared/meetings';
import { MeetingController } from '../main/meetings/controller';
import { MeetingsFolderWatch } from '../main/meetings/folder-watch';
import { AUDIO_DIR, createMeeting, listMeetings } from '../main/meetings/library';
import { lineClip, liveLineClip, readTimedTranscript, readTrackRange, writeTimedTranscript } from '../main/meetings/playback';
import { TrackWriter } from '../main/meetings/track-writer';
import { decodeWav } from '../main/wav';
import { FakeAudio, FakeEngine, FakeNotes, fakeConvert, RATE, settings, sleep, tempDir, tone } from './helpers';

function rig(root: string, systemAudio = true) {
  const audio = new FakeAudio(systemAudio);
  let idle: () => void = () => {};
  let changes = 0;
  const controller = new MeetingController({
    audio,
    convertImport: fakeConvert,
    createEngine: () => new FakeEngine(),
    notes: new FakeNotes(),
    settings: () => settings(),
    root: () => root,
    systemAudio,
    onState: (s: MeetingsState) => {
      if (!s.job && s.queued === 0 && !s.recording) idle();
    },
    onListChanged: () => changes++,
  });
  return { controller, audio, settled: () => new Promise<void>((r) => (idle = r)), changes: () => changes };
}

async function record(root: string, tracks: Partial<Record<TrackId, Buffer>>, systemAudio = true) {
  const r = rig(root, systemAudio);
  await r.controller.start('Teams');
  r.audio.play(tracks);
  const done = r.settled();
  await r.controller.stop();
  await done;
  return r;
}

// ---- 1. Stale meetings ----

test('Delete on a meeting whose folder was deleted in File Explorer just drops it, with no error', async (t) => {
  const root = tempDir(t);
  const r = await record(root, { you: tone(5) });
  const [m] = listMeetings(root);
  rmSync(path.join(root, m.id), { recursive: true, force: true });
  assert.equal(listMeetings(root).length, 0, 'the list no longer shows it');
  const before = r.changes();
  assert.doesNotThrow(() => r.controller.remove(m.id));
  assert.ok(r.changes() > before, 'the windows are told to refresh');
  // A folder emptied of its meeting.json is the same: nothing to delete, no error.
  const folder = createMeeting(root, { title: 'Half gone', app: null, startedAt: new Date(), sampleRate: RATE });
  rmSync(path.join(folder, 'meeting.json'));
  assert.doesNotThrow(() => r.controller.remove(path.basename(folder)));
});

test('deleting a meeting folder outside the app refreshes the list by itself', async (t) => {
  const root = tempDir(t);
  const a = createMeeting(root, { title: 'A', app: null, startedAt: new Date(), sampleRate: RATE });
  let changed = 0;
  const watch = new MeetingsFolderWatch(() => root, () => changed++, { debounceMs: 50, retryMs: 100 });
  watch.start();
  t.after(() => watch.stop());
  await sleep(100);
  rmSync(a, { recursive: true, force: true });
  for (let i = 0; i < 40 && !changed; i++) await sleep(50);
  assert.ok(changed > 0, 'a folder deleted in File Explorer triggers a refresh');
  // A meetings folder that doesn't exist yet is picked up once it's created.
  const later = path.join(root, 'later');
  let laterChanged = 0;
  const w2 = new MeetingsFolderWatch(() => later, () => laterChanged++, { debounceMs: 50, retryMs: 100 });
  w2.start();
  t.after(() => w2.stop());
  mkdirSync(later);
  await sleep(300);
  createMeeting(later, { title: 'B', app: null, startedAt: new Date(), sampleRate: RATE });
  for (let i = 0; i < 40 && !laterChanged; i++) await sleep(50);
  assert.ok(laterChanged > 0);
});

// ---- 3. Play on saved transcripts, including when only You spoke ----

for (const [label, tracks, systemAudio] of [
  ['only You spoke (the computer audio was silent)', { you: tone(70), them: Buffer.alloc(RATE * 2 * 70) }, true],
  ['only You spoke (no computer audio)', { you: tone(70) }, false],
  ['You and Them', { you: tone(70), them: tone(70) }, true],
] as const) {
  test(`every saved line gets Play when ${label}`, async (t) => {
    const root = tempDir(t);
    await record(root, tracks, systemAudio);
    const [m] = listMeetings(root, 30);
    assert.equal(m.hasAudio && m.hasTimedTranscript, true);
    const folder = path.join(root, m.id);
    const rows = transcriptView(readFileSync(path.join(folder, 'transcript.md'), 'utf8'), readTimedTranscript(folder));
    assert.ok(rows.length > 0);
    rows.forEach((r, i) => {
      assert.ok(r.timed, `row ${i} has its exact time`);
      assert.ok(lineClip(folder, i), `row ${i} has audio to play`);
    });
  });
}

test('Play never disappears because transcript.md and transcript.json disagree; old meetings get none', () => {
  const md = '# M\n\n**You** (00:00:01): one\n\n**Them** (00:00:05): two\n';
  const timed = { version: 1 as const, rows: [{ track: 'you' as const, start: 1.2, end: 3, text: 'one' }, { track: 'them' as const, start: 5.5, end: 7, text: 'two' }] };
  const agree = transcriptView(md, timed);
  assert.deepEqual(agree.map((r) => [r.who, r.time, r.text, r.timed?.start]), [['You', '00:00:01', 'one', 1.2], ['Them', '00:00:05', 'two', 5.5]]);
  const extra = { version: 1 as const, rows: [...timed.rows, { track: 'you' as const, start: 9, end: 10, text: 'three' }] };
  const disagree = transcriptView(md, extra);
  assert.equal(disagree.length, 3, 'the timed rows win');
  assert.ok(disagree.every((r) => r.timed));
  assert.equal(disagree[2].who, 'You');
  assert.deepEqual(transcriptView(md, null).map((r) => r.timed), [null, null], 'an old meeting: rows, no Play');
  const room = transcriptView('**00:00:02** hello\n', { version: 1, rows: [{ track: 'room', start: 2, end: 3, text: 'hello' }] });
  assert.equal(room[0].who, null);
});

test("a line whose end runs past the audio still plays what's there; one past the end doesn't", (t) => {
  const root = tempDir(t);
  const folder = createMeeting(root, { title: 'M', app: null, startedAt: new Date(), sampleRate: RATE });
  const w = new TrackWriter(path.join(folder, AUDIO_DIR), 'you', RATE);
  w.write(tone(5));
  w.close();
  writeTimedTranscript(folder, [
    { track: 'you', start: 3, end: 5.6, text: 'runs over' },
    { track: 'you', start: 6, end: 7, text: 'past the end' },
  ]);
  const clip = decodeWav(lineClip(folder, 0)!);
  assert.equal(clip.pcm.length, 2 * RATE * 2, 'the 2 s that exist');
  assert.equal(lineClip(folder, 1), null);
  assert.equal(readTrackRange(path.join(folder, AUDIO_DIR), 'you', RATE, 3, 5.6), null, 'exact reads still refuse');
});

// ---- 4. Play on live lines while recording ----

test('a live line plays from the audio already on disk while the meeting records; a very recent one waits', (t) => {
  const root = tempDir(t);
  const folder = createMeeting(root, { title: 'Live', app: null, startedAt: new Date(), sampleRate: RATE });
  const dir = path.join(folder, AUDIO_DIR);
  const you = new TrackWriter(dir, 'you', RATE);
  const them = new TrackWriter(dir, 'them', RATE);
  you.write(tone(3, 0.3)); // written to disk (a second or more is flushed)
  them.write(Buffer.alloc(RATE * 2 * 3));
  you.write(tone(0.5, 0.3)); // still waiting to be written
  them.write(Buffer.alloc(RATE)); // 0.5 s
  const clip = liveLineClip(folder, 'you', 0.5, 2);
  assert.ok(clip, 'saved part plays');
  assert.equal(decodeWav(clip!).pcm.length, Math.round(2 * RATE) * 2, 'its range plus a little either side');
  assert.equal(liveLineClip(folder, 'you', 2.9, 3.4), null, 'not on disk yet');
  you.flush();
  assert.ok(liveLineClip(folder, 'you', 2.9, 3.2), 'on disk a moment later');
  assert.ok(liveLineClip(folder, 'them', 0.5, 1.5), 'each track separately');
  assert.equal(liveLineClip(folder, 'you', 2, 1), null, 'nonsense ranges refused');
  you.close();
  them.close();
});

test('Play on a live line turns on once the recorder has saved it', () => {
  assert.equal(liveLineReady({ end: 10 }, 10.5), false, 'said a moment ago');
  assert.equal(liveLineReady({ end: 10 }, 12), true, 'two seconds later');
  assert.equal(liveLineReady({ end: 10 }, null), true, 'stopped: everything is saved');
});
