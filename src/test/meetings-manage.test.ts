import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { MeetingsState } from '../shared/meetings';
import { MeetingController } from '../main/meetings/controller';
import { createMeeting, listMeetings, readMeta, renameMeeting, setMeetingGroup, updateMeta } from '../main/meetings/library';
import { FakeAudio, FakeEngine, FakeNotes, fakeConvert, settings, sleep, tempDir, tone } from './helpers';

// Step 4: the Meetings page's rename, delete and folders, and "Started by mistake?".

function rig(root: string, opts: { askBelowMs?: number; timeoutMs?: number } = {}) {
  const audio = new FakeAudio();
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
    askIfShorterThanMs: opts.askBelowMs,
    mistakeTimeoutMs: opts.timeoutMs,
    onState: (s) => {
      states.push(s);
      if (!s.job && s.queued === 0 && !s.recording && !s.mistake) idle();
    },
    onListChanged: () => {},
  });
  const settled = () => new Promise<void>((r) => (idle = r));
  return { controller, audio, engine, states, settled };
}

function finished(root: string, title: string): string {
  const folder = createMeeting(root, { title, app: null, startedAt: new Date('2026-11-03T09:30:00Z'), sampleRate: 16_000 });
  updateMeta(folder, { status: 'done', defaultTitle: false });
  return path.basename(folder);
}

test('a short recording waits for Keep, then is transcribed as usual', async (t) => {
  const root = tempDir(t);
  const { controller, audio, states, settled } = rig(root, { askBelowMs: 20_000 });
  await controller.start(null);
  audio.play({ you: tone(3), them: tone(3) });
  await controller.stop();

  const asked = states[states.length - 1].mistake;
  assert.ok(asked, 'asks whether it was started by mistake');
  assert.equal(Math.round(asked.durationMs / 1000), 3);
  assert.equal(listMeetings(root)[0].status, 'recorded', 'not transcribed while waiting for an answer');
  assert.equal(controller.isBusy(asked.id), true, "can't be renamed or deleted while waiting");

  const done = settled();
  controller.keep(asked.id);
  await done;
  const [m] = listMeetings(root);
  assert.equal(m.status, 'done');
  assert.equal(m.hasTranscript, true);
  assert.equal(controller.state.mistake, null);
});

test('Discard removes only the short recording', async (t) => {
  const root = tempDir(t);
  const other = finished(root, 'Earlier meeting');
  const { controller, audio, states } = rig(root, { askBelowMs: 20_000 });
  await controller.start(null);
  audio.play({ you: tone(2) });
  await controller.stop();
  const asked = states[states.length - 1].mistake!;
  controller.discard(asked.id);
  assert.deepEqual(readdirSync(root), [other], 'only the earlier meeting is left');
  assert.equal(controller.state.mistake, null);
});

test('no answer in time keeps the short recording', async (t) => {
  const root = tempDir(t);
  const { controller, audio, settled } = rig(root, { askBelowMs: 20_000, timeoutMs: 50 });
  await controller.start(null);
  audio.play({ you: tone(2) });
  const done = settled();
  await controller.stop();
  await done;
  assert.equal(listMeetings(root)[0].status, 'done');
});

test('starting a new recording keeps the short one that was waiting', async (t) => {
  const root = tempDir(t);
  const { controller, audio, settled } = rig(root, { askBelowMs: 20_000 });
  await controller.start(null);
  audio.play({ you: tone(2) });
  await controller.stop();
  assert.ok(controller.state.mistake);
  await sleep(1100); // a new minute-stamped folder name is not needed, but keep start times apart
  await controller.start(null);
  assert.equal(controller.state.mistake, null);
  audio.play({ you: tone(25) });
  const done = settled();
  await controller.stop();
  await done;
  const all = listMeetings(root);
  assert.equal(all.length, 2);
  assert.ok(all.every((m) => m.status === 'done'));
});

test('a long enough recording is never asked about; with the option unset nothing is asked', async (t) => {
  for (const askBelowMs of [20_000, undefined]) {
    const root = tempDir(t);
    const { controller, audio, states, settled } = rig(root, { askBelowMs });
    await controller.start(null);
    audio.play({ you: askBelowMs ? tone(25) : tone(2) });
    const done = settled();
    await controller.stop();
    await done;
    assert.ok(states.every((s) => !s.mistake));
    assert.equal(listMeetings(root)[0].status, 'done');
  }
});

test('rename changes the title, the folder name and the file headings', (t) => {
  const root = tempDir(t);
  const folder = createMeeting(root, { title: 'Teams meeting', app: 'Teams', startedAt: new Date('2026-11-03T09:30:00Z'), sampleRate: 16_000 });
  writeFileSync(path.join(folder, 'transcript.md'), '# Teams meeting\n\n**You** (00:00:01): hi\n');
  writeFileSync(path.join(folder, 'notes.md'), '# Teams meeting\n\n## Summary\n');
  const renamed = renameMeeting(folder, '  Install   review ');
  assert.equal(readMeta(renamed).title, 'Install review');
  assert.equal(readMeta(renamed).defaultTitle, false, 'notes will not overwrite a title you chose');
  assert.ok(path.basename(renamed).endsWith('Install review'));
  assert.equal(existsSync(folder), false);
  assert.match(readFileSync(path.join(renamed, 'transcript.md'), 'utf8'), /^# Install review\n\n\*\*You\*\*/);
  assert.match(readFileSync(path.join(renamed, 'notes.md'), 'utf8'), /^# Install review\n/);
  assert.throws(() => renameMeeting(renamed, '   '), /Type a name/);
});

test('folders are a label in meeting.json: the meeting folder never moves', (t) => {
  const root = tempDir(t);
  const id = finished(root, 'Site walk');
  setMeetingGroup(path.join(root, id), '  Smith   job ');
  const [m] = listMeetings(root);
  assert.equal(m.id, id, 'same folder on disk');
  assert.equal(m.group, 'Smith job');
  setMeetingGroup(path.join(root, id), null);
  assert.equal(listMeetings(root)[0].group, null);
  // Meetings saved before folders existed have no group.
  const older = finished(root, 'Older');
  const meta = readMeta(path.join(root, older)) as unknown as Record<string, unknown>;
  assert.equal('group' in meta, false);
  assert.equal(listMeetings(root).find((x) => x.id === older)?.group, null);
});

test('rename and delete wait until a meeting is done; folders can be set any time', async (t) => {
  const root = tempDir(t);
  const done = finished(root, 'Done one');
  const { controller } = rig(root);
  await controller.start(null);
  const recordingId = controller.state.recording!.id;
  assert.throws(() => controller.rename(recordingId, 'New name'), /Wait until/);
  assert.throws(() => controller.remove(recordingId), /can't be deleted yet/);
  controller.setGroup(recordingId, 'Office');
  await controller.stop();
  await controller.shutdown();

  const newId = controller.rename(done, 'Renamed one');
  assert.ok(newId.endsWith('Renamed one'));
  controller.remove(newId);
  assert.equal(existsSync(path.join(root, newId)), false);
  assert.equal(listMeetings(root).find((m) => m.id === recordingId)?.group, 'Office');
});
