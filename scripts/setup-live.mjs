// Live dictation's files, into %USERPROFILE%\.updraft\live (outside the project and OneDrive; override with
// UPDRAFT_LIVE_DIR). Every download is pinned to a SHA-256 and rejected on mismatch.
//
//   node scripts/setup-live.mjs            Nemotron model, plus NVIDIA's CUDA 13 runtime if an NVIDIA GPU is present
//   node scripts/setup-live.mjs --cpu      the model only (Nemotron on the CPU, or Whisper pieces if too slow)
//   node scripts/setup-live.mjs --speakers only the speaker-label model (Settings → Meetings → Speaker labels):
//                                          NVIDIA Nemotron-3 Diarization (Sortformer v3), 402 MB, OpenMDW-1.1.
//                                          It uses the CUDA runtime above if it's installed, otherwise the CPU.
//   node scripts/setup-live.mjs --languages only Nemotron 3.5 multilingual (Settings → Speaking → Live dictation in other
//                                          languages), about 2.6 GB, OpenMDW-1.1. Same pinned parakeet-rs commit 664cc742.
//   node scripts/setup-live.mjs --fluid    only Fluid Speech Pro (Settings → Speaking → Speech engine), 801 MB, CC BY 4.0:
//                                          "Fluid Speech Pro by FluidVoice", int8 ONNX export, pinned to commit fa588e9f.
//
// What it downloads (about 2.5 GB, plus about 1.1 GB of NVIDIA runtime on a GPU PC):
//   NVIDIA Nemotron Speech Streaming (en, 0.6B), ONNX export used by parakeet-rs (huggingface.co/altunenes/parakeet-rs,
//   pinned to commit 664cc742). The model is NVIDIA's, under the NVIDIA Open Model License; that license is
//   written next to it as LICENSE-NOTICE.txt.
//   NVIDIA CUDA 13 runtime, cuBLAS, cuFFT, NVRTC and cuDNN 9 DLLs, from NVIDIA's own wheels on PyPI (NVIDIA's
//   redistributable runtime libraries). Only the DLLs are kept.
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dotPiece } from './data-folders.mjs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const LIVE = process.env.UPDRAFT_LIVE_DIR ?? dotPiece('live');
const TAR = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
const HF = 'https://huggingface.co/altunenes/parakeet-rs/resolve/664cc742197053fa11afd12f5100749fb8000181/nemotron-speech-streaming-en-0.6b';
const MODEL_DIR = 'nemotron-speech-streaming-en-0.6b';
const MODEL_FILES = {
  'config.json': 'c0e8b98c0f25182930e69ef35dbd71452d44fc2113d36d0bfe5bfa272fa6c950',
  'tokenizer.model': '07d4e5a63840a53ab2d4d106d2874768143fb3fbdd47938b3910d2da05bfb0a9',
  'decoder_joint.onnx': '637bac59ac84100896c30cee6b5d9493977460abcc997f3ce52c3122ff4b1bd5',
  'encoder.onnx': 'ac093bfc3f8d01355bc0860a94bed02a2f4db2bc1417c76b45c3b507d82f4d28',
  'encoder.onnx.data': '992b42cb1deaca0b4758ab00dbb87f05065a32150c001c898f40287134387bac',
};
const PY = 'https://files.pythonhosted.org/packages';
const CUDA_WHEELS = [
  { name: 'cuda-runtime 13.4.92', url: `${PY}/86/00/d5436004268f049214193659ebc36550b5ef3925c3d13b4cc980e13be6f5/nvidia_cuda_runtime-13.4.92-py3-none-win_amd64.whl`, sha256: '08dca5e4aba480c2fd5b55075c0fa71b84ef9dcf0521f2d58baa14a803a7311c' },
  { name: 'cublas 13.8.0.4', url: `${PY}/a3/df/f1246959833e2c437db8be3e5b477f66b87f8817821ed40de6c7561c9a36/nvidia_cublas-13.8.0.4-py3-none-win_amd64.whl`, sha256: '8c5494423bb8a46822cb6b0cb95d7fa4be2d7b96a31155dff083839ec8297910' },
  { name: 'cufft 12.4.0.43', url: `${PY}/7b/cc/be7fe31058127336a66c88414a2ecc6beecf680baf85994a43eaf292b202/nvidia_cufft-12.4.0.43-py3-none-win_amd64.whl`, sha256: '4ff7075f2d0b5f69291f70938d37a86ec632cbe5747184c74ba1f50f17accacc' },
  { name: 'cuda-nvrtc 13.4.92', url: `${PY}/64/5b/aa91896f64444eff1dd7f189f4db05046c7f0ba08c0f531283c1c1aac581/nvidia_cuda_nvrtc-13.4.92-py3-none-win_amd64.whl`, sha256: '6af7ac5372920f6a7a560d0699348560fe44cb52c1d722d6afd3119f8af948c4' },
  { name: 'cudnn 9.28.0.42', url: `${PY}/51/d6/dc4820f46f192e566f3e589e166fc7600acce5b0a09681cf25cdef20acfc/nvidia_cudnn_cu13-9.28.0.42-py3-none-win_amd64.whl`, sha256: 'fdddb1a8be28b5c95893bb1646822c53b3cf4a762e957c74ee1dd8f411993f05' },
];

