import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createMeeting, folderName, listMeetings, retitleMeeting, safeFileName } from '../main/meetings/library';
import { listChunks, readChunkPcm, TrackWriter, trackSeconds } from '../main/meetings/track-writer';
import { decodeWav } from '../main/wav';
import { RATE, tempDir, tone } from './helpers';

test('track writer splits audio into playable chunk files and loses nothing', (t) => {
  const dir = tempDir(t);
  const w = new TrackWriter(dir, 'you', RATE, 3);
  const audio = tone(10);
  for (let off = 0; off < audio.length; off += 3200) w.write(audio.subarray(off, off + 3200));
  w.close();

  const files = listChunks(dir, 'you');
  assert.deepEqual(files.map((f) => path.basename(f)), ['you-0001.wav', 'you-0002.wav', 'you-0003.wav', 'you-0004.wav']);
  // Closed files have correct headers, so any player can open them.
  const first = decodeWav(readFileSync(files[0]));
  assert.equal(first.sampleRate, RATE);
  assert.equal(first.pcm.length, 3 * RATE * 2);
  assert.ok(Buffer.concat(files.map(readChunkPcm)).equals(audio));
  assert.equal(trackSeconds(dir, 'you', RATE), 10);
});

test('audio written before a crash survives it', (t) => {
  const dir = tempDir(t);
  // A separate process writes 7.5 s and then dies without closing anything.
  const script = `
    const { TrackWriter } = require(${JSON.stringify(path.join(__dirname, '..', 'main', 'meetings', 'track-writer.js'))});
    const w = new TrackWriter(${JSON.stringify(dir)}, 'them', ${RATE}, 5);
    const chunk = Buffer.alloc(3200, 1);
    for (let i = 0; i < 75; i++) w.write(chunk);
    process.exit(1);
  `;
  const r = spawnSync(process.execPath, ['-e', script]);
  assert.equal(r.status, 1);
  // Everything up to the last 1-second flush is on disk; header sizes are stale but length-based reads work.
  const seconds = trackSeconds(dir, 'them', RATE);
  assert.ok(seconds >= 7 && seconds <= 7.5, `recovered ${seconds}s`);
  assert.equal(listChunks(dir, 'them').length, 2);
});

test('meeting folders are named by date and title, unique, and renamable', (t) => {
  const root = tempDir(t);
  const when = new Date(2026, 10, 3, 9, 5);
  assert.equal(folderName(when, 'Teams meeting'), '2026-11-03 09-05 Teams meeting');
  assert.equal(safeFileName('Q3: "plan" / review?'), 'Q3 plan review');
  const a = createMeeting(root, { title: 'Teams meeting', app: 'Teams', startedAt: when, sampleRate: RATE });
  const b = createMeeting(root, { title: 'Teams meeting', app: 'Teams', startedAt: when, sampleRate: RATE });
  assert.equal(path.basename(b), '2026-11-03 09-05 Teams meeting (2)');
  const renamed = retitleMeeting(a, 'Install schedule: review');
  assert.equal(path.basename(renamed), '2026-11-03 09-05 Install schedule review');
  const list = listMeetings(root);
  assert.equal(list.length, 2);
  assert.ok(list.some((m) => m.title === 'Install schedule: review'));
  assert.ok(readdirSync(root).length === 2);
});
