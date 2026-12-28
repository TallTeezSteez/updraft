import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import type { TrackId } from '../shared/meetings';
import { MeetingController } from '../main/meetings/controller';
import { listMeetings, readMeta } from '../main/meetings/library';
import { listChunks } from '../main/meetings/track-writer';
import { FakeEngine, FakeNotes, fakeConvert, RATE, settings, tempDir, tone } from './helpers';

// A simulated 2-hour meeting, fed through the real disk writer as fast as the disk allows.
// Slow (writes ~460 MB), so it only runs with UPDRAFT_LONG_TEST=1.
const HOURS = Number(process.env.UPDRAFT_LONG_TEST_HOURS ?? 2);

test(`a ${HOURS}-hour meeting is recorded in chunks with steady memory and fully transcribed`, { skip: process.env.UPDRAFT_LONG_TEST !== '1' }, async (t) => {
  const root = tempDir(t);
  let onChunk: ((track: TrackId, pcm: Buffer, peak: number) => void) | null = null;
  const engine = new FakeEngine();
  let idle: () => void = () => {};
  let maxProgressSteps = 0;
  const controller = new MeetingController({
    audio: {
      start: async (_o, cb) => {
        onChunk = cb;
        return { sampleRate: RATE, micLabel: 'Test mic', systemAudio: true, warning: null };
      },
      stop: async () => {
        onChunk = null;
      },
    },
    createEngine: () => engine,
    convertImport: fakeConvert,
    notes: new FakeNotes(),
    settings: () => settings({ meetingAudioRetention: 'forever' }),
    root: () => root,
    systemAudio: true,
    onState: (s) => {
      if (s.job) maxProgressSteps++;
      if (!s.job && s.queued === 0 && !s.recording) idle();
    },
    onListChanged: () => {},
  });

  await controller.start('Teams');
  const chunk = tone(0.1);
  const chunks = HOURS * 3600 * 10;
  const rssStart = process.memoryUsage().rss;
  let rssMax = rssStart;
  const started = Date.now();
  for (let i = 0; i < chunks; i++) {
    onChunk!('you', chunk, 0.3);
    onChunk!('them', chunk, 0.3);
    if (i % 6000 === 0) {
      rssMax = Math.max(rssMax, process.memoryUsage().rss);
      await new Promise((r) => setImmediate(r)); // let timers run, as in the real app
    }
  }
  const writeSeconds = (Date.now() - started) / 1000;
  const done = new Promise<void>((r) => (idle = r));
  await controller.stop();
  await done;

  const [m] = listMeetings(root);
  const folder = path.join(root, m.id);
  const meta = readMeta(folder);
  assert.equal(meta.status, 'done', meta.error ?? '');
  assert.equal(Math.round(meta.durationMs / 1000), HOURS * 3600);
  // 5-minute chunk files: 24 per track per 2 hours.
  assert.equal(listChunks(path.join(folder, 'audio'), 'you').length, HOURS * 12);
  assert.equal(listChunks(path.join(folder, 'audio'), 'them').length, HOURS * 12);
  // One-minute windows on both tracks.
  assert.equal(engine.calls, HOURS * 60 * 2);
  assert.ok(maxProgressSteps >= engine.calls, 'progress reported for every window');
  const growthMb = (rssMax - rssStart) / 1024 / 1024;
  assert.ok(growthMb < 150, `memory grew ${growthMb.toFixed(0)} MB while recording`);
  console.log(`# ${HOURS} h of 2-track audio written in ${writeSeconds.toFixed(1)} s; memory growth ${growthMb.toFixed(0)} MB; ${engine.calls} windows transcribed`);
});
