import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { cosine, fbank, frameCount, mergeEnrollment, Segmenter } from '../shared/voiceprint';
import type { VoiceCaptureTake } from '../shared/voice-capture';
import { VoiceCaptureService, type CaptureWindow } from '../main/voice-capture/service';
import { CaptureStore, VOICEPRINT_METHOD } from '../main/voice-capture/store';

// --- the voice math -----------------------------------------------------------------------------------------

test('fbank matches kaldi-native-fbank (the training scripts) on a fixed signal', () => {
  const n = 8000;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / 16000;
    x[i] = 0.3 * Math.sin(2 * Math.PI * 220 * t) + 0.2 * Math.sin(2 * Math.PI * 1330 * t + 1) + 0.1 * Math.sin(2 * Math.PI * 3100 * t) * Math.sin(2 * Math.PI * 3 * t);
  }
  const { data, frames } = fbank(x);
  assert.equal(frames, 48);
  assert.equal(frameCount(n), 48);
  // Values from kaldi_native_fbank (dither 0, 80 bins, defaults) with the per-clip mean taken off.
  const at = (f: number, b: number) => data[f * 80 + b]!;
  const want: [number, number, number][] = [
    [10, 0, 1.468], [10, 5, 0.0], [10, 20, -2.609], [10, 40, 0.01], [10, 79, 1.008],
    [40, 3, -0.032], [40, 12, -0.019], [40, 33, 0.0], [40, 60, 0.931], [40, 70, 1.079],
  ];
  for (const [f, b, v] of want) assert.ok(Math.abs(at(f, b) - v) < 0.01, `frame ${f} band ${b}: ${at(f, b)} vs ${v}`);
});

test('cosine: same direction 1, opposite -1, mismatched lengths 0', () => {
  assert.ok(Math.abs(cosine([1, 2, 3], [2, 4, 6]) - 1) < 1e-6);
  assert.ok(Math.abs(cosine([1, 0], [-1, 0]) + 1) < 1e-6);
  assert.equal(cosine([1, 2], [1, 2, 3]), 0);
});

test('mergeEnrollment adds takes and never drops old ones', () => {
  const a = mergeEnrollment(null, [[1, 0, 0], [1, 0.1, 0]], 'desk mic');
  assert.equal(a.clips, 2);
  const b = mergeEnrollment(a, [[0, 1, 0]], 'headset');
  assert.equal(b.clips, 3);
  assert.deepEqual(b.notes, ['desk mic', 'headset']);
  assert.ok(Math.abs(Math.hypot(...b.embedding) - 1) < 1e-5);
});

// --- cutting speech into clips ----------------------------------------------------------------------------------

function frame(amp: number, seed = 1): Int16Array {
  const f = new Int16Array(1600);
  let s = seed;
  for (let i = 0; i < f.length; i++) {
    s = (s * 1103515245 + 12345) >>> 0;
    f[i] = Math.round(((s / 2 ** 32) * 2 - 1) * amp);
  }
  return f;
}

function feed(seg: Segmenter, pattern: [number, number][]): Int16Array[] {
  const clips: Int16Array[] = [];
  let k = 0;
  for (const [amp, n] of pattern) for (let i = 0; i < n; i++) {
    const c = seg.push(frame(amp, ++k));
    if (c) clips.push(c);
  }
  return clips;
}

test('Segmenter keeps a 2 s burst with pre-roll and ignores a 0.5 s blip and steady room noise', () => {
  const clips = feed(new Segmenter(), [[30, 30], [3000, 20], [30, 10], [3000, 5], [30, 20]]);
  assert.equal(clips.length, 1);
  const sec = clips[0]!.length / 16000;
  assert.ok(sec >= 2.3 && sec <= 3.2, `clip ${sec}s`);
});

