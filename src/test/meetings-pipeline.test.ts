import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { MeetingsState } from '../shared/meetings';
import type { Settings } from '../shared/settings';
import { type ImportConverter, MeetingController } from '../main/meetings/controller';
import { AUDIO_DIR, createMeeting, listMeetings, readMeta, updateMeta } from '../main/meetings/library';
import { paragraphs, transcriptMarkdown } from '../main/meetings/markdown';
import { NoApiKeyError, parseNotes, ClaudeNotesGenerator } from '../main/meetings/notes';
import { TrackWriter } from '../main/meetings/track-writer';
import { speechSpans, transcribeMeeting } from '../main/meetings/transcriber';
import { parseSrt } from '../main/stt/whisper-server';
import { FakeAudio, FakeEngine, FakeNotes, fakeConvert, RATE, settings, tempDir, tone } from './helpers';

function makeController(
  root: string,
  opts: { audio?: FakeAudio; engine?: FakeEngine; notes?: FakeNotes; settings?: Partial<Settings>; convertImport?: ImportConverter } = {},
) {
  const audio = opts.audio ?? new FakeAudio();
  const engine = opts.engine ?? new FakeEngine();
  const notes = opts.notes ?? new FakeNotes();
  const states: MeetingsState[] = [];
  let idle: () => void = () => {};
  const controller = new MeetingController({
    audio,
    convertImport: opts.convertImport ?? fakeConvert,
    createEngine: () => engine,
    notes,
    settings: () => settings(opts.settings),
    root: () => root,
    systemAudio: true,
    onState: (s) => {
      states.push(s);
      if (!s.job && s.queued === 0 && !s.recording) idle();
    },
    onListChanged: () => {},
  });
  const settled = () => new Promise<void>((r) => (idle = r));
  return { controller, audio, engine, notes, states, settled };
}

