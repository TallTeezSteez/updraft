// The Mac half of setup-whisper.mjs. whisper.cpp publishes no ready-made Mac programs, so this builds the same
// version Windows uses (v1.9.5) from its source, checked against a pinned SHA-256.
//
// The program it makes has to run on any Apple Silicon Mac, including one with no developer tools or Homebrew:
// - GGML_NATIVE=OFF: don't tune for this Mac's exact chip, which could crash on a different one.
// - The Metal GPU code is embedded and everything is linked statically, so there are no extra files to carry.
// - Homebrew's folders are ignored, and the build fails if the program ends up needing anything outside macOS.

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VERSION = 'v1.9.5';
const SOURCE = {
  url: `https://github.com/ggml-org/whisper.cpp/archive/refs/tags/${VERSION}.tar.gz`,
  file: `whisper.cpp-${VERSION}.tar.gz`,
  sha256: 'ff1a9053feb509ff9d7729703355541ae9690073a6b1c40eb692c962e0dc1720',
};
// As low as the speech engine can go: Apple's math library added the routine it uses (cblas_sgemm) in macOS 13.3.
const MINIMUM_MACOS = '13.3';
// The same ffmpeg version Windows uses. The hash matches the one Homebrew publishes for this release.
const FFMPEG = {
  version: '9.0.2',
  url: 'https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz',
  file: 'ffmpeg-9.0.2.tar.xz',
  sha256: '8c3850283eb25fa026482078a04051e0be17347b09ef81a0849bec15a96e002e',
};
// Only what reading a recording needs: common audio, and the audio inside common video files. Everything else is left
// out, including anything under a stricter license, so the program stays small and has nothing extra to carry.
const FFMPEG_PARTS = {
  demuxer: ['mov', 'mp3', 'aac', 'wav', 'flac', 'ogg', 'matroska', 'aiff', 'caf', 'avi', 'asf', 'mpegts', 'pcm_s16le'],
  decoder: ['aac', 'aac_latm', 'alac', 'mp3', 'mp3float', 'mp2', 'flac', 'opus', 'vorbis', 'wmav1', 'wmav2', 'ac3', 'pcm_s16le', 'pcm_s16be', 'pcm_s24le', 'pcm_s24be', 'pcm_s32le', 'pcm_f32le', 'pcm_f64le', 'pcm_u8', 'pcm_mulaw', 'pcm_alaw'],
  parser: ['aac', 'aac_latm', 'mpegaudio', 'flac', 'opus', 'vorbis', 'ac3'],
  encoder: ['pcm_s16le'],
  muxer: ['pcm_s16le', 'wav'],
  protocol: ['file', 'pipe'],
  filter: ['aresample', 'aformat', 'anull', 'atrim'],
};
export const DEFAULT_MAC_MODEL = 'large-v3-turbo-q5_0';
const PREVIEW_MODEL = 'base.en';

function run(command, args, cwd) {
  execFileSync(command, args, { stdio: 'inherit', cwd });
}

/** Everything the program loads must come with macOS. Throws otherwise. */
export function nonSystemLibraries(otoolOutput) {
  return otoolOutput
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(' ')[0])
    .filter((lib) => lib && !lib.startsWith('/usr/lib/') && !lib.startsWith('/System/Library/'));
}