test('Segmenter cuts long talk at the cap so clips fit training (19.5 s + pre-roll < 20.5 s)', () => {
  // Talk has tiny gaps between words (100 ms here), far shorter than the 0.7 s pause that ends a clip.
  const words: [number, number][] = [];
  for (let i = 0; i < 50; i++) words.push([3000, 8], [30, 1]);
  const clips = feed(new Segmenter(), [[30, 30], ...words]);
  assert.ok(clips.length >= 2);
  for (const c of clips) assert.ok(c.length / 16000 <= 20.5, `clip ${c.length / 16000}s`);
});

test('Segmenter.reset drops a half-collected clip', () => {
  const seg = new Segmenter();
  feed(seg, [[30, 30], [3000, 15]]);
  seg.reset();
  assert.equal(feed(seg, [[30, 20]]).length, 0);
});

// --- the service: when to listen, what to keep -----------------------------------------------------------------

class FakeWindow implements CaptureWindow {
  started = 0;
  stopped = 0;
  paused: boolean[] = [];
  clip: ((pcm: Int16Array, e: number[]) => void) | null = null;
  take: VoiceCaptureTake = { embedding: [1, 0, 0], peak: 0.5 };
  async start() {
    this.started++;
    return { micLabel: 'Test mic' };
  }
  async stop() {
    this.stopped++;
  }
  setPaused(p: boolean) {
    this.paused.push(p);
  }
  async enroll() {
    return this.take;
  }
  onClip(cb: (pcm: Int16Array, e: number[]) => void) {
    this.clip = cb;
  }
  error: ((m: string) => void) | null = null;
  onError(cb: (m: string) => void) {
    this.error = cb;
  }
}

function setup(opts: { model?: boolean; busy?: () => boolean; changed?: () => void; pollMs?: number } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'vc-'));
  const store = new CaptureStore(root);
  if (opts.model !== false) Object.defineProperty(store, 'modelInstalled', { value: () => true });
  const win = new FakeWindow();
  const service = new VoiceCaptureService({
    store,
    window: win,
    busy: opts.busy ?? (() => false),
    micDeviceId: () => null,
    downloadModel: async () => {},
    onChanged: opts.changed ?? (() => {}),
    now: () => new Date(2026, 10, 9, 19, 30, 0),
    place: 'test-pc',
    pollMs: opts.pollMs ?? 10_000,
  });
  return { root, store, win, service };
}

async function enroll(service: VoiceCaptureService, win: FakeWindow, print = [1, 0, 0]) {
  win.take = { embedding: print, peak: 0.4 };
  for (let i = 0; i < 4; i++) await service.enrollTake(7);
  await service.enrollSave();
}

test('stays off until switched on, the model is in and a voice is saved', async () => {
  const { service, win, store } = setup();
  await service.refresh();
  assert.equal(win.started, 0);
  await service.setEnabled(true);
  assert.equal(win.started, 0, 'no voice print yet');
  assert.equal((await service.view()).state, 'needs-enrollment');
  await enroll(service, win);
  assert.equal(win.started, 1);
  assert.equal((await service.view()).state, 'listening');
  assert.equal(store.enrollment()?.clips, 4);
  assert.equal(JSON.parse(readFileSync(path.join(store.root, 'enrollment.json'), 'utf8')).method, VOICEPRINT_METHOD);
  const stops = win.stopped;
  await service.setEnabled(false);
  assert.equal(win.stopped, stops + 1);
  assert.equal((await service.view()).state, 'off');
});

test("keeps the owner's clips, throws away other voices without writing anything", async () => {
  const { service, win, store } = setup();
  await service.setEnabled(true);
  await enroll(service, win, [1, 0, 0]);
  const pcm = new Int16Array(16000 * 2);
  assert.equal(service.onClip(pcm, [0.95, 0.2, 0]), 'kept');
  assert.equal(service.onClip(pcm, [0.2, 0.95, 0]), 'not-you');
  const rows = store.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.place, 'test-pc');
  assert.equal(rows[0]!.mic, 'Test mic');
  assert.ok(existsSync(rows[0]!.path));
  const v = await service.view();
  assert.equal(v.today.clips, 1);
  assert.equal(v.today.rejected, 1);
});

