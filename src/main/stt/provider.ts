export interface Transcript {
  text: string;
  /** Wall-clock time spent transcribing, in ms. */
  elapsedMs: number;
}

/** A speech-to-text engine. Batch for now: one complete recording in, text out. */
export interface SttProvider {
  readonly name: string;
  /** Start the engine and load the model; resolves when it can accept requests. */
  start(): Promise<void>;
  transcribe(wav: Buffer): Promise<Transcript>;
  stop(): Promise<void>;
}

/** Whisper emits these for silence, music, etc.; never paste them. */
const NON_SPEECH = /\[(?:BLANK_AUDIO|MUSIC|NOISE|SILENCE|INAUDIBLE)[^\]]*\]|\((?:music|noise|silence|inaudible|blank audio)[^)]*\)/gi;

export function cleanTranscript(raw: string): string {
  const text = raw.replace(NON_SPEECH, ' ').replace(/\s+/g, ' ').trim();
  // Punctuation alone ("." or "...") is what Whisper emits for noise; it's not speech.
  return /[\p{L}\p{N}]/u.test(text) ? text : '';
}
