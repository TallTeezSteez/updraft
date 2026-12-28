#!/usr/bin/env node
// Sets Voice Capture up for a Dictation Guard run without anyone reading lines out loud, then puts it back.
//
//   node scripts/voice-capture-guard.mjs on     saves the current capture files, then: downloads the voice check if
//                                              missing, makes a voice print from up to 6 Voice Test recordings and
//                                              switches capture on (so the guard measures it listening)
//   node scripts/voice-capture-guard.mjs off    puts config.json and enrollment.json back exactly as they were
//
// Needs `npm run build` first (it uses dist/). Clips it keeps during the guard are real clips of the owner's voice in the
// usual folder; nothing else is written. Never run on someone else's computer.
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { appDataFolder, dotPiece } from './data-folders.mjs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = dotPiece('capture');
const save = path.join(root, '.guard-backup');
const MODEL = {
  file: 'wespeaker_en_voxceleb_CAM++.onnx',
  url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/wespeaker_en_voxceleb_CAM++.onnx',
  sha256: 'c46fad10b5f81e1aa4a60c162714208577093655076c5450f8c469e522ec54ef',
};
const FILES = ['config.json', 'enrollment.json'];

function appData() {
  return appDataFolder();
}

async function ensureModel() {
  const dest = path.join(root, 'models', MODEL.file);
  if (existsSync(dest)) return dest;
  mkdirSync(path.dirname(dest), { recursive: true });
  const res = await fetch(MODEL.url, { headers: { 'User-Agent': 'Updraft' } });
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(`${dest}.partial`));
  const hash = createHash('sha256').update(readFileSync(`${dest}.partial`)).digest('hex');
  if (hash !== MODEL.sha256) {
    rmSync(`${dest}.partial`, { force: true });
    throw new Error('download damaged (SHA-256 mismatch)');
  }
  renameSync(`${dest}.partial`, dest);
  return dest;
}

function wavPcm(file) {
  const b = readFileSync(file);
  let o = 12;
  while (o + 8 <= b.length) {
    const id = b.toString('ascii', o, o + 4);
    const size = b.readUInt32LE(o + 4);
    if (id === 'data') return new Int16Array(b.buffer.slice(b.byteOffset + o + 8, b.byteOffset + o + 8 + size));
    o += 8 + size + (size % 2);
  }
  throw new Error(`no audio in ${file}`);
}

async function on() {
  mkdirSync(save, { recursive: true });
  for (const f of FILES) {
    const p = path.join(root, f);
    if (existsSync(p)) copyFileSync(p, path.join(save, f));
    else writeFileSync(path.join(save, `${f}.absent`), '');
  }
  const modelPath = await ensureModel();
  const R = path.join(repo, 'dist', 'renderer');
  const ort = await import(pathToFileURL(path.join(R, 'vendor', 'ort', 'ort.wasm.min.mjs')).href);
  const vp = await import(pathToFileURL(path.join(R, 'shared', 'voiceprint.js')).href);
  ort.env.wasm.numThreads = 1;
  const w = readFileSync(path.join(R, 'vendor', 'ort', 'ort-wasm-simd-threaded.wasm'));
  ort.env.wasm.wasmBinary = w.buffer.slice(w.byteOffset, w.byteOffset + w.byteLength);
  const m = readFileSync(modelPath);
  const sess = await ort.InferenceSession.create(m.buffer.slice(m.byteOffset, m.byteOffset + m.byteLength), { graphOptimizationLevel: 'disabled' });
  const vt = path.join(appData(), 'voice-test');
  const samples = existsSync(path.join(vt, 'samples.json')) ? JSON.parse(readFileSync(path.join(vt, 'samples.json'), 'utf8')) : [];
  const takes = [];
  for (const s of samples) {
    const f = path.join(vt, 'audio', `${s.id}.wav`);
    if (!existsSync(f) || statSync(f).size < 16000 * 2 * 2) continue;
    const { data, frames } = vp.fbank(vp.toFloat(wavPcm(f)));
    const r = await sess.run({ feats: new ort.Tensor('float32', data, [1, frames, vp.MEL_BINS]) });
    takes.push(Array.from(r.embs.data));
    if (takes.length >= 6) break;
  }
  if (takes.length < 2) throw new Error('need at least 2 Voice Test recordings of 2 s or more to make a voice print');
  const e = vp.mergeEnrollment(null, takes, `guard: ${takes.length} Voice Test clips`);
  writeFileSync(path.join(root, 'enrollment.json'), JSON.stringify({ ...e, method: 'campp-fbank-cmn-v1' }));
  const cfg = existsSync(path.join(root, 'config.json')) ? JSON.parse(readFileSync(path.join(root, 'config.json'), 'utf8')) : {};
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ strictness: 'normal', maxGb: 20, ...cfg, enabled: true }));
  console.log(`Voice Capture on for the guard (voice print from ${takes.length} Voice Test clips). Undo: node scripts/voice-capture-guard.mjs off`);
}

function off() {
  if (!existsSync(save)) return console.log('Nothing to put back.');
  for (const f of FILES) {
    const p = path.join(root, f);
    if (existsSync(path.join(save, `${f}.absent`))) rmSync(p, { force: true });
    else if (existsSync(path.join(save, f))) copyFileSync(path.join(save, f), p);
  }
  rmSync(save, { recursive: true, force: true });
  console.log('Voice Capture settings and voice print put back as they were.');
}

const cmd = process.argv[2];
if (cmd === 'on') await on();
else if (cmd === 'off') off();
else console.log('Usage: node scripts/voice-capture-guard.mjs on|off');
