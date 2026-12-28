// The silence pack: clips with no speech in them. A good engine gives no text for any of them; any text is a
// "made-up text" failure. Made in code with a fixed seed, so every run and every PC gets the identical audio.
// Nothing here is recorded from anyone: it is all generated sound.
import { encodeWav } from '../main/wav';

export const PACK_SAMPLE_RATE = 16_000;
export const PACK_SECONDS = 5;
const PACK_SEED = 20261106;

export interface PackClip {
  name: string;
  /** Plain words for the report. */
  what: string;
  /** 16 kHz mono PCM16 WAV. */
  wav: Buffer;
}

/** Small seeded random numbers in [0, 1) (mulberry32): same seed, same sequence. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pcm16(samples: Float64Array): Buffer {
  const out = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), i * 2);
  return out;
}

const total = () => PACK_SAMPLE_RATE * PACK_SECONDS;
const gaussish = (rnd: () => number) => rnd() + rnd() + rnd() + rnd() - 2; // about -2..2, bell-shaped

function roomNoise(rnd: () => number): Float64Array {
  // Very quiet hiss, softened so it is mostly low frequencies, like an empty room.
  const x = new Float64Array(total());
  let lp = 0;
  for (let i = 0; i < x.length; i++) {
    lp += 0.2 * (gaussish(rnd) * 0.004 - lp);
    x[i] = lp;
  }
  return x;
}

function pinkNoise(rnd: () => number): Float64Array {
  // Paul Kellet's pink noise filter.
  const x = new Float64Array(total());
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < x.length; i++) {
    const white = rnd() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.969 * b2 + white * 0.153852;
    b3 = 0.8665 * b3 + white * 0.3104856;
    b4 = 0.55 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.016898;
    x[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.03;
    b6 = white * 0.115926;
  }
  return x;
}

function fanHum(rnd: () => number): Float64Array {
  const x = new Float64Array(total());
  const base = roomNoise(rnd);
  for (let i = 0; i < x.length; i++) {
    const t = i / PACK_SAMPLE_RATE;
    // A low hum and its harmonics, with a slow wobble in loudness like a fan's blades.
    const wobble = 1 + 0.15 * Math.sin(2 * Math.PI * 0.7 * t);
    x[i] = wobble * (0.03 * Math.sin(2 * Math.PI * 100 * t) + 0.015 * Math.sin(2 * Math.PI * 200 * t) + 0.008 * Math.sin(2 * Math.PI * 300 * t)) + base[i] * 3;
  }
  return x;
}

function keyboardClicks(rnd: () => number): Float64Array {
  const x = roomNoise(rnd);
  let t = 0.3;
  while (t < PACK_SECONDS - 0.2) {
    const start = Math.floor(t * PACK_SAMPLE_RATE);
    const len = Math.floor(PACK_SAMPLE_RATE * (0.006 + rnd() * 0.01));
    const loud = 0.25 + rnd() * 0.3;
    for (let j = 0; j < len && start + j < x.length; j++) {
      // A sharp tick: noise with a fast fade, plus a little ringing.
      x[start + j] += (rnd() * 2 - 1) * loud * Math.exp((-6 * j) / len) + 0.1 * loud * Math.sin(j * 0.9) * Math.exp((-4 * j) / len);
    }
    t += 0.12 + rnd() * 0.55; // typing speed varies
  }
  return x;
}

function coughBurst(rnd: () => number): Float64Array {
  const x = roomNoise(rnd);
  const start = Math.floor(1.6 * PACK_SAMPLE_RATE);
  const len = Math.floor(0.35 * PACK_SAMPLE_RATE);
  let lp = 0;
  for (let j = 0; j < len && start + j < x.length; j++) {
    const p = j / len;
    // Sudden start, quick fall, a smaller second push: the shape of a cough.
    const env = p < 0.05 ? p / 0.05 : Math.exp(-4 * (p - 0.05)) * (1 + 0.5 * Math.exp(-(((p - 0.45) / 0.08) ** 2)));
    lp += 0.45 * ((rnd() * 2 - 1) - lp);
    x[start + j] += lp * env * 0.5;
  }
  return x;
}

/** The six clips, always the same bytes. */
export function silencePack(seed = PACK_SEED): PackClip[] {
  const wav = (samples: Float64Array) => encodeWav(pcm16(samples), PACK_SAMPLE_RATE);
  return [
    { name: 'digital-silence', what: 'digital silence', wav: wav(new Float64Array(total())) },
    { name: 'room-noise', what: 'quiet room hiss', wav: wav(roomNoise(seeded(seed + 1))) },
    { name: 'pink-noise', what: 'pink noise', wav: wav(pinkNoise(seeded(seed + 2))) },
    { name: 'fan-hum', what: 'a low fan hum', wav: wav(fanHum(seeded(seed + 3))) },
    { name: 'keyboard-clicks', what: 'keyboard typing', wav: wav(keyboardClicks(seeded(seed + 4))) },
    { name: 'cough-burst', what: 'a short cough', wav: wav(coughBurst(seeded(seed + 5))) },
  ];
}
