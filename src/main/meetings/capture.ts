import path from 'node:path';
import { app, BrowserWindow, desktopCapturer, ipcMain, session } from 'electron';
import {
  MeetingRecorderChannel,
  type MeetingRecorderOptions,
  type MeetingRecorderStarted,
  type TrackId,
} from '../../shared/meetings';
import { localizeText } from '../../shared/platform-words';
import type { ComputerAudioSource } from '../platform/mac/system-audio';
import type { MeetingAudioSource } from './controller';

const STOP_TIMEOUT_MS = 3000;

function toBuffer(data: unknown): Buffer {
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  throw new Error(`Unexpected audio chunk type: ${Object.prototype.toString.call(data)}`);
}

/**
 * Drives the hidden meeting recorder window. It has its own browser session, so the permissions it
 * needs (the computer's audio) never apply to the dictation recorder.
 */
export class MeetingCapture implements MeetingAudioSource {
  private window: BrowserWindow | null = null;
  private onChunk: ((track: TrackId, pcm: Buffer, peak: number) => void) | null = null;
  private onWarning: ((message: string) => void) | null = null;
  private pendingStart: { resolve(info: MeetingRecorderStarted): void; reject(err: Error): void } | null = null;
  private pendingStop: (() => void) | null = null;

  /** Where the computer's sound comes from when Electron can't record it (Macs); otherwise the recorder window does it. */
  constructor(private readonly computerAudio: ComputerAudioSource | null = null) {}

  async init(): Promise<void> {
    const ses = session.fromPartition('meeting-recorder');
    // Only this hidden window uses the session: it may open the mic and capture the computer's audio.
    const allowed = new Set(['media', 'display-capture']);
    ses.setPermissionRequestHandler((_wc, permission, callback) => callback(allowed.has(permission)));
    ses.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));
    // getDisplayMedia() in the recorder lands here: hand it the computer's audio ("loopback").
    // A screen has to be named too, but the recorder discards the video immediately.
    ses.setDisplayMediaRequestHandler(
      (_request, callback) => {
        desktopCapturer
          .getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
          .then((sources) => {
            if (!sources[0]) console.warn('[meeting-recorder] no screen source for audio capture');
            callback(sources[0] ? { video: sources[0], audio: 'loopback' } : {});
          })
          .catch((err) => {
            console.warn(`[meeting-recorder] screen sources: ${err instanceof Error ? err.message : String(err)}`);
            callback({});
          });
      },
      { useSystemPicker: false },
    );

    ipcMain.on(MeetingRecorderChannel.Started, (_e, info: MeetingRecorderStarted) => {
      this.pendingStart?.resolve(info);
      this.pendingStart = null;
    });
    ipcMain.on(MeetingRecorderChannel.Chunk, (_e, track: TrackId, pcm: unknown, peak: number) => {
      this.onChunk?.(track, toBuffer(pcm), peak);
    });
    ipcMain.on(MeetingRecorderChannel.Stopped, () => {
      this.pendingStop?.();
      this.pendingStop = null;
    });
    ipcMain.on(MeetingRecorderChannel.Error, (_e, message: string) => {
      if (this.pendingStart) {
        this.pendingStart.reject(new Error(message));
        this.pendingStart = null;
      } else {
        this.onWarning?.(message);
      }
    });

    this.window = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '..', '..', 'preload', 'meeting-recorder.js'),
        contextIsolation: true,
        sandbox: false,
        // Hidden windows are throttled by default, which would starve the audio pipeline.
        backgroundThrottling: false,
        session: ses,
      },
    });
    this.window.webContents.on('console-message', (details) => console.log(`[meeting-recorder] ${details.message}`));
    this.window.webContents.on('render-process-gone', (_e, details) => {
      console.error(`[meeting-recorder] renderer gone: ${details.reason}`);
      this.onWarning?.(`Recorder stopped unexpectedly (${details.reason}); audio up to now is saved`);
      void this.reload();
    });
    await this.window.loadFile(path.join(app.getAppPath(), 'static', 'meeting-recorder.html'));
  }

  start(
    options: MeetingRecorderOptions,
    onChunk: (track: TrackId, pcm: Buffer, peak: number) => void,
    onWarning: (message: string) => void,
  ): Promise<MeetingRecorderStarted> {
    if (!this.window) return Promise.reject(new Error('Meeting recorder not initialized'));
    this.onChunk = onChunk;
    this.onWarning = onWarning;
    const fromHelper = options.systemAudio ? this.computerAudio : null;
    return new Promise((resolve, reject) => {
      this.pendingStart = {
        reject,
        resolve: (info) => {
          if (!fromHelper) return resolve(process.platform === 'darwin' && info.warning ? { ...info, warning: localizeText(info.warning, true) } : info);
          fromHelper.start((pcm, peak) => this.onChunk?.('them', pcm, peak), (warning) => this.onWarning?.(warning));
          resolve({ ...info, systemAudio: true, warning: null });
        },
      };
      this.window!.webContents.send(MeetingRecorderChannel.Start, fromHelper ? { ...options, systemAudio: false } : options);
    });
  }

  stop(): Promise<void> {
    if (!this.window) return Promise.resolve();
    void this.computerAudio?.stop();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(done, STOP_TIMEOUT_MS);
      const self = this;
      function done() {
        clearTimeout(timer);
        self.pendingStop = null;
        self.onChunk = null;
        self.onWarning = null;
        resolve();
      }
      this.pendingStop = done;
      this.window!.webContents.send(MeetingRecorderChannel.Stop);
    });
  }

  private async reload(): Promise<void> {
    await this.window?.loadFile(path.join(app.getAppPath(), 'static', 'meeting-recorder.html')).catch(() => {});
  }
}
