import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { MeetingsState } from '../shared/meetings';
import type { Settings } from '../shared/settings';
import { convertRecording, MissingFfmpegError, parseFfmpegInfo } from '../main/meetings/audio-import';
import { type ImportConverter, MeetingController } from '../main/meetings/controller';
import { isImportedFileName, listMeetings, updateMeta } from '../main/meetings/library';
import { isPrivateAddress, PhoneUpload, type ReceivedFile } from '../main/meetings/phone-upload';
import { listChunks, readChunkPcm } from '../main/meetings/track-writer';
import { encodeWav } from '../main/wav';
import { FakeAudio, FakeEngine, FakeNotes, fakeConvert, RATE, settings, tempDir, tone } from './helpers';
// The phone pages use a one-time certificate nobody vouches for. A phone asks about it; these test requests just accept it.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

function makeController(root: string, opts: { settings?: Partial<Settings>; convertImport?: ImportConverter } = {}) {
  const notes = new FakeNotes();
  let idle: () => void = () => {};
  const controller = new MeetingController({
    audio: new FakeAudio(),
    convertImport: opts.convertImport ?? fakeConvert,
    createEngine: () => new FakeEngine(),
    notes,
    settings: () => settings(opts.settings),
    root: () => root,
    systemAudio: true,
    onState: (s: MeetingsState) => {
      if (!s.job && s.queued === 0 && !s.recording) idle();
    },
    onListChanged: () => {},
  });
  return { controller, notes, settled: () => new Promise<void>((r) => (idle = r)) };
}