async function buildEngine({ vendor, downloads, download }) {
  for (const tool of ['cmake', 'clang++']) {
    try {
      execFileSync('/usr/bin/which', [tool], { stdio: 'ignore' });
    } catch {
      throw new Error(`${tool} is needed to build the speech engine. Install Apple's Command Line Tools and CMake.`);
    }
  }
  const tarball = path.join(downloads, SOURCE.file);
  await download(SOURCE.url, tarball, SOURCE.sha256);

  // Fresh copies inside the engine's own downloads folder, so an old build can't mix in.
  const work = path.join(downloads, `whisper.cpp-${VERSION}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  run('tar', ['-xzf', tarball, '-C', work, '--strip-components=1']);

  const build = path.join(work, 'build');
  run('cmake', [
    '-S', work, '-B', build,
    '-DCMAKE_BUILD_TYPE=Release',
    // Keeps this computer's folders out of the program's error messages.
    `-DCMAKE_C_FLAGS=-ffile-prefix-map=${work}=whisper.cpp`,
    `-DCMAKE_CXX_FLAGS=-ffile-prefix-map=${work}=whisper.cpp`,
    '-DBUILD_SHARED_LIBS=OFF',
    '-DCMAKE_OSX_ARCHITECTURES=arm64',
    `-DCMAKE_OSX_DEPLOYMENT_TARGET=${MINIMUM_MACOS}`,
    '-DCMAKE_IGNORE_PREFIX_PATH=/opt/homebrew;/usr/local',
    '-DGGML_NATIVE=OFF',
    '-DGGML_METAL=ON',
    '-DGGML_METAL_EMBED_LIBRARY=ON',
    '-DGGML_OPENMP=OFF',
    '-DWHISPER_BUILD_EXAMPLES=ON',
    '-DWHISPER_BUILD_SERVER=ON',
    '-DWHISPER_BUILD_TESTS=OFF',
    '-DWHISPER_CURL=OFF',
    '-DWHISPER_SDL2=OFF',
  ]);
  run('cmake', ['--build', build, '--target', 'whisper-server', '--config', 'Release', '--parallel', String(os.availableParallelism())]);

  const built = path.join(build, 'bin', 'whisper-server');
  const foreign = nonSystemLibraries(execFileSync('otool', ['-L', built], { encoding: 'utf8' }));
  if (foreign.length) throw new Error(`The speech engine needs files other Macs won't have: ${foreign.join(', ')}`);

  // Swap the finished program in last, so a failed build leaves any working engine alone.
  const engineDir = path.join(vendor, 'metal', 'Release');
  mkdirSync(engineDir, { recursive: true });
  const staged = path.join(engineDir, 'whisper-server.new');
  copyFileSync(built, staged);
  renameSync(staged, path.join(engineDir, 'whisper-server'));
  rmSync(work, { recursive: true, force: true });
  console.log(`  server: ${path.join(engineDir, 'whisper-server')}`);
}

async function buildFfmpeg({ vendor, downloads, download }) {
  const tarball = path.join(downloads, FFMPEG.file);
  await download(FFMPEG.url, tarball, FFMPEG.sha256);
  const work = path.join(downloads, `ffmpeg-${FFMPEG.version}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  run('tar', ['-xJf', tarball, '-C', work, '--strip-components=1']);
  const parts = Object.entries(FFMPEG_PARTS).flatMap(([kind, names]) => names.map((name) => `--enable-${kind}=${name}`));
  run('./configure', [
    '--disable-everything', '--disable-autodetect', '--disable-doc', '--disable-network', '--disable-debug',
    '--disable-ffplay', '--disable-ffprobe', '--enable-static', '--disable-shared',
    '--arch=arm64', '--target-os=darwin', '--cc=clang',
    `--extra-cflags=-mmacosx-version-min=${MINIMUM_MACOS}`, `--extra-ldflags=-mmacosx-version-min=${MINIMUM_MACOS}`,
    ...parts,
  ], work);
  run('make', [`-j${os.availableParallelism()}`, 'ffmpeg'], work);
  const built = path.join(work, 'ffmpeg');
  const foreign = nonSystemLibraries(execFileSync('otool', ['-L', built], { encoding: 'utf8' }));
  if (foreign.length) throw new Error(`ffmpeg needs files other Macs won't have: ${foreign.join(', ')}`);
  const dir = path.join(path.dirname(vendor), 'ffmpeg');
  mkdirSync(dir, { recursive: true });
  const staged = path.join(dir, 'ffmpeg.new');
  copyFileSync(built, staged);
  renameSync(staged, path.join(dir, 'ffmpeg'));
  rmSync(work, { recursive: true, force: true });
  console.log(`  ffmpeg: ${path.join(dir, 'ffmpeg')}`);
}

export async function setupMac({ vendor, downloads, download, models, vadModel, modelArg, ffmpegOnly, noFfmpeg }) {
  if (ffmpegOnly) {
    console.log(`Audio file support: ffmpeg ${FFMPEG.version}, built from source`);
    await buildFfmpeg({ vendor, downloads, download });
    return;
  }
  const modelName = modelArg ?? DEFAULT_MAC_MODEL;
  const model = models[modelName];
  if (!model) throw new Error(`Unknown model "${modelName}". Choices: ${Object.keys(models).join(', ')}`);

  console.log(`Engine: whisper.cpp ${VERSION} (Metal), built from source`);
  await buildEngine({ vendor, downloads, download });

  console.log(`Model: ggml-${modelName}.bin`);
  const modelsDir = path.join(vendor, 'models');
  mkdirSync(modelsDir, { recursive: true });
  await download(`https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${modelName}.bin`, path.join(modelsDir, `ggml-${modelName}.bin`), model.sha256);

  // The small fast model is for the live previews, which run while you talk or while a meeting records. Dictation and
  // meeting transcripts keep using the bigger one.
  if (modelName !== PREVIEW_MODEL && models[PREVIEW_MODEL]) {
    console.log(`Live preview model: ggml-${PREVIEW_MODEL}.bin`);
    await download(`https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${PREVIEW_MODEL}.bin`, path.join(modelsDir, `ggml-${PREVIEW_MODEL}.bin`), models[PREVIEW_MODEL].sha256);
  }

  console.log(`Voice detection: ${vadModel.file}`);
  const vadDir = path.join(vendor, 'vad');
  mkdirSync(vadDir, { recursive: true });
  await download(`https://huggingface.co/ggml-org/whisper-vad/resolve/main/${vadModel.file}`, path.join(vadDir, vadModel.file), vadModel.sha256);

  if (!noFfmpeg) {
    console.log(`Audio file support: ffmpeg ${FFMPEG.version}, built from source`);
    await buildFfmpeg({ vendor, downloads, download });
  }

  console.log('\nDone. Start the app with: npm run start:mac');
}
