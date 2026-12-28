import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { MeetingsState } from '../shared/meetings';
import { parseTranscript } from '../shared/meeting-text';
import { LinePlayer, type Clip } from '../shared/line-player';
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings';
import { migrateStored, normalizeSettings } from '../main/settings';
import { MeetingController } from '../main/meetings/controller';
import { AUDIO_DIR, createMeeting, listMeetings, readMeta, updateMeta } from '../main/meetings/library';
import { countExpiredAudio, lineClip, readTimedTranscript, readTrackRange, sweepMeetingAudio, TIMED_FILE, writeTimedTranscript } from '../main/meetings/playback';
import { TrackWriter } from '../main/meetings/track-writer';
import { decodeWav } from '../main/wav';
import { FakeAudio, FakeEngine, FakeNotes, fakeConvert, RATE, settings, tempDir, tone } from './helpers';

const DAY = 86_400_000;

/** 16-bit PCM where every sample is its own index (mod 30000), so any slice can be checked exactly. */
function ramp(seconds: number, from = 0): Buffer {
  const n = Math.round(seconds * RATE);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE((from + i) % 30000, i * 2);
  return b;
}

function controllerFor(root: string, patch: Partial<Settings> = {}) {
  const audio = new FakeAudio();
  let idle: () => void = () => {};
  const controller = new MeetingController({
    audio,
    convertImport: fakeConvert,
    createEngine: () => new FakeEngine(),
    notes: new FakeNotes(),
    settings: () => settings(patch),
    root: () => root,
    systemAudio: true,
    onState: (s: MeetingsState) => {
      if (!s.job && s.queued === 0 && !s.recording) idle();
    },
    onListChanged: () => {},
  });
  return { controller, audio, settled: () => new Promise<void>((r) => (idle = r)) };
}

/** A finished meeting on disk, ended `daysAgo`, with a transcript and two tracks of audio. */
function finishedMeeting(root: string, title: string, daysAgo: number, patch: Parameters<typeof updateMeta>[1] = {}): string {
  const startedAt = new Date(Date.now() - daysAgo * DAY - 60_000);
  const folder = createMeeting(root, { title, app: 'Teams', startedAt, sampleRate: RATE });
  for (const track of ['you', 'them'] as const) {
    const w = new TrackWriter(path.join(folder, AUDIO_DIR), track, RATE);
    w.write(tone(3));
    w.close();
  }
  writeFileSync(path.join(folder, 'transcript.md'), `# ${title}\n\n**You** (00:00:01): hello\n`);
  writeTimedTranscript(folder, [{ track: 'you', start: 1, end: 2, text: 'hello' }]);
  updateMeta(folder, { status: 'done', endedAt: new Date(startedAt.getTime() + 60_000).toISOString(), durationMs: 60_000, tracks: { you: true, them: true }, ...patch });
  return folder;
}

test('the saved transcript has exact times for every line, in the same order as transcript.md', async (t) => {
  const root = tempDir(t);
  const { controller, audio, settled } = controllerFor(root);
  await controller.start('Teams');
  audio.play({ you: tone(70), them: tone(130) });
  const done = settled();
  await controller.stop();
  await done;
  const [m] = listMeetings(root);
  const folder = path.join(root, m.id);
  const shown = parseTranscript(readFileSync(path.join(folder, 'transcript.md'), 'utf8'));
  const timed = readTimedTranscript(folder)!;
  assert.equal(timed.rows.length, shown.length);
  assert.ok(shown.length >= 3);
  timed.rows.forEach((r, i) => {
    assert.equal(r.text, shown[i].text);
    assert.equal(r.track === 'you' ? 'You' : 'Them', shown[i].who);
    assert.ok(r.end > r.start, 'end after start');
  });
  // The fake engine hears each minute's speech at 1-5 s into its window: exact times, not rounded to seconds.
  // (Lines starting together list Them first, as transcript.md does.)
  assert.deepEqual(timed.rows.map((r) => [r.track, r.start, r.end]), [
    ['them', 1, 5],
    ['you', 1, 5],
    ['them', 61, 65],
    ['you', 61, 65],
    ['them', 121, 125],
  ]);
});

