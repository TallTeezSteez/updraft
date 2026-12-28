// Fluid Speech Pro (a Parakeet TDT model, by FluidVoice) for the text that's pasted, through `live-engine --final`.
// Only used when Settings › Speaking › Speech engine is "Fluid Speech Pro"; off by default. It never decides on its
// own what happens when it can't help: engine-switch.ts sends that dictation to Whisper instead.
//
// Protocol (newline JSON on stdio, one request at a time, answered in order):
//   in:  {"type":"transcribe","id":"..","pcm":"<base64 16 kHz mono 16-bit LE>","hotwords":["..."]}
//   out: {"type":"ready",...}  {"type":"result","id":"..","text":"..","ms":N}  {"type":"error","id":..,"stage":..,"message":..}
// Nothing is written to disk and no audio or text is logged, here or in the engine.
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { liveDir } from '../live/engines';
import { decodeWav } from '../wav';
import { cleanTranscript, type SttProvider, type Transcript } from './provider';

/** The model's folder under the `live` root (Speech Models page, or `npm run setup:live -- --fluid`). */
export const FLUID_DIR_NAME = 'fluid-speech-pro-onnx';
/** What parakeet-rs needs to load it (the int8 export; each .data file sits next to its graph under the same name). */
export const FLUID_FILES = [
  'encoder-model.int8.onnx',
  'encoder-model.int8.onnx.data',
  'decoder_joint-model.int8.onnx',
  'decoder_joint-model.int8.onnx.data',
  'vocab.txt',
];
const SAMPLE_RATE = 16_000;
/**
 * The model card says Fluid Speech Pro was tested on clips up to 30 s. Longer dictations go to Whisper (the simple,
 * safe choice: no splitting, so no words lost or doubled at a cut).
 */
export const PARAKEET_MAX_SECONDS = 30;
/** More than this many Dictionary words weakens the boost for all of them; the first ones are kept. */
export const MAX_HOTWORDS = 1000;

const START_TIMEOUT_MS = 60_000;
/** Generous for 30 s of audio on a CPU; a stuck engine is stopped and the dictation goes to Whisper. */
const REQUEST_TIMEOUT_MS = 15_000;

export function fluidModelDir(dir = liveDir()): string | null {
  const d = path.join(dir, FLUID_DIR_NAME);
  return FLUID_FILES.every((f) => existsSync(path.join(d, f))) ? d : null;
}

/** The Dictionary words to boost: trimmed, no blanks, no repeats (casing doesn't matter to the boost), at most MAX_HOTWORDS. */
export function hotwordsFor(vocabulary: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of vocabulary) {
    const word = String(raw).replace(/\s+/g, ' ').trim();
    const key = word.toLowerCase();
    if (!word || seen.has(key)) continue;
    seen.add(key);
    out.push(word);
    if (out.length >= MAX_HOTWORDS) break;
  }
  return out;
}

interface FinalReady {
  type: 'ready';
  provider: 'cuda' | 'cpu';
  loadMs: number;
  warmMs: number;
}
export interface FinalResult {
  type: 'result';
  id: string;
  text: string;
  ms: number;
}
interface FinalError {
  type: 'error';
  id: string | null;
  stage: string;
  message: string;
}
export type FinalMessage = FinalReady | FinalResult | FinalError;

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** One line from the engine, checked; null for anything that isn't a message we know. */
export function parseFinalLine(line: string): FinalMessage | null {
  let msg: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object') return null;
    msg = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (msg.type === 'ready') {
    return { type: 'ready', provider: msg.provider === 'cuda' ? 'cuda' : 'cpu', loadMs: num(msg.loadMs), warmMs: num(msg.warmMs) };
  }
  if (msg.type === 'result' && typeof msg.id === 'string' && typeof msg.text === 'string') {
    return { type: 'result', id: msg.id, text: msg.text, ms: num(msg.ms) };
  }
  if (msg.type === 'error') {
    return {
      type: 'error',
      id: typeof msg.id === 'string' ? msg.id : null,
      stage: typeof msg.stage === 'string' ? msg.stage : 'unknown',
      // The engine's own message (a file or library problem); it never contains what you said.
      message: String(msg.message ?? 'error').slice(0, 300),
    };
  }
  return null;
}

