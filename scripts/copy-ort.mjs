#!/usr/bin/env node
// Copies the vendor files the renderer pages load: the three ONNX Runtime Web files Voice Capture needs into dist/renderer/vendor/ort/ (the full npm package is
// ~150 MB; the app ships only these ~14 MB). Run by `npm run build` and by both packaging scripts after tsc.
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const from = path.join(repo, 'node_modules', 'onnxruntime-web', 'dist');
const to = path.join(repo, 'dist', 'renderer', 'vendor', 'ort');
const FILES = ['ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm'];
if (!existsSync(from)) {
  console.error('onnxruntime-web is missing: run npm ci (Voice Capture needs it).');
  process.exit(1);
}
mkdirSync(to, { recursive: true });
for (const f of FILES) copyFileSync(path.join(from, f), path.join(to, f));

