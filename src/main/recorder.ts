import path from 'node:path';
import { app, BrowserWindow, ipcMain, session as electronSession } from 'electron';
import { RecorderChannel, type RecorderOptions, type RecorderStartedInfo } from '../shared/recorder-protocol';
import { stages } from './perf/stages';
import type { AudioGate } from './space-mute';

const STOP_TIMEOUT_MS = 3000;

export interface Recording {
  id: string;
  pcm: Buffer;
  sampleRate: number;
  deviceLabel: string;
  durationMs: number;
  /** Max absolute sample in [0, 1]; ~0 means the mic delivered silence. */
  peak: number;
}

interface ActiveSession {
  id: string;
  chunks: Buffer[];
  bytes: number;
  peak: number;
  info: RecorderStartedInfo | null;
  onStarted?: (info: RecorderStartedInfo) => void;
  onStopped?: () => void;
  onError?: (message: string) => void;
}

function toBuffer(data: unknown): Buffer {
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  throw new Error(`Unexpected audio chunk type: ${Object.prototype.toString.call(data)}`);
}

/** Drives the hidden recorder window and collects the PCM it streams back. */
export class Recorder {
  private window: BrowserWindow | null = null;
  private current: ActiveSession | null = null;
  private nextId = 1;
  private options: RecorderOptions = { deviceId: null, warm: false };
  /** Called with each chunk's peak level while recording (~10x per second). */
  onLevel: ((peak: number) => void) | null = null;
  /** Each chunk of the recording in progress, as it arrives (live dictation's preview reads it). */
  onAudio: ((pcm: Buffer, sampleRate: number) => void) | null = null;
  /**
   * Hold Space to mute (space-mute.ts): while set, chunks pass through it and only what it keeps reaches the recording,
   * the level and the live preview. Null (always, with the setting off): every chunk goes straight in, as before.
   */
  audioGate: AudioGate | null = null;
  /** The last microphone error (start failure or warm-mic error); cleared by a successful start. */
  lastError: string | null = null;
  /** Called when lastError changes, so Home's Microphone tile can update. */
  onStatusChange: (() => void) | null = null;

  private setError(message: string | null): void {
    if (message === this.lastError) return;
    this.lastError = message;
    this.onStatusChange?.();
  }

