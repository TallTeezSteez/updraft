import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LiveLine } from '../shared/meetings';
import { MeetingController, type LiveHooks, type MeetingEngine } from '../main/meetings/controller';
import { listMeetings } from '../main/meetings/library';
import { LiveTranscriber } from '../main/meetings/live';
import type { TimedSegment } from '../main/stt/whisper-server';
import { FakeAudio, FakeEngine, FakeNotes, fakeConvert, RATE, settings, sleep, tempDir, tone } from './helpers';

// Step 12: live transcription in the meeting note (a preview; the saved transcript is still made after).

class EchoEngine implements MeetingEngine {
  pieces: number[] = [];
  stopped = false;
  fail = false;
  async transcribeSegments(wav: Buffer): Promise<{ segments: TimedSegment[]; elapsedMs: number }> {
    if (this.fail) throw new Error('engine broke');
    const seconds = (wav.length - 44) / 2 / RATE;
    this.pieces.push(seconds);
    return { segments: [{ start: 0.5, end: seconds - 0.5, text: ` piece ${this.pieces.length} ` }, { start: 0, end: 0.1, text: '[BLANK_AUDIO]' }], elapsedMs: 1 };
  }
  async stop(): Promise<void> {
    this.stopped = true;
  }
}

/** Feeds `seconds` in 100 ms chunks; `quiet(t)` says which chunks are pauses. */
function feed(live: LiveTranscriber, track: string, seconds: number, quiet: (t: number) => boolean, amplitude = 0.3) {
  for (let i = 0; i < seconds * 10; i++) {
    const t = i / 10;
    const q = quiet(t);
    live.chunk(track, q ? Buffer.alloc(RATE / 5) : tone(0.1, amplitude), q ? 0.005 : amplitude);
  }
}

function rig() {
  const engine = new EchoEngine();
  const got: LiveLine[] = [];
  const live = new LiveTranscriber({ createEngine: () => engine, onLines: (_id, lines) => got.push(...lines) });
  return { engine, got, live };
}

test('pieces are cut at the first pause after 4 s, with times from the start of the meeting', async () => {
  const { engine, got, live } = rig();
  live.start('m1', RATE);
  // Speech with a pause at 5.0 s and another at 9.6 s.
  feed(live, 'you', 12, (t) => (t >= 5 && t < 5.2) || (t >= 9.6 && t < 9.8));
  await live.stop();
  assert.deepEqual(engine.pieces.map((s) => Math.round(s * 10) / 10), [5.1, 4.6, 2.3]);
  assert.deepEqual(got.map((l) => [l.track, l.text, Math.round(l.start * 10) / 10]), [
    ['you', 'piece 1', 0.5],
    ['you', 'piece 2', 5.6],
    ['you', 'piece 3', 10.2],
  ]);
  assert.ok(got.every((l) => l.id === 'm1'));
  assert.ok(engine.stopped, 'the engine stops with the recording');
  assert.equal(live.linesFor('m1').length, 3, 'kept for a meeting note opened later');
  assert.deepEqual(live.linesFor('other'), []);
});

test('nobody pauses: cut at 8 s; silence is never sent; the tracks are kept apart', async () => {
  const { engine, got, live } = rig();
  live.start('m1', RATE);
  feed(live, 'you', 17, () => false);
  for (let i = 0; i < 100; i++) live.chunk('them', Buffer.alloc(RATE / 5), 0); // a silent track
  await live.stop();
  assert.deepEqual(engine.pieces.map((s) => Math.round(s)), [8, 8, 1]);
  assert.ok(got.every((l) => l.track === 'you'));
});

test('after a Resume, times carry on from the length so far', async () => {
  const { got, live } = rig();
  live.start('m1', RATE, 70);
  feed(live, 'them', 3, () => false);
  await live.stop();
  assert.equal(Math.round(got[0].start * 10) / 10, 70.5);
});

test('an engine failure stops only the preview', async () => {
  const { engine, got, live } = rig();
  engine.fail = true;
  live.start('m1', RATE);
  const warn = console.warn;
  console.warn = () => {};
  try {
    feed(live, 'you', 9, () => false);
    await sleep(20);
    feed(live, 'you', 9, () => false); // ignored once failed
    await live.stop();
  } finally {
    console.warn = warn;
  }
  assert.equal(got.length, 0);
});

function controllerWith(root: string, live: LiveHooks | null) {
  const audio = new FakeAudio();
  let idle: () => void = () => {};
  const controller = new MeetingController({
    audio,
    convertImport: fakeConvert,
    createEngine: () => new FakeEngine(),
    notes: new FakeNotes(),
    settings: () => settings(),
    root: () => root,
    systemAudio: true,
    live: () => live,
    onState: (s) => {
      if (!s.job && s.queued === 0 && !s.recording) idle();
    },
    onListChanged: () => {},
  });
  return { controller, audio, settled: () => new Promise<void>((r) => (idle = r)) };
}

test('the recording feeds the live preview and stops it; the saved transcript is made as before', async (t) => {
  const root = tempDir(t);
  const calls: string[] = [];
  let bytes = 0;
  const hooks: LiveHooks = {
    start: (id, rate, offset) => void calls.push(`start ${rate} ${offset} ${id.length > 0}`),
    chunk: (_track, pcm) => void (bytes += pcm.length),
    stop: async () => void calls.push('stop'),
  };
  const { controller, audio, settled } = controllerWith(root, hooks);
  await controller.start(null);
  audio.play({ you: tone(30), them: tone(30) });
  const done = settled();
  await controller.stop();
  await done;
  assert.deepEqual(calls, ['start 16000 0 true', 'stop']);
  assert.equal(bytes, 2 * 30 * RATE * 2, 'both tracks');
  assert.equal(listMeetings(root)[0].status, 'done');
});

test('a live preview that throws never stops the recording', async (t) => {
  const root = tempDir(t);
  const hooks: LiveHooks = {
    start: () => {},
    chunk: () => {
      throw new Error('boom');
    },
    stop: async () => {
      throw new Error('boom again');
    },
  };
  const { controller, audio, settled } = controllerWith(root, hooks);
  await controller.start(null);
  audio.play({ you: tone(30) });
  const done = settled();
  await controller.stop();
  await done;
  const [m] = listMeetings(root);
  assert.equal(m.status, 'done');
  assert.equal(Math.round(m.durationMs / 1000), 30, 'all the audio was saved');
});
