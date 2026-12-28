import type { RecorderApi, RecorderOptions } from '../shared/recorder-protocol';
import type { FlushedMessage, PcmFrameMessage } from './pcm-worklet';
import { pickMic } from '../shared/mic-pick.js';

const api = (window as unknown as { recorderApi: RecorderApi }).recorderApi;

const SAMPLE_RATE = 16_000;
const WORKLET_URL = new URL('./pcm-worklet.js', import.meta.url).href;
/** Frames are 100 ms; in warm mode this much audio from just before the hotkey is kept. */
const PREROLL_FRAMES = 3;

interface Pipeline {
  stream: MediaStream;
  source: MediaStreamAudioSourceNode;
  node: AudioWorkletNode;
  sink: GainNode;
  deviceLabel: string;
}

let context: AudioContext | null = null;
let pipeline: Pipeline | null = null;
let opening: Promise<Pipeline> | null = null;
let options: RecorderOptions = { deviceId: null, warm: false };
/** Recent frames captured while idle (warm mode only). */
let preroll: PcmFrameMessage[] = [];
/** Session currently receiving audio. */
let activeId: string | null = null;
/** A start() still acquiring the mic, and whether a stop arrived meanwhile. */
let starting: { id: string; stopRequested: boolean } | null = null;
let flushWaiter: (() => void) | null = null;
/** The mic to open when none is chosen and Bluetooth is avoided; worked out ahead so a start doesn't wait for it. */
let resolvedDevice: Promise<string | undefined> | null = null;

function deviceToOpen(): Promise<string | undefined> {
  if (options.deviceId) return Promise.resolve(options.deviceId);
  if (!options.avoidBluetooth) return Promise.resolve(undefined);
  resolvedDevice ??= navigator.mediaDevices
    .enumerateDevices()
    .then((all) => pickMic(all.filter((d) => d.kind === 'audioinput')))
    .catch(() => undefined);
  return resolvedDevice;
}

async function ensureContext(): Promise<AudioContext> {
  if (!context) {
    // The browser resamples the mic to this rate for us.
    context = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
    await context.audioWorklet.addModule(WORKLET_URL);
  }
  if (context.state === 'suspended') await context.resume();
  return context;
}

function onWorkletMessage(event: MessageEvent<PcmFrameMessage | FlushedMessage>): void {
  const msg = event.data;
  if (msg.type === 'flushed') {
    flushWaiter?.();
    return;
  }
  if (activeId) {
    api.chunk(activeId, msg.pcm, msg.peak);
  } else if (options.warm) {
    preroll.push(msg);
    if (preroll.length > PREROLL_FRAMES) preroll.shift();
  }
}

async function openPipeline(): Promise<Pipeline> {
  const [ctx, deviceId] = await Promise.all([ensureContext(), deviceToOpen()]);
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      channelCount: 1,
      // Raw signal: speech models do better without browser voice processing.
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  });
  const source = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'pcm-recorder', { numberOfInputs: 1, numberOfOutputs: 1 });
  // Keep the node in a graph that reaches the destination so it is always processed, but silent.
  const sink = ctx.createGain();
  sink.gain.value = 0;
  source.connect(node).connect(sink).connect(ctx.destination);
  node.port.onmessage = onWorkletMessage;

  const track = stream.getAudioTracks()[0];
  const p: Pipeline = { stream, source, node, sink, deviceLabel: track?.label ?? 'unknown' };
  // Unplugged mic: drop the pipeline; the next start (or warm reopen) acquires a new one.
  track?.addEventListener('ended', () => {
    if (pipeline === p) {
      console.warn('microphone disconnected');
      void closePipeline();
    }
  });
  return p;
}

async function getPipeline(): Promise<Pipeline> {
  if (pipeline) return pipeline;
  opening ??= openPipeline().finally(() => (opening = null));
  pipeline = await opening;
  return pipeline;
}

async function closePipeline(): Promise<void> {
  const p = pipeline;
  pipeline = null;
  preroll = [];
  if (!p) return;
  p.source.disconnect();
  p.node.disconnect();
  p.sink.disconnect();
  p.stream.getTracks().forEach((t) => t.stop());
}

/** Drain the worklet's partial frame (it's delivered to the active session). */
function flush(p: Pipeline): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, 500);
    function done() {
      clearTimeout(timer);
      flushWaiter = null;
      resolve();
    }
    flushWaiter = done;
    p.node.port.postMessage('flush');
  });
}

async function start(id: string): Promise<void> {
  if (activeId) await stop(activeId);
  starting = { id, stopRequested: false };
  let p: Pipeline;
  try {
    p = await getPipeline();
  } catch (err) {
    starting = null;
    api.error(id, err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    return;
  }
  if (starting?.id !== id || starting.stopRequested) {
    starting = null;
    if (!options.warm) await closePipeline();
    api.stopped(id);
    return;
  }
  starting = null;
  for (const frame of preroll) api.chunk(id, frame.pcm, frame.peak);
  preroll = [];
  activeId = id;
  api.started({ id, sampleRate: context?.sampleRate ?? SAMPLE_RATE, deviceLabel: p.deviceLabel });
}

async function stop(id: string): Promise<void> {
  if (activeId === id) {
    if (pipeline) await flush(pipeline);
    activeId = null;
    api.stopped(id); // Main can start on the text now; the mic closes right after.
    if (!options.warm) await closePipeline();
  } else if (starting?.id === id) {
    starting.stopRequested = true;
  } else {
    api.stopped(id); // Nothing running for this id; let main move on.
  }
}

async function configure(next: RecorderOptions): Promise<void> {
  const changed = next.deviceId !== options.deviceId || next.warm !== options.warm || next.avoidBluetooth !== options.avoidBluetooth;
  options = next;
  resolvedDevice = null;
  // Load the audio engine now, so even with the mic closed between dictations a start only has to open the mic.
  void ensureContext().catch((err) => console.warn(`audio engine not ready yet: ${String(err)}`));
  if (options.avoidBluetooth) void deviceToOpen();
  if (!changed || activeId) return; // A device change mid-recording applies to the next one.
  await closePipeline();
  if (options.warm) {
    try {
      await getPipeline();
    } catch (err) {
      api.error('', `could not open microphone: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
    }
  }
}

// AirPods connected or removed: work out the mic again (and reopen a warm one on the right device).
navigator.mediaDevices.addEventListener('devicechange', () => {
  resolvedDevice = null;
  if (!options.avoidBluetooth || options.deviceId) return;
  void deviceToOpen();
  if (options.warm && !activeId && pipeline) void closePipeline().then(() => getPipeline().catch(() => undefined));
});

api.onConfigure((o) => void configure(o));
api.onStart((id) => void start(id));
api.onStop((id) => void stop(id));
