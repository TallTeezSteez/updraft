// IPC between the main process and the hidden recorder window.
// Main -> recorder: configure(options), start(id), stop(id). Recorder -> main: started, chunk*, stopped | error.

export const RecorderChannel = {
  Configure: 'recorder:configure',
  Start: 'recorder:start',
  Stop: 'recorder:stop',
  Started: 'recorder:started',
  Chunk: 'recorder:chunk',
  Stopped: 'recorder:stopped',
  Error: 'recorder:error',
} as const;

export interface RecorderStartedInfo {
  id: string;
  sampleRate: number;
  deviceLabel: string;
}

export interface RecorderOptions {
  /** null = Windows default input device. */
  deviceId: string | null;
  /** Keep the mic open between recordings and prepend a short pre-roll to each one. */
  warm: boolean;
  /** With deviceId null: if the default input is a Bluetooth headset, use the computer's own mic instead. */
  avoidBluetooth?: boolean;
}

/** Exposed to the recorder window by its preload script as `window.recorderApi`. */
export interface RecorderApi {
  onConfigure(callback: (options: RecorderOptions) => void): void;
  onStart(callback: (id: string) => void): void;
  onStop(callback: (id: string) => void): void;
  started(info: RecorderStartedInfo): void;
  /** Mono 16-bit little-endian PCM. `peak` is the max absolute sample in [0, 1]. */
  chunk(id: string, pcm: ArrayBuffer, peak: number): void;
  stopped(id: string): void;
  error(id: string, message: string): void;
}
