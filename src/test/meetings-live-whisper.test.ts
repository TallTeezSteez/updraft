import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { LiveLine } from '../shared/meetings';
import { config } from '../main/config';
import { LiveTranscriber } from '../main/meetings/live';
import { WhisperServerProvider } from '../main/stt/whisper-server';
import { decodeWav } from '../main/wav';
import { RATE, tempDir } from './helpers';
import { speakOnMac } from './mac-speech';

// The live preview with the real local engine, on synthesized speech written to a WAV file (nothing is played).
// Only with UPDRAFT_WHISPER_TEST=1, like the other real-Whisper tests.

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

test('real Whisper: live lines arrive while "recording", in order, with the right words', { skip: process.env.UPDRAFT_WHISPER_TEST !== '1', timeout: 5 * 60_000 }, async (t) => {
  const dir = tempDir(t);
  const speech = speak(
    'The coil for the Thursday install arrived this morning. I will stage it in the van tonight. Then we can start at seven.',
    path.join(dir, 'a.wav'),
  );
  const got: LiveLine[] = [];
  const live = new LiveTranscriber({
    createEngine: () => new WhisperServerProvider({ label: 'test-live', model: 'base.en', language: 'en', threads: config.liveWhisperThreads, timestamps: true, lowPriority: true }),
    onLines: (_id, lines) => got.push(...lines),
  });
  live.start('m', RATE);
  // Play it in real time, 100 ms at a time, as the recorder does.
  const chunk = RATE / 10 * 2;
  for (let off = 0; off < speech.length; off += chunk) {
    const pcm = speech.subarray(off, off + chunk);
    let peak = 0;
    for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)) / 32768);
    live.chunk('you', pcm, peak);
    await new Promise((r) => setTimeout(r, 100));
  }
  const heardWhileRecording = got.length;
  await live.stop();
  const text = got.map((l) => l.text).join(' ').toLowerCase();
  assert.ok(heardWhileRecording > 0, 'some lines arrived before the end');
  for (const word of ['coil', 'thursday', 'install', 'morning']) assert.ok(text.includes(word), `heard "${word}" in: ${text}`);
  assert.ok(got.every((l, i) => i === 0 || l.start >= got[i - 1].start), 'in order');
});
