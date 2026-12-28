// AudioWorklet: converts the mic's Float32 samples to 16-bit PCM and posts ~100 ms frames.
// Runs on the audio rendering thread, so it does as little as possible.

// Worklet-scope globals (not in TypeScript's DOM lib).
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void;

export interface PcmFrameMessage {
  type: 'pcm';
  pcm: ArrayBuffer;
  peak: number;
}
export interface FlushedMessage {
  type: 'flushed';
}

class PcmRecorderProcessor extends AudioWorkletProcessor {
  private readonly frame = new Int16Array(Math.round(sampleRate / 10));
  private length = 0;
  private peak = 0;

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent) => {
      if (event.data === 'flush') {
        this.emit();
        this.port.postMessage({ type: 'flushed' } satisfies FlushedMessage);
      }
    };
  }

  process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];
    if (channel) {
      for (let i = 0; i < channel.length; i++) {
        const s = Math.max(-1, Math.min(1, channel[i]));
        const abs = Math.abs(s);
        if (abs > this.peak) this.peak = abs;
        this.frame[this.length++] = s < 0 ? s * 0x8000 : s * 0x7fff;
        if (this.length === this.frame.length) this.emit();
      }
    }
    return true;
  }

  private emit(): void {
    if (this.length === 0) return;
    const pcm = this.frame.slice(0, this.length).buffer;
    this.port.postMessage({ type: 'pcm', pcm, peak: this.peak } satisfies PcmFrameMessage, [pcm]);
    this.length = 0;
    this.peak = 0;
  }
}

registerProcessor('pcm-recorder', PcmRecorderProcessor);
