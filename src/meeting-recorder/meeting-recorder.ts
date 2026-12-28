// Explicit .js: this runs as a browser ES module, which needs the real file name.
import type { MeetingRecorderApi, MeetingRecorderOptions, TrackId } from '../shared/meetings.js';
import type { TrackFlushedMessage, TrackFrameMessage } from './track-worklet.js';

const api = (window as unknown as { meetingRecorderApi: MeetingRecorderApi }).meetingRecorderApi;

const SAMPLE_RATE = 16_000;
const WORKLET_URL = new URL('./track-worklet.js', import.meta.url).href;

interface Track {
  id: TrackId;
  stream: MediaStream;
  source: MediaStreamAudioSourceNode;
  node: AudioWorkletNode;
}

let context: AudioContext | null = null;
let tracks: Track[] = [];
let sink: GainNode | null = null;
let running = false;

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/** The computer's audio via Windows loopback (main grants it in setDisplayMediaRequestHandler). */
async function systemAudioStream(): Promise<MediaStream> {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  // Only the sound is wanted; drop the screen video right away.
  for (const t of stream.getVideoTracks()) {
    t.stop();
    stream.removeTrack(t);
  }
  if (stream.getAudioTracks().length === 0) throw new Error('no audio track');
  return stream;
}

function addTrack(ctx: AudioContext, id: TrackId, stream: MediaStream): Track {
  const source = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'track-recorder', { numberOfInputs: 1, numberOfOutputs: 1, channelCountMode: 'max' });
  node.port.onmessage = (event: MessageEvent<TrackFrameMessage | TrackFlushedMessage>) => {
    if (event.data.type === 'pcm' && running) api.chunk(id, event.data.pcm, event.data.peak);
  };
  source.connect(node).connect(sink!);
  stream.getAudioTracks()[0]?.addEventListener('ended', () => {
    if (running) api.error(id === 'you' ? 'Microphone disconnected; recording continues with silence' : 'Computer audio stopped');
  });
  return { id, stream, source, node };
}

async function start(options: MeetingRecorderOptions): Promise<void> {
  try {
    const ctx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'playback' });
    context = ctx;
    await ctx.audioWorklet.addModule(WORKLET_URL);
    // Nodes must reach the destination to be processed; a zero gain keeps them silent.
    sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);

    const mic = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: options.micDeviceId ? { exact: options.micDeviceId } : undefined,
        channelCount: 1,
        // Raw signal, as for dictation: speech models do better without browser voice processing.
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    let system: MediaStream | null = null;
    let warning: string | null = null;
    if (options.systemAudio) {
      try {
        system = await systemAudioStream();
      } catch (err) {
        warning = `Computer audio unavailable (${describe(err)}); recording your mic only`;
      }
    } else {
      warning = 'Computer audio capture is not supported on this system; recording your mic only';
    }

    // Report the start before any audio flows, so main has its files ready for the first chunk.
    api.started({
      sampleRate: ctx.sampleRate,
      micLabel: mic.getAudioTracks()[0]?.label || 'Microphone',
      systemAudio: system !== null,
      warning,
    });
    running = true;
    tracks = [addTrack(ctx, 'you', mic)];
    if (system) tracks.push(addTrack(ctx, 'them', system));
    if (ctx.state === 'suspended') await ctx.resume();
  } catch (err) {
    await teardown();
    api.error(`could not start: ${describe(err)}`);
  }
}

function flush(node: AudioWorkletNode): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 500);
    const previous = node.port.onmessage;
    node.port.onmessage = (event: MessageEvent<TrackFrameMessage | TrackFlushedMessage>) => {
      if (event.data.type === 'flushed') {
        clearTimeout(timer);
        resolve();
      } else {
        previous?.call(node.port, event);
      }
    };
    node.port.postMessage('flush');
  });
}

async function teardown(): Promise<void> {
  running = false;
  for (const t of tracks) {
    t.source.disconnect();
    t.node.disconnect();
    t.stream.getTracks().forEach((s) => s.stop());
  }
  tracks = [];
  sink = null;
  const ctx = context;
  context = null;
  await ctx?.close().catch(() => {});
}

async function stop(): Promise<void> {
  await Promise.all(tracks.map((t) => flush(t.node)));
  await teardown();
  api.stopped();
}

api.onStart((options) => void start(options));
api.onStop(() => void stop());