/** The request line for one recording (16-bit mono PCM at 16 kHz). */
export function transcribeRequest(id: string, pcm: Buffer, hotwords: readonly string[]): string {
  return `${JSON.stringify({ type: 'transcribe', id, pcm: pcm.toString('base64'), hotwords })}\n`;
}

/** Can this WAV go to Fluid Speech Pro? A reason when it can't (said in the log, never with any words). */
export function unfitAudio(wav: Buffer): string | null {
  let decoded: { pcm: Buffer; sampleRate: number };
  try {
    decoded = decodeWav(wav);
  } catch (err) {
    return `the audio isn't a WAV it can read (${err instanceof Error ? err.message : String(err)})`;
  }
  if (decoded.sampleRate !== SAMPLE_RATE) return `the audio is ${decoded.sampleRate} Hz, not 16 kHz`;
  const seconds = decoded.pcm.length / 2 / SAMPLE_RATE;
  if (seconds > PARAKEET_MAX_SECONDS) return `the dictation is longer than ${PARAKEET_MAX_SECONDS} s (${Math.round(seconds)} s)`;
  return null;
}

/** The engine stopped while a request was waiting: the one case where a restart and one resend can help. */
class EngineCrashed extends Error {}

export type ParakeetState = 'off' | 'starting' | 'ready' | 'failed';

export interface ParakeetOptions {
  /** The live-engine program, or null if it isn't built or installed. */
  exe(): string | null;
  /** The model folder, or null if it isn't installed. */
  modelDir(): string | null;
  /** CUDA (with NVIDIA's runtime folder) or the CPU, and how many threads; asked at each start. */
  device(): { provider: 'cuda' | 'cpu'; cudaDir: string | null; threads: number };
  /** The Dictionary words to boost (the engine rebuilds its boost only when the list changes). */
  hotwords(): string[];
  /**
   * After a crash mid-request, restart the engine and send the same audio once more. Default off: in the app the
   * switch sends that dictation to the already-warm Whisper instead of waiting for a reload. The bench turns it on.
   */
  retryOnCrash?: boolean;
  requestTimeoutMs?: number;
  startTimeoutMs?: number;
  label?: string;
}

interface Pending {
  resolve(r: FinalResult): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

/** Runs live-engine --final and keeps the model loaded between dictations. */
export class ParakeetProvider implements SttProvider {
  name = 'Fluid Speech Pro (not started)';
  private proc: ChildProcess | null = null;
  private ready: Promise<void> | null = null;
  private buffer = '';
  private pending = new Map<string, Pending>();
  private nextId = 1;
  private lastError = '';
  private stopping = false;
  private _state: ParakeetState = 'off';
  /** When the last start failed (Date.now()), so the switch can wait a while before trying again. */
  failedAt = 0;

  constructor(private readonly opts: ParakeetOptions) {}

  get state(): ParakeetState {
    return this._state;
  }

  private get label(): string {
    return this.opts.label ?? 'fluid';
  }

  start(): Promise<void> {
    this.stopping = false;
    if (!this.ready) {
      this._state = 'starting';
      this.ready = this.launch().then(
        () => {
          this._state = 'ready';
        },
        (err: Error) => {
          this.ready = null;
          this._state = 'failed';
          this.failedAt = Date.now();
          throw err;
        },
      );
    }
    return this.ready;
  }

