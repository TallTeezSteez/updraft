import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { parseTranscript, transcriptView } from '../shared/meeting-text';
import { autoSpeakerKey, speakerLabel, type MeetingsState, type TimedTranscript, type TrackId } from '../shared/meetings';
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings';
import { MeetingController } from '../main/meetings/controller';
import { AUDIO_DIR, listMeetings, readMeta, setMeetingSpeakers } from '../main/meetings/library';
import { lineClip, readTimedTranscript, readTrackRange } from '../main/meetings/playback';
import { assignSpeakers, editSpeakers, speakerCuts, splitTrack, type SpeakerSegment, type SpeakerSeparator } from '../main/meetings/speakers';
import { splitSpans, type TranscriptLine } from '../main/meetings/transcriber';
import { decodeWav } from '../main/wav';
import { FakeAudio, FakeEngine, FakeNotes, fakeConvert, RATE, settings, tempDir, tone } from './helpers';

/** A separator that returns given stretches, and records what it was asked. */
class FakeSeparator implements SpeakerSeparator {
  readonly label = 'test separator';
  calls: { track: TrackId; sampleRate: number }[] = [];
  error: Error | null = null;
  constructor(private readonly segments: SpeakerSegment[]) {}
  async separate(_folder: string, track: TrackId, sampleRate: number): Promise<SpeakerSegment[]> {
    this.calls.push({ track, sampleRate });
    if (this.error) throw this.error;
    return this.segments;
  }
}

function rig(root: string, opts: { settings?: Partial<Settings>; separator?: SpeakerSeparator | null } = {}) {
  const audio = new FakeAudio();
  const notes = new FakeNotes();
  let idle: () => void = () => {};
  const controller = new MeetingController({
    audio,
    convertImport: fakeConvert,
    createEngine: () => new FakeEngine(),
    notes,
    settings: () => settings({ meetingAudioRetention: 'forever', ...opts.settings }),
    root: () => root,
    systemAudio: true,
    speakers: () => opts.separator ?? null,
    onState: (s: MeetingsState) => {
      if (!s.job && s.queued === 0 && !s.recording) idle();
    },
    onListChanged: () => {},
  });
  return { controller, audio, notes, settled: () => new Promise<void>((r) => (idle = r)) };
}

const silence = (s: number) => Buffer.alloc(Math.round(s * RATE) * 2);
/** The other people: three remarks, with long pauses between them (three transcript lines), just after You's. */
const themTrack = () => Buffer.concat([silence(0.5), tone(3), silence(3), tone(3), silence(3), tone(3)]);
/** Two people on the call: the 1st and 3rd remarks are one person, the 2nd another. */
const twoPeople: SpeakerSegment[] = [
  { start: 0, end: 5.5, speaker: 0 },
  { start: 5.5, end: 11, speaker: 1 },
  { start: 11, end: 17, speaker: 0 },
];

async function recordCall(root: string, opts: Parameters<typeof rig>[1]) {
  const r = rig(root, opts);
  await r.controller.start('Teams');
  r.audio.play({ you: Buffer.concat([tone(2), silence(13)]), them: themTrack() });
  const done = r.settled();
  await r.controller.stop();
  await done;
  const [m] = listMeetings(root);
  const folder = path.join(root, m.id);
  return { ...r, m, folder, md: readFileSync(path.join(folder, 'transcript.md'), 'utf8'), timed: readTimedTranscript(folder)! };
}

// ---- Assigning speakers to lines ----

const line = (track: TrackId, start: number, end: number, text = 'x'): TranscriptLine => ({ track, start, end, text });

test('each line on the split track gets the speaker heard most during it, numbered by who speaks first', () => {
  const lines = [line('you', 0, 2), line('them', 1, 4), line('them', 6, 9), line('them', 10, 12), line('you', 13, 14)];
  // The engine's own numbers (7, 3) don't matter: the first person to talk in the transcript is Speaker 1.
  const out = assignSpeakers(lines, 'them', [
    { start: 0, end: 5, speaker: 7 },
    { start: 5.5, end: 9.5, speaker: 3 },
    { start: 9.5, end: 10.6, speaker: 3 },
    { start: 10.6, end: 12, speaker: 7 },
  ])!;
  assert.deepEqual(out.map((l) => l.speaker ?? l.track), ['you', 'S1', 'S2', 'S1', 'you'], 'You is never relabeled; overlap decides');
  assert.equal(out[3].speaker, 'S1', '1.4 s of Speaker 1 beats 1.1 s of Speaker 2');
});