test('a line plays exactly its own track and time range, across chunk files', (t) => {
  const root = tempDir(t);
  const folder = createMeeting(root, { title: 'M', app: null, startedAt: new Date(), sampleRate: RATE });
  const dir = path.join(folder, AUDIO_DIR);
  // 2-second chunk files, so a 1.5..3.5 s range spans two of them.
  const you = new TrackWriter(dir, 'you', RATE, 2);
  you.write(ramp(5));
  you.close();
  const them = new TrackWriter(dir, 'them', RATE, 2);
  them.write(ramp(5, 7));
  them.close();
  const at = (i: number) => i % 30000;
  const pcm = readTrackRange(dir, 'you', RATE, 1.5, 3.5)!;
  assert.equal(pcm.length, 2 * RATE * 2);
  assert.equal(pcm.readInt16LE(0), at(1.5 * RATE));
  assert.equal(pcm.readInt16LE(pcm.length - 2), at(3.5 * RATE - 1));
  for (let i = 0; i < pcm.length / 2; i += 997) assert.equal(pcm.readInt16LE(i * 2), at(1.5 * RATE + i), 'every sample, in order');
  assert.equal(readTrackRange(dir, 'them', RATE, 1.5, 3.5)!.readInt16LE(0), at(1.5 * RATE + 7), 'the other track is separate');
  assert.equal(readTrackRange(dir, 'you', RATE, 4, 6), null, 'past the end of the audio');

  writeTimedTranscript(folder, [
    { track: 'them', start: 0.25, end: 1.25, text: 'a' },
    { track: 'you', start: 2, end: 4.5, text: 'b' },
  ]);
  const clip = decodeWav(lineClip(folder, 1)!);
  assert.equal(clip.sampleRate, RATE);
  assert.equal(clip.pcm.length, 2.5 * RATE * 2);
  assert.equal(clip.pcm.readInt16LE(0), at(2 * RATE));
  assert.equal(decodeWav(lineClip(folder, 0)!).pcm.readInt16LE(0), at(0.25 * RATE + 7));
  assert.equal(lineClip(folder, 2), null, 'no such line');
});

test('old meetings without exact times or audio open normally, with nothing to play', (t) => {
  const root = tempDir(t);
  const folder = finishedMeeting(root, 'Old one', 1);
  rmSync(path.join(folder, TIMED_FILE));
  const [m] = listMeetings(root, 30);
  assert.equal(m.hasTranscript, true);
  assert.equal(m.hasTimedTranscript, false);
  assert.equal(readTimedTranscript(folder), null);
  assert.equal(lineClip(folder, 0), null);
  // A damaged transcript.json is ignored rather than trusted.
  writeFileSync(path.join(folder, TIMED_FILE), '{"version":1,"rows":[{"track":"you","start":5,"end":1,"text":"x"}]}');
  assert.equal(readTimedTranscript(folder), null);
});

test('expired audio is deleted and the transcript kept; recent, failed, empty and busy meetings keep theirs', (t) => {
  const root = tempDir(t);
  const old = finishedMeeting(root, 'Old', 31);
  const recent = finishedMeeting(root, 'Recent', 29);
  const failed = finishedMeeting(root, 'Failed', 60, { status: 'transcription-failed', error: 'x' });
  const empty = finishedMeeting(root, 'Silent', 60, { error: 'No speech was recognized. The audio was kept.' });
  const busy = finishedMeeting(root, 'Busy', 60);
  const notesFailed = finishedMeeting(root, 'Notes failed', 45, { status: 'notes-failed', error: 'Notes not written.' });
  const now = Date.now();

  assert.equal(countExpiredAudio(root, 30, now, new Set([path.basename(busy)])), 2);
  assert.equal(sweepMeetingAudio(root, 30, now, new Set([path.basename(busy)])), 2);
  const has = (f: string) => existsSync(path.join(f, AUDIO_DIR));
  assert.equal(has(old), false, 'past 30 days: deleted');
  assert.equal(has(notesFailed), false, 'transcript saved, only the notes failed: deleted');
  assert.equal(readMeta(old).audioDeleted, true);
  assert.ok(existsSync(path.join(old, 'transcript.md')), 'transcript kept');
  assert.ok(existsSync(path.join(old, TIMED_FILE)), 'line times kept');
  assert.equal(has(recent), true, '29 days: kept');
  assert.equal(has(failed), true, 'failed transcription: the audio is its only copy');
  assert.equal(has(empty), true, 'no speech found: kept so the mic can be checked');
  assert.equal(has(busy), true, 'in use by the pipeline: left alone');

  assert.equal(sweepMeetingAudio(root, 'forever', now + 1000 * DAY), 0, 'Forever never deletes');
  assert.equal(sweepMeetingAudio(root, 90, now), 0, '90 days: nothing that old with a transcript is left');
  assert.equal(sweepMeetingAudio(root, 7, now), 2, '7 days: Recent and Busy go');
  assert.equal(has(failed) && has(empty), true);
  const another = finishedMeeting(root, 'Today', 0);
  assert.equal(sweepMeetingAudio(root, 'never', now + 120_000), 1, 'Never: kept audio goes now');
  assert.equal(has(another), false);
});