  async init(): Promise<void> {
    const ses = electronSession.defaultSession;
    // Only the microphone is ever needed; refuse everything else.
    ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
      const audioOnly = permission === 'media' && (details as { mediaTypes?: string[] }).mediaTypes?.every((t) => t === 'audio');
      callback(Boolean(audioOnly));
    });
    ses.setPermissionCheckHandler((_wc, permission) => permission === 'media');

    ipcMain.on(RecorderChannel.Started, (_e, info: RecorderStartedInfo) => {
      const s = this.sessionFor(info.id);
      if (!s) return;
      s.info = info;
      stages?.markRecording('mic_open');
      s.onStarted?.(info);
    });
    ipcMain.on(RecorderChannel.Chunk, (_e, id: string, pcm: unknown, peak: number) => {
      const s = this.sessionFor(id);
      if (!s) return;
      const buf = toBuffer(pcm);
      if (this.audioGate) {
        this.gatedChunk(s, buf, peak, this.audioGate);
        return;
      }
      s.chunks.push(buf);
      if (stages && s.chunks.length === 1) stages.markRecording('first_audio_chunk');
      s.bytes += buf.length;
      if (peak > s.peak) s.peak = peak;
      this.onLevel?.(peak);
      this.onAudio?.(buf, s.info?.sampleRate ?? 16_000);
    });
    ipcMain.on(RecorderChannel.Stopped, (_e, id: string) => this.sessionFor(id)?.onStopped?.());
    ipcMain.on(RecorderChannel.Error, (_e, id: string, message: string) => {
      if (id === '') {
        console.error(`[recorder] ${message}`); // warm-mic errors outside a session
        this.setError(message);
      } else this.sessionFor(id)?.onError?.(message);
    });

    this.window = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'recorder.js'),
        contextIsolation: true,
        // The preload requires the shared protocol module, which sandboxed preloads can't do.
        sandbox: false,
        // Hidden windows are throttled by default, which would starve the audio pipeline.
        backgroundThrottling: false,
      },
    });
    this.window.webContents.on('console-message', (details) => {
      console.log(`[recorder] ${details.message}`);
    });
    this.window.webContents.on('render-process-gone', (_e, details) => {
      console.error(`[recorder] renderer gone: ${details.reason}`);
      this.current?.onError?.(`recorder renderer gone (${details.reason})`);
    });
    await this.window.loadFile(path.join(app.getAppPath(), 'static', 'recorder.html'));
    this.window.webContents.send(RecorderChannel.Configure, this.options);
  }

  /** Choose the mic and warm/cold mode; applied immediately when idle, else after the current recording. */
  configure(options: RecorderOptions): void {
    this.options = options;
    this.window?.webContents.send(RecorderChannel.Configure, options);
  }

  /** Begin capturing. Resolves once the mic is open (or rejects if it couldn't be). */
  start(): Promise<RecorderStartedInfo> {
    if (!this.window) return Promise.reject(new Error('Recorder not initialized'));
    const id = String(this.nextId++);
    const s: ActiveSession = { id, chunks: [], bytes: 0, peak: 0, info: null };
    this.current = s;
    const started = new Promise<RecorderStartedInfo>((resolve, reject) => {
      s.onStarted = (info) => {
        this.setError(null);
        resolve(info);
      };
      s.onError = (message) => {
        this.setError(message);
        reject(new Error(message));
      };
    });
    this.window.webContents.send(RecorderChannel.Start, id);
    return started;
  }

  /** Stop capturing and return everything recorded in the current session. */
  stop(): Promise<Recording | null> {
    const s = this.current;
    if (!s || !this.window) return Promise.resolve(null);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.current === s) this.current = null;
        // Hold Space to mute: audio kept from a tap that hadn't gone in yet.
        for (const piece of this.audioGate?.flush() ?? []) {
          s.chunks.push(piece.pcm);
          s.bytes += piece.pcm.length;
          if (piece.peak > s.peak) s.peak = piece.peak;
        }
        const sampleRate = s.info?.sampleRate ?? 16_000;
        resolve({
          id: s.id,
          pcm: Buffer.concat(s.chunks, s.bytes),
          sampleRate,
          deviceLabel: s.info?.deviceLabel ?? 'unknown',
          durationMs: (s.bytes / 2 / sampleRate) * 1000,
          peak: s.peak,
        });
      };
      const timer = setTimeout(() => {
        console.warn(`[recorder] no stop confirmation for session ${s.id} after ${STOP_TIMEOUT_MS} ms`);
        done();
      }, STOP_TIMEOUT_MS);
      s.onStopped = done;
      s.onError = done;
      this.window!.webContents.send(RecorderChannel.Stop, s.id);
    });
  }

  /** Hold Space to mute: keeps only what the gate lets through; a muted chunk shows as silence on the pill. */
  private gatedChunk(s: ActiveSession, buf: Buffer, peak: number, gate: AudioGate): void {
    const kept = gate.pass({ pcm: buf, peak });
    if (kept.length === 0) this.onLevel?.(0);
    for (const piece of kept) {
      s.chunks.push(piece.pcm);
      if (stages && s.chunks.length === 1) stages.markRecording('first_audio_chunk');
      s.bytes += piece.pcm.length;
      if (piece.peak > s.peak) s.peak = piece.peak;
      this.onLevel?.(piece.peak);
      this.onAudio?.(piece.pcm, s.info?.sampleRate ?? 16_000);
    }
  }

  private sessionFor(id: string): ActiveSession | null {
    return this.current?.id === id ? this.current : null;
  }
}
