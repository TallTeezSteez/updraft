// The engines behind live dictation's preview, and which one this PC gets.
//   1. Nemotron Speech Streaming on an NVIDIA GPU (CUDA), when the model and NVIDIA's runtime are installed. For a
//      language other than English: Nemotron 3.5 multilingual instead, only with livePreviewOtherLanguages on.
//   2. Nemotron on the CPU, if a quick self-test shows it keeps up in real time.
//   3. Otherwise overlapping Whisper pieces on a low-priority copy of the installed speech engine.
// The preview never decides what's pasted: on release the usual Whisper -> cleanup -> paste flow does that.
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dotPiece } from '../folder-rule';
import { encodeWav } from '../wav';
import { WhisperPieces } from './whisper-pieces';

/** One dictation's preview. */
export interface LiveSession {
  push(pcm: Buffer): void;
  /** You let go: process what's left (the text may still change once more). */
  stop(): void;
  /** Thrown away: no more text. */
  cancel(): void;
}

export interface LiveEngine {
  /** Shown in Settings, e.g. "Nemotron on your NVIDIA GPU". */
  readonly label: string;
  readonly kind: EngineKind;
  begin(onText: (text: string) => void): LiveSession;
  close(): Promise<void>;
}

export type EngineKind = 'nemotron-cuda' | 'nemotron-cpu' | 'whisper-pieces';

export interface ReadyInfo {
  provider: 'cuda' | 'cpu';
  loadMs: number;
  chunkMs: number;
  /** Self-test: median and slowest time to process one chunk. */
  computeMs: number;
  computeMaxMs: number;
}

/** Where live dictation's files are: %USERPROFILE%\.updraft\live (set up by `npm run setup:live`). */
export function liveDir(): string {
  return process.env.UPDRAFT_LIVE_DIR ?? dotPiece('live');
}
export const NEMOTRON_DIR_NAME = 'nemotron-speech-streaming-en-0.6b';
export const NEMOTRON_FILES = ['encoder.onnx', 'encoder.onnx.data', 'decoder_joint.onnx', 'tokenizer.model'];
/** NVIDIA's CUDA 13 + cuDNN 9 runtime DLLs the GPU build needs. */
export const CUDA_DLLS = ['cudart64_13.dll', 'cublas64_13.dll', 'cublasLt64_13.dll', 'cufft64_12.dll', 'cudnn64_9.dll'];

export function nemotronModelDir(dir = liveDir()): string | null {
  const d = path.join(dir, NEMOTRON_DIR_NAME);
  return NEMOTRON_FILES.every((f) => existsSync(path.join(d, f))) ? d : null;
}

/** Nemotron 3.5 multilingual (same file names as the English model, in its own folder). */
export const NEMOTRON_MULTI_DIR_NAME = 'nemotron-3.5-asr-streaming-0.6b-onnx';

export function nemotronMultiModelDir(dir = liveDir()): string | null {
  const d = path.join(dir, NEMOTRON_MULTI_DIR_NAME);
  return NEMOTRON_FILES.every((f) => existsSync(path.join(d, f))) ? d : null;
}

/**
 * Nemotron 3.5's languages under a plain two-letter code (its prompt dictionary in parakeet-rs 0.5.0). The model
 * card calls 32 of them ready to use; the rest still run, less well.
 */
const NEMOTRON_PLAIN = new Set([
  'ar', 'bg', 'cs', 'da', 'de', 'el', 'en', 'es', 'et', 'fi', 'fr', 'hi', 'hr', 'hu', 'it', 'ko', 'lt', 'lv', 'nb', 'nl', 'nn', 'no', 'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'sv', 'tr', 'uk',
]);
/** The ones it only knows with a region. */
const NEMOTRON_LOCALE: Record<string, string> = {
  ja: 'ja-JP', zh: 'zh-CN', vi: 'vi-VN', he: 'he-IL', th: 'th-TH', id: 'id-ID', ms: 'ms-MY', fa: 'fa-IR', ur: 'ur-PK', mt: 'mt-MT',
};

/** Updraft's Language setting as Nemotron 3.5's language code; null when it doesn't have that language. */
export function nemotronLanguage(language: string): string | null {
  const code = language.trim().toLowerCase();
  if (code === 'auto') return 'auto';
  if (NEMOTRON_PLAIN.has(code)) return code;
  return NEMOTRON_LOCALE[code] ?? null;
}

export function cudaRuntimeDir(dir = liveDir()): string | null {
  const d = path.join(dir, 'cuda');
  return CUDA_DLLS.every((f) => existsSync(path.join(d, f))) ? d : null;
}

/**
 * The CPU keeps up when a chunk takes well under its own length to process: the median under half,
 * and the slowest under 80% (so a busy moment doesn't make it fall behind).
 */
export function keepsUp(info: Pick<ReadyInfo, 'chunkMs' | 'computeMs' | 'computeMaxMs'>): boolean {
  return info.computeMs < info.chunkMs * 0.5 && info.computeMaxMs < info.chunkMs * 0.8;
}

/** The live-engine process (Rust, `live-engine/`): Nemotron through ONNX Runtime, CUDA or CPU. */
export class NemotronEngine implements LiveEngine {
  readonly kind: EngineKind;
  readonly label: string;
  private proc: ChildProcess | null = null;
  private buffer = '';
  private onText: ((text: string) => void) | null = null;
  private readyWait: { resolve(info: ReadyInfo): void; reject(err: Error): void } | null = null;
  private lastError = '';

