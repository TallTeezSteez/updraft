import { ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { MODEL_PREFERENCE, modelForLanguage, needsMultilingual } from '../../shared/models';
import { dotPiece } from '../folder-rule';
import { encodeWav } from '../wav';
import { cleanTranscript, type SttProvider, type Transcript } from './provider';

const STARTUP_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 60_000;
const LOG_TAIL_LINES = 40;
/** How long to wait for a crashed engine to finish exiting before resending (retryOnCrash). */
const CRASH_EXIT_WAIT_MS = 1000;

export interface WhisperOptions {
  /** Directory created by scripts/setup-whisper.mjs. */
  dir?: string;
  /** Model name (e.g. "base.en") or path to a ggml .bin file; null/undefined = best installed. */
  model?: string | null;
  /** Spoken language code, or "auto". */
  language: string;
  threads: number;
  /** Words to bias recognition toward (names, jargon); passed to Whisper as its initial prompt. */
  vocabulary?: string[];
  /** Log prefix, so two engines can be told apart. Default "whisper". */
  label?: string;
  /** Produce segment timestamps (needed by transcribeSegments). Default off, as dictation doesn't need them. */
  timestamps?: boolean;
  /** Run the engine below normal priority so it doesn't slow down foreground work. */
  lowPriority?: boolean;
  requestTimeoutMs?: number;
  /**
   * If the engine dies (or drops the connection) during a dictation request, restart it and send the same audio
   * once more instead of failing. Never on an HTTP error answer or a timeout. Default off (the old behavior).
   */
  retryOnCrash?: boolean;
  /**
   * Voice detection's speech threshold (whisper.cpp --vad-threshold, 0..1; its default 0.5 when unset). Whisper Mode
   * lowers it so whispered speech isn't dropped. Only used when the voice-detection model is installed.
   */
  vadThreshold?: number;
}

export interface TimedSegment {
  /** Seconds from the start of the submitted audio. */
  start: number;
  end: number;
  text: string;
}

/**
 * The speech engine that ships inside the installed app (resources\whisper: the CPU engine, base.en and voice
 * detection). Your own install (%USERPROFILE%\.wisper-clone\whisper, from setup:whisper) always comes first, so
 * its CUDA engine and models keep being used; the bundled one only fills in what's missing. Null in development.
 */
let bundledDir: string | null = null;
export function setBundledWhisperDir(dir: string | null): void {
  bundledDir = dir && existsSync(dir) ? dir : null;
}

export function bundledWhisperPath(): string | null {
  return bundledDir;
}

/** Where to look, in order: the given (or your) folder, then the bundled one. */
function searchDirs(dir: string): string[] {
  return bundledDir && path.resolve(bundledDir) !== path.resolve(dir) ? [dir, bundledDir] : [dir];
}

/** Model names ("large-v3-turbo-q5_0", ...) installed by setup:whisper (or bundled), best first. */
export function listInstalledModels(dir = defaultWhisperDir()): string[] {
  const names = new Set<string>();
  for (const d of searchDirs(dir)) {
    const modelsDir = path.join(d, 'models');
    if (!existsSync(modelsDir)) continue;
    for (const f of readdirSync(modelsDir)) if (/^ggml-.+\.bin$/.test(f)) names.add(f.slice('ggml-'.length, -'.bin'.length));
  }
  const rank = (n: string) => (MODEL_PREFERENCE.includes(n) ? MODEL_PREFERENCE.indexOf(n) : MODEL_PREFERENCE.length);
  return [...names].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

export function defaultWhisperDir(): string {
  return process.env.UPDRAFT_WHISPER_DIR ?? dotPiece('whisper');
}

const SERVER_EXE = process.platform === 'win32' ? 'whisper-server.exe' : 'whisper-server';
const SETUP_COMMAND = process.platform === 'win32' ? 'npm.cmd run setup:whisper' : 'npm run setup:whisper';

function findServerExe(dir: string): { exe: string; variant: string } {
  for (const d of searchDirs(dir)) {
    for (const variant of ['metal', 'cuda', 'cpu']) {
      const exe = path.join(d, variant, 'Release', SERVER_EXE);
      if (existsSync(exe)) return { exe, variant: d === dir ? variant : `${variant}, bundled` };
    }
  }
  throw new Error(`${SERVER_EXE} not found under ${dir}. Run "${SETUP_COMMAND}".`);
}

function findModel(dir: string, requested: string | null | undefined, language: string): string {
  // Another language than English: an English-only model can't understand it, so use one that can, if installed.
  // English skips this and works exactly as before.
  if (needsMultilingual(language)) {
    const choice = modelForLanguage(language, requested, listInstalledModels(dir));
    if (choice.swapped) console.log(`[whisper] ${requested} is English only; using ${choice.id} for language "${language}"`);
    if (choice.missing) console.warn(`[whisper] no installed model understands language "${language}"; download "Fast, any language"`);
    else requested = choice.id;
  }
  if (requested && (requested.endsWith('.bin') || requested.includes(path.sep))) {
    if (existsSync(requested)) return requested;
    throw new Error(`Model file not found: ${requested}`);
  }
  const names = requested ? [requested] : MODEL_PREFERENCE;
  // Best model first across both folders: a large model you installed beats the small bundled one.
  for (const name of names) {
    for (const d of searchDirs(dir)) {
      const file = path.join(d, 'models', `ggml-${name}.bin`);
      if (existsSync(file)) return file;
    }
  }
  throw new Error(`No Whisper model found in ${path.join(dir, 'models')}. Run "${SETUP_COMMAND}".`);
}

/** Silero voice-activity model installed by setup:whisper (or bundled), newest first; null if missing. */
function findVadModel(dir: string): string | null {
  for (const d of searchDirs(dir)) {
    const vadDir = path.join(d, 'vad');
    if (!existsSync(vadDir)) continue;
    const models = readdirSync(vadDir).filter((f) => /^ggml-silero-.+\.bin$/.test(f)).sort().reverse();
    if (models.length) return path.join(vadDir, models[0]);
  }
  return null;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Parses SRT subtitles ("1\n00:00:01,090 --> 00:00:05,540\n text\n\n") into timed segments. */
export function parseSrt(srt: string): TimedSegment[] {
  const seconds = (t: string) => {
    const [h, m, s] = t.replace(',', '.').split(':').map(Number);
    return h * 3600 + m * 60 + s;
  };
  const segments: TimedSegment[] = [];
  for (const block of srt.replace(/\r/g, '').split(/\n{2,}/)) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const m = /(\d+:\d+:\d+[,.]\d+)\s*-->\s*(\d+:\d+:\d+[,.]\d+)/.exec(lines[i]);
    if (!m) continue;
    const text = lines.slice(i + 1).map((l) => l.trim()).filter(Boolean).join(' ');
    if (text) segments.push({ start: seconds(m[1]), end: seconds(m[2]), text });
  }
  return segments;
}

/** The engine answered with an HTTP error: it is alive and said no, so resending won't help. */
class HttpError extends Error {}

/**
 * True when the request failed because the connection broke (engine crashed or not listening): ECONNREFUSED,
 * ECONNRESET, socket hang up, "fetch failed", "other side closed". False for HTTP error answers and timeouts.
 */
export function isConnectionError(err: unknown): boolean {
  if (!(err instanceof Error) || err instanceof HttpError) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return false;
  const parts: string[] = [];
  for (let e: unknown = err, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
    const x = e as { message?: unknown; code?: unknown; name?: unknown };
    if (x.name === 'TimeoutError' || x.name === 'AbortError') return false;
    parts.push(String(x.message ?? ''), String(x.code ?? ''));
  }
  return /fetch failed|ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|other side closed|terminated|UND_ERR_SOCKET|UND_ERR_CLOSED/i.test(parts.join(' '));
}

/** Runs whisper.cpp's HTTP server on localhost and keeps the model loaded between requests. */
export class WhisperServerProvider implements SttProvider {
  name = '';
  private exe = '';
  private model = '';
  private vadModel: string | null = null;
  private proc: ChildProcess | null = null;
  private baseUrl = '';
  private stopping = false;
  /** Goes up with each start and stop, so a launch that was overtaken while it was getting ready abandons itself. */
  private launchNumber = 0;
  private logTail: string[] = [];
  private ready: Promise<void> | null = null;
  /**
   * Engine state for Home's Speech model tile. A property, not an option: reconfigure() replaces the
   * options and would otherwise drop it. 'starting' fires only when a launch actually begins.
   */
  onState: ((state: 'starting' | 'ready' | 'failed') => void) | null = null;
  /** Stage timing only: gets the engine's raw stderr. Set before start(); null (the default) attaches nothing. */
  onStderr: ((chunk: Buffer) => void) | null = null;

  constructor(private options: WhisperOptions) {
    this.resolvePaths();
  }

  /** The loaded model as Settings shows it, e.g. "large-v3-turbo-q5_0". */
  get modelName(): string {
    return path.basename(this.model).replace(/^ggml-/, '').replace(/\.bin$/, '');
  }

  /** Apply new options; the server restarts with them (in the background when it was running). */
  async reconfigure(options: WhisperOptions): Promise<void> {
    const wasRunning = this.ready !== null;
    await this.stop();
    this.options = options;
    try {
      this.resolvePaths();
    } catch (err) {
      this.onState?.('failed');
      throw err;
    }
    if (wasRunning) void this.start().catch((err: Error) => console.error(`[${this.label}] restart failed: ${err.message}`));
  }

  private resolvePaths(): void {
    const dir = this.options.dir ?? defaultWhisperDir();
    const { exe, variant } = findServerExe(dir);
    this.exe = exe;
    this.model = findModel(dir, this.options.model, this.options.language);
    this.vadModel = findVadModel(dir);
    this.name = `whisper.cpp (${variant}, ${path.basename(this.model)}${this.vadModel ? ', voice detection' : ''})`;
    if (!this.vadModel) {
      console.warn(`[${this.label}] no voice-detection model; background noise may be transcribed. Run "${SETUP_COMMAND}".`);
    }
  }

  private get label(): string {
    return this.options.label ?? 'whisper';
  }

  private get requestTimeoutMs(): number {
    return this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  /** Transcribes with segment timestamps. Requires the `timestamps` option. */
  async transcribeSegments(wav: Buffer): Promise<{ segments: TimedSegment[]; elapsedMs: number }> {
    if (!this.options.timestamps) throw new Error('transcribeSegments needs the timestamps option');
    await this.start();
    const started = Date.now();
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'audio.wav');
    // SRT, not verbose_json: with voice detection on, whisper-server crashes writing verbose_json
    // for audio that turns out to hold no speech (it looks up the language of zero segments).
    form.append('response_format', 'srt');
    form.append('temperature', '0.0');
    const res = await fetch(`${this.baseUrl}/inference`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`whisper-server HTTP ${res.status}: ${body.slice(0, 300)}`);
    if (body.trimStart().startsWith('{')) {
      const err = (JSON.parse(body) as { error?: string }).error;
      if (err) throw new Error(`whisper-server: ${err}`);
    }
    const segments = parseSrt(body)
      .map((s) => ({ ...s, text: cleanTranscript(s.text) }))
      .filter((s) => s.text);
    return { segments, elapsedMs: Date.now() - started };
  }

  start(): Promise<void> {
    this.stopping = false;
    if (!this.ready) {
      this.onState?.('starting');
      this.ready = this.launch().then(
        () => this.onState?.('ready'),
        (err) => {
          this.ready = null;
          this.onState?.('failed');
          throw err;
        },
      );
    }
    return this.ready;
  }

  async transcribe(wav: Buffer): Promise<Transcript> {
    await this.start();
    const started = Date.now();
    const proc = this.proc;
    let body: { text?: string; error?: string };
    try {
      body = await this.inference(wav);
    } catch (err) {
      if (!this.options.retryOnCrash || !isConnectionError(err)) throw err;
      // One resend: the engine restarts itself if it crashed (same idea as the meetings transcriber).
      await this.waitForExit(proc);
      console.warn(`[${this.label}] engine stopped mid-request; restarted and resent once`);
      await this.start();
      body = await this.inference(wav);
    }
    if (body.error) throw new Error(`whisper-server: ${body.error}`);
    return { text: cleanTranscript(body.text ?? ''), elapsedMs: Date.now() - started };
  }

  /** Turns the retry-on-crash option on or off without restarting the engine. */
  setRetryOnCrash(on: boolean): void {
    this.options = { ...this.options, retryOnCrash: on };
  }

  private async inference(wav: Buffer): Promise<{ text?: string; error?: string }> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'audio.wav');
    form.append('response_format', 'json');
    form.append('temperature', '0.0');
    const res = await fetch(`${this.baseUrl}/inference`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new HttpError(`whisper-server HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return (await res.json()) as { text?: string; error?: string };
  }

  /**
   * After a dropped connection, give a dying engine a moment to finish exiting, so start() launches a fresh one
   * instead of handing back the one that just crashed. An engine that stays up is simply asked again.
   */
  private async waitForExit(proc: ChildProcess | null): Promise<void> {
    if (!proc || this.proc !== proc || proc.exitCode !== null || proc.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, CRASH_EXIT_WAIT_MS);
      proc.once('exit', () => {
        clearTimeout(timer);
        // Let the provider's own exit handler run first (it clears the ready engine).
        setImmediate(resolve);
      });
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.ready = null;
    this.launchNumber++;
    const proc = this.proc;
    if (!proc) return;
    proc.kill();
    await new Promise<void>((resolve) => {
      // While it's still loading a model, the engine can miss the polite request and keep running with nobody watching it.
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

  private async launch(): Promise<void> {
    const launch = ++this.launchNumber;
    const port = await freePort();
    // A stop or a newer start came along while this was waiting. Starting anyway would leave an engine nobody could stop.
    if (launch !== this.launchNumber) throw new Error('whisper-server start was cancelled');
    // Never lose track of a running engine by starting another over it.
    this.proc?.kill();
    // The engine has no password of its own and answers web pages too, so every route sits behind a random path:
    // nothing on this computer or on a website can reach it, or swap its model, without knowing this launch's secret.
    const secretPath = `/${randomBytes(16).toString('hex')}`;
    this.baseUrl = `http://127.0.0.1:${port}${secretPath}`;
    const args = [
      '--host', '127.0.0.1',
      '--port', String(port),
      '--request-path', secretPath,
      '-m', this.model,
      '-l', this.options.language,
      '-t', String(this.options.threads),
    ];
    if (!this.options.timestamps) args.push('-nt');
    if (this.vadModel) {
      // Only speech segments reach the model, so noise and music produce no text instead of
      // hallucinated phrases. Padding keeps the edges of words that start or end softly.
      args.push('--vad', '-vm', this.vadModel, '-vp', '200');
      // Whisper Mode only; unset keeps the exact old arguments.
      const vt = this.options.vadThreshold;
      if (typeof vt === 'number' && vt > 0 && vt < 1) args.push('-vt', String(vt));
    }
    const vocabulary = this.options.vocabulary?.filter(Boolean) ?? [];
    if (vocabulary.length) args.push('--prompt', `Vocabulary: ${vocabulary.join(', ')}.`);
    this.logTail = [];
    const proc = spawn(this.exe, args, { cwd: path.dirname(this.exe), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.proc = proc;
    if (this.options.lowPriority && proc.pid) {
      try {
        os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch (err) {
        console.warn(`[${this.label}] could not lower priority: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    let onGpu = false;
    const capture = (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        // Only the speech model's line counts: voice detection always logs "no GPU found", which is normal.
        if (line.includes('whisper_backend_init_gpu: using MTL')) onGpu = true;
        this.logTail.push(line);
        if (this.logTail.length > LOG_TAIL_LINES) this.logTail.shift();
      }
    };
    proc.stdout!.on('data', capture);
    proc.stderr!.on('data', capture);
    // Stage timing only (UPDRAFT_STAGE_CSV): the engine's own per-request timings. Unset, nothing is attached.
    if (this.onStderr) proc.stderr!.on('data', this.onStderr);

    let exited = false;
    proc.on('exit', (code) => {
      exited = true;
      // An older engine exiting says nothing about the one that replaced it.
      if (this.proc !== proc) return;
      this.proc = null;
      this.ready = null;
      if (this.stopping) return;
      this.onState?.('failed');
      console.error(`[${this.label}] server exited (code ${code}); it will restart on the next request. Last output:`);
      for (const line of this.logTail.slice(-10)) console.error(`  ${line}`);
    });

    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (exited) throw new Error(`whisper-server exited during startup:\n  ${this.logTail.slice(-10).join('\n  ')}`);
      try {
        const res = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) {
          if (this.name.includes('cuda') && this.logTail.some((l) => l.includes('no GPU found'))) {
            // e.g. a missing cuBLAS DLL: ggml-cuda fails to load and whisper silently uses the CPU (~100x slower).
            console.warn(`[${this.label}] CUDA build is running on the CPU; transcription will be slow. Re-run "npm.cmd run setup:whisper".`);
          }
          if (this.name.includes('metal') && !onGpu) {
            console.warn(`[${this.label}] the Metal build is running on the CPU; transcription will be slower.`);
          }
          await this.warmUp();
          return;
        }
      } catch {
        // Not listening yet (the model is still loading).
      }
      await sleep(250);
    }
    proc.kill();
    throw new Error(`whisper-server did not become ready within ${STARTUP_TIMEOUT_MS / 1000}s`);
  }

  /** The first inference initializes GPU kernels; do it now instead of on the user's first dictation. */
  private async warmUp(): Promise<void> {
    const silence = encodeWav(Buffer.alloc(16_000 * 2), 16_000); // 1 s
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(silence)], { type: 'audio/wav' }), 'warmup.wav');
    form.append('response_format', 'json');
    await fetch(`${this.baseUrl}/inference`, { method: 'POST', body: form, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).catch(() => {});
  }
}