const SPEAKERS_HF = 'https://huggingface.co/altunenes/parakeet-rs/resolve/664cc742197053fa11afd12f5100749fb8000181/nemotron-3-diarization';
const SPEAKERS_DIR = 'nemotron-3-diarization';
const SPEAKERS_FILES = {
  'nemotron3_diar_v3.onnx': 'c32d6056f1ca52bdd50a74e1e7c66d91e5147bc29f19ffa4c39cbe5452397d15',
  LICENSE: '14cf93aed5ee7c72516170ecb65fb6d7e54ef19217d328c8b00b78eaf61c8b36',
};
const SPEAKERS_NOTICE = `NVIDIA Nemotron-3 Diarization (Streaming Sortformer v3), used for Updraft's automatic speaker labels.
Licensed by NVIDIA Corporation under the OpenMDW License 1.1 (the LICENSE file next to this one).
Model card: https://huggingface.co/nvidia/Nemotron-3-Diarization
This ONNX file is the export used by parakeet-rs (https://huggingface.co/altunenes/parakeet-rs, commit 664cc742).
Downloaded by Updraft's setup:live --speakers for use on this PC; it is not part of Updraft and is not redistributed by it.
`;

const MULTI_HF = 'https://huggingface.co/altunenes/parakeet-rs/resolve/664cc742197053fa11afd12f5100749fb8000181/nemotron-3.5-asr-streaming-0.6b-onnx';
const MULTI_DIR = 'nemotron-3.5-asr-streaming-0.6b-onnx';
const MULTI_FILES = {
  'config.json': 'd538922d70151e2a0bc1153d8e02cdf341d8d059d1e33ab4365cdb1a958c3fcc',
  'tokenizer.model': 'ce3895e40806f02a26c3a225161b96ef682d6c0054bae32a245dec4258d7d291',
  'decoder_joint.onnx': 'a4258dfb3a4c5c15ef3ff7e52483bf9b4fcf721ae5a8d2dac777178e8fa39252',
  'encoder.onnx': '487519292b5b12178442dabc9ad5803f859354680ec929140d4027dceb16a20d',
  'encoder.onnx.data': '1cdddec47b0570170183716dff74df8ca827facb41b11302ebdd479616171988',
};
const MULTI_NOTICE = `NVIDIA Nemotron 3.5 ASR Streaming (nemotron-3.5-asr-streaming-0.6b), used for Updraft's live preview in languages other than English.
Licensed by NVIDIA Corporation under the OpenMDW License 1.1: https://openmdw.ai/license/1-1/
Model card: https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b
These ONNX files are the export used by parakeet-rs (https://huggingface.co/altunenes/parakeet-rs, commit 664cc742).
Downloaded by Updraft's setup:live --languages for use on this PC; they are not part of Updraft and are not redistributed by it.
`;