  constructor(
    private readonly opts: {
      exe: string;
      modelDir: string;
      provider: 'cuda' | 'cpu';
      threads: number;
      cudaDir?: string | null;
      /** Nemotron 3.5 multilingual only: its language code (`--lang`). Unset = the English model, as before. */
      language?: string | null;
    },
  ) {
    this.kind = opts.provider === 'cuda' ? 'nemotron-cuda' : 'nemotron-cpu';
    const name = opts.language ? `Nemotron 3.5 (${opts.language})` : 'Nemotron';
    this.label = opts.provider === 'cuda' ? `${name} on your NVIDIA GPU` : `${name} on the CPU`;
  }

  /** Starts the process and loads the model; resolves with its self-test once it's ready. */
  start(timeoutMs = 60_000): Promise<ReadyInfo> {
    const env = { ...process.env };
    // The CUDA build finds NVIDIA's DLLs through PATH; nothing outside live\cuda is added.
    if (this.opts.cudaDir) env.PATH = `${this.opts.cudaDir};${env.PATH ?? ''}`;
    const args = ['--model', this.opts.modelDir, '--provider', this.opts.provider, '--threads', String(this.opts.threads)];
    if (this.opts.language) args.push('--lang', this.opts.language);
    const proc = spawn(this.opts.exe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env, cwd: path.dirname(this.opts.exe) });
    this.proc = proc;
    if (this.opts.provider === 'cpu' && proc.pid) {
      try {
        os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // not important
      }
    }
    proc.stdout!.setEncoding('utf8');
    proc.stdout!.on('data', (chunk: string) => this.onData(chunk));
    proc.stderr!.on('data', () => {}); // never logged: it could only hold library noise
    proc.stdin!.on('error', () => {});
    const ready = new Promise<ReadyInfo>((resolve, reject) => {
      this.readyWait = { resolve, reject };
      const timer = setTimeout(() => reject(new Error('the live engine did not start in time')), timeoutMs);
      proc.on('error', (err) => reject(err));
      proc.on('exit', (code) => {
        clearTimeout(timer);
        this.proc = null;
        reject(new Error(this.lastError || `the live engine stopped (code ${code})`));
      });
    });
    return ready.finally(() => (this.readyWait = null));
  }

  begin(onText: (text: string) => void): LiveSession {
    this.onText = onText;
    this.write({ type: 'start' });
    const mine = onText;
    return {
      push: (pcm) => {
        if (this.onText === mine) this.write({ type: 'audio', pcm: pcm.toString('base64') });
      },
      stop: () => {
        if (this.onText === mine) this.write({ type: 'stop' });
      },
      cancel: () => {
        if (this.onText !== mine) return;
        this.onText = null;
        this.write({ type: 'cancel' });
      },
    };
  }

  async close(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    this.onText = null;
    if (!proc) return;
    proc.stdin?.end();
    proc.kill();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  get running(): boolean {
    return this.proc !== null;
  }

  private write(msg: object): void {
    if (this.proc?.stdin?.writable) this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: { type: string; text?: string; message?: string } & Partial<ReadyInfo>;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === 'ready') this.readyWait?.resolve(msg as unknown as ReadyInfo);
      else if ((msg.type === 'text' || msg.type === 'final') && typeof msg.text === 'string') this.onText?.(msg.text);
      else if (msg.type === 'error') {
        // The engine's own message (a file or library problem); it never contains what you said.
        this.lastError = String(msg.message ?? 'error').slice(0, 300);
        console.warn(`[live] engine error: ${this.lastError}`);
      }
    }
  }
}

/** What a pieces engine needs from the speech engine. */
export interface PiecesStt {
  start(): Promise<void>;
  transcribe(wav: Buffer): Promise<{ text: string }>;
  stop(): Promise<void>;
}

/** Overlapping Whisper pieces: re-transcribes the recent audio every `everyMs` while you talk. */
export class WhisperPiecesEngine implements LiveEngine {
  readonly kind: EngineKind = 'whisper-pieces';
  readonly label: string;
  private generation = 0;

  constructor(
    private readonly stt: PiecesStt,
    private readonly opts: { everyMs: number; sampleRate?: number; label?: string },
  ) {
    this.label = opts.label ?? 'Whisper pieces';
  }

  start(): Promise<void> {
    return this.stt.start();
  }

  begin(onText: (text: string) => void): LiveSession {
    const gen = ++this.generation;
    const pieces = new WhisperPieces(this.stt, { sampleRate: this.opts.sampleRate ?? 16_000, encodeWav });
    let active = true;
    const live = () => active && gen === this.generation;
    void (async () => {
      while (live()) {
        const started = Date.now();
        try {
          const text = pieces.seconds >= 0.5 ? await pieces.step() : null;
          if (text !== null && live()) onText(text);
        } catch (err) {
          console.warn(`[live] whisper piece failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        await new Promise((r) => setTimeout(r, Math.max(50, this.opts.everyMs - (Date.now() - started))));
      }
    })();
    return {
      push: (pcm) => {
        if (live()) pieces.push(pcm);
      },
      stop: () => {
        active = false;
      },
      cancel: () => {
        active = false;
      },
    };
  }

  async close(): Promise<void> {
    this.generation++;
    await this.stt.stop();
  }
}
