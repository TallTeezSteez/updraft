import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { chooseEngine } from '../main/live/choose';
import { cudaRuntimeDir, NemotronEngine, nemotronModelDir, WhisperPiecesEngine } from '../main/live/engines';
import { WhisperServerProvider } from '../main/stt/whisper-server';
import { decodeWav } from '../main/wav';

// The real live engine on real audio. Opt-in, like the other real-engine tests:
//   UPDRAFT_LIVE_TEST=1 UPDRAFT_LIVE_DIR=<folder from setup:live> UPDRAFT_LIVE_TEST_WAV=<16 kHz speech WAV>
//   UPDRAFT_LIVE_TEST_TEXT="words you expect" [UPDRAFT_WHISPER_DIR=<engine copy>] npm test
const on = process.env.UPDRAFT_LIVE_TEST === '1';
const wavFile = process.env.UPDRAFT_LIVE_TEST_WAV ?? '';
const expected = (process.env.UPDRAFT_LIVE_TEST_TEXT ?? '').toLowerCase().split(/\W+/).filter(Boolean);
const exe = path.join(__dirname, '..', '..', 'live-engine', 'target', 'release', process.platform === 'win32' ? 'live-engine.exe' : 'live-engine');
const norm = (t: string) => t.toLowerCase().split(/\W+/).filter(Boolean);

/** Feeds the WAV in 100 ms frames at real speed; returns every text seen with when, and the final text. */
async function stream(engine: { begin(cb: (t: string) => void): { push(p: Buffer): void; stop(): void } }) {
  const { pcm } = decodeWav(readFileSync(wavFile));
  const seen: { at: number; text: string }[] = [];
  const started = Date.now();
  const s = engine.begin((text) => seen.push({ at: Date.now() - started, text }));
  for (let at = 0; at < pcm.length; at += 3200) {
    s.push(pcm.subarray(at, at + 3200));
    const due = started + ((at + 3200) / 32000) * 1000;
    await new Promise((r) => setTimeout(r, Math.max(0, due - Date.now())));
  }
  const released = Date.now() - started;
  s.stop();
  await new Promise((r) => setTimeout(r, 1500));
  return { seen, released, final: seen[seen.length - 1]?.text ?? '' };
}

function checkWords(final: string) {
  const got = new Set(norm(final));
  const missing = expected.filter((w) => !got.has(w));
  assert.ok(missing.length <= Math.ceil(expected.length * 0.1), `missing ${missing.join(', ')} from "${final}"`);
}

for (const provider of ['cuda', 'cpu'] as const) {
  test(`Nemotron (${provider}): words appear while it plays, and the last text matches`, { skip: !on || !existsSync(exe) || (provider === 'cuda' && process.platform === 'darwin') }, async (t) => {
    const model = nemotronModelDir();
    assert.ok(model, 'run setup:live into UPDRAFT_LIVE_DIR first');
    const engine = new NemotronEngine({ exe, modelDir: model, provider, threads: provider === 'cuda' ? 2 : 4, cudaDir: provider === 'cuda' ? cudaRuntimeDir() : null });
    t.after(() => engine.close());
    const info = await engine.start();
    assert.equal(info.provider, provider);
    assert.equal(info.chunkMs, 560);
    const { seen, released, final } = await stream(engine);
    assert.ok(seen.some((s) => s.at < released - 1000 && s.text.length > 0), 'text arrived while the audio was still playing');
    checkWords(final);
    console.log(`# ${provider}: self-test ${info.computeMs.toFixed(0)} ms per chunk; first text at ${seen[0]?.at} ms; ${seen.length} updates`);
  });
}

test('the chooser picks the GPU on this PC, and starts nothing else', { skip: !on || !existsSync(exe) || process.platform === 'darwin' }, async () => {
  const started: string[] = [];
  const c = await chooseEngine({
    hasNvidiaGpu: () => true,
    exe: () => exe,
    modelDir: () => nemotronModelDir(),
    cudaDir: () => cudaRuntimeDir(),
    startNemotron: async (provider, cudaDir) => {
      started.push(provider);
      const engine = new NemotronEngine({ exe, modelDir: nemotronModelDir()!, provider, threads: 2, cudaDir });
      return { engine, info: await engine.start() };
    },
    startPieces: async () => {
      throw new Error('should not be needed');
    },
  });
  await c.engine.close();
  assert.deepEqual(started, ['cuda']);
  assert.equal(c.engine.kind, 'nemotron-cuda');
});

test('Whisper pieces (the fallback): words appear while it plays', { skip: !on || !process.env.UPDRAFT_WHISPER_DIR }, async (t) => {
  const stt = new WhisperServerProvider({ label: 'live-test', model: null, language: 'en', threads: 2, lowPriority: true });
  const engine = new WhisperPiecesEngine(stt, { everyMs: 500 });
  t.after(() => engine.close());
  await engine.start();
  const { seen, released, final } = await stream(engine);
  assert.ok(seen.some((s) => s.at < released - 1000 && s.text.length > 0), 'text arrived while the audio was still playing');
  checkWords(final);
});
