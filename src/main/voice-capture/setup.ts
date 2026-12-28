// Voice Capture wiring: the service, its hidden window, the model download and the app page's IPC.
import { ipcMain, shell } from 'electron';
import { mkdirSync } from 'node:fs';
import { VoiceCaptureAppChannel as A, type Strictness } from '../../shared/voice-capture';
import { downloadVerified, plainDownloadError, requireFreeSpace } from '../download';
import { VoiceCaptureService } from './service';
import { CaptureStore, SPEAKER_MODEL } from './store';
import { VoiceCaptureWindow } from './window';

export interface VoiceCaptureSetupDeps {
  /** True while dictating, recording a meeting or recording the Voice Test. */
  busy(): boolean;
  micDeviceId(): string | null;
  /** Tells the app window something changed (it re-reads the view). */
  send(channel: string): void;
}

export function setupVoiceCapture(deps: VoiceCaptureSetupDeps): VoiceCaptureService {
  const store = new CaptureStore();
  let changedTimer: NodeJS.Timeout | null = null;
  const service = new VoiceCaptureService({
    store,
    window: new VoiceCaptureWindow(),
    busy: deps.busy,
    micDeviceId: deps.micDeviceId,
    // At most one page refresh a second, however many clips arrive.
    onChanged: () => {
      if (changedTimer) return;
      changedTimer = setTimeout(() => {
        changedTimer = null;
        deps.send(A.Changed);
      }, 1000);
    },
    downloadModel: async () => {
      requireFreeSpace(store.root, SPEAKER_MODEL.bytes);
      try {
        await downloadVerified({ url: SPEAKER_MODEL.url, dest: store.modelPath, sha256: SPEAKER_MODEL.sha256 });
      } catch (err) {
        throw new Error(plainDownloadError(err));
      }
    },
  });

  ipcMain.handle(A.View, () => service.view());
  ipcMain.handle(A.SetEnabled, async (_e, on: boolean) => {
    service.begin();
    await service.setEnabled(on === true);
    return service.view();
  });
  ipcMain.handle(A.SetStrictness, async (_e, s: Strictness) => (await service.setStrictness(s), service.view()));
  ipcMain.handle(A.InstallModel, async () => (await service.installModel(), service.view()));
  ipcMain.handle(A.EnrollTake, (_e, seconds: number) => service.enrollTake(Math.max(2, Math.min(15, Number(seconds) || 7))));
  ipcMain.handle(A.EnrollSave, async () => (await service.enrollSave(), service.view()));
  ipcMain.handle(A.EnrollCancel, () => service.enrollCancel());
  ipcMain.handle(A.ResetEnrollment, async () => (await service.resetEnrollment(), service.view()));
  ipcMain.handle(A.OpenFolder, async () => {
    mkdirSync(store.root, { recursive: true });
    await shell.openPath(store.root);
  });
  ipcMain.handle(A.DeleteClips, async () => (await service.deleteClips(), service.view()));

  // After start-up has settled (speech models warm, first dictation ready), like Connectors: nothing here competes with it.
  setTimeout(() => service.begin(), 20_000).unref?.();
  return service;
}
