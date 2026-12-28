import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { WHISPER_PHRASES, type VoiceSample } from '../shared/voice-test';
import { normalizeSettings } from '../main/settings';
import { runCheck } from '../main/improvement/check';
import { WHISPER_MAX_GAIN, applyGain, whisperGain, whisperModeWav, whisperModeWavFile } from '../main/stt/whisper-mode';
import { decodeWav, encodeWav, peakOf } from '../main/wav';

const pcmOf = (samples: number[]) => {
  const b = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => b.writeInt16LE(v, i * 2));
  return b;
};

test('Whisper Mode: off by default; only a real true turns it on', () => {
  assert.equal(DEFAULT_SETTINGS.whisperMode, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, whisperMode: 'yes' as unknown as boolean }).whisperMode, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, whisperMode: true }).whisperMode, true);
});

test('Whisper Mode: quiet audio is made louder (at most +18 dB), loud audio and the original buffer are untouched', () => {
  assert.equal(whisperGain(0.6), 1);
  assert.equal(whisperGain(0), 1);
  assert.equal(whisperGain(0.1), 5);
  assert.equal(whisperGain(0.01), WHISPER_MAX_GAIN);
  const pcm = pcmOf([1000, -2000, 3000]);
  const boosted = applyGain(pcm, 5);
  assert.deepEqual([boosted.readInt16LE(0), boosted.readInt16LE(2), boosted.readInt16LE(4)], [5000, -10000, 15000]);
  assert.equal(pcm.readInt16LE(0), 1000, 'original untouched');
  const clipped = applyGain(pcmOf([30000, -30000]), 2);
  assert.deepEqual([clipped.readInt16LE(0), clipped.readInt16LE(2)], [32767, -32768]);
  const loud = pcmOf([20000, -20000]);
  const wav = encodeWav(loud, 16000);
  assert.equal(whisperModeWav(loud, 16000, peakOf(loud), wav), wav, 'a loud recording is sent as-is');
  const quiet = pcmOf([2000, -4000]);
  const out = decodeWav(whisperModeWavFile(encodeWav(quiet, 16000)));
  assert.equal(out.sampleRate, 16000);
  assert.ok(peakOf(out.pcm) > 0.45 && peakOf(out.pcm) <= 0.5001, String(peakOf(out.pcm)));
});

test('Voice Test: the whispered set is its own category and is scored on its own', async () => {
  assert.ok(WHISPER_PHRASES.length >= 10);
  assert.ok(WHISPER_PHRASES.every((p) => p.category === 'whisper' && p.id.startsWith('whisper-')));
  const sample = (id: string, text: string, category: VoiceSample['category']): VoiceSample => ({ id, text, category, phraseId: null, mic: 'Desk mic', place: 'Office', source: 'phrase', createdAt: '2026-11-13T00:00:00Z', durationMs: 1000 });
  const samples = [sample('a', 'Check the filter.', 'sentences'), sample('w', 'Thanks, that works for me.', 'whisper')];
  const heard: Record<string, string> = { a: 'Check the filter.', w: 'Thanks.' };
  let current = '';
  const result = await runCheck({
    samples,
    audio: (id) => ((current = id), Buffer.from(id)),
    engine: { transcribe: async (wav) => ({ text: heard[wav.toString()] ?? '', elapsedMs: 100 }) },
    replacements: [],
    names: [],
    setup: { model: 'base.en', language: 'en', dictionaryWords: 0, replacements: 0 },
    kind: 'check',
  });
  assert.ok(current);
  assert.equal(result.score.samples, 1, 'normal score leaves whispers out');
  assert.equal(result.score.wer, 0);
  assert.equal(result.whispered?.samples, 1);
  assert.ok((result.whispered?.wer ?? 0) > 0);
  assert.equal(result.byCategory.whisper?.samples, 1);
  assert.equal(result.byMic['Desk mic'].samples, 1);
});
