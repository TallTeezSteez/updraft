// Live dictation without a streaming model: overlapping Whisper pieces.
//
// Every step re-transcribes only the audio since the last "committed" point, so the words on screen can still
// correct themselves while you talk. Once that window grows past `windowSeconds`, the part up to the last pause
// that's at least `holdBackSeconds` old is transcribed once more and kept as final; the window then starts there.
// So no request ever covers more than about `maxWindowSeconds` of audio, however long you talk.
// Pauses are found from the audio's loudness, not Whisper's timestamps (voice detection shifts those).

export interface PieceEngine {
  /** Text for a mono 16-bit WAV. */
  transcribe(wav: Buffer): Promise<{ text: string }>;
}

export interface PiecesOptions {
  sampleRate: number;
  /** Start committing once the uncommitted audio is longer than this. */
  windowSeconds?: number;
  /** Never commit audio this recent: its last words may still change. */
  holdBackSeconds?: number;
  /** With no pause by this length, commit anyway at the hold-back point. */
  maxWindowSeconds?: number;
  /** The shortest quiet stretch that counts as a pause. */
  minPauseSeconds?: number;
  encodeWav(pcm: Buffer, sampleRate: number): Buffer;
}

const FRAME_SECONDS = 0.03;

/**
 * Where the last pause of at least `minPause` seconds ends, searching backwards from `beforeSample`; null if none.
 * Quiet means below a threshold just above the background level, as the meeting transcriber decides.
 */
export function lastPause(pcm: Buffer, sampleRate: number, beforeSample: number, minPauseSeconds: number): number | null {
  const frame = Math.round(sampleRate * FRAME_SECONDS);
  const frames = Math.floor(Math.min(pcm.length / 2, beforeSample) / frame);
  if (frames < 2) return null;
  const rms: number[] = [];
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = 0; i < frame; i++) {
      const s = pcm.readInt16LE((f * frame + i) * 2) / 0x8000;
      sum += s * s;
    }
    rms.push(Math.sqrt(sum / frame));
  }
  const floor = [...rms].sort((a, b) => a - b)[Math.floor(rms.length * 0.1)] ?? 0;
  const threshold = Math.min(0.015, Math.max(0.004, floor * 4));
  const need = Math.max(1, Math.round(minPauseSeconds / FRAME_SECONDS));
  let run = 0;
  for (let f = frames - 1; f >= 0; f--) {
    if (rms[f] <= threshold) {
      run++;
      // Cut in the middle of the pause, so neither side loses the edge of a word.
      if (run >= need) {
        let start = f;
        while (start > 0 && rms[start - 1] <= threshold) start--;
        const end = f + run;
        return Math.round(((start + end) / 2) * frame);
      }
    } else run = 0;
  }
  return null;
}

function join(a: string, b: string): string {
  return [a.trim(), b.trim()].filter(Boolean).join(' ');
}

export class WhisperPieces {
  private pcm: Buffer[] = [];
  private bytes = 0;
  /** Byte offset where the uncommitted window starts. */
  private committedAt = 0;
  private committed = '';
  private tentative = '';
  private readonly o: Required<Omit<PiecesOptions, 'encodeWav'>> & Pick<PiecesOptions, 'encodeWav'>;

  constructor(
    private readonly engine: PieceEngine,
    options: PiecesOptions,
  ) {
    this.o = { windowSeconds: 12, holdBackSeconds: 2.5, maxWindowSeconds: 20, minPauseSeconds: 0.3, ...options };
  }

  /** Audio captured so far, in seconds. */
  get seconds(): number {
    return this.bytes / 2 / this.o.sampleRate;
  }

  /** Everything heard so far: the committed part, then the part that can still change. */
  get text(): string {
    return join(this.committed, this.tentative);
  }

  push(pcm: Buffer): void {
    this.pcm.push(pcm);
    this.bytes += pcm.length;
  }

  /** One update. Returns the new text if it changed, or null. Call again when it resolves (never two at once). */
  async step(): Promise<string | null> {
    const before = this.text;
    const all = Buffer.concat(this.pcm, this.bytes);
    this.pcm = [all];
    const rate = this.o.sampleRate;
    let window = all.subarray(this.committedAt);
    if (window.length / 2 / rate > this.o.windowSeconds) {
      const holdBack = window.length / 2 - Math.round(this.o.holdBackSeconds * rate);
      let cut = lastPause(window, rate, holdBack, this.o.minPauseSeconds);
      if (cut === null && window.length / 2 / rate > this.o.maxWindowSeconds) cut = holdBack;
      if (cut !== null && cut > rate / 2) {
        const { text } = await this.engine.transcribe(this.o.encodeWav(window.subarray(0, cut * 2), rate));
        this.committed = join(this.committed, text);
        this.committedAt += cut * 2;
        window = all.subarray(this.committedAt);
      }
    }
    if (window.length / 2 / rate >= 0.5) {
      const { text } = await this.engine.transcribe(this.o.encodeWav(window, rate));
      this.tentative = text;
    } else this.tentative = '';
    return this.text === before ? null : this.text;
  }
}