test('strictness changes what is kept', async () => {
  const { service, win } = setup();
  await service.setEnabled(true);
  await enroll(service, win, [1, 0, 0]);
  const pcm = new Int16Array(16000);
  const e = [0.65, 0.76, 0]; // cosine ~0.65
  assert.equal(service.onClip(pcm, e), 'kept');
  await service.setStrictness('strict');
  assert.equal(service.onClip(pcm, e), 'not-you');
});

test('pauses while dictating: clips arriving then are dropped', async () => {
  let dictating = false;
  const { service, win, store } = setup({ busy: () => dictating });
  await service.setEnabled(true);
  await enroll(service, win);
  dictating = true;
  assert.equal(service.onClip(new Int16Array(16000), [1, 0, 0]), 'paused');
  assert.equal(store.rows().length, 0);
});

test('stops at the size cap', async () => {
  const { service, win, store } = setup();
  await service.setEnabled(true);
  await enroll(service, win);
  store.saveConfig({ ...store.config(), maxGb: 0.00001 }); // 10 kB
  assert.equal(service.onClip(new Int16Array(16000 * 2), [1, 0, 0]), 'kept');
  assert.equal(service.onClip(new Int16Array(16000 * 2), [1, 0, 0]), 'full');
});

test('a silent enrollment take is not counted, and saving needs 4 good takes', async () => {
  const { service, win } = setup();
  win.take = { embedding: [1, 0, 0], peak: 0.001 };
  const r = await service.enrollTake(7);
  assert.equal(r.takes, 0);
  await assert.rejects(service.enrollSave(), /at least 4/);
});

test('needs the download first', async () => {
  const { service } = setup({ model: false });
  await assert.rejects(service.enrollTake(7), /Download the voice check/);
});

test('delete clips removes clips and index but keeps the voice print', async () => {
  const { service, win, store } = setup();
  await service.setEnabled(true);
  await enroll(service, win);
  service.onClip(new Int16Array(16000), [1, 0, 0]);
  await service.deleteClips();
  assert.equal(store.rows().length, 0);
  assert.ok(store.enrollment());
});

test('switched off, a dictation causes no work: no change messages, no window', async () => {
  let dictating = false;
  let changes = 0;
  const { service, win } = setup({ busy: () => dictating, changed: () => changes++, pollMs: 5 });
  service.begin();
  await new Promise((r) => setTimeout(r, 30));
  const before = changes;
  for (let i = 0; i < 4; i++) {
    dictating = !dictating;
    await new Promise((r) => setTimeout(r, 20));
  }
  await service.end();
  assert.equal(changes, before);
  assert.equal(win.started, 0);
});

test('totals come from the index, read once, then counted per clip (no folder walk)', async () => {
  const { service, win, store } = setup();
  await service.setEnabled(true);
  await enroll(service, win);
  service.onClip(new Int16Array(16000 * 3), [1, 0, 0]);
  const v = await service.view();
  assert.equal(v.total.clips, 1);
  assert.equal(v.total.minutes, 0.1);
  // A fresh service (next launch) reads the same totals from index.jsonl.
  const again = new VoiceCaptureService({ store, window: new FakeWindow(), busy: () => false, micDeviceId: () => null, downloadModel: async () => {}, onChanged: () => {}, now: () => new Date(2026, 10, 9, 20, 0, 0), pollMs: 10_000 });
  const v2 = await again.view();
  assert.equal(v2.total.clips, 1);
  assert.equal(v2.today.clips, 1);
});

test('a mic error closes the window, so the retry gets a fresh one', async () => {
  const { service, win } = setup();
  await service.setEnabled(true);
  await enroll(service, win);
  const stops = win.stopped;
  win.error!('the microphone was disconnected');
  assert.equal(win.stopped, stops + 1);
  assert.equal((await service.view()).state, 'error');
});

test('teaching the voice is refused while dictating', async () => {
  const { service } = setup({ busy: () => true });
  await assert.rejects(service.enrollTake(7), /Finish dictating/);
});
