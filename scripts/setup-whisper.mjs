// Downloads the whisper.cpp engine and a speech model into %USERPROFILE%\.updraft\whisper
// (outside the project, so ~1 GB of binaries doesn't sync to OneDrive or land in git).
// Override with UPDRAFT_WHISPER_DIR. Every download is pinned to a SHA-256 and rejected on mismatch.
//
//   node scripts/setup-whisper.mjs              auto: CUDA build if an NVIDIA GPU is present, else CPU
//   node scripts/setup-whisper.mjs --cpu        force the CPU build
//   node scripts/setup-whisper.mjs --model base.en
//   node scripts/setup-whisper.mjs --ffmpeg-only  just add ffmpeg (needed to import phone recordings)
//   node scripts/setup-whisper.mjs --no-ffmpeg    skip ffmpeg (used when packaging the installer)

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { dotPiece } from './data-folders.mjs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setupMac } from './setup-whisper-mac.mjs';

const VENDOR = process.env.UPDRAFT_WHISPER_DIR ?? dotPiece('whisper');
// Windows' own bsdtar reads zip files; a GNU tar earlier on PATH (e.g. Git Bash's) doesn't.
const TAR = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';

// whisper.cpp v1.9.6 (Nov 23, 2026) — Windows binaries are attached to build tag b5907.
const ENGINE_TAG = 'b5907';
const ENGINES = {
  // The CUDA 12.4 package bundles cuBLAS; the 11.8 one doesn't and silently falls back to CPU.
  cuda: { file: 'whisper-bin-win-cuda-12.4.0-x64.zip', sha256: '34f872ce724ca1ff0a4afca481853e5ee74250f8cb22153e499f953562846039' },
  cpu: { file: 'whisper-bin-x64.zip', sha256: 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b' },
};

const MODELS = {
  'large-v3-turbo-q5_0': { sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2' },
  'large-v3-turbo-q8_0': { sha256: '317eb69c11673c9de1e1f0d459b253999804ec71ac4c23c17ecf5fbe24e259a1' },
  'small.en': { sha256: 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d' },
  'base.en': { sha256: 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002' },
  // Same sizes, many languages (Spanish and others): used when Language isn't English.
  small: { sha256: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b' },
  base: { sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe' },
};

// Silero voice-activity model: lets whisper skip non-speech audio instead of hallucinating text for it.
const VAD_MODEL = { file: 'ggml-silero-v6.2.0.bin', sha256: '2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987' };

// ffmpeg reads imported recordings (iPhone Voice Memos .m4a, .mp3, ...). Gyan's versioned Windows build,
// mirrored on GitHub; installed next to the whisper folder as ..\ffmpeg\ffmpeg.exe.
const FFMPEG = {
  url: 'https://github.com/GyanD/codexffmpeg/releases/download/9.0.2/ffmpeg-9.0.2-essentials_build.zip',
  file: 'ffmpeg-9.0.2-essentials_build.zip',
  sha256: '60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba',
};

async function setupFfmpeg(downloads) {
  console.log('Audio file support: ffmpeg 9.0.2');
  const zip = path.join(downloads, FFMPEG.file);
  await download(FFMPEG.url, zip, FFMPEG.sha256);
  const dir = path.join(path.dirname(VENDOR), 'ffmpeg');
  const unpack = path.join(downloads, 'ffmpeg-unpack');
  rmSync(unpack, { recursive: true, force: true });
  mkdirSync(unpack, { recursive: true });
  execFileSync(TAR, ['-xf', zip, '-C', unpack], { stdio: 'inherit' });
  const exe = findFile(unpack, 'ffmpeg.exe');
  if (!exe) throw new Error(`ffmpeg.exe not found in ${FFMPEG.file}`);
  mkdirSync(dir, { recursive: true });
  rmSync(path.join(dir, 'ffmpeg.exe'), { force: true });
  renameSync(exe, path.join(dir, 'ffmpeg.exe'));
  rmSync(unpack, { recursive: true, force: true });
  console.log(`  ffmpeg: ${path.join(dir, 'ffmpeg.exe')}`);
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : (process.argv[i + 1] ?? true);
}

function hasNvidiaGpu() {
  return spawnSync('nvidia-smi', ['-L'], { stdio: 'ignore' }).status === 0;
}

async function sha256Of(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

async function download(url, dest, expectedSha256) {
  if (existsSync(dest) && (await sha256Of(dest)) === expectedSha256) {
    console.log(`  already have ${path.basename(dest)}`);
    return;
  }
  console.log(`  downloading ${url}`);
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
  if (actual !== expectedSha256) {
    rmSync(tmp, { force: true });
    throw new Error(`SHA-256 mismatch for ${path.basename(dest)}: expected ${expectedSha256}, got ${actual}`);
  }
  renameSync(tmp, dest);
  console.log(`  verified ${path.basename(dest)} (sha256 ${actual.slice(0, 12)}...)`);
}

function findFile(dir, name) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      const hit = findFile(full, name);
      if (hit) return hit;
    } else if (entry.toLowerCase() === name.toLowerCase()) {
      return full;
    }
  }
  return null;
}

async function main() {
  if (process.platform === 'darwin') {
    const downloads = path.join(VENDOR, 'downloads');
    mkdirSync(downloads, { recursive: true });
    const modelArg = typeof arg('model') === 'string' ? arg('model') : undefined;
    await setupMac({ vendor: VENDOR, downloads, download, models: MODELS, vadModel: VAD_MODEL, modelArg, ffmpegOnly: Boolean(arg('ffmpeg-only')), noFfmpeg: Boolean(arg('no-ffmpeg')) });
    return;
  }
  if (arg('ffmpeg-only')) {
    // Adds audio-file import without touching the speech engine (which may be running).
    const downloads = path.join(VENDOR, 'downloads');
    mkdirSync(downloads, { recursive: true });
    await setupFfmpeg(downloads);
    return;
  }
  const variant = arg('cpu') ? 'cpu' : hasNvidiaGpu() ? 'cuda' : 'cpu';
  const modelName = typeof arg('model') === 'string' ? arg('model') : variant === 'cuda' ? 'large-v3-turbo-q5_0' : 'base.en';
  const model = MODELS[modelName];
  if (!model) throw new Error(`Unknown model "${modelName}". Choices: ${Object.keys(MODELS).join(', ')}`);

  const engine = ENGINES[variant];
  const downloads = path.join(VENDOR, 'downloads');
  const engineDir = path.join(VENDOR, variant);
  const modelsDir = path.join(VENDOR, 'models');
  mkdirSync(downloads, { recursive: true });
  mkdirSync(modelsDir, { recursive: true });

  console.log(`Engine: whisper.cpp ${ENGINE_TAG} (${variant})`);
  const zip = path.join(downloads, engine.file);
  await download(`https://github.com/ggml-org/whisper.cpp/releases/download/${ENGINE_TAG}/${engine.file}`, zip, engine.sha256);

  // Extract into a fresh directory so stale DLLs from another version can't mix in.
  rmSync(engineDir, { recursive: true, force: true });
  mkdirSync(engineDir, { recursive: true });
  execFileSync(TAR, ['-xf', zip, '-C', engineDir], { stdio: 'inherit' });
  const server = findFile(engineDir, 'whisper-server.exe');
  if (!server) throw new Error(`whisper-server.exe not found in ${engine.file}`);
  console.log(`  server: ${server}`);

  console.log(`Model: ggml-${modelName}.bin`);
  const modelFile = path.join(modelsDir, `ggml-${modelName}.bin`);
  await download(`https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${modelName}.bin`, modelFile, model.sha256);

  console.log(`Voice detection: ${VAD_MODEL.file}`);
  const vadDir = path.join(VENDOR, 'vad');
  mkdirSync(vadDir, { recursive: true });
  await download(`https://huggingface.co/ggml-org/whisper-vad/resolve/main/${VAD_MODEL.file}`, path.join(vadDir, VAD_MODEL.file), VAD_MODEL.sha256);

  if (!arg('no-ffmpeg')) await setupFfmpeg(downloads);

  console.log('\nDone. Start the app with: npm.cmd start');
  console.log(`(The app picks up the ${variant} engine and ${path.basename(modelFile)} automatically.)`);
}

main().catch((err) => {
  console.error(`\nsetup-whisper failed: ${err.message}`);
  process.exit(1);
});
