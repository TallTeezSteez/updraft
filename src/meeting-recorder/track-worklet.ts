// AudioWorklet for meeting tracks: mixes the input down to mono 16-bit PCM and posts 100 ms frames.
// Unlike the dictation worklet it never skips a render quantum: when the source has nothing (no sound
// playing, or a device dropped out) it records silence, so the "you" and "them" tracks, which share one
// AudioContext, stay sample-aligned for the whole meeting.

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void;

const QUANTUM = 128;

export interface TrackFrameMessage {
  type: 'pcm';
  pcm: ArrayBuffer;
  peak: number;
}
export interface TrackFlushedMessage {
  type: 'flushed';
}

class TrackRecorderProcessor extends AudioWorkletProcessor {
  private readonly frame = new Int16Array(Math.round(sampleRate / 10));
  private length = 0;
  private peak = 0;

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent) => {
      if (event.data === 'flush') {
        this.emit();
        this.port.postMessage({ type: 'flushed' } satisfies TrackFlushedMessage);
      }
    };
  }

  process(inputs: Float32Array[][]): boolean {
    const channels = inputs[0] ?? [];
    const n = channels[0]?.length ?? QUANTUM;
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (const ch of channels) sum += ch[i] ?? 0;
      const s = Math.max(-1, Math.min(1, channels.length ? sum / channels.length : 0));
      const abs = Math.abs(s);
      if (abs > this.peak) this.peak = abs;
      this.frame[this.length++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.length === this.frame.length) this.emit();
    }
    return true;
  }

  private emit(): void {
    if (this.length === 0) return;
    const pcm = this.frame.slice(0, this.length).buffer;
    this.port.postMessage({ type: 'pcm', pcm, peak: this.peak } satisfies TrackFrameMessage, [pcm]);
    this.length = 0;
    this.peak = 0;
  }
}

registerProcessor('track-recorder', TrackRecorderProcessor);