const FLUID_HF = 'https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-onnx/resolve/fa588e9f87f1b9ad0ca2e2d8f7eaf84dc3803581';
const FLUID_DIR = 'fluid-speech-pro-onnx';
// Each .data file sits next to its graph under the same name: the graph finds its weights by that name.
const FLUID_FILES = {
  'encoder-model.int8.onnx': '07ad77459bd3bb165c2c53e978ed1dfd64c6e129b18af2ec5ee38343be1d4451',
  'encoder-model.int8.onnx.data': 'd2f8bfbb1fa399f207cde85aa3fabee0d67f6730cb31cbf31832c10de69f9c3c',
  'decoder_joint-model.int8.onnx': '59e3ff4b22b6629bc5a23e627daff7697ec232d2d4e6de50597c907f4038bd29',
  'decoder_joint-model.int8.onnx.data': '3c7a1e90be06acc16d858b989700cdb51f761c6129a45b0bdc0378f2b40a28a4',
  'vocab.txt': 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d',
  'config.json': '21565538716b1cb134a096e3df9fa3f27f0470bc09c596d9faa578dc27d945d5',
  LICENSE: '9ba9550ad48438d0836ddab3da480b3b69ffa0aac7b7878b5a0039e7ab429411',
  NOTICE: 'fb46bca8b337792a755ec6c77e0e33ebd27d181f46540e4b88382d179942625c',
};
const FLUID_NOTICE = `Fluid Speech Pro by FluidVoice (fluid-speech-pro-onnx, int8), used for Updraft's final dictation text when you choose it.
Licensed by FluidVoice under Creative Commons Attribution 4.0 (CC BY 4.0), the LICENSE file next to this one.
Built on NVIDIA Parakeet TDT 0.6B v3 and Moondream Parakeet Ultra, both CC BY 4.0 (see NOTICE).
Credit: "Fluid Speech Pro by FluidVoice. Built on NVIDIA Parakeet TDT 0.6B v3 and Moondream Parakeet Ultra."
Model card: https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-onnx (commit fa588e9f).
Downloaded by Updraft's setup:live --fluid for use on this PC; it is not part of Updraft and is not redistributed by it.
`;

const MODEL_NOTICE = `NVIDIA Nemotron Speech Streaming (nemotron-speech-streaming-en-0.6b)
Licensed by NVIDIA Corporation under the NVIDIA Open Model License.
https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/
Model card: https://huggingface.co/nvidia/nemotron-speech-streaming-en-0.6b
These ONNX files are the export used by parakeet-rs (https://huggingface.co/altunenes/parakeet-rs, commit 664cc742).
Downloaded by Updraft's setup:live for use on this PC; they are not part of Updraft and are not redistributed by it.
`;

async function sha256Of(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

async function download(url, dest, expected) {
  if (existsSync(dest) && (await sha256Of(dest)) === expected) {
    console.log(`  already have ${path.basename(dest)}`);
    return;
  }
  console.log(`  downloading ${path.basename(dest)}`);
  const res = await fetch(url, { headers: { 'User-Agent': 'updraft-setup' } });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const tmp = `${dest}.partial`;
  const hash = createHash('sha256');
  let received = 0;
  let lastDecile = 0;
  const body = Readable.fromWeb(res.body);
  body.on('data', (chunk) => {
    hash.update(chunk);
    received += chunk.length;
    const decile = total ? Math.floor((received / total) * 10) : 0;
    if (decile > lastDecile) {
      console.log(`    ${decile * 10}% of ${(total / 1e6).toFixed(0)} MB`);
      lastDecile = decile;
    }
  });
  await pipeline(body, createWriteStream(tmp));
  const actual = hash.digest('hex');
  if (actual !== expected) {
    rmSync(tmp, { force: true });
    throw new Error(`SHA-256 mismatch for ${path.basename(dest)}: expected ${expected}, got ${actual}`);
  }
  renameSync(tmp, dest);
  console.log(`  verified ${path.basename(dest)} (sha256 ${actual.slice(0, 12)}...)`);
}

function dllsIn(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...dllsIn(full));
    else if (entry.toLowerCase().endsWith('.dll')) out.push(full);
  }
  return out;
}