test('a line no stretch covers takes the nearest one; only one speaker found keeps the usual label', () => {
  const lines = [line('them', 0, 2), line('them', 2.4, 3), line('them', 3.6, 4.8), line('them', 20, 22)];
  const out = assignSpeakers(lines, 'them', [
    { start: 0, end: 2, speaker: 0 },
    { start: 3.5, end: 5, speaker: 1 },
  ])!;
  // 2.4-3: no overlap; Speaker 2's stretch starts 0.5 s later, Speaker 1's ended 0.4 s before: Speaker 1.
  // 20-22: nothing within a second; it takes the nearest labeled line's speaker (the 3.6 s line).
  assert.deepEqual(out.map((l) => l.speaker), ['S1', 'S1', 'S2', 'S2']);
  assert.equal(assignSpeakers(lines, 'them', [{ start: 0, end: 30, speaker: 0 }]), null, 'one voice: stays "Them"');
  assert.equal(assignSpeakers(lines, 'them', []), null, 'nothing found: stays "Them"');
});

test('speech is cut where the speaker changes, in the pause between them; a short "yeah" over someone is not a change', () => {
  const cuts = speakerCuts([
    { start: 0, end: 4, speaker: 0 },
    { start: 4.6, end: 9, speaker: 1 },
    { start: 6, end: 6.5, speaker: 0 }, // "yeah" while Speaker 2 talks
    { start: 9, end: 12, speaker: 0 }, // straight after, no pause
  ]);
  assert.deepEqual(cuts.map((c) => Math.round(c * 100) / 100), [4.3, 9]);
  assert.deepEqual(speakerCuts([]), []);
  assert.deepEqual(speakerCuts([{ start: 1, end: 3, speaker: 2 }]), []);
});

test('cutting speech spans keeps every sample; pieces too short to transcribe join their neighbour', () => {
  const R = 100; // samples per second, to keep the numbers small
  const spans: [number, number][] = [[0, 1000], [1500, 2000]];
  // A window starting 2 s into the track: cuts at 7 s and 7.2 s (too close), 12 s (in silence), 21.8 s (0.2 s from the end).
  const out = splitSpans(spans, [7, 7.2, 12, 21.8], 2, R);
  assert.deepEqual(out, [[0, 500], [500, 1000], [1500, 2000]]);
  const covered = (s: [number, number][]) => s.reduce((a, [x, y]) => a + (y - x), 0);
  assert.equal(covered(out), covered(spans), 'nothing dropped');
});

test('two people talking back to back with no pause still get a line each', async (t) => {
  const root = tempDir(t);
  const sep = new FakeSeparator([
    { start: 0.3, end: 6, speaker: 0 },
    { start: 6, end: 12.3, speaker: 1 },
  ]);
  const r = rig(root, { settings: { meetingSpeakerLabels: true }, separator: sep });
  await r.controller.start('Teams');
  r.audio.play({ you: silence(13), them: Buffer.concat([silence(0.3), tone(12)]) });
  const done = r.settled();
  await r.controller.stop();
  await done;
  const [m] = listMeetings(root);
  const timed = readTimedTranscript(path.join(root, m.id))!;
  // Without the cut, Whisper gets one 12 s piece and one line; with it, a line per person.
  assert.deepEqual(timed.rows.map((row) => row.speaker), ['S1', 'S2']);
  assert.ok(timed.rows[0].end <= 6.3 && timed.rows[1].start >= 5.9, JSON.stringify(timed.rows));
});

test('calls split the computer audio; in-person recordings split the one microphone', () => {
  assert.equal(splitTrack({ tracks: { you: true, them: true } }, ['you', 'them']), 'them');
  assert.equal(splitTrack({ tracks: { you: true, them: false } }, ['you']), null, 'no computer audio: nothing to split, You stays');
  assert.equal(splitTrack({ tracks: { room: true } }, ['room']), 'room');
});

// ---- After a meeting ----

