import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { SettingsChannel, type CleanupTestResult, type LiveStatusView, type Settings, type SettingsView } from '../shared/settings';
import { hotkeyName, localizeText } from '../shared/platform-words';
import { parseHotkey } from './keys';
import { currentPlatform } from './platform';
import type { SettingsStore } from './settings';
import { listShortcuts } from './shortcuts-list';

export interface SettingsIpcDeps {
  store: SettingsStore;
  /** The main window, for dialogs; null if it isn't open. */
  parent(): BrowserWindow | null;
  installedModels(): string[];
  captureHotkey(): Promise<string | null>;
  testCleanup(text: string): Promise<CleanupTestResult>;
  createShortcuts(): string[];
  meetingsFolder(): string;
  syncedFolderService(dir: string): string | null;
  /** setApiKey emits no settings 'change', so the key's status is pushed through this instead. */
  onApiKeyChanged?(): void;
  /** Live dictation's engine status, for Settings → Speaking. */
  liveStatus?(): LiveStatusView;
  /** Speaker labels' engine, for Settings → Meetings (null: its model isn't installed). */
  speakerEngine?(): { label: string } | null;
  /** Macs only: the optional microphone-key hotkey. */
  macDictationKey?: { isOn(): boolean; set(on: boolean): Promise<void> };
}

/** The IPC behind the Settings pop-up. Moved unchanged from the old Settings window. */
export class SettingsIpc {
  constructor(private readonly deps: SettingsIpcDeps) {
    const { store } = deps;
    ipcMain.handle(SettingsChannel.Get, () => this.view());
    ipcMain.handle(SettingsChannel.Update, (_e, patch: Partial<Settings>) => {
      store.update(patch);
      return this.view();
    });
    ipcMain.handle(SettingsChannel.SetApiKey, async (_e, key: string | null) => {
      await store.setApiKey(key);
      deps.onApiKeyChanged?.();
      return this.view();
    });
    ipcMain.handle(SettingsChannel.CaptureHotkey, () => deps.captureHotkey());
    // Settings › Shortcuts: built only when the page opens (read-only; nothing runs in the background).
    ipcMain.handle(SettingsChannel.ListShortcuts, () =>
      listShortcuts(store.get(), {
        platform: process.platform,
        defaultHotkey: currentPlatform().defaultHotkey,
        macMicKey: deps.macDictationKey ? deps.macDictationKey.isOn() : null,
      }),
    );
    ipcMain.handle(SettingsChannel.TestCleanup, (_e, text: string) => deps.testCleanup(String(text)));
    ipcMain.handle(SettingsChannel.CreateShortcuts, () => deps.createShortcuts());
    ipcMain.handle(SettingsChannel.SetMacDictationKey, async (_e, on: boolean) => {
      await deps.macDictationKey?.set(on === true);
      return this.view();
    });
    ipcMain.handle(SettingsChannel.ChooseMeetingsFolder, async () => {
      const parent = deps.parent();
      const options: Electron.OpenDialogOptions = {
        title: 'Where should meetings be saved?',
        defaultPath: deps.meetingsFolder(),
        properties: ['openDirectory', 'createDirectory'],
      };
      const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
      if (result.canceled || !result.filePaths[0]) return null;
      const folder = result.filePaths[0];
      const service = deps.syncedFolderService(folder);
      if (service) {
        const warning: Electron.MessageBoxOptions = {
          type: 'warning',
          title: 'This folder syncs to the cloud',
          message: `This folder is copied to ${service}.`,
          detail: localizeText('Meeting recordings and transcripts saved here will be uploaded there, and anyone with access to that account can see them. Pick a folder outside it to keep meetings only on this PC.', process.platform === 'darwin'),
          buttons: ['Choose another folder', 'Use it anyway'],
          defaultId: 0,
          cancelId: 0,
        };
        const answer = parent ? await dialog.showMessageBox(parent, warning) : await dialog.showMessageBox(warning);
        if (answer.response !== 1) return null;
      }
      store.update({ meetingsFolder: folder });
      return this.view();
    });
  }

  private view(): SettingsView {
    const { store } = this.deps;
    const settings = store.get();
    return {
      ...settings,
      hasApiKey: store.hasApiKey(),
      installedModels: this.deps.installedModels(),
      envOverrides: store.envOverrideKeys,
      meetingsFolderResolved: this.deps.meetingsFolder(),
      meetingsFolderSyncedBy: this.deps.syncedFolderService(this.deps.meetingsFolder()),
      hotkeyLabel: hotkeyName(parseHotkey(settings.hotkey).label, process.platform === 'darwin'),
      liveStatus: this.deps.liveStatus?.() ?? { state: 'off' },
      speakerEngine: this.deps.speakerEngine?.() ?? null,
      macDictationKey: this.deps.macDictationKey ? { on: this.deps.macDictationKey.isOn() } : null,
      systemLimits: currentPlatform().limits,
      slimPillSupported: currentPlatform().slimPillSupported,
      installedApp: app.isPackaged,
    };
  }
}
