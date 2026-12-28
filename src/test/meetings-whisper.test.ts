import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { config } from '../main/config';
import { convertRecording, ffmpegPath } from '../main/meetings/audio-import';
import { MeetingController } from '../main/meetings/controller';
import { AUDIO_DIR, createMeeting, listMeetings } from '../main/meetings/library';
import { PhoneUpload } from '../main/meetings/phone-upload';
import { paragraphs } from '../main/meetings/markdown';
import { TrackWriter } from '../main/meetings/track-writer';
import { transcribeMeeting } from '../main/meetings/transcriber';
import { WhisperServerProvider } from '../main/stt/whisper-server';
import { decodeWav, encodeWav } from '../main/wav';
import { FakeAudio, FakeNotes, RATE, settings, tempDir } from './helpers';
import { speakOnMac } from './mac-speech';
// The phone pages use a one-time certificate nobody vouches for. A phone asks about it; these test requests just accept it.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

// Runs the real local whisper.cpp engine (as installed by setup:whisper) on synthetic speech.
// Only with UPDRAFT_WHISPER_TEST=1, since it needs the engine and takes a while on a CPU.

function speak(text: string, file: string): Buffer {
  if (process.platform === 'darwin') return speakOnMac(text, file);
  const ps = `
    Add-Type -AssemblyName System.Speech
    $s = New-Object System.Speech.Synthesis.SpeechSynthesizer
    $fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(${RATE}, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
    $s.SetOutputToWaveFile('${file.replace(/'/g, "''")}', $fmt)
    $s.Speak('${text.replace(/'/g, "''")}')
    $s.Dispose()`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return decodeWav(readFileSync(file)).pcm;
}

const silence = (seconds: number) => Buffer.alloc(Math.round(seconds * RATE) * 2);

