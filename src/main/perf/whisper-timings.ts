// Stage timing (measuring only): the speech engine's own timings for each dictation, read from whisper-server's log.
//
// What the pinned build prints per request (checked by running it on the gaming PC, Nov 7 2026):
//   operator (): processing 'audio.wav' (98880 samples, 6.2 sec), 4 threads, ...   <- one per request
//   whisper_vad_detect_speech_no_reset: vad time = 13.64 ms processing 98880 samples
// It does NOT print whisper_print_timings (mel/encode/decode/... time) per request, so those cells stay empty with it;
// they fill in by themselves with a build that does.
//
// Matching a block to its request (never guessing):
//   1. Dictation calls request(id, samples) just before it sends the audio. Anything logged before that is ignored.
//   2. The block starts at the first "processing '...' (N samples" line after it, and only if N equals the number of
//      samples sent. Timing lines before that line belong to an earlier request and are ignored.
//   3. It ends at the next "processing" line after the engine answered, the next request(), or when the row is written.
//   4. A second "processing" line before the answer (the one-time resend after an engine crash), a sample count
//      that doesn't match, or the same timing printed twice: the block is thrown away.
// Failure mode: empty cells, never numbers from another request.

/** CSV columns, in order. */
export const WHISPER_COLUMNS = ['w_vad_ms', 'w_mel_ms', 'w_sample_ms', 'w_encode_ms', 'w_decode_ms', 'w_batchd_ms', 'w_prompt_ms', 'w_total_ms'] as const;
export type WhisperColumn = (typeof WHISPER_COLUMNS)[number];

const PROCESSING = /processing '[^']*' \((\d+) samples/;
const VAD = /\bvad time = ([\d.]+) ms/;
const PRINT_TIMINGS = /:\s+(mel|sample|encode|decode|batchd|prompt|total) time =\s*([\d.]+) ms/;

export interface EngineBlock {
  samples: number;
  started: boolean;
  /** The engine's answer has arrived; a later "processing" line is the next request. */
  answered: boolean;
  bad: boolean;
  values: Partial<Record<WhisperColumn, number>>;
}

export class WhisperTimings {
  private open: EngineBlock | null = null;
  private partial = '';

  /** A request is about to be sent with this many samples. Returns its block (filled in as the log arrives). */
  request(samples: number): EngineBlock {
    const block: EngineBlock = { samples, started: false, answered: false, bad: false, values: {} };
    this.open = block;
    return block;
  }

  /** The engine answered this request (its log may still be on the way). */
  answered(block: EngineBlock): void {
    block.answered = true;
  }

  /** The block's row is being written: stop adding to it. */
  close(block: EngineBlock): void {
    if (this.open === block) this.open = null;
  }

  /** Raw output from the engine's stderr; lines may be split across chunks. */
  output(chunk: Buffer | string): void {
    const text = this.partial + chunk.toString();
    const lines = text.split(/\r?\n/);
    this.partial = lines.pop() ?? '';
    if (this.partial.length > 4096) this.partial = '';
    for (const line of lines) this.line(line);
  }

  line(line: string): void {
    const block = this.open;
    if (!block) return;
    const processing = PROCESSING.exec(line);
    if (processing) {
      if (block.started) {
        // Before the answer: the engine was asked twice (the resend after a crash), so the numbers can't be trusted.
        // After it: the next request's block, so ours is complete.
        if (!block.answered) block.bad = true;
        this.open = null;
      } else {
        block.started = true;
        if (Number(processing[1]) !== block.samples) {
          block.bad = true;
          this.open = null;
        }
      }
      return;
    }
    if (!block.started) return;
    const vad = VAD.exec(line);
    if (vad) return this.set(block, 'w_vad_ms', Number(vad[1]));
    const timing = PRINT_TIMINGS.exec(line);
    if (timing && /print_timings/.test(line)) this.set(block, `w_${timing[1]}_ms` as WhisperColumn, Number(timing[2]));
  }

  private set(block: EngineBlock, column: WhisperColumn, value: number): void {
    if (!Number.isFinite(value) || column in block.values) {
      block.bad = true;
      this.open = null;
      return;
    }
    block.values[column] = value;
  }
}

/** The cells for a block: all empty unless it was matched cleanly. */
export function whisperCells(block: EngineBlock | null | undefined, fmt: (n: number | undefined) => string): string[] {
  const ok = block && block.started && !block.bad;
  return WHISPER_COLUMNS.map((c) => (ok ? fmt(block.values[c]) : ''));
}
