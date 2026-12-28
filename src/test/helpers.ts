import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PasteResultMessage, PasteTarget } from '../shared/helper-protocol';
import type { MeetingRecorderOptions, MeetingRecorderStarted, TrackId } from '../shared/meetings';
import type { OverlayState } from '../shared/overlay-protocol';
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings';
import type { CleanupContext, CleanupResult, Cleaner } from '../main/cleanup';
import type { DictationController, DictationDeps } from '../main/dictation';
import type { Cipher } from '../main/history/cipher';
import { parseHotkey } from '../main/keys';
import type { Recorder, Recording } from '../main/recorder';
import type { Transcript } from '../main/stt/provider';
import type { ImportConverter, MeetingAudioSource, MeetingEngine } from '../main/meetings/controller';
import { TrackWriter } from '../main/meetings/track-writer';
import type { MeetingNotes, NotesGenerator } from '../main/meetings/notes';
import type { TimedSegment } from '../main/stt/whisper-server';

export const RATE = 16_000;

export function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'updraft-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/** `seconds` of a 440 Hz tone (or silence) as 16-bit PCM. */
export function tone(seconds: number, amplitude = 0.3): Buffer {
  const n = Math.round(seconds * RATE);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / RATE) * amplitude * 0x7fff), i * 2);
  return buf;
}

export function settings(patch: Partial<Settings> = {}): Settings {
  return { ...DEFAULT_SETTINGS, ...patch };
}

/** Plays back pre-made audio as 100 ms chunks, like the recorder window does. */
export class FakeAudio implements MeetingAudioSource {
  private onChunk: ((track: TrackId, pcm: Buffer, peak: number) => void) | null = null;
  constructor(private readonly systemAudio = true) {}
  async start(_o: MeetingRecorderOptions, onChunk: (track: TrackId, pcm: Buffer, peak: number) => void): Promise<MeetingRecorderStarted> {
    this.onChunk = onChunk;
    return { sampleRate: RATE, micLabel: 'Test mic', systemAudio: this.systemAudio, warning: this.systemAudio ? null : 'no loopback' };
  }
  /** Feed audio: each track gets its own buffer, sent in 100 ms chunks. */
  play(tracks: Partial<Record<TrackId, Buffer>>): void {
    const chunk = RATE / 10 * 2;
    const longest = Math.max(...Object.values(tracks).map((b) => b!.length));
    for (let off = 0; off < longest; off += chunk) {
      for (const [track, buf] of Object.entries(tracks) as [TrackId, Buffer][]) {
        const part = buf.subarray(off, off + chunk);
        this.onChunk?.(track, part.length ? part : Buffer.alloc(chunk), 0.3);
      }
    }
  }
  async stop(): Promise<void> {
    this.onChunk = null;
  }
}

/** Returns one segment per non-silent window, saying which window it was. */
export class FakeEngine implements MeetingEngine {
  calls = 0;
  failOn: Set<number> = new Set();
  stopped = false;
  async transcribeSegments(wav: Buffer): Promise<{ segments: TimedSegment[]; elapsedMs: number }> {
    const n = this.calls++;
    if (this.failOn.has(n)) throw new Error(`engine failure on call ${n}`);
    const seconds = (wav.length - 44) / 2 / RATE;
    return { segments: [{ start: 1, end: Math.min(seconds, 5), text: `words from call ${n}` }], elapsedMs: 1 };
  }
  async stop(): Promise<void> {
    this.stopped = true;
  }
}

export class FakeNotes implements NotesGenerator {
  readonly model = 'test-model';
  error: Error | null = null;
  inputs: string[] = [];
  async generate(transcript: string): Promise<MeetingNotes> {
    this.inputs.push(transcript);
    if (this.error) throw this.error;
    return {
      title: 'Install schedule review',
      summary: 'We went over the install schedule.',
      decisions: ['Move the Daikin R-32 install to Friday'],
      actionItems: [
        { task: 'Call the supplier', owner: 'You', due: 'Thursday' },
        { task: 'Update the board', owner: null, due: null },
      ],
    };
  }
}

// ---- Dictation and history fakes ----

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Reversible stand-in for Windows DPAPI: the bytes on disk don't contain the text. */
export class FakeCipher implements Cipher {
  ok = true;
  available(): boolean {
    return this.ok;
  }
  encrypt(text: string): Buffer {
    return Buffer.from(Buffer.from(text, 'utf8').map((b) => b ^ 0x5a));
  }
  decrypt(data: Buffer): string {
    return Buffer.from(data.map((b) => b ^ 0x5a)).toString('utf8');
  }
}

/** Plays a 1-second tone (peak ≥ 0.001, so it isn't treated as silence) unless told otherwise. */
export class FakeRecorder {
  peak = 0.3;
  startError: Error | null = null;
  onLevel: ((peak: number) => void) | null = null;
  configure(): void {}
  async start(): Promise<{ id: string; sampleRate: number; deviceLabel: string }> {
    if (this.startError) throw this.startError;
    return { id: '1', sampleRate: RATE, deviceLabel: 'Test mic' };
  }
  async stop(): Promise<Recording | null> {
    return { id: '1', pcm: tone(1, this.peak), sampleRate: RATE, deviceLabel: 'Test mic', durationMs: 1000, peak: this.peak };
  }
}