test('real Whisper: a recording sent to the phone page is imported and transcribed', { skip: process.env.UPDRAFT_WHISPER_TEST !== '1', timeout: 10 * 60_000 }, async (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'meetings');
  // An in-person meeting recorded on one microphone: three people taking turns.
  const speech = Buffer.concat([
    speak('Okay, let us start the site walk. The panel in the mechanical room is ready for inspection.', path.join(dir, '1.wav')),
    silence(1.5),
    speak('Good. The inspector is coming on Wednesday at nine.', path.join(dir, '2.wav')),
    silence(1.5),
    speak('I will make sure the breakers are labeled before then.', path.join(dir, '3.wav')),
  ]);
  const wav = path.join(dir, 'Site walk.wav');
  writeFileSync(wav, encodeWav(speech, RATE));
  // With ffmpeg installed, send what an iPhone's Voice Memos produces: 48 kHz AAC in an .m4a, with its recording date inside.
  const ffmpeg = ffmpegPath();
  const recordedAt = '2026-11-02T15:30:00.000Z';
  let file = wav;
  if (ffmpeg) {
    file = path.join(dir, 'Site walk.m4a');
    // The Mac's ffmpeg only reads recordings, so a test can name a fuller one to make the .m4a.
    const r = spawnSync(process.env.UPDRAFT_TEST_ENCODER ?? ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', wav, '-ar', '48000', '-c:a', 'aac', '-b:a', '64k', '-metadata', `creation_time=${recordedAt}`, file]);
    assert.equal(r.status, 0, String(r.stderr));
  }

  const engine = new WhisperServerProvider({ label: 'test-whisper', language: 'en', threads: config.meetingWhisperThreads, timestamps: true, lowPriority: true });
  t.after(() => engine.stop());
  let idle: () => void = () => {};
  const done = new Promise<void>((r) => (idle = r));
  const controller = new MeetingController({
    audio: new FakeAudio(),
    convertImport: convertRecording,
    createEngine: () => engine,
    notes: new FakeNotes(),
    settings: () => settings({ meetingNotesEnabled: false, meetingAudioRetention: 'never' }),
    root: () => root,
    systemAudio: false,
    onState: (s) => {
      if (!s.job && s.queued === 0 && !s.recording) idle();
    },
    onListChanged: () => {},
  });
  const phone = new PhoneUpload(path.join(dir, 'staging'), { addresses: () => ['127.0.0.1'], host: '127.0.0.1' });
  t.after(() => phone.stop());
  phone.onFile = (f) => controller.importRecording(f.path, { move: true, recordedAt: f.lastModified, title: f.title ?? undefined });
  const { url } = await phone.start();

  // What Safari on the phone sends.
  const res = await fetch(`${url}/upload`, {
    method: 'POST',
    headers: { 'X-File-Name': encodeURIComponent(path.basename(file)), 'X-Last-Modified': String(Date.now()), 'X-Title': encodeURIComponent('Site walk') },
    body: readFileSync(file),
  });
  assert.equal(res.status, 200);
  await done;

  const [m] = listMeetings(root);
  assert.equal(m.status, 'done', m.error ?? '');
  assert.equal(m.title, 'Site walk');
  if (ffmpeg) assert.equal(m.startedAt, recordedAt, "the recording's own date is used");
  console.log(`# sent ${path.basename(file)}${ffmpeg ? ' (AAC, via ffmpeg)' : ' (no ffmpeg installed)'}`);
  const transcript = readFileSync(path.join(root, m.id, 'transcript.md'), 'utf8').toLowerCase();
  for (const words of ['site walk', 'mechanical room', 'wednesday', 'breakers']) assert.ok(transcript.includes(words), `missing "${words}":\n${transcript}`);
  assert.equal(m.hasAudio, false, 'audio deleted after the transcript');
  console.log(`# imported and transcribed:\n${transcript.split('\n').filter((l) => l.startsWith('**')).map((l) => `#   ${l}`).join('\n')}`);
});

test('real Whisper: two tracks become a labeled, time-ordered transcript', { skip: process.env.UPDRAFT_WHISPER_TEST !== '1', timeout: 30 * 60_000 }, async (t) => {
  const dir = tempDir(t);
  const you = speak('Good morning everyone. Let us review the install schedule for the new units this week.', path.join(dir, 'a.wav'));
  const them = speak('Thanks. The supplier can deliver the units on Thursday, so we can install on Friday.', path.join(dir, 'b.wav'));
  const youReply = speak('Great. I will call the supplier today to confirm the delivery.', path.join(dir, 'c.wav'));
  const youSec = you.length / 2 / RATE;
  const themSec = them.length / 2 / RATE;
  // Timeline: you talk, then they answer, then you reply. Repeated to make a few minutes of audio.
  const minutes = Number(process.env.UPDRAFT_WHISPER_TEST_MINUTES ?? 3);
  const youTrack: Buffer[] = [];
  const themTrack: Buffer[] = [];
  let seconds = 0;
  while (seconds < minutes * 60) {
    const replySec = youReply.length / 2 / RATE;
    youTrack.push(you, silence(themSec + 1), youReply, silence(2));
    themTrack.push(silence(youSec + 0.5), them, silence(0.5 + replySec + 2));
    seconds += youSec + themSec + 1 + replySec + 2;
  }

  const folder = createMeeting(dir, { title: 'Test', app: null, startedAt: new Date(), sampleRate: RATE });
  for (const [track, parts] of [['you', youTrack], ['them', themTrack]] as const) {
    const w = new TrackWriter(path.join(folder, AUDIO_DIR), track, RATE);
    w.write(Buffer.concat(parts));
    w.close();
  }

  const engine = new WhisperServerProvider({
    label: 'test-whisper',
    language: 'en',
    threads: config.meetingWhisperThreads,
    timestamps: true,
    lowPriority: true,
    requestTimeoutMs: config.meetingWhisperTimeoutMs,
  });
  t.after(() => engine.stop());
  const startupStarted = Date.now();
  await engine.start();
  const startupMs = Date.now() - startupStarted;

  // Noise with no speech once crashed the engine (its voice detection found nothing); it must just return no text.
  const noise = Buffer.alloc(RATE * 2 * 3);
  for (let i = 0; i < noise.length / 2; i++) noise.writeInt16LE(Math.round((Math.random() - 0.5) * 2000), i * 2);
  assert.deepEqual((await engine.transcribeSegments(encodeWav(noise, RATE))).segments, []);

  const started = Date.now();
  const lines = await transcribeMeeting(folder, { sampleRate: RATE, tracks: ['you', 'them'], engine });
  const elapsed = (Date.now() - started) / 1000;
  const audioSeconds = seconds * 2; // both tracks are transcribed

  const text = (track: string) => lines.filter((l) => l.track === track).map((l) => l.text).join(' ').toLowerCase();
  assert.match(text('you'), /install schedule/);
  assert.match(text('you'), /supplier/);
  assert.match(text('them'), /thursday/);
  assert.doesNotMatch(text('them'), /good morning/, '"them" track contains only their speech');
  // Speaking order survives: paragraphs alternate You / Them, and each of their turns holds exactly
  // one answer (a misplaced timestamp would pull the next turn's words in early).
  const paras = paragraphs(lines);
  paras.forEach((p, i) => assert.equal(p.track, i % 2 === 0 ? 'you' : 'them', `paragraph ${i} at ${p.start.toFixed(1)}s`));
  for (const p of paras.filter((x) => x.track === 'them')) {
    assert.equal((p.texts.join(' ').match(/thursday/gi) ?? []).length, 1, `them at ${p.start.toFixed(1)}s: ${p.texts.join(' ')}`);
  }

  console.log(
    `# ${engine.name}, ${config.meetingWhisperThreads} threads: ${seconds.toFixed(0)} s meeting (2 tracks) transcribed in ${elapsed.toFixed(0)} s ` +
      `(engine startup ${(startupMs / 1000).toFixed(1)} s); ${(audioSeconds / elapsed).toFixed(1)}x real time per track-second; ` +
      `a 2-hour meeting of continuous talk would take about ${((7200 * 2) / (audioSeconds / elapsed) / 60).toFixed(0)} min`,
  );
  for (const p of paras.slice(0, 6)) console.log(`#   ${p.track.padEnd(4)} ${p.start.toFixed(1).padStart(6)}s  ${p.texts.join(' ')}`);
});
