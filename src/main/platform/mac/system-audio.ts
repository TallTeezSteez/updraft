// A meeting's "Them" track on a Mac: the helper's Core Audio tap, as 16 kHz mono samples. Electron's own way of recording
// the computer's sound only works on Windows. The tap runs as a separate process and stops when its pipe closes.
import { spawn, type ChildProcess } from 'node:child_process';

const BYTES_PER_MS = 32; // 16 kHz, 16-bit, mono
const MAX_RESTARTS = 3;
const NEEDS_NEWER_MACOS = 3;
export const SILENCE_WARNING_MS = 60_000;

export function peakOfPcm(pcm: Buffer): number {
  let peak = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
  return peak / 32768;
}

export interface ComputerAudioSource {
  start(onChunk: (pcm: Buffer, peak: number) => void, onWarning: (message: string) => void): void;
  stop(): Promise<void>;
}

export interface ComputerAudioOptions {
  /** Starts the helper's tap. Automated tests give it the test tone or a stand-in. */
  launch(): ChildProcess;
  /** The name to look for in System Settings. */
  appName: string;
  now?: () => number;
  restartDelayMs?: number;
}

export class ComputerAudio implements ComputerAudioSource {
  private proc: ChildProcess | null = null;
  private stopping = false;
  private restarts = 0;
  private startedAt = 0;
  private bytesSent = 0;
  private heardSound = false;
  private warnedSilence = false;
  private leftover: Buffer | null = null;
  private firstChunkOfProcess = true;
  private onChunk: ((pcm: Buffer, peak: number) => void) | null = null;
  private onWarning: ((message: string) => void) | null = null;

  constructor(private readonly opts: ComputerAudioOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  start(onChunk: (pcm: Buffer, peak: number) => void, onWarning: (message: string) => void): void {
    this.onChunk = onChunk;
    this.onWarning = onWarning;
    this.stopping = false;
    this.restarts = 0;
    this.startedAt = this.now();
    this.bytesSent = 0;
    this.heardSound = false;
    this.warnedSilence = false;
    this.launch();
  }

  private launch(): void {
    this.leftover = null;
    this.firstChunkOfProcess = true;
    const proc = this.opts.launch();
    this.proc = proc;
    let stderr = '';
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (c: string) => (stderr = (stderr + c).slice(-300)));
    proc.stdout?.on('data', (c: Buffer) => this.onData(c));
    proc.on('error', (err) => console.warn(`[computer-audio] could not start: ${err.message}`));
    proc.on('exit', (code) => {
      if (this.proc === proc) this.proc = null;
      if (this.stopping) return;
      console.warn(`[computer-audio] stopped (exit ${code}): ${stderr.trim()}`);
      if (code === NEEDS_NEWER_MACOS) return this.onWarning?.('Recording computer audio needs macOS 14.2 or newer; recording your mic only');
      if (this.restarts++ >= MAX_RESTARTS) return this.onWarning?.('Computer audio stopped; your mic is still recording');
      setTimeout(() => {
        if (!this.stopping) this.launch();
      }, this.opts.restartDelayMs ?? 1000);
    });
  }

  private onData(chunk: Buffer): void {
    // Samples are two bytes each, and a pipe can split one.
    const data = this.leftover ? Buffer.concat([this.leftover, chunk]) : chunk;
    const whole = data.length - (data.length % 2);
    this.leftover = whole < data.length ? data.subarray(whole) : null;
    if (!whole) return;
    const pcm = data.subarray(0, whole);
    if (this.firstChunkOfProcess) {
      // The time before the first sound (or a restart) is filled with silence, so it lines up with the mic track.
      this.firstChunkOfProcess = false;
      const behind = Math.floor((this.now() - this.startedAt) * BYTES_PER_MS) - this.bytesSent - pcm.length;
      if (behind > 0) this.send(Buffer.alloc(behind - (behind % 2)), 0);
    }
    const peak = peakOfPcm(pcm);
    if (peak > 0) this.heardSound = true;
    this.send(pcm, peak);
    if (!this.heardSound && !this.warnedSilence && this.now() - this.startedAt >= SILENCE_WARNING_MS) {
      this.warnedSilence = true;
      this.onWarning?.(`No computer audio yet. If a call is playing, allow ${this.opts.appName} under System Audio Recording in Privacy & Security.`);
    }
  }

  private send(pcm: Buffer, peak: number): void {
    this.bytesSent += pcm.length;
    this.onChunk?.(pcm, peak);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const proc = this.proc;
    this.onChunk = null;
    this.onWarning = null;
    if (!proc) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        proc.kill('SIGKILL');
        resolve();
      }, 1500);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      proc.stdin?.end();
    });
  }
}

export function launchTap(helperPath: string, testTone: boolean): ChildProcess {
  return spawn(helperPath, ['--system-audio', ...(testTone ? ['--test-tone'] : [])], { stdio: ['pipe', 'pipe', 'pipe'] });
}
