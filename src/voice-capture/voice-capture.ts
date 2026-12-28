// Hidden Voice Capture window: opens the mic, cuts speech into clips at pauses, makes each clip's voice print with
// the speaker model (ONNX Runtime Web, one CPU thread, no GPU) and sends clip + print to main, which decides whether
// it's the owner. Explicit .js: this runs as a browser ES module.
import type { VoiceCaptureRecorderApi, VoiceCaptureStartOptions } from '../shared/voice-capture.js';
import { concat, fbank, MEL_BINS, Segmenter, toFloat, VOICEPRINT_RATE } from '../shared/voiceprint.js';
import type { TrackFrameMessage } from '../meeting-recorder/track-worklet.js';

const api = (window as unknown as { voiceCaptureApi: VoiceCaptureRecorderApi }).voiceCaptureApi;
const WORKLET_URL = new URL('../meeting-recorder/track-worklet.js', import.meta.url).href;
const ORT_URL = new URL('../vendor/ort/ort.wasm.min.mjs', import.meta.url).href;

// Minimal shape of the parts of onnxruntime-web used here.
interface OrtTensor {
  data: Float32Array;
}
interface OrtSession {
  run(feeds: Record<string, unknown>): Promise<Record<string, OrtTensor>>;
}
interface Ort {
  env: { wasm: { numThreads: number; wasmBinary?: ArrayBuffer; proxy?: boolean } };
  Tensor: new (type: 'float32', data: Float32Array, dims: number[]) => unknown;
  InferenceSession: { create(model: ArrayBuffer, options?: Record<string, unknown>): Promise<OrtSession> };
}

let ort: Ort | null = null;
let model: OrtSession | null = null;
let modelFile = '';
let context: AudioContext | null = null;
let stream: MediaStream | null = null;
let node: AudioWorkletNode | null = null;
let segmenter = new Segmenter();
let paused = false;
let capturing = false;
/** While set, frames go to the enrollment take instead of the segmenter. */
let take: { frames: Int16Array[]; needed: number; peak: number; done(): void } | null = null;
let queue: Promise<void> = Promise.resolve();

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

async function loadModel(file: string): Promise<OrtSession> {
  if (model && modelFile === file) return model;
  if (!ort) {
    ort = (await import(ORT_URL)) as Ort;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    // fetch() can't read file:// here, so the preload hands over the WebAssembly bytes.
    ort.env.wasm.wasmBinary = await api.wasmBytes();
  }
  // Graph optimizations off: onnxruntime-web 1.22 gave wrong prints for this model with them on (fixed in 1.29,
  // kept off to be safe; it costs a few ms per clip).
  model = await ort.InferenceSession.create(await api.modelBytes(file), { graphOptimizationLevel: 'disabled' });
  modelFile = file;
  return model;
}

async function voiceprint(pcm: Int16Array): Promise<number[]> {
  const { data, frames } = fbank(toFloat(pcm));
  if (frames < 10) throw new Error('clip too short');
  const out = await model!.run({ feats: new ort!.Tensor('float32', data, [1, frames, MEL_BINS]) });
  return Array.from(out.embs!.data);
}

async function openMic(micDeviceId: string | null): Promise<string> {
  if (context) return stream?.getAudioTracks()[0]?.label || 'Microphone';
  const ctx = new AudioContext({ sampleRate: VOICEPRINT_RATE, latencyHint: 'playback' });
  await ctx.audioWorklet.addModule(WORKLET_URL);
  const mic = await navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: micDeviceId ? { exact: micDeviceId } : undefined,
      channelCount: 1,
      // Raw signal, as for dictation, so the clips sound like what the speech models hear.
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  });
  const sink = ctx.createGain();
  sink.gain.value = 0;
  sink.connect(ctx.destination);
  const n = new AudioWorkletNode(ctx, 'track-recorder', { numberOfInputs: 1, numberOfOutputs: 1, channelCountMode: 'max' });
  n.port.onmessage = (event: MessageEvent<TrackFrameMessage>) => {
    if (event.data.type === 'pcm') onFrame(new Int16Array(event.data.pcm), event.data.peak);
  };
  ctx.createMediaStreamSource(mic).connect(n).connect(sink);
  mic.getAudioTracks()[0]?.addEventListener('ended', () => {
    capturing = false;
    void closeMic();
    api.error('the microphone was disconnected');
  });
  if (ctx.state === 'suspended') await ctx.resume();
  context = ctx;
  stream = mic;
  node = n;
  return mic.getAudioTracks()[0]?.label || 'Microphone';
}

async function closeMic(): Promise<void> {
  node?.disconnect();
  stream?.getTracks().forEach((t) => t.stop());
  const ctx = context;
  context = null;
  stream = null;
  node = null;
  await ctx?.close().catch(() => {});
}

function onFrame(frame: Int16Array, peak: number): void {
  if (take) {
    take.frames.push(frame);
    take.peak = Math.max(take.peak, peak);
    let n = 0;
    for (const f of take.frames) n += f.length;
    if (n >= take.needed) take.done();
    return;
  }
  if (!capturing || paused) return;
  const clip = segmenter.push(frame);
  if (!clip) return;
  // One clip at a time; a new one waits for the last print to finish (about 0.2 s each).
  queue = queue.then(async () => {
    if (paused || !capturing) return;
    try {
      const embedding = await voiceprint(clip);
      if (!paused && capturing) api.clip({ pcm: clip.buffer as ArrayBuffer, embedding });
    } catch (err) {
      console.warn(`clip skipped: ${describe(err)}`);
    }
  });
}

api.onStart((options: VoiceCaptureStartOptions) => {
  void (async () => {
    try {
      await loadModel(options.modelPath);
      const micLabel = await openMic(options.micDeviceId);
      segmenter = new Segmenter();
      capturing = true;
      api.started({ micLabel });
    } catch (err) {
      capturing = false;
      await closeMic();
      api.error(`couldn't start: ${describe(err)}`);
    }
  })();
});

api.onStop(() => {
  capturing = false;
  segmenter.reset();
  void closeMic();
});

api.onPause((p) => {
  paused = p;
  // Whatever was being collected when a dictation started is dropped, never saved.
  segmenter.reset();
});

api.onEnroll((options) => {
  void (async () => {
    const wasOpen = context !== null;
    try {
      await loadModel(options.modelPath);
      await openMic(options.micDeviceId);
      const frames: Int16Array[] = [];
      let peak = 0;
      await new Promise<void>((resolve) => {
        take = { frames, needed: options.seconds * VOICEPRINT_RATE, peak: 0, done: resolve };
      }).finally(() => {
        peak = take?.peak ?? 0;
        take = null;
      });
      const pcm = concat(frames);
      api.take({ embedding: await voiceprint(pcm), peak });
    } catch (err) {
      take = null;
      api.error(`couldn't record the take: ${describe(err)}`);
    } finally {
      if (!wasOpen && !capturing) await closeMic();
    }
  })();
});
