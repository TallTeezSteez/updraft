import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import type { Settings } from '../../shared/settings';
import { defaultWhisperDir, listInstalledModels, WhisperServerProvider } from '../stt/whisper-server';
import { fastModelFor } from '../../shared/models';
import { currentPlatform } from '../platform';
import { chooseEngine, type Choice } from './choose';
import { cudaRuntimeDir, NemotronEngine, nemotronModelDir, nemotronMultiModelDir, WhisperPiecesEngine } from './engines';

const SUFFIX = process.platform === 'win32' ? '.exe' : '';
const EXE = `live-engine${SUFFIX}`;
/** The installed app ships it under its visible name (it shows in Task Manager). */
const PACKAGED_EXE = `updraft-live${SUFFIX}`;

/** The live-engine program: in the app's resources when installed, cargo's output in development. */
export function resolveLiveEnginePath(): string | null {
  if (!currentPlatform().liveEngineSupported) return null;
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, 'live-engine', PACKAGED_EXE)]
    : [path.join(app.getAppPath(), 'live-engine', 'target', 'release', EXE)];
  return candidates.find((p) => existsSync(p)) ?? null;
}

let nvidia: boolean | null = null;
/** An NVIDIA GPU with a working driver (nvidia-smi answers). Checked once. */
export function hasNvidiaGpu(): boolean {
  if (nvidia === null) {
    try {
      nvidia = spawnSync('nvidia-smi', ['-L'], { stdio: 'ignore', windowsHide: true, timeout: 5000 }).status === 0;
    } catch {
      nvidia = false;
    }
  }
  return nvidia;
}

/** CPU threads for Nemotron on the CPU: a quarter of the PC's, between 2 and 4. */
function cpuThreads(): number {
  return Math.max(2, Math.min(4, Math.floor(os.availableParallelism() / 4)));
}

/** Picks this PC's live engine and starts it (see engines.ts for the order). */
export function chooseLiveEngine(settings: () => Settings): Promise<Choice> {
  return chooseEngine({
    language: () => settings().language,
    hasNvidiaGpu,
    exe: resolveLiveEnginePath,
    modelDir: () => nemotronModelDir(),
    // Off by default: languages other than English keep using Whisper pieces, as before.
    otherLanguages: () => settings().livePreviewOtherLanguages,
    multiModelDir: () => nemotronMultiModelDir(),
    cudaDir: () => cudaRuntimeDir(),
    startNemotron: async (provider, cudaDir, multi) => {
      const engine = new NemotronEngine({
        exe: resolveLiveEnginePath()!,
        modelDir: multi?.modelDir ?? nemotronModelDir()!,
        provider,
        threads: provider === 'cuda' ? 2 : cpuThreads(),
        cudaDir,
        language: multi?.language ?? null,
      });
      try {
        const info = await engine.start();
        return { engine, info };
      } catch (err) {
        await engine.close();
        throw err;
      }
    },
    startPieces: async () => {
      const s = settings();
      // On an NVIDIA GPU the installed CUDA engine is fast enough for your chosen model; on a CPU, the small fast
      // model for your language is used, as the meeting live transcript does.
      const gpu = existsSync(path.join(defaultWhisperDir(), 'cuda', 'Release', 'whisper-server.exe')) || existsSync(path.join(defaultWhisperDir(), 'metal', 'Release', 'whisper-server'));
      const fast = fastModelFor(s.language, listInstalledModels());
      const stt = new WhisperServerProvider({
        label: 'live-whisper',
        // A Mac's GPU is quick, but the small model still gives it the shorter wait, so it's used when it's there.
        model: gpu && process.platform !== 'darwin' ? s.whisperModel : (fast ?? s.whisperModel),
        language: s.language,
        threads: 2,
        vocabulary: s.vocabulary,
        lowPriority: true,
      });
      const engine = new WhisperPiecesEngine(stt, { everyMs: gpu && process.platform !== 'darwin' ? 500 : 1000, label: `Whisper pieces (${gpu ? 'GPU' : 'CPU'}, ${stt.modelName})` });
      await engine.start();
      return engine;
    },
  });
}