test('an imported recording is transcribed without You/Them labels; the original file is left alone', async (t) => {
  const root = tempDir(t);
  const source = path.join(tempDir(t), 'New Recording 3.m4a');
  writeFileSync(source, 'tone 75 at 2026-11-02T15:30:00Z');
  const { controller, notes, settled } = makeController(root);
  const done = settled();
  controller.importRecording(source, { move: false, recordedAt: new Date('2026-11-02T16:00:00Z') });
  await done;

  const [m] = listMeetings(root);
  assert.equal(m.status, 'done', m.error ?? '');
  assert.equal(Math.round(m.durationMs / 1000), 75);
  assert.equal(m.startedAt, '2026-11-02T15:30:00.000Z', "the recording's own date wins over the file date");
  assert.equal(m.hasAudio, true, 'imported audio kept with the transcript (30 days by default), like a live meeting');
  assert.equal(m.hasTimedTranscript, true, 'its lines can be played');
  assert.ok(existsSync(source), "the user's own file is never moved or deleted");
  const transcript = readFileSync(path.join(root, m.id, 'transcript.md'), 'utf8');
  assert.match(transcript, /speakers aren't labeled/);
  assert.match(transcript, /^\*\*00:00:01\*\* /m);
  assert.doesNotMatch(transcript, /\*\*(You|Them)\*\*/);
  assert.equal(notes.inputs.length, 1);
});

test('a phone upload is moved into its meeting folder', async (t) => {
  const root = tempDir(t);
  const upload = path.join(tempDir(t), 'upload.m4a');
  writeFileSync(upload, 'tone 10');
  const { controller, settled } = makeController(root, { settings: { meetingAudioRetention: 'forever' } });
  const done = settled();
  controller.importRecording(upload, { move: true, title: 'Site walk' });
  await done;
  const [m] = listMeetings(root);
  assert.equal(existsSync(upload), false, 'moved, not copied');
  assert.ok(existsSync(path.join(root, m.id, 'audio', 'original.m4a')), 'kept, since Keep meeting audio is Forever');
  assert.equal(m.status, 'done');
});

test('an unreadable recording keeps the original and can be retried', async (t) => {
  const root = tempDir(t);
  const source = path.join(tempDir(t), 'broken.m4a');
  writeFileSync(source, 'bad');
  const { controller, settled } = makeController(root);
  let done = settled();
  controller.importRecording(source, { move: false });
  await done;
  let [m] = listMeetings(root);
  assert.equal(m.status, 'transcription-failed');
  assert.match(m.error ?? '', /Couldn't read this audio file/);
  assert.equal(m.hasAudio, true, 'original kept for a retry');

  // e.g. the user installed ffmpeg, then clicked Retry transcription
  writeFileSync(path.join(root, m.id, 'audio', 'original.m4a'), 'tone 20');
  done = settled();
  controller.retry(m.id);
  await done;
  [m] = listMeetings(root);
  assert.equal(m.status, 'done', m.error ?? '');
});

test('a meeting.json naming a file outside its folder is refused, and the file is never read', async (t) => {
  const root = tempDir(t);
  const source = path.join(tempDir(t), 'broken.m4a');
  writeFileSync(source, 'bad');
  const asked: string[] = [];
  const convertImport: ImportConverter = (file, dir, opts) => {
    asked.push(file);
    return fakeConvert(file, dir, opts);
  };
  const { controller, settled } = makeController(root, { convertImport });
  let done = settled();
  controller.importRecording(source, { move: false });
  await done;
  let [m] = listMeetings(root);
  assert.equal(m.status, 'transcription-failed');

  // What someone else writing to a shared meetings folder could do.
  updateMeta(path.join(root, m.id), { importedFile: '../../../private.mov' });
  asked.length = 0;
  done = settled();
  controller.retry(m.id);
  await done;
  [m] = listMeetings(root);
  assert.equal(m.status, 'transcription-failed');
  assert.match(m.error ?? '', /outside its folder/);
  assert.deepEqual(asked, [], 'nothing was converted');
});

test('imported file names: only what the app itself writes', () => {
  for (const good of ['original', 'original.m4a', 'original.', 'original.abcdefg']) assert.ok(isImportedFileName(good), good);
  for (const bad of ['../original.m4a', '/etc/hosts', 'original.m4a/../../x', '..\\..\\x.mov', 'C:\\x.mov', 'private.mov', 'original.m4a\n', '']) assert.equal(isImportedFileName(bad), false, bad);
});

test('reads duration and recording date from ffmpeg output', () => {
  const info = parseFfmpegInfo(`Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'New Recording 3.m4a':
  Metadata:
    major_brand     : M4A
    creation_time   : 2026-11-02T15:30:05.000000Z
    title           : Office
  Duration: 01:02:03.45, start: 0.000000, bitrate: 64 kb/s`);
  assert.equal(info.durationSeconds, 3723.45);
  assert.equal(info.recordedAt?.toISOString(), '2026-11-02T15:30:05.000Z');
  assert.deepEqual(parseFfmpegInfo('garbage'), { durationSeconds: null, recordedAt: null });
});

test('without ffmpeg, a 16 kHz WAV still imports and anything else says what is missing', async (t) => {
  const dir = tempDir(t);
  const saved = { ffmpeg: process.env.UPDRAFT_FFMPEG, whisper: process.env.UPDRAFT_WHISPER_DIR };
  process.env.UPDRAFT_FFMPEG = path.join(dir, 'no-ffmpeg.exe');
  process.env.UPDRAFT_WHISPER_DIR = path.join(dir, 'whisper'); // so a real install isn't found either
  t.after(() => {
    for (const [key, value] of [['UPDRAFT_FFMPEG', saved.ffmpeg], ['UPDRAFT_WHISPER_DIR', saved.whisper]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const wav = path.join(dir, 'a.wav');
  writeFileSync(wav, encodeWav(tone(3), RATE));
  const out = path.join(dir, 'audio');
  const r = await convertRecording(wav, out, { sampleRate: RATE });
  assert.equal(r.seconds, 3);
  assert.ok(readChunkPcm(listChunks(out, 'room')[0]).equals(tone(3)));

  const m4a = path.join(dir, 'b.m4a');
  writeFileSync(m4a, 'not really audio');
  await assert.rejects(convertRecording(m4a, path.join(dir, 'audio2'), { sampleRate: RATE }), MissingFfmpegError);
});

test('only local-network addresses may use the phone page', () => {
  for (const ok of ['192.168.1.20', '10.0.0.5', '172.16.4.1', '172.31.255.1', '127.0.0.1', '::1', '::ffff:192.168.0.9', 'fe80::1']) {
    assert.equal(isPrivateAddress(ok), true, ok);
  }
  for (const bad of ['8.8.8.8', '172.32.0.1', '100.64.0.1', '2001:db8::1', undefined]) assert.equal(isPrivateAddress(bad), false, String(bad));
});

test('phone page: serves the page on its secret link, receives a file, refuses everything else', async (t) => {
  const staging = tempDir(t);
  const phone = new PhoneUpload(staging, { addresses: () => ['127.0.0.1'], host: '127.0.0.1' });
  t.after(() => phone.stop());
  const received: ReceivedFile[] = [];
  phone.onFile = (f) => received.push(f);
  const state = await phone.start();
  assert.equal(state.active, true);
  assert.match(state.url ?? '', /^https:\/\/127\.0\.0\.1:\d+\/u\/[0-9a-f]{32}$/);
  assert.match(state.qrSvg ?? '', /^<svg/);
  const url = state.url!;

  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Choose recording/);
  assert.equal((await fetch(url.replace(/[0-9a-f]{32}$/, '0'.repeat(32)))).status, 404, 'wrong secret');
  assert.equal((await fetch(`${new URL(url).origin}/`)).status, 404);

  const body = Buffer.from('fake m4a bytes');
  const res = await fetch(`${url}/upload`, {
    method: 'POST',
    headers: { 'X-File-Name': encodeURIComponent('New Recording 3.m4a'), 'X-Last-Modified': '1793634600000', 'X-Title': encodeURIComponent('Site walk') },
    body,
  });
  assert.equal(res.status, 200);
  assert.equal(received.length, 1);
  assert.equal(received[0].originalName, 'New Recording 3.m4a');
  assert.equal(received[0].title, 'Site walk');
  assert.equal(received[0].lastModified?.getTime(), 1793634600000);
  assert.ok(received[0].path.startsWith(staging) && received[0].path.endsWith('.m4a'));
  assert.ok(readFileSync(received[0].path).equals(body));
  assert.equal((await fetch(`${url}/upload`)).status, 405, 'GET on the upload address');

  phone.stop();
  assert.equal(phone.state.active, false);
  await assert.rejects(fetch(url), 'closed when stopped');
});

test('phone page closes itself when left unused', async (t) => {
  const phone = new PhoneUpload(tempDir(t), { addresses: () => ['127.0.0.1'], idleTimeoutMs: 100, host: '127.0.0.1' });
  t.after(() => phone.stop());
  await phone.start();
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(phone.state.active, false);
  assert.match(phone.state.status ?? '', /unused/);
});

test('no network: the phone page explains instead of opening', async (t) => {
  const phone = new PhoneUpload(tempDir(t), { addresses: () => [] });
  const s = await phone.start();
  assert.equal(s.active, false);
  assert.match(s.error ?? '', /isn't on a local network/);
});