/** Speech engine: returns queued results in order (an Error throws), then `fallback`. */
export class FakeStt {
  readonly name = 'fake-stt';
  results: (string | Error)[] = [];
  fallback = 'hello world';
  calls: string[] = [];
  /** When set, transcribe waits for this before answering. */
  gate: Promise<void> | null = null;
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async transcribe(_wav: Buffer): Promise<Transcript> {
    const next = this.results.length ? this.results.shift()! : this.fallback;
    this.calls.push(next instanceof Error ? `error:${next.message}` : next);
    if (this.gate) await this.gate;
    if (next instanceof Error) throw next;
    return { text: next, elapsedMs: 1 };
  }
}

export class FakeInserter {
  target: PasteTarget | null = { exe: 'notepad.exe', pid: 4242, elevated: false };
  result: Partial<PasteResultMessage> = { ok: true };
  pastes: string[] = [];
  async paste(text: string): Promise<PasteResultMessage> {
    this.pastes.push(text);
    return { type: 'pasteResult', id: 'p', ok: false, target: this.target, ...this.result } as PasteResultMessage;
  }
  async foreground(): Promise<PasteTarget | null> {
    return this.target;
  }
  maskWinKey(): void {}
}

export class FakeUi {
  shown: OverlayState[] = [];
  show(state: OverlayState): void {
    this.shown.push(state);
  }
  hide(): void {}
}

export class FakeCleaner {
  calls: { text: string; context: CleanupContext }[] = [];
  error: Error | null = null;
  async clean(text: string, context: CleanupContext): Promise<CleanupResult> {
    this.calls.push({ text, context });
    if (this.error) throw this.error;
    return { text: `Cleaned: ${text}`, elapsedMs: 1 };
  }
}

/** A minimal SettingsStore: get() plus 'change' events. */
export class FakeSettingsStore extends EventEmitter {
  constructor(public current: Settings = settings()) {
    super();
  }
  get(): Settings {
    return this.current;
  }
  set(patch: Partial<Settings>): void {
    const previous = this.current;
    this.current = { ...previous, ...patch };
    this.emit('change', this.current, previous);
  }
}

export interface DictationRig {
  recorder: FakeRecorder;
  stt: FakeStt;
  inserter: FakeInserter;
  ui: FakeUi;
  cleaner: FakeCleaner;
  deps: DictationDeps;
}

/** Fakes for DictationController. Recorder and Cleaner are classes with private members, hence the casts. */
export function dictationRig(s: Partial<Settings> = {}, extra: Partial<DictationDeps> = {}): DictationRig {
  const recorder = new FakeRecorder();
  const stt = new FakeStt();
  const inserter = new FakeInserter();
  const ui = new FakeUi();
  const cleaner = new FakeCleaner();
  const current = settings({ doubleTapHandsFree: false, ...s });
  const deps: DictationDeps = {
    recorder: recorder as unknown as Recorder,
    stt,
    inserter,
    ui,
    cleaner: cleaner as unknown as Cleaner,
    settings: () => current,
    ...extra,
  };
  return { recorder, stt, inserter, ui, cleaner, deps };
}

/** Presses group[0] of each hotkey group, holds for `ms` (≥ 350 so it isn't a tap), then releases. */
export async function holdHotkey(controller: DictationController, s: Settings, ms = 350): Promise<void> {
  const keys = parseHotkey(s.hotkey).groups.map((group) => group[0]);
  const held = new Set<number>();
  for (const vk of keys) {
    held.add(vk);
    controller.onKeysChanged(new Set(held));
  }
  await sleep(ms);
  controller.onKeysChanged(new Set());
}

/** Waits until the controller has finished processing everything queued. */
export async function drain(controller: DictationController): Promise<void> {
  // finish() awaits recorder.stop() before queueing, so let that settle first.
  await new Promise((resolve) => setImmediate(resolve));
  const c = controller as unknown as { pending: number; queue: Promise<void> };
  for (let i = 0; i < 400 && c.pending > 0; i++) await sleep(5);
  await c.queue;
}

/** Captures everything written through console.* while `fn` runs. */
export async function captureConsole(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const levels = ['log', 'info', 'warn', 'error'] as const;
  const originals = levels.map((l) => console[l]);
  for (const l of levels) console[l] = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  try {
    await fn();
  } finally {
    levels.forEach((l, i) => (console[l] = originals[i]));
  }
  return lines;
}

/**
 * Stands in for ffmpeg. The "recording" files tests import are small text files:
 * "tone 90" becomes 90 s of tone on the room track; "bad" fails like an unreadable file.
 */
export const fakeConvert: ImportConverter = async (input, audioDir, opts) => {
  const spec = readFileSync(input, 'utf8').trim();
  if (spec === 'bad') throw new Error("Couldn't read this audio file (ffmpeg exit 1): Invalid data found");
  const seconds = Number(/^tone (\d+)/.exec(spec)?.[1] ?? 0);
  const w = new TrackWriter(audioDir, 'room', opts.sampleRate);
  w.write(tone(seconds));
  w.close();
  opts.onProgress?.(1);
  const at = /at (\S+)/.exec(spec)?.[1];
  return { seconds, recordedAt: at ? new Date(at) : null };
};
