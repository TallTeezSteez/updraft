// Whisper Mode (Settings › Speaking, off by default): dictate by whispering. Two small changes, both only while the
// switch is on; with it off the dictation path is exactly the old one.
//   1. Gain: a whispered recording is quiet, so it's made louder (up to WHISPER_MAX_GAIN) before speech-to-text.
//   2. Voice detection: the engine's speech threshold drops from whisper.cpp's 0.5 to WHISPER_VAD_THRESHOLD, so
//      breathy, unvoiced speech isn't cut out as "not speech".
// Whether it's kept is decided by the owner's whispered Voice Test (the "Whispered" set and the Whisper Mode comparison).
import { decodeWav, encodeWav, peakOf } from '../wav';

/** whisper.cpp's --vad-threshold with Whisper Mode on (its default is 0.5). */
export const WHISPER_VAD_THRESHOLD = 0.3;
/** The loudest sample is brought up to about this (-6 dBFS)... */
export const WHISPER_TARGET_PEAK = 0.5;
/** ...but never by more than this (+18 dB), so room noise isn't blown up into "speech". */
export const WHISPER_MAX_GAIN = 8;

/** How much to boost a recording with this peak (1 = leave it). */
export function whisperGain(peak: number): number {
  if (!(peak > 0) || peak >= WHISPER_TARGET_PEAK) return 1;
  return Math.min(WHISPER_MAX_GAIN, WHISPER_TARGET_PEAK / peak);
}

/** 16-bit PCM times `gain`, clipped. A new buffer; the original (and any saved copy) is untouched. */
export function applyGain(pcm: Buffer, gain: number): Buffer {
  if (gain === 1) return pcm;
  const out = Buffer.alloc(pcm.length - (pcm.length % 2));
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    const v = Math.round(pcm.readInt16LE(i) * gain);
    out.writeInt16LE(v > 32767 ? 32767 : v < -32768 ? -32768 : v, i);
  }
  return out;
}

/** The WAV to send with Whisper Mode on: boosted when it's quiet, the same WAV otherwise. */
export function whisperModeWav(pcm: Buffer, sampleRate: number, peak: number, wav: Buffer): Buffer {
  const gain = whisperGain(peak);
  return gain === 1 ? wav : encodeWav(applyGain(pcm, gain), sampleRate);
}

/** The same for a stored WAV file (the Voice Test's Whisper Mode comparison). */
export function whisperModeWavFile(wav: Buffer): Buffer {
  const { pcm, sampleRate } = decodeWav(wav);
  return whisperModeWav(pcm, sampleRate, peakOf(pcm), wav);
}