test('a meeting goes from recording to transcript and notes; with Keep meeting audio on Never, the audio is deleted', async (t) => {
  const root = tempDir(t);
  const { controller, audio, notes, states, settled } = makeController(root, { settings: { meetingAudioRetention: 'never' } });
  await controller.start('Teams');
  assert.ok(controller.isRecording);
  audio.play({ you: tone(90), them: tone(130) });
  const done = settled();
  await controller.stop();
  await done;

  const [m] = listMeetings(root);
  assert.equal(m.status, 'done', m.error ?? '');
  assert.equal(m.title, 'Install schedule review', 'title comes from the notes');
  assert.ok(m.id.endsWith('Install schedule review'), 'folder renamed to the title');
  assert.equal(m.hasAudio, false, 'raw audio deleted (Never)');
  assert.equal(m.hasTimedTranscript, true, 'exact times saved even when the audio is not');
  assert.equal(Math.round(m.durationMs / 1000), 130);
  const folder = path.join(root, m.id);
  const transcript = readFileSync(path.join(folder, 'transcript.md'), 'utf8');
  assert.match(transcript, /^# Install schedule review\n/);
  assert.match(transcript, /\*\*You\*\* \(00:00:01\)/);
  assert.match(transcript, /\*\*Them\*\* \(00:01:01\)/);
  const notesMd = readFileSync(path.join(folder, 'notes.md'), 'utf8');
  assert.match(notesMd, /## Action items\n\n- \[ \] Call the supplier — \*\*Owner:\*\* You · \*\*Due:\*\* Thursday/);
  assert.match(notesMd, /Update the board — \*\*Owner:\*\* not clear/);
  assert.equal(notes.inputs.length, 1);
  assert.ok(states.some((s) => s.job?.stage === 'transcribing' && s.job.progress > 0 && s.job.progress < 1), 'progress reported');
});

test('by default the audio is kept with the transcript for 30 days', async (t) => {
  const root = tempDir(t);
  const { controller, audio, settled } = makeController(root);
  await controller.start(null);
  audio.play({ you: tone(5), them: tone(5) });
  const done = settled();
  await controller.stop();
  await done;
  const [m] = listMeetings(root, 30);
  assert.equal(m.hasAudio, true);
  assert.equal(m.hasTimedTranscript, true);
  const ended = Date.parse(readMeta(path.join(root, m.id)).endedAt!);
  assert.equal(Date.parse(m.audioExpiresAt!), ended + 30 * 86_400_000, 'due 30 days after the meeting ended');
  assert.equal(listMeetings(root, 'forever')[0].audioExpiresAt, null, 'Forever: no end date');
});

test('Keep meeting audio: Forever keeps the raw audio', async (t) => {
  const root = tempDir(t);
  const { controller, audio, settled } = makeController(root, { settings: { meetingAudioRetention: 'forever' } });
  await controller.start(null);
  audio.play({ you: tone(5), them: tone(5) });
  const done = settled();
  await controller.stop();
  await done;
  assert.equal(listMeetings(root)[0].hasAudio, true);
  assert.equal(controller.sweepAudio(Date.now() + 10 * 365 * 86_400_000), 0, 'never swept');
});

test('failed transcription keeps the audio and can be retried', async (t) => {
  const root = tempDir(t);
  const engine = new FakeEngine();
  engine.failOn = new Set([1, 2]); // second window fails, and its retry too
  const { controller, audio, settled } = makeController(root, { engine });
  await controller.start(null);
  audio.play({ you: tone(150) });
  let done = settled();
  await controller.stop();
  await done;

  let [m] = listMeetings(root);
  assert.equal(m.status, 'transcription-failed');
  assert.match(m.error ?? '', /engine failure/);
  assert.equal(m.hasAudio, true, 'audio never deleted when transcription fails');
  assert.equal(m.hasTranscript, false);
  const callsBefore = engine.calls;

  done = settled();
  controller.retry(m.id);
  await done;
  [m] = listMeetings(root);
  assert.equal(m.status, 'done');
  // The first window was saved before the failure, so the retry only did the remaining two.
  assert.equal(engine.calls - callsBefore, 2);
});

test('failed notes keep the transcript, delete nothing extra, and retry works', async (t) => {
  const root = tempDir(t);
  const notes = new FakeNotes();
  notes.error = new NoApiKeyError();
  const { controller, audio, settled } = makeController(root, { notes });
  await controller.start('Zoom');
  audio.play({ you: tone(20), them: tone(20) });
  let done = settled();
  await controller.stop();
  await done;

  let [m] = listMeetings(root);
  assert.equal(m.status, 'notes-failed');
  assert.match(m.error ?? '', /No Anthropic API key/);
  assert.equal(m.hasTranscript, true, 'transcript saved even though notes failed');
  assert.equal(m.hasNotes, false);
  assert.equal(m.title, 'Zoom meeting');

  notes.error = null;
  done = settled();
  controller.retry(m.id);
  await done;
  [m] = listMeetings(root);
  assert.equal(m.status, 'done');
  assert.equal(m.hasNotes, true);
});

test('notes off: transcript only', async (t) => {
  const root = tempDir(t);
  const { controller, audio, notes, settled } = makeController(root, { settings: { meetingNotesEnabled: false } });
  await controller.start(null);
  audio.play({ you: tone(5) });
  const done = settled();
  await controller.stop();
  await done;
  const [m] = listMeetings(root);
  assert.equal(m.status, 'done');
  assert.equal(m.hasNotes, false);
  assert.equal(notes.inputs.length, 0);
});

test('a silent meeting keeps its audio and skips notes', async (t) => {
  const root = tempDir(t);
  const { controller, audio, engine, notes, settled } = makeController(root);
  await controller.start(null);
  audio.play({ you: Buffer.alloc(RATE * 2 * 30), them: Buffer.alloc(RATE * 2 * 30) });
  const done = settled();
  await controller.stop();
  await done;
  const [m] = listMeetings(root);
  assert.equal(engine.calls, 0, 'silence is never sent to Whisper');
  assert.equal(m.hasAudio, true);
  assert.match(m.error ?? '', /No speech/);
  assert.equal(notes.inputs.length, 0);
});

test('a meeting interrupted by a crash is recovered and transcribed at startup', async (t) => {
  const root = tempDir(t);
  const folder = createMeeting(root, { title: 'Teams meeting', app: 'Teams', startedAt: new Date(), sampleRate: RATE });
  updateMeta(folder, { tracks: { you: true, them: true } });
  for (const track of ['you', 'them'] as const) {
    const w = new TrackWriter(path.join(folder, AUDIO_DIR), track, RATE);
    w.write(tone(70));
    w.flush(); // written, but never closed: as if the app died
  }
  const { controller, settled } = makeController(root);
  const done = settled();
  controller.recover();
  await done;
  const m = readMeta(path.join(root, listMeetings(root)[0].id));
  assert.equal(m.status, 'done');
  assert.equal(m.recovered, true);
  assert.equal(Math.round(m.durationMs / 1000), 70);
});

test('quitting mid-meeting saves it for next start', async (t) => {
  const root = tempDir(t);
  const { controller, audio } = makeController(root);
  await controller.start(null);
  audio.play({ you: tone(3) });
  await controller.shutdown();
  const [m] = listMeetings(root);
  assert.equal(m.status, 'recorded');
  assert.equal(m.hasAudio, true);
});

test('starting twice does not create two recordings', async (t) => {
  const root = tempDir(t);
  const { controller } = makeController(root);
  await Promise.all([controller.start(null), controller.start(null)]);
  assert.equal(listMeetings(root).length, 1);
  await controller.shutdown();
});

test('transcript merges consecutive lines and escapes Markdown', () => {
  const p = paragraphs([
    { track: 'you', start: 0, end: 2, text: 'Hello' },
    { track: 'you', start: 3, end: 5, text: 'there.' },
    { track: 'them', start: 6, end: 8, text: 'Hi' },
    { track: 'you', start: 20, end: 21, text: 'Later' },
  ]);
  assert.deepEqual(p.map((x) => [x.track, x.texts.join(' ')]), [['you', 'Hello there.'], ['them', 'Hi'], ['you', 'Later']]);
  const md = transcriptMarkdown(
    {
      version: 1, title: 'T', defaultTitle: true, app: null, startedAt: new Date().toISOString(), endedAt: null, durationMs: 0,
      sampleRate: RATE, status: 'done', error: null, recovered: false, audioDeleted: false, tracks: { you: true, them: false }, micLabel: null,
    },
    [{ track: 'you', start: 0, end: 1, text: '# not a heading *or bold*' }],
  );
  assert.match(md, /\\# not a heading \\\*or bold\\\*/);
  assert.match(md, /computer's audio wasn't captured/);
});

test('Whisper subtitle output is parsed into timed lines', () => {
  const srt = '1\n00:00:00,090 --> 00:00:05,540\n Thanks for joining.\n\n2\r\n00:01:02,500 --> 00:01:04,000\r\n Second line\r\n continues.\r\n\r\n';
  assert.deepEqual(parseSrt(srt), [
    { start: 0.09, end: 5.54, text: 'Thanks for joining.' },
    { start: 62.5, end: 64, text: 'Second line continues.' },
  ]);
  assert.deepEqual(parseSrt(''), []);
});

test('notes JSON is validated', () => {
  const n = parseNotes(JSON.stringify({ title: ' T ', summary: 'S', decisions: ['a', ''], actionItems: [{ task: 'x', owner: '', due: '' }, { task: '' }] }));
  assert.deepEqual(n, { title: 'T', summary: 'S', decisions: ['a'], actionItems: [{ task: 'x', owner: null, due: null }] });
});

test('notes without an API key fail clearly, without a network call', async () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const gen = new ClaudeNotesGenerator(() => null, () => 'claude-opus-5-5');
    await assert.rejects(gen.generate('transcript', { title: 'T', startedAt: '', app: null, vocabulary: [] }), NoApiKeyError);
  } finally {
    if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
  }
});

test('speech is split at silences so each remark keeps its own time', () => {
  const quiet = Buffer.alloc(RATE * 2 * 5);
  const noise = Buffer.alloc(RATE * 2 * 5);
  for (let i = 0; i < noise.length / 2; i++) noise.writeInt16LE(Math.round((Math.random() - 0.5) * 40), i * 2); // mic hiss, about -60 dBFS
  const pcm = Buffer.concat([noise.subarray(0, RATE * 2), tone(2), quiet, tone(1), noise.subarray(0, RATE), tone(1.5), quiet]);
  const spans = speechSpans(pcm, RATE).map(([a, b]) => [+(a / RATE).toFixed(2), +(b / RATE).toFixed(2)]);
  // Tone at 1-3 s; then 5 s of silence; another at 8-9 s, a short 0.5 s pause (merged) and 9.5-11 s.
  assert.equal(spans.length, 2, JSON.stringify(spans));
  assert.ok(Math.abs(spans[0][0] - 0.75) < 0.1 && Math.abs(spans[0][1] - 3.25) < 0.1, JSON.stringify(spans));
  assert.ok(Math.abs(spans[1][0] - 7.75) < 0.1 && Math.abs(spans[1][1] - 11.25) < 0.1, JSON.stringify(spans));
  assert.deepEqual(speechSpans(quiet, RATE), []);
});

test('transcriber resumes from saved progress', async (t) => {
  const root = tempDir(t);
  const folder = createMeeting(root, { title: 'M', app: null, startedAt: new Date(), sampleRate: RATE });
  const w = new TrackWriter(path.join(folder, AUDIO_DIR), 'you', RATE);
  w.write(tone(185));
  w.close();
  const engine = new FakeEngine();
  engine.failOn = new Set([2, 3]);
  await assert.rejects(transcribeMeeting(folder, { sampleRate: RATE, tracks: ['you'], engine }));
  assert.ok(existsSync(path.join(folder, 'transcript-progress.json')));
  const lines = await transcribeMeeting(folder, { sampleRate: RATE, tracks: ['you'], engine });
  assert.equal(lines.length, 4); // 3 full minutes + a 5 s tail
  assert.deepEqual(lines.map((l) => Math.round(l.start)), [1, 61, 121, 181]);
});
