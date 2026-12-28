// Voice Capture (Settings › Speaking › Improvement › Capture my voice): leaves a mic open in the background and
// keeps short clips of the owner's voice only, for the tuning pipeline in training/. Off by default. Never runs while
// dictating, recording a meeting or recording the Voice Test. Nothing leaves the PC.

/** Hidden capture window <-> main. */
export const VoiceCaptureChannel = {
  Start: 'voiceCapture:start',
  Stop: 'voiceCapture:stop',
  Pause: 'voiceCapture:pause',
  Enroll: 'voiceCapture:enroll',
  Started: 'voiceCapture:started',
  Clip: 'voiceCapture:clip',
  Take: 'voiceCapture:take',
  Error: 'voiceCapture:error',
  ModelBytes: 'voiceCapture:modelBytes',
} as const;

/** App page <-> main. */
export const VoiceCaptureAppChannel = {
  View: 'voiceCaptureApp:view',
  SetEnabled: 'voiceCaptureApp:setEnabled',
  SetStrictness: 'voiceCaptureApp:setStrictness',
  InstallModel: 'voiceCaptureApp:installModel',
  EnrollTake: 'voiceCaptureApp:enrollTake',
  EnrollSave: 'voiceCaptureApp:enrollSave',
  EnrollCancel: 'voiceCaptureApp:enrollCancel',
  ResetEnrollment: 'voiceCaptureApp:resetEnrollment',
  OpenFolder: 'voiceCaptureApp:openFolder',
  DeleteClips: 'voiceCaptureApp:deleteClips',
  Changed: 'voiceCaptureApp:changed',
} as const;

export interface VoiceCaptureStartOptions {
  micDeviceId: string | null;
  /** The speaker model file (read by the window's preload). */
  modelPath: string;
}

export interface VoiceCaptureStarted {
  micLabel: string;
}

/** A speech clip the window found, with its voice print. PCM is 16 kHz mono 16-bit. */
export interface VoiceCaptureClip {
  pcm: ArrayBuffer;
  embedding: number[];
}

export interface VoiceCaptureTake {
  embedding: number[];
  /** Loudest sample, 0..1: a take under ~0.01 means the mic heard nothing. */
  peak: number;
}

export interface VoiceCaptureRecorderApi {
  onStart(callback: (options: VoiceCaptureStartOptions) => void): void;
  onStop(callback: () => void): void;
  onPause(callback: (paused: boolean) => void): void;
  onEnroll(callback: (options: VoiceCaptureStartOptions & { seconds: number }) => void): void;
  modelBytes(path: string): Promise<ArrayBuffer>;
  /** The ONNX Runtime WebAssembly file (fetch can't read file:// in the window, so the preload reads it). */
  wasmBytes(): Promise<ArrayBuffer>;
  started(info: VoiceCaptureStarted): void;
  clip(clip: VoiceCaptureClip): void;
  take(take: VoiceCaptureTake): void;
  error(message: string): void;
}

/** How strict the voice check is. The number is the lowest match kept. */
export const STRICTNESS = { relaxed: 0.5, normal: 0.6, strict: 0.7 } as const;
export type Strictness = keyof typeof STRICTNESS;

export interface VoiceCaptureConfig {
  enabled: boolean;
  strictness: Strictness;
  /** Capture stops when the clips folder reaches this size. */
  maxGb: number;
}

export const DEFAULT_VOICE_CAPTURE: VoiceCaptureConfig = { enabled: false, strictness: 'normal', maxGb: 20 };

export type VoiceCaptureState =
  | 'off'
  | 'needs-model'
  | 'needs-enrollment'
  | 'starting'
  | 'listening'
  | 'paused'
  | 'full'
  | 'error';

export interface VoiceCaptureView {
  config: VoiceCaptureConfig;
  state: VoiceCaptureState;
  /** Plain words for the state line. */
  status: string;
  modelInstalled: boolean;
  modelMb: number;
  enrolled: boolean;
  enrollTakes: number;
  micLabel: string | null;
  today: { clips: number; minutes: number; rejected: number };
  total: { clips: number; minutes: number; gb: number };
  folder: string;
  /** The read-aloud lines for "Teach Updraft my voice". */
  prompts: string[];
}

export interface VoiceCaptureApi {
  view(): Promise<VoiceCaptureView>;
  setEnabled(on: boolean): Promise<VoiceCaptureView>;
  setStrictness(s: Strictness): Promise<VoiceCaptureView>;
  installModel(): Promise<VoiceCaptureView>;
  /** Records one enrollment take; resolves with how loud it was (0..1). */
  enrollTake(seconds: number): Promise<{ peak: number; takes: number }>;
  enrollSave(): Promise<VoiceCaptureView>;
  enrollCancel(): Promise<void>;
  resetEnrollment(): Promise<VoiceCaptureView>;
  openFolder(): Promise<void>;
  deleteClips(): Promise<VoiceCaptureView>;
  onChanged(callback: () => void): void;
}

export const ENROLL_PROMPTS = [
  'Check the superheat and subcooling on the condenser before you call it done.',
  'Order a Daikin FTXS18LVJU wall mount and an RXS24LVJU outdoor unit for the Miller job.',
  'The quote comes to four thousand eight hundred fifty with two years of labor.',
  'Suction pressure is one eighteen and head pressure is three forty.',
  'Pull a vacuum to five hundred microns before you release the R-32.',
  'Set the thermostat to seventy-two degrees at six thirty in the morning.',
  'Thanks for the update, that works for me. Let me know when the parts come in.',
  'Measure the static pressure across the air handler and the return plenum.',
];

export const ENROLL_SECONDS = 7;
export const MIN_ENROLL_TAKES = 4;
