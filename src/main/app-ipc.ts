import path from 'node:path';
import { app, ipcMain, shell } from 'electron';
import { AppChannel, type AppStatus, type LicenseId } from '../shared/app';
import { registerDriftClips } from './drift-clips';
import { clearLogs } from './log';
import type { MainWindow } from './main-window';
import type { SettingsStore } from './settings';

export interface AppIpcDeps {
  mainWindow: MainWindow;
  settingsStore: SettingsStore;
  logFile: string;
  logDir: string;
  /** Engine, helper and microphone state, tracked in index.ts. */
  status(): AppStatus;
}

/** Where a Claude key would come from. (An `ant auth login` sign-in isn't detected; it's used by cleanup only.) */
export function keySource(store: Pick<SettingsStore, 'hasApiKey'>, env: NodeJS.ProcessEnv = process.env): AppStatus['keySource'] {
  if (store.hasApiKey()) return 'saved';
  return env.ANTHROPIC_API_KEY?.trim() ? 'env' : 'none';
}

const LICENSES: Record<LicenseId, string> = {
  catppuccin: path.join('static', 'licenses', 'catppuccin-MIT.txt'),
  'ibm-plex': path.join('static', 'fonts', 'OFL.txt'),
};

async function open(target: string): Promise<void> {
  const error = await shell.openPath(target);
  if (error) throw new Error(error);
}

/** App-level messages for the main window: navigation, version, logs, files, status. */
export class AppIpc {
  constructor(private readonly deps: AppIpcDeps) {
    ipcMain.handle(AppChannel.Status, () => this.status());
    ipcMain.handle(AppChannel.TakeNavigate, () => deps.mainWindow.takeNavigate());
    ipcMain.handle(AppChannel.Version, () => app.getVersion());
    ipcMain.handle(AppChannel.OpenLog, () => open(deps.logFile));
    ipcMain.handle(AppChannel.OpenFiles, () => open(app.getPath('userData')));
    ipcMain.handle(AppChannel.OpenLicense, (_e, id: LicenseId) => {
      const file = LICENSES[id];
      if (!file) throw new Error('Unknown license');
      return open(path.join(app.getAppPath(), file));
    });
    registerDriftClips(app.getPath('userData'), () => deps.settingsStore.get().driftClipsEnabled === true);
    ipcMain.handle(AppChannel.ClearLogs, () => {
      clearLogs(deps.logDir);
      console.log('[main] log cleared from Settings');
    });
  }

  status(): AppStatus {
    return { ...this.deps.status(), keySource: keySource(this.deps.settingsStore) };
  }

  /** Sends the current status to the window (call whenever something in it changes). */
  pushStatus(): void {
    this.deps.mainWindow.send(AppChannel.StatusChanged, this.status());
  }
}