  private launch(): Promise<void> {
    const exe = this.opts.exe();
    const model = this.opts.modelDir();
    if (!exe) return Promise.reject(new Error('the live engine program is not installed'));
    if (!model) return Promise.reject(new Error('Fluid Speech Pro is not installed (download it on the Speech Models page)'));
    const { provider, cudaDir, threads } = this.opts.device();
    const env = { ...process.env };
    // The CUDA build finds NVIDIA's DLLs through PATH; nothing outside live\cuda is added.
    if (cudaDir) env.PATH = `${cudaDir}${path.delimiter}${env.PATH ?? ''}`;
    const args = ['--final', '--model', model, '--provider', provider, '--threads', String(threads)];
    this.proc?.kill();
    this.buffer = '';
    this.lastError = '';
    const proc = spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env, cwd: path.dirname(exe) });
    this.proc = proc;
    proc.stdout!.setEncoding('utf8');
    proc.stderr!.on('data', () => {}); // never logged: it could only hold library noise
    proc.stdin!.on('error', () => {});
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        proc.kill();
        reject(new Error('Fluid Speech Pro did not start in time'));
      }, this.opts.startTimeoutMs ?? START_TIMEOUT_MS);
      let started = false;
      proc.stdout!.on('data', (chunk: string) => {
        if (this.proc !== proc) return;
        for (const msg of this.lines(chunk)) {
          if (msg.type === 'ready' && !started) {
            started = true;
            clearTimeout(timer);
            this.name = `Fluid Speech Pro (${msg.provider === 'cuda' ? 'CUDA' : 'CPU'}, live-engine --final)`;
            console.log(`[${this.label}] ready on ${msg.provider} (load ${msg.loadMs} ms, warm-up ${msg.warmMs} ms)`);
            resolve();
          } else if (msg.type === 'result') this.settle(msg.id, msg);
          else if (msg.type === 'error') {
            this.lastError = `${msg.stage}: ${msg.message}`;
            if (msg.id) this.settle(msg.id, new Error(`Fluid Speech Pro ${msg.stage} error: ${msg.message}`));
            else console.warn(`[${this.label}] engine error: ${this.lastError}`);
          }
        }
      });
      proc.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      proc.on('exit', (code) => {
        clearTimeout(timer);
        if (!started) reject(new Error(this.lastError || `Fluid Speech Pro stopped while starting (code ${code})`));
        // An older engine exiting says nothing about the one that replaced it.
        if (this.proc !== proc) return;
        this.proc = null;
        this.ready = null;
        if (started && !this.stopping) {
          this._state = 'off';
          console.warn(`[${this.label}] engine stopped (code ${code})${this.lastError ? `: ${this.lastError}` : ''}`);
        }
        for (const [id, p] of this.pending) {
          clearTimeout(p.timer);
          this.pending.delete(id);
          p.reject(new EngineCrashed(`Fluid Speech Pro stopped mid-request (code ${code})`));
        }
      });
    });
  }

  private *lines(chunk: string): Generator<FinalMessage> {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      const msg = line ? parseFinalLine(line) : null;
      if (msg) yield msg;
    }
  }

  private settle(id: string, outcome: FinalResult | Error): void {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    if (outcome instanceof Error) p.reject(outcome);
    else p.resolve(outcome);
  }

  async transcribe(wav: Buffer): Promise<Transcript> {
    const unfit = unfitAudio(wav);
    if (unfit) throw new Error(`Fluid Speech Pro can't take this: ${unfit}`);
    const { pcm } = decodeWav(wav);
    const hotwords = hotwordsFor(this.opts.hotwords());
    const started = Date.now();
    await this.start();
    let result: FinalResult;
    try {
      result = await this.request(pcm, hotwords);
    } catch (err) {
      if (!(err instanceof EngineCrashed) || this.opts.retryOnCrash !== true) throw err;
      console.warn(`[${this.label}] engine stopped mid-request; restarting it and sending once more`);
      await this.start();
      result = await this.request(pcm, hotwords);
    }
    return { text: cleanTranscript(result.text), elapsedMs: Date.now() - started };
  }

  private request(pcm: Buffer, hotwords: string[]): Promise<FinalResult> {
    const proc = this.proc;
    if (!proc?.stdin?.writable) return Promise.reject(new EngineCrashed('Fluid Speech Pro is not running'));
    const id = String(this.nextId++);
    return new Promise<FinalResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // A stuck engine would hold up every later request: drop it now (state 'off', so a fresh copy can be started
        // straight away), then reject.
        if (this.proc === proc) {
          this.proc = null;
          this.ready = null;
          this._state = 'off';
          proc.kill();
        }
        reject(new Error('Fluid Speech Pro took too long; stopped it'));
      }, this.opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      proc.stdin!.write(transcribeRequest(id, pcm, hotwords));
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.ready = null;
    this._state = 'off';
    const proc = this.proc;
    this.proc = null;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(new Error('Fluid Speech Pro was stopped'));
    }
    if (!proc) return;
    proc.stdin?.end();
    proc.kill();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        proc.kill('SIGKILL');
        resolve();
      }, 2000);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

/** CPU threads for Fluid Speech Pro on the CPU: half the PC's, between 2 and 8. */
export function fluidCpuThreads(): number {
  return Math.max(2, Math.min(8, Math.floor(os.availableParallelism() / 2)));
}
