// Voice Capture: the math that decides "is this you?". No Electron, no I/O, so it runs in the capture window,
// in Node for the tests, and gives the same voice print as the training scripts (sherpa-onnx + WeSpeaker CAM++).
//
//   fbank(): Kaldi-style 80-band log-mel features, the same settings sherpa-onnx uses for WeSpeaker models
//            (25 ms frames every 10 ms, Povey window, pre-emphasis 0.97, 20 Hz–8 kHz, samples scaled to 16-bit range),
//            then the per-clip mean is taken off each band.
//   cosine(), mergeEnrollment(): compare a clip's print with the enrolled one; add new enrollment takes.
//   Segmenter: cuts a stream of 100 ms frames into speech clips at pauses (energy with a moving noise floor).

export const VOICEPRINT_RATE = 16_000;
export const MEL_BINS = 80;
const FRAME = 400; // 25 ms
const SHIFT = 160; // 10 ms
const FFT = 512;
const PREEMPH = 0.97;
const LOW_HZ = 20;
const HIGH_HZ = VOICEPRINT_RATE / 2;
const EPS = 1.1920928955078125e-7;

const mel = (hz: number) => 1127 * Math.log(1 + hz / 700);

let melBanks: { start: number; weights: Float32Array }[] | null = null;
function banks() {
  if (melBanks) return melBanks;
  const lo = mel(LOW_HZ);
  const hi = mel(HIGH_HZ);
  const delta = (hi - lo) / (MEL_BINS + 1);
  const width = VOICEPRINT_RATE / FFT;
  melBanks = [];
  for (let b = 0; b < MEL_BINS; b++) {
    const left = lo + b * delta;
    const center = left + delta;
    const right = center + delta;
    let first = -1;
    const w: number[] = [];
    for (let i = 0; i < FFT / 2; i++) {
      const m = mel(i * width);
      if (m > left && m < right) {
        if (first < 0) first = i;
        w.push(m <= center ? (m - left) / (center - left) : (right - m) / (right - center));
      } else if (first >= 0) break;
    }
    melBanks.push({ start: Math.max(first, 0), weights: Float32Array.from(w) });
  }
  return melBanks;
}

let povey: Float32Array | null = null;
function window(): Float32Array {
  if (!povey) {
    povey = new Float32Array(FRAME);
    for (let i = 0; i < FRAME; i++) povey[i] = Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1)), 0.85);
  }
  return povey;
}

/** In-place radix-2 FFT on (re, im) of length FFT. */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b]! * cr - im[b]! * ci;
        const ti = re[b]! * ci + im[b]! * cr;
        re[b] = re[a]! - tr;
        im[b] = im[a]! - ti;
        re[a] = re[a]! + tr;
        im[a] = im[a]! + ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

/** Number of feature frames for a clip of `samples` (Kaldi "snip edges"). */
export function frameCount(samples: number): number {
  return samples < FRAME ? 0 : 1 + Math.floor((samples - FRAME) / SHIFT);
}

/**
 * 80-band log-mel features for a 16 kHz mono clip given as -1..1 floats.
 * Returns frames × 80, row-major, with each band's mean over the clip subtracted.
 */
export function fbank(pcm: Float32Array): { data: Float32Array; frames: number } {
  const frames = frameCount(pcm.length);
  const out = new Float32Array(frames * MEL_BINS);
  const win = window();
  const mb = banks();
  const re = new Float64Array(FFT);
  const im = new Float64Array(FFT);
  for (let f = 0; f < frames; f++) {
    const off = f * SHIFT;
    let mean = 0;
    for (let i = 0; i < FRAME; i++) mean += pcm[off + i]! * 32768;
    mean /= FRAME;
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < FRAME; i++) re[i] = pcm[off + i]! * 32768 - mean;
    for (let i = FRAME - 1; i > 0; i--) re[i] = re[i]! - PREEMPH * re[i - 1]!;
    re[0] = re[0]! - PREEMPH * re[0]!;
    for (let i = 0; i < FRAME; i++) re[i] = re[i]! * win[i]!;
    fft(re, im);
    for (let b = 0; b < MEL_BINS; b++) {
      const { start, weights } = mb[b]!;
      let e = 0;
      for (let k = 0; k < weights.length; k++) {
        const i = start + k;
        e += weights[k]! * (re[i]! * re[i]! + im[i]! * im[i]!);
      }
      out[f * MEL_BINS + b] = Math.log(Math.max(e, EPS));
    }
  }
  if (frames > 0) {
    for (let b = 0; b < MEL_BINS; b++) {
      let m = 0;
      for (let f = 0; f < frames; f++) m += out[f * MEL_BINS + b]!;
      m /= frames;
      for (let f = 0; f < frames; f++) out[f * MEL_BINS + b] = out[f * MEL_BINS + b]! - m;
    }
  }
  return { data: out, frames };
}