test('Speaker labels on: a call keeps You and splits the other people into Speaker 1 and 2, with Play on every line', async (t) => {
  const root = tempDir(t);
  const sep = new FakeSeparator(twoPeople);
  const { md, timed, folder, m } = await recordCall(root, { settings: { meetingSpeakerLabels: true }, separator: sep });
  assert.deepEqual(sep.calls, [{ track: 'them', sampleRate: RATE }], 'after the meeting, once, on the computer audio only');
  assert.deepEqual(
    timed.rows.map((r) => r.speaker ?? r.track),
    ['you', 'S1', 'S2', 'S1'],
  );
  assert.match(md, /^\*\*You\*\* \(00:00:0\d\): /m);
  assert.match(md, /^\*\*Speaker 1\*\* \(/m);
  assert.match(md, /^\*\*Speaker 2\*\* \(/m);
  assert.doesNotMatch(md, /\*\*Them\*\*/);
  assert.match(md, /labels can be wrong/, 'transcript.md says the labels can be wrong');
  assert.equal(m.autoSpeakers, true);
  assert.equal(readMeta(folder).autoSpeakers?.track, 'them');
  // The page shows the same rows, each with its speaker and a play button.
  const shown = transcriptView(md, timed, m.hasAudio);
  assert.deepEqual(shown.map((r) => r.who), ['You', 'Speaker 1', 'Speaker 2', 'Speaker 1']);
  assert.ok(shown.every((r) => r.playable && r.timed));
  // Play: every line plays its own track and time range.
  timed.rows.forEach((row, i) => {
    const wav = lineClip(folder, i);
    assert.ok(wav, `line ${i} plays`);
    const expected = readTrackRange(path.join(folder, AUDIO_DIR), row.track, RATE, row.start, row.end, true)!;
    assert.deepEqual(decodeWav(wav!).pcm, expected, `line ${i} is ${row.track}'s audio`);
  });
});

test('Speaker labels are off by default: the separator is never run and the call keeps You and Them', async (t) => {
  assert.equal(DEFAULT_SETTINGS.meetingSpeakerLabels, false);
  const root = tempDir(t);
  const sep = new FakeSeparator(twoPeople);
  const { md, timed, m } = await recordCall(root, { separator: sep });
  assert.equal(sep.calls.length, 0);
  assert.match(md, /^\*\*Them\*\* \(/m);
  assert.doesNotMatch(md, /Speaker \d/);
  assert.ok(timed.rows.every((r) => r.speaker === undefined));
  assert.equal(m.autoSpeakers, false);
});

test('if separation fails or its model is missing, the meeting still finishes with You and Them', async (t) => {
  for (const [why, separator] of [
    ['engine error', Object.assign(new FakeSeparator(twoPeople), { error: new Error('CUDA out of memory') })],
    ['model not installed', null],
  ] as const) {
    const root = tempDir(t);
    const { md, m } = await recordCall(root, { settings: { meetingSpeakerLabels: true }, separator });
    assert.equal(m.status, 'done', why);
    assert.equal(m.error, null, `${why}: not an error the user has to act on`);
    assert.match(md, /^\*\*Them\*\* \(/m, why);
    assert.doesNotMatch(md, /Speaker \d/, why);
    assert.equal(m.hasNotes, true, `${why}: notes are still written`);
  }
});

test('an in-person recording splits its one microphone when Speaker labels is on', async (t) => {
  const root = tempDir(t);
  const source = path.join(tempDir(t), 'Site walk.m4a');
  writeFileSync(source, 'tone 75');
  const sep = new FakeSeparator([
    { start: 0, end: 30, speaker: 0 },
    { start: 55, end: 75, speaker: 1 },
  ]);
  const r = rig(root, { settings: { meetingSpeakerLabels: true }, separator: sep });
  const done = r.settled();
  r.controller.importRecording(source, { move: false });
  await done;
  const [m] = listMeetings(root);
  const folder = path.join(root, m.id);
  const md = readFileSync(path.join(folder, 'transcript.md'), 'utf8');
  assert.deepEqual(sep.calls.map((c) => c.track), ['room']);
  assert.match(md, /Speaker 1, 2, 3\.\.\. were told apart automatically by voice and can be wrong/);
  // The steady test tone is cut where the speaker changes (42.5 s, mid-pause), so the first minute gives two lines.
  assert.deepEqual(parseTranscript(md).map((row) => row.who), ['Speaker 1', 'Speaker 2', 'Speaker 2']);
  for (let i = 0; i < 3; i++) assert.ok(lineClip(folder, i), `line ${i} still plays`);
});

test('no voice fingerprints are kept: only the label on each line, and every meeting starts from nothing', async (t) => {
  const root = tempDir(t);
  const sep = new FakeSeparator(twoPeople);
  const { folder } = await recordCall(root, { settings: { meetingSpeakerLabels: true }, separator: sep });
  assert.deepEqual(readdirSync(folder).sort(), ['audio', 'meeting.json', 'notes.md', 'transcript.json', 'transcript.md']);
  const meta = readFileSync(path.join(folder, 'meeting.json'), 'utf8');
  assert.doesNotMatch(meta, /embedding|fingerprint|voice|vector/i);
  assert.deepEqual(Object.keys(readMeta(folder).autoSpeakers ?? {}).sort(), ['at', 'track']);
  const json = JSON.parse(readFileSync(path.join(folder, 'transcript.json'), 'utf8')) as TimedTranscript;
  for (const row of json.rows) assert.deepEqual(Object.keys(row).sort(), row.speaker ? ['end', 'speaker', 'start', 'text', 'track'] : ['end', 'start', 'text', 'track']);
  // A second meeting is separated on its own: nothing carries over, so its first voice is Speaker 1 again.
  const second = tempDir(t);
  const flipped = new FakeSeparator(twoPeople.map((s) => ({ ...s, speaker: 1 - s.speaker })));
  const { timed } = await recordCall(second, { settings: { meetingSpeakerLabels: true }, separator: flipped });
  assert.deepEqual(timed.rows.map((r) => r.speaker ?? r.track), ['you', 'S1', 'S2', 'S1']);
});

// ---- Fixing labels ----

test('rename a speaker: the name shows on every line of that speaker, and the files keep "Speaker 1"', async (t) => {
  const root = tempDir(t);
  const { folder, md } = await recordCall(root, { settings: { meetingSpeakerLabels: true }, separator: new FakeSeparator(twoPeople) });
  editSpeakers(folder, { kind: 'rename', speaker: 'S1', name: '  Dana  ' });
  const names = readMeta(folder).speakers;
  assert.deepEqual(names?.others, { S1: 'Dana' });
  assert.equal(speakerLabel('Speaker 1', names), 'Dana');
  assert.equal(speakerLabel('S2', names), 'Speaker 2');
  assert.equal(readFileSync(path.join(folder, 'transcript.md'), 'utf8'), md, 'names are shown in the app only');
  // Naming You afterwards keeps Dana.
  setMeetingSpeakers(folder, { you: 'Jamie' });
  assert.deepEqual(readMeta(folder).speakers, { you: 'Jamie', others: { S1: 'Dana' } });
  // Clearing the name goes back to Speaker 1.
  editSpeakers(folder, { kind: 'rename', speaker: 'S1', name: '' });
  assert.equal(readMeta(folder).speakers?.others, undefined);
  assert.throws(() => editSpeakers(folder, { kind: 'rename', speaker: 'S9', name: 'x' }), /no longer/);
});

test('merge two speakers: every line moves over, the same lines in the same order, and Play still works', async (t) => {
  const root = tempDir(t);
  const { folder, timed: before } = await recordCall(root, { settings: { meetingSpeakerLabels: true }, separator: new FakeSeparator(twoPeople) });
  editSpeakers(folder, { kind: 'rename', speaker: 'S2', name: 'Lee' });
  editSpeakers(folder, { kind: 'merge', from: 'S2', into: 'S1' });
  const after = readTimedTranscript(folder)!;
  assert.deepEqual(after.rows.map((r) => r.speaker ?? r.track), ['you', 'S1', 'S1', 'S1']);
  assert.deepEqual(after.rows.map((r) => [r.track, r.start, r.end, r.text]), before.rows.map((r) => [r.track, r.start, r.end, r.text]));
  const md = readFileSync(path.join(folder, 'transcript.md'), 'utf8');
  assert.doesNotMatch(md, /Speaker 2/);
  assert.equal(parseTranscript(md).length, after.rows.length, 'transcript.md and transcript.json still line up');
  assert.equal(readMeta(folder).speakers?.others?.S2, undefined, "the merged speaker's name goes with it");
  after.rows.forEach((_, i) => assert.ok(lineClip(folder, i), `line ${i} still plays`));
  assert.throws(() => editSpeakers(folder, { kind: 'merge', from: 'S1', into: 'S1' }), /two different/);
});

test('move one line to another speaker, or to a new one', async (t) => {
  const root = tempDir(t);
  const { folder } = await recordCall(root, { settings: { meetingSpeakerLabels: true }, separator: new FakeSeparator(twoPeople) });
  editSpeakers(folder, { kind: 'move', index: 3, to: 'S2' });
  assert.deepEqual(readTimedTranscript(folder)!.rows.map((r) => r.speaker ?? r.track), ['you', 'S1', 'S2', 'S2']);
  editSpeakers(folder, { kind: 'move', index: 1, to: 'new' });
  assert.deepEqual(readTimedTranscript(folder)!.rows.map((r) => r.speaker ?? r.track), ['you', 'S3', 'S2', 'S2'], 'Speaker 1 has no lines left');
  const shown = parseTranscript(readFileSync(path.join(folder, 'transcript.md'), 'utf8'));
  assert.deepEqual(shown.map((r) => r.who), ['You', 'Speaker 3', 'Speaker 2', 'Speaker 2']);
  assert.throws(() => editSpeakers(folder, { kind: 'move', index: 0, to: 'S2' }), /no speaker label/, "You's lines are your mic: they can't be moved");
  assert.throws(() => editSpeakers(folder, { kind: 'move', index: 99, to: 'S2' }), /no speaker label/);
});

test('fixing labels keeps text edited by hand in transcript.md', async (t) => {
  const root = tempDir(t);
  const { folder } = await recordCall(root, { settings: { meetingSpeakerLabels: true }, separator: new FakeSeparator(twoPeople) });
  const file = path.join(folder, 'transcript.md');
  const edited = readFileSync(file, 'utf8').replace(/(\*\*Speaker 2\*\* \(\d\d:\d\d:\d\d\): ).*/, '$1Fixed by hand: thermostat at 68.');
  writeFileSync(file, edited);
  editSpeakers(folder, { kind: 'merge', from: 'S2', into: 'S1' });
  assert.match(readFileSync(file, 'utf8'), /^\*\*Speaker 1\*\* \(\d\d:\d\d:\d\d\): Fixed by hand: thermostat at 68\.$/m);
});

test('older meetings: no labels to fix, and their transcripts open as before', async (t) => {
  const root = tempDir(t);
  const { folder, md, timed } = await recordCall(root, {});
  assert.throws(() => editSpeakers(folder, { kind: 'merge', from: 'S1', into: 'S2' }), /no automatic speaker labels/);
  // A meeting from before exact times: plain rows, no Play, no speaker buttons.
  assert.ok(transcriptView(md, null).every((r) => !r.timed && !r.playable));
  // Audio deleted: the speakers stay fixable, but Play is gone.
  assert.ok(transcriptView(md, timed, false).every((r) => r.timed && !r.playable));
  assert.equal(existsSync(path.join(folder, 'transcript.json')), true);
});

test('label helpers', () => {
  assert.equal(autoSpeakerKey('Speaker 12'), 'S12');
  assert.equal(autoSpeakerKey('S3'), 'S3');
  assert.equal(autoSpeakerKey('Them'), null);
  assert.equal(autoSpeakerKey('Speaker 0'), null);
  assert.equal(speakerLabel('Speaker 2', { others: { S2: 'Lee' } }), 'Lee');
  assert.equal(speakerLabel('Speaker 2', undefined), 'Speaker 2');
});

test('transcript.json with a damaged speaker label is ignored rather than trusted', async (t) => {
  const root = tempDir(t);
  const { folder } = await recordCall(root, { settings: { meetingSpeakerLabels: true }, separator: new FakeSeparator(twoPeople) });
  const file = path.join(folder, 'transcript.json');
  const json = JSON.parse(readFileSync(file, 'utf8')) as TimedTranscript;
  (json.rows[1] as { speaker?: unknown }).speaker = '../../x';
  writeFileSync(file, JSON.stringify(json));
  assert.equal(readTimedTranscript(folder), null);
});
