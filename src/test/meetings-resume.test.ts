import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { MeetingsState } from '../shared/meetings';
import { MeetingController } from '../main/meetings/controller';
import { AUDIO_DIR, listMeetings, readMeta } from '../main/meetings/library';
import { chunkPcmBytes, listChunks } from '../main/meetings/track-writer';
import { FakeAudio, FakeEngine, FakeNotes, fakeConvert, RATE, settings, sleep, tempDir, tone } from './helpers';

// Step 9: Stop and Resume from the meeting note. Resume only works until transcription starts.

function rig(root: string, opts: { resumeWindowMs?: number; systemAudio?: boolean } = {}) {
  const audio = new FakeAudio(opts.systemAudio ?? true);
  const engine = new FakeEngine();
  const states: MeetingsState[] = [];
  let idle: () => void = () => {};
  const controller = new MeetingController({
    audio,
    convertImport: fakeConvert,
    createEngine: () => engine,
    notes: new FakeNotes(),
    settings: () => settings(),
    root: () => root,
    systemAudio: true,
    askIfShorterThanMs: 20_000,
    resumeWindowMs: opts.resumeWindowMs,
    onState: (s) => {
      states.push(s);
      if (!s.job && s.queued === 0 && !s.recording && !s.mistake && !s.paused) idle();
    },
    onListChanged: () => {},
  });
  const settled = () => new Promise<void>((r) => (idle = r));
  return { controller, audio, engine, states, settled };
}

const bytes = (folder: string, track: 'you' | 'them') => listChunks(path.join(folder, AUDIO_DIR), track).reduce((n, f) => n + chunkPcmBytes(f), 0);

test('stop, resume, stop again: one meeting, both parts transcribed, tracks kept in step', async (t) => {
  const root = tempDir(t);
  const { controller, audio, engine, settled } = rig(root);
  await controller.start('Teams');
  audio.play({ you: tone(70), them: tone(65) }); // "them" a little short, as can happen
  await controller.pause();

  const paused = controller.state.paused!;
  assert.ok(paused, 'paused, waiting for Resume');
  assert.equal(engine.calls, 0, 'nothing transcribed while paused');
  assert.equal(controller.isRecording, false);
  assert.equal(controller.isBusy(paused.id), true);
  const folder = path.join(root, paused.id);
  assert.equal(readMeta(folder).status, 'recorded');

  await controller.resume();
  assert.equal(controller.state.recording?.id, paused.id, 'recording into the same meeting');
  assert.ok((controller.state.recording?.elapsedMs ?? 0) >= 70_000 - 50, 'the clock carries on from 70 s');
  audio.play({ you: tone(30), them: tone(30) });
  const done = settled();
  await controller.stop();
  await done;

  const all = listMeetings(root);
  assert.equal(all.length, 1, 'still one meeting');
  const [m] = all;
  assert.equal(m.status, 'done');
  assert.equal(Math.round(m.durationMs / 1000), 100, 'length covers both parts');
  const transcript = readFileSync(path.join(root, m.id, 'transcript.md'), 'utf8');
  assert.match(transcript, /\*\*You\*\* \(00:01:01\)/, 'a line from after the pause, at its real time');
  assert.match(transcript, /\*\*Them\*\* \(00:01:01\)/, '"them" was padded, so its later lines line up with "you"');
});

test('resuming never overwrites the audio saved before the pause', async (t) => {
  const root = tempDir(t);
  const { controller, audio } = rig(root, { resumeWindowMs: 60_000 });
  await controller.start(null);
  audio.play({ you: tone(25), them: tone(25) });
  await controller.pause();
  const folder = path.join(root, controller.state.paused!.id);
  const before = readdirSync(path.join(folder, AUDIO_DIR)).sort();
  const firstBytes = bytes(folder, 'you');
  await controller.resume();
  audio.play({ you: tone(10), them: tone(10) });
  controller['recording']!.writers.you!.flush();
  controller['recording']!.writers.them!.flush();
  const after = readdirSync(path.join(folder, AUDIO_DIR)).sort();
  for (const f of before) assert.ok(after.includes(f), `${f} kept`);
  assert.ok(after.length > before.length, 'new chunk files added');
  assert.equal(bytes(folder, 'you'), firstBytes + 10 * RATE * 2);
  await controller.shutdown();
});

test('with no Resume in time, a paused meeting is transcribed as usual; Finish now does it straight away', async (t) => {
  const root = tempDir(t);
  const { controller, audio, settled } = rig(root, { resumeWindowMs: 80 });
  await controller.start(null);
  audio.play({ you: tone(30) });
  let done = settled();
  await controller.pause();
  await done;
  assert.equal(listMeetings(root)[0].status, 'done');
  await assert.rejects(controller.resume(), /can't be resumed/, 'too late once transcription starts');

  const root2 = tempDir(t);
  const second = rig(root2, { resumeWindowMs: 60_000 });
  await second.controller.start(null);
  second.audio.play({ you: tone(30) });
  await second.controller.pause();
  done = second.settled();
  second.controller.finishPaused();
  await done;
  assert.equal(listMeetings(root2)[0].status, 'done');
});

test('stopping with the hotkey or the meeting bar still goes straight to transcription', async (t) => {
  const root = tempDir(t);
  const { controller, audio, states, settled } = rig(root);
  await controller.start(null);
  audio.play({ you: tone(30) });
  const done = settled();
  await controller.stop();
  await done;
  assert.ok(states.every((s) => !s.paused), 'never paused');
  assert.equal(listMeetings(root)[0].status, 'done');
});

test('starting a new meeting while one is paused finishes the paused one first', async (t) => {
  const root = tempDir(t);
  const { controller, audio, settled } = rig(root);
  await controller.start(null);
  audio.play({ you: tone(30) });
  await controller.pause();
  await sleep(1100);
  await controller.toggle();
  assert.equal(controller.state.paused, null);
  audio.play({ you: tone(30) });
  const done = settled();
  await controller.stop();
  await done;
  const all = listMeetings(root);
  assert.equal(all.length, 2);
  assert.ok(all.every((m) => m.status === 'done'));
});

test('quitting while paused keeps the meeting; it is transcribed at the next start', async (t) => {
  const root = tempDir(t);
  const first = rig(root);
  await first.controller.start(null);
  first.audio.play({ you: tone(30) });
  await first.controller.pause();
  await first.controller.shutdown();
  assert.equal(listMeetings(root)[0].status, 'recorded');

  const second = rig(root);
  const done = second.settled();
  second.controller.recover();
  await done;
  assert.equal(listMeetings(root)[0].status, 'done');
});

test('a meeting renamed by its notes can still be found by its first id', async (t) => {
  const root = tempDir(t);
  const { controller, audio, settled } = rig(root);
  await controller.start('Teams');
  const firstId = controller.state.recording!.id;
  audio.play({ you: tone(30) });
  const done = settled();
  await controller.stop();
  await done;
  const [m] = listMeetings(root);
  assert.notEqual(m.id, firstId, 'renamed to the title from the notes');
  assert.equal(controller.currentId(firstId), m.id);
  assert.equal(controller.currentId('unknown'), 'unknown');
});
