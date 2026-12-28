import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { cudaRuntimeDir } from '../main/live/engines';
import { AUDIO_DIR } from '../main/meetings/library';
import { SortformerSeparator, speakerModelPath } from '../main/meetings/speakers';
import { TrackWriter } from '../main/meetings/track-writer';
import { decodeWav } from '../main/wav';
import { tempDir } from './helpers';

// The real speaker engine (live-engine --diarize, Nemotron-3 Diarization) on recorded test audio. Opt-in:
//   UPDRAFT_SPEAKERS_TEST=1 UPDRAFT_LIVE_DIR=<folder with nemotron-3-diarization (and cuda)>
//   UPDRAFT_SPEAKERS_TEST_WAV=<16 kHz mono WAV with N people> UPDRAFT_SPEAKERS_TEST_COUNT=N npm test
const on = process.env.UPDRAFT_SPEAKERS_TEST === '1';
const exe = path.join(__dirname, '..', '..', 'live-engine', 'target', 'release', process.platform === 'win32' ? 'live-engine.exe' : 'live-engine');

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => (statSync(path.join(dir, f)).isDirectory() ? filesUnder(path.join(dir, f)).map((g) => `${f}/${g}`) : [f]));
}

for (const provider of ['cuda', 'cpu'] as const) {
  test(`real speaker labels (${provider}): finds the people in a recording, and writes nothing`, { skip: !on || (provider === 'cuda' && process.platform === 'darwin'), timeout: 5 * 60_000 }, async (t) => {
    const model = speakerModelPath();
    assert.ok(model, 'the speaker model is installed in UPDRAFT_LIVE_DIR');
    const cuda = provider === 'cuda' ? cudaRuntimeDir() : null;
    if (provider === 'cuda') assert.ok(cuda, 'the CUDA runtime is installed in UPDRAFT_LIVE_DIR');
    const folder = tempDir(t);
    mkdirSync(path.join(folder, AUDIO_DIR));
    const { pcm, sampleRate } = decodeWav(readFileSync(process.env.UPDRAFT_SPEAKERS_TEST_WAV ?? ''));
    const w = new TrackWriter(path.join(folder, AUDIO_DIR), 'them', sampleRate);
    for (let at = 0; at < pcm.length; at += sampleRate * 2 * 30) w.write(pcm.subarray(at, at + sampleRate * 2 * 30));
    w.close();
    const before = filesUnder(folder);
    const sep = new SortformerSeparator({ exe, model: model!, cudaDir: cuda });
    const segments = await sep.separate(folder, 'them', sampleRate);
    const people = new Set(segments.map((s) => s.speaker));
    assert.equal(people.size, Number(process.env.UPDRAFT_SPEAKERS_TEST_COUNT ?? 2));
    assert.ok(segments.every((s) => Object.keys(s).sort().join() === 'end,speaker,start'), 'only time ranges and numbers come back');
    assert.deepEqual(filesUnder(folder), before, 'no file was written: no voice fingerprints are saved');
  });
}