function normalize(v: ArrayLike<number>): Float32Array {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i]! * v[i]!;
  const n = Math.sqrt(s) + 1e-8;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i]! / n;
  return out;
}

/** Cosine similarity of two voice prints (1 = same direction, 0 = unrelated). */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return dot / (Math.sqrt(na * nb) + 1e-8);
}

/** The enrollment file (~/.updraft/capture/enrollment.json), shared with training/capture/ (Python). */
export interface Enrollment {
  embedding: number[];
  takes: number[][];
  clips: number;
  notes: string[];
}

/** Adds new takes to an enrollment (nothing is replaced, so a second mic broadens the print). */
export function mergeEnrollment(old: Partial<Enrollment> | null, takes: ArrayLike<number>[], note: string): Enrollment {
  const all = [...(old?.takes ?? []), ...takes.map((t) => Array.from(normalize(t)))];
  if (all.length === 0) throw new Error('no takes');
  const dim = all[0]!.length;
  const mean = new Float32Array(dim);
  for (const t of all) for (let i = 0; i < dim; i++) mean[i] = mean[i]! + t[i]!;
  return { embedding: Array.from(normalize(mean)), takes: all, clips: all.length, notes: [...(old?.notes ?? []), note] };
}

export interface SegmenterOptions {
  /** Shortest clip kept, seconds of speech. */
  minSeconds: number;
  /** Clips are cut here even mid-sentence (training allows 20.5 s including pre-roll). */
  maxSeconds: number;
  /** A pause this long ends a clip. */
  endSilenceSeconds: number;
  /** Audio kept from just before speech starts. */
  preRollSeconds: number;
}

const DEFAULT_SEGMENTER: SegmenterOptions = { minSeconds: 1.2, maxSeconds: 19.5, endSilenceSeconds: 0.7, preRollSeconds: 0.3 };

/** RMS of 16-bit PCM in dBFS (silence is about -90). */
function levelDb(frame: Int16Array): number {
  let s = 0;
  for (let i = 0; i < frame.length; i++) s += frame[i]! * frame[i]!;
  const rms = Math.sqrt(s / Math.max(frame.length, 1)) / 32768;
  return 20 * Math.log10(rms + 1e-9);
}

/**
 * Cuts a stream of short PCM frames (16-bit, 16 kHz, ~100 ms each) into speech clips. Speech = a frame at least
 * 12 dB over the moving noise floor and above -50 dBFS. Not a speech detector: it only finds "something loud with
 * pauses around it". The voice check decides whether it's the owner.
 */
export class Segmenter {
  private floor = -60;
  private pre: Int16Array[] = [];
  private buf: Int16Array[] = [];
  private inSpeech = false;
  private silence = 0;
  private speech = 0;

  constructor(private readonly opts: SegmenterOptions = DEFAULT_SEGMENTER) {}

  /** Feeds one frame. Returns a finished clip, or null. */
  push(frame: Int16Array): Int16Array | null {
    const sec = frame.length / VOICEPRINT_RATE;
    const db = levelDb(frame);
    const loud = db > -50 && db > this.floor + 12;
    // The floor follows quiet frames quickly and loud frames very slowly, so speech doesn't raise it.
    this.floor = loud ? this.floor + 0.01 * (db - this.floor) : this.floor + 0.1 * (db - this.floor);
    if (!this.inSpeech) {
      this.pre.push(frame);
      let preSec = 0;
      for (const p of this.pre) preSec += p.length / VOICEPRINT_RATE;
      while (this.pre.length > 1 && preSec - this.pre[0]!.length / VOICEPRINT_RATE >= this.opts.preRollSeconds) {
        preSec -= this.pre.shift()!.length / VOICEPRINT_RATE;
      }
      if (loud) {
        this.inSpeech = true;
        this.buf = [...this.pre];
        this.pre = [];
        this.silence = 0;
        this.speech = sec;
      }
      return null;
    }
    this.buf.push(frame);
    this.speech += sec;
    this.silence = loud ? 0 : this.silence + sec;
    if (this.silence < this.opts.endSilenceSeconds && this.speech < this.opts.maxSeconds) return null;
    const clip = concat(this.buf);
    const talked = this.speech - this.silence;
    this.inSpeech = false;
    this.buf = [];
    this.silence = 0;
    this.speech = 0;
    return talked >= this.opts.minSeconds ? clip : null;
  }

  /** Drops anything half-collected (e.g. when capture pauses for a dictation). */
  reset(): void {
    this.pre = [];
    this.buf = [];
    this.inSpeech = false;
    this.silence = 0;
    this.speech = 0;
  }
}

export function concat(parts: Int16Array[]): Int16Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Int16Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function toFloat(pcm: Int16Array): Float32Array {
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i]! / 32768;
  return out;
}