test('a controller never sweeps the meeting it is recording', async (t) => {
  const root = tempDir(t);
  finishedMeeting(root, 'Old', 40);
  const { controller, audio } = controllerFor(root);
  await controller.start(null);
  audio.play({ you: tone(2) });
  assert.equal(controller.countExpiredAudio('never', Date.now() + DAY), 1, 'only the finished one counts');
  assert.equal(controller.sweepAudio(), 1);
  await controller.shutdown();
  const recording = listMeetings(root).find((m) => m.status === 'recorded')!;
  assert.equal(recording.hasAudio, true);
});

test('Keep meeting audio: 30 days by default; turning "keep" on before becomes Forever', () => {
  assert.equal(DEFAULT_SETTINGS.meetingAudioRetention, 30);
  const merged = (saved: object) => normalizeSettings({ ...DEFAULT_SETTINGS, ...migrateStored(saved as Parameters<typeof migrateStored>[0]) });
  assert.equal(merged({ keepMeetingAudio: true }).meetingAudioRetention, 'forever');
  assert.equal(merged({ keepMeetingAudio: false }).meetingAudioRetention, 30);
  assert.equal(merged({}).meetingAudioRetention, 30);
  assert.equal(merged({ keepMeetingAudio: true, meetingAudioRetention: 7 }).meetingAudioRetention, 7, 'a choice made since wins');
  assert.equal(merged({ meetingAudioRetention: 45 }).meetingAudioRetention, 30, 'not a choice: back to 30');
  for (const r of [7, 30, 90, 'forever', 'never'] as const) assert.equal(merged({ meetingAudioRetention: r }).meetingAudioRetention, r);
  assert.equal('apiKeyEncrypted' in migrateStored({ apiKeyEncrypted: 'secret' }), false, 'the key never reaches settings');
});

// ---- The player behind every play button ----

class FakeClip implements Clip {
  playing = false;
  at = 0;
  ended: (() => void) | null = null;
  plays: number[] = [];
  constructor(readonly duration: number) {}
  play(offset: number, onEnded: () => void): void {
    this.playing = true;
    this.at = offset;
    this.ended = onEnded;
    this.plays.push(offset);
  }
  stop(): number {
    this.playing = false;
    return this.at;
  }
  position(): number {
    return this.at;
  }
  finish(): void {
    this.at = this.duration;
    this.playing = false;
    this.ended?.();
  }
}

function fakePlayer() {
  const clips = new Map<string, FakeClip>();
  const waits = new Map<string, () => void>();
  const player = new LinePlayer({
    load: async (key) => {
      if (key.startsWith('slow')) await new Promise<void>((r) => waits.set(key, r));
      if (key.startsWith('gone')) return null;
      const c = new FakeClip(4);
      clips.set(key, c);
      return c;
    },
  });
  return { player, clips, waits };
}

test('player: play, pause where it is, resume from there; it ends back at stopped', async () => {
  const { player, clips } = fakePlayer();
  await player.toggle('m#0');
  const clip = clips.get('m#0')!;
  assert.equal(player.view.status, 'playing');
  clip.at = 1;
  assert.equal(player.view.progress, 0.25);
  await player.toggle('m#0');
  assert.equal(player.view.status, 'paused');
  assert.equal(clip.playing, false);
  assert.equal(player.view.progress, 0.25, 'progress stays where it paused');
  await player.toggle('m#0');
  assert.deepEqual(clip.plays, [0, 1], 'resumed from 1 s, not the start');
  clip.finish();
  assert.deepEqual([player.view.key, player.view.status], [null, 'idle']);
});

test('player: starting another line stops the one playing', async () => {
  const { player, clips } = fakePlayer();
  await player.toggle('m#0');
  await player.toggle('m#3');
  assert.equal(clips.get('m#0')!.playing, false);
  assert.equal(clips.get('m#3')!.playing, true);
  assert.equal(player.view.key, 'm#3');
  // A paused line also stops when another starts.
  await player.toggle('m#3');
  await player.toggle('m#1');
  assert.equal(clips.get('m#3')!.playing, false);
  assert.equal(player.view.key, 'm#1');
});

test('player: a slow line never starts after you moved on; a missing one says so', async () => {
  const { player, clips, waits } = fakePlayer();
  const slow = player.toggle('slow#0');
  await new Promise((r) => setImmediate(r));
  assert.equal(player.view.status, 'loading');
  await player.toggle('m#1');
  waits.get('slow#0')!();
  await slow;
  assert.equal(clips.get('slow#0')!.playing, false, 'loaded late: never played');
  assert.equal(player.view.key, 'm#1');
  player.stop();
  assert.equal(clips.get('m#1')!.playing, false);
  await player.toggle('gone#0');
  assert.equal(player.view.status, 'idle');
  assert.match(player.view.error ?? '', /no longer on this PC/);
});
