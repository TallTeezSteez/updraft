// Drives the hidden Voice Capture window. Its own browser session ("voice-capture"), allowed only the microphone,
// so nothing granted here applies to the dictation recorder. Separate from dictation and meetings on purpose.
import path from 'node:path';
import { app, BrowserWindow, ipcMain, session } from 'electron';
import {
  VoiceCaptureChannel as C,
  type VoiceCaptureClip,
  type VoiceCaptureStarted,
  type VoiceCaptureStartOptions,
  type VoiceCaptureTake,
} from '../../shared/voice-capture';
import type { CaptureWindow } from './service';

const START_TIMEOUT_MS = 30_000;

function toInt16(data: unknown): Int16Array {
  if (data instanceof ArrayBuffer) return new Int16Array(data);
  if (ArrayBuffer.isView(data)) return new Int16Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  throw new Error('unexpected clip type');
}

export class VoiceCaptureWindow implements CaptureWindow {
  private window: BrowserWindow | null = null;
  private clipCb: ((pcm: Int16Array, embedding: number[]) => void) | null = null;
  private errorCb: ((message: string) => void) | null = null;
  private pendingStart: { resolve(info: VoiceCaptureStarted): void; reject(err: Error): void } | null = null;
  private pendingTake: { resolve(t: VoiceCaptureTake): void; reject(err: Error): void } | null = null;
  private listening = false;
  private creating: Promise<BrowserWindow> | null = null;

  constructor() {
    ipcMain.on(C.Started, (_e, info: VoiceCaptureStarted) => {
      this.pendingStart?.resolve(info);
      this.pendingStart = null;
    });
    ipcMain.on(C.Clip, (_e, clip: VoiceCaptureClip) => {
      try {
        this.clipCb?.(toInt16(clip.pcm), Array.from(clip.embedding));
      } catch (err) {
        console.warn(`[voice-capture] clip: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    ipcMain.on(C.Take, (_e, take: VoiceCaptureTake) => {
      this.pendingTake?.resolve(take);
      this.pendingTake = null;
    });
    ipcMain.on(C.Error, (_e, message: string) => {
      if (this.pendingStart) {
        this.pendingStart.reject(new Error(message));
        this.pendingStart = null;
      } else if (this.pendingTake) {
        this.pendingTake.reject(new Error(message));
        this.pendingTake = null;
      } else {
        this.errorCb?.(message);
      }
    });
  }

  onClip(callback: (pcm: Int16Array, embedding: number[]) => void): void {
    this.clipCb = callback;
  }
  onError(callback: (message: string) => void): void {
    this.errorCb = callback;
  }

  private ensureWindow(): Promise<BrowserWindow> {
    if (this.window && !this.window.isDestroyed()) return Promise.resolve(this.window);
    // One window even when two calls arrive together.
    this.creating ??= this.createWindow().finally(() => (this.creating = null));
    return this.creating;
  }

  private async createWindow(): Promise<BrowserWindow> {
    const ses = session.fromPartition('voice-capture');
    ses.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'media'));
    ses.setPermissionCheckHandler((_wc, permission) => permission === 'media');
    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '..', '..', 'preload', 'voice-capture.js'),
        contextIsolation: true,
        sandbox: false,
        // Hidden windows are throttled by default, which would starve the audio.
        backgroundThrottling: false,
        session: ses,
      },
    });
    win.webContents.on('console-message', (details) => console.log(`[voice-capture] ${details.message}`));
    win.webContents.on('render-process-gone', (_e, details) => {
      this.window = null;
      if (this.listening) this.errorCb?.(`capture stopped unexpectedly (${details.reason})`);
      this.listening = false;
    });
    await win.loadFile(path.join(app.getAppPath(), 'static', 'voice-capture.html'));
    this.window = win;
    return win;
  }

  async start(options: VoiceCaptureStartOptions): Promise<{ micLabel: string }> {
    const win = await this.ensureWindow();
    const info = await new Promise<VoiceCaptureStarted>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingStart = null;
        reject(new Error("the microphone didn't open"));
      }, START_TIMEOUT_MS);
      this.pendingStart?.reject(new Error('replaced by a newer start'));
      this.pendingStart = {
        resolve: (i) => (clearTimeout(timer), resolve(i)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      };
      win.webContents.send(C.Start, options);
    });
    this.listening = true;
    return info;
  }

  async stop(): Promise<void> {
    this.listening = false;
    this.pendingStart?.reject(new Error('stopped'));
    this.pendingStart = null;
    // Closing the window releases the mic and frees the memory of the speaker model.
    const win = this.window;
    this.window = null;
    if (win && !win.isDestroyed()) win.destroy();
  }

  setPaused(paused: boolean): void {
    if (this.window && !this.window.isDestroyed()) this.window.webContents.send(C.Pause, paused);
  }

  async enroll(options: VoiceCaptureStartOptions, seconds: number): Promise<VoiceCaptureTake> {
    const win = await this.ensureWindow();
    return new Promise<VoiceCaptureTake>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingTake = null;
        reject(new Error("the microphone didn't answer"));
      }, (seconds + 30) * 1000);
      this.pendingTake?.reject(new Error('replaced by a newer take'));
      this.pendingTake = {
        resolve: (t) => (clearTimeout(timer), resolve(t)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      };
      win.webContents.send(C.Enroll, { ...options, seconds });
    });
  }
}