async function speakers() {
  const dir = path.join(LIVE, SPEAKERS_DIR);
  mkdirSync(dir, { recursive: true });
  console.log(`Speaker labels: NVIDIA Nemotron-3 Diarization (Sortformer v3, 402 MB) -> ${dir}`);
  for (const [file, sha] of Object.entries(SPEAKERS_FILES)) await download(`${SPEAKERS_HF}/${file}`, path.join(dir, file), sha);
  writeFileSync(path.join(dir, 'LICENSE-NOTICE.txt'), SPEAKERS_NOTICE);
  const cuda = existsSync(path.join(LIVE, 'cuda', 'cudnn64_9.dll'));
  console.log(`\nDone. It runs on ${cuda ? 'your NVIDIA GPU (the CUDA runtime is already installed)' : 'the CPU (run setup:live without --speakers to add the NVIDIA runtime)'}.`);
  console.log('Turn on Settings → Meetings → Speaker labels.');
}

async function languages() {
  const dir = path.join(LIVE, MULTI_DIR);
  mkdirSync(dir, { recursive: true });
  console.log(`Live preview, other languages: NVIDIA Nemotron 3.5 ASR Streaming (multilingual, about 2.6 GB) -> ${dir}`);
  for (const [file, sha] of Object.entries(MULTI_FILES)) await download(`${MULTI_HF}/${file}`, path.join(dir, file), sha);
  writeFileSync(path.join(dir, 'LICENSE-NOTICE.txt'), MULTI_NOTICE);
  console.log('\nDone. Turn on Settings → Speaking → Live dictation in other languages.');
}

async function fluid() {
  const dir = path.join(LIVE, FLUID_DIR);
  mkdirSync(dir, { recursive: true });
  console.log(`Fluid Speech Pro by FluidVoice (int8, 801 MB) -> ${dir}`);
  for (const [file, sha] of Object.entries(FLUID_FILES)) await download(`${FLUID_HF}/${file}`, path.join(dir, file), sha);
  writeFileSync(path.join(dir, 'LICENSE-NOTICE.txt'), FLUID_NOTICE);
  console.log('\nDone. Choose it in Settings → Speaking → Speech engine. Whisper stays the way back.');
}

async function main() {
  if (process.argv.includes('--speakers')) return speakers();
  if (process.argv.includes('--fluid')) return fluid();
  if (process.argv.includes('--languages')) return languages();
  const gpu = !process.argv.includes('--cpu') && spawnSync('nvidia-smi', ['-L'], { stdio: 'ignore' }).status === 0;
  const modelDir = path.join(LIVE, MODEL_DIR);
  mkdirSync(modelDir, { recursive: true });
  console.log(`Model: NVIDIA Nemotron Speech Streaming (English, 560 ms chunks) -> ${modelDir}`);
  for (const [file, sha] of Object.entries(MODEL_FILES)) await download(`${HF}/${file}`, path.join(modelDir, file), sha);
  writeFileSync(path.join(modelDir, 'LICENSE-NOTICE.txt'), MODEL_NOTICE);

  if (!gpu) {
    console.log('\nNo NVIDIA GPU (or --cpu): skipped the CUDA runtime. Live dictation uses the CPU if it keeps up, otherwise Whisper pieces.');
  } else {
    const downloads = path.join(LIVE, 'downloads');
    const cuda = path.join(LIVE, 'cuda');
    mkdirSync(downloads, { recursive: true });
    mkdirSync(cuda, { recursive: true });
    console.log(`\nNVIDIA runtime for the GPU (CUDA 13, cuDNN 9) -> ${cuda}`);
    for (const w of CUDA_WHEELS) {
      const whl = path.join(downloads, path.basename(w.url));
      await download(w.url, whl, w.sha256);
      // A wheel is a zip file. Unpack it into its own empty folder and keep only the DLLs.
      const unpack = path.join(downloads, 'unpack');
      rmSync(unpack, { recursive: true, force: true });
      mkdirSync(unpack, { recursive: true });
      execFileSync(TAR, ['-xf', whl, '-C', unpack], { stdio: 'inherit' });
      for (const dll of dllsIn(unpack)) copyFileSync(dll, path.join(cuda, path.basename(dll)));
      rmSync(unpack, { recursive: true, force: true });
      rmSync(whl, { force: true });
      console.log(`  ${w.name}: DLLs copied`);
    }
  }
  console.log('\nDone. Turn on Settings → Dictation → Live dictation.');
  console.log('(The live engine program itself is built with "npm run build:live" in development, and ships with the installer.)');
}

main().catch((err) => {
  console.error(`\nsetup-live failed: ${err.message}`);
  process.exit(1);
});
