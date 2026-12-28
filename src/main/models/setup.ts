import { existsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, ipcMain } from 'electron';
import { ModelsChannel, type ModelsView } from '../../shared/models';
import { liveDir } from '../live/engines';
import { currentPlatform } from '../platform';
import { bundledWhisperPath, defaultWhisperDir } from '../stt/whisper-server';
import { ModelService } from './service';
import { unpackArchive } from './unpack';

export function setupModels(deps: {
  loadedModel(): string;
  savedModel(): string | null;
  setSavedModel(id: string | null): void;
  /** The spoken language setting, so a non-English one gets a model that understands it suggested. */
  language(): string;
  firstRun: boolean;
  /** Stops the speech engine or live preview when their files are about to change. */
  beforeChange(id: string): Promise<void>;
  afterChange(id: string): Promise<void>;
  send(channel: string, view: ModelsView): void;
}): ModelService {
  // Asking about NVIDIA runs in the background, so a slow driver can never hold up startup.
  let nvidiaMemoryMb: number | null = null;
  let blocked: string | null = process.platform === 'win32' ? 'Checking your graphics card...' : 'This needs an NVIDIA graphics card.';
  let gpuNote: string | null = null;
  const marker = path.join(app.getPath('userData'), 'models-setup.json');
  const service = new ModelService({
    platform: process.platform,
    roots: { whisper: defaultWhisperDir(), live: liveDir() },
    bundledWhisperDir: bundledWhisperPath,
    system: () => ({ platform: process.platform, arch: process.arch, ramGb: Math.round(os.totalmem() / 1e9), cores: os.availableParallelism(), nvidiaMemoryMb }),
    loadedModel: deps.loadedModel,
    savedModel: deps.savedModel,
    setSavedModel: deps.setSavedModel,
    language: deps.language,
    liveEngineSupported: currentPlatform().liveEngineSupported,
    nvidiaBlocked: () => blocked,
    gpuNote: () => gpuNote,
    firstRun: deps.firstRun && !existsSync(marker),
    markFirstRunDone: () => writeFileSync(marker, JSON.stringify({ done: true })),
    unpack: unpackArchive,
    beforeChange: deps.beforeChange,
    afterChange: deps.afterChange,
    notify: (view) => deps.send(ModelsChannel.Changed, view),
  });
  if (process.platform === 'win32') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const nvidia = require('../platform/win/nvidia') as typeof import('../platform/win/nvidia');
    void nvidia.readNvidia().catch(() => ({ state: 'none' as const })).then((status) => {
      gpuNote = nvidia.nvidiaMessage(status);
      if (status.state === 'ready' || status.state === 'engine-only') {
        nvidiaMemoryMb = status.memoryMb;
        blocked = null;
      } else {
        blocked = status.state === 'none' ? "This PC doesn't have an NVIDIA graphics card, so these files wouldn't help. Updraft uses the processor." : gpuNote;
      }
      service.refresh();
    });
  }
  ipcMain.handle(ModelsChannel.View, () => service.view());
  ipcMain.handle(ModelsChannel.Download, (_e, id: string) => service.download(String(id)));
  ipcMain.handle(ModelsChannel.Cancel, () => service.cancel());
  ipcMain.handle(ModelsChannel.Remove, (_e, id: string) => service.remove(String(id)));
  ipcMain.handle(ModelsChannel.Use, (_e, id: string) => service.use(String(id)));
  ipcMain.handle(ModelsChannel.FinishFirstRun, () => service.finishFirstRun());
  return service;
}
