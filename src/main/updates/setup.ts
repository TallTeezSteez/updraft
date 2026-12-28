import { spawn } from 'node:child_process';
import path from 'node:path';
import { app, ipcMain, Notification, shell } from 'electron';
import { UpdatesChannel, type UpdateState } from '../../shared/updates';
import { AutoUpdater, updateTestMode } from './auto';
import { feedFrom, UpdateService, WINDOWS_INSTALLER_ARGS, WINDOWS_QUIT_INSTALLER_ARGS } from './service';

/** The tray's "Restart to update" item: a label while an automatic update is ready, else null (no item). */
export interface UpdatesTray {
  label(): string | null;
  click(): void;
}

/** Everything but `send` is optional: left out (not wired yet), automatic updates stay off and nothing runs. */
export interface UpdatesDeps {
  send(channel: string, state: UpdateState): void;
  /** Setting autoUpdate ("Update automatically", on by default). */
  autoUpdate?(): boolean;
  /** What's recording or dictating right now (updates/busy.ts), or null. */
  busy?(): string | null;
  /** Opens Settings › About, where the Updates panel is. */
  openUpdates?(): void;
  /** Rebuilds the tray menu (the "Restart to update" item comes and goes). */
  refreshTray?(): void;
}

export function setupUpdates(given: UpdatesDeps): { service: UpdateService; tray: UpdatesTray; autoChanged(): void } {
  const deps = {
    send: given.send,
    // Not wired: off. Wired without a busy check: always busy, so nothing is ever downloaded or installed.
    autoUpdate: given.autoUpdate ?? (() => false),
    busy: given.busy ?? (() => 'no busy check wired'),
    openUpdates: given.openUpdates ?? (() => {}),
    refreshTray: given.refreshTray ?? (() => {}),
  };
  const test = updateTestMode(process.env);
  let lastStage = '';
  let auto: AutoUpdater | null = null;
  const service = new UpdateService({
    currentVersion: app.getVersion(),
    platform: process.platform,
    feed: feedFrom(process.env),
    folder: path.join(app.getPath('userData'), 'updates'),
    installed: app.isPackaged || test.on,
    notify: (state) => {
      deps.send(UpdatesChannel.Changed, state);
      if (state.stage !== lastStage) {
        lastStage = state.stage;
        deps.refreshTray();
      }
    },
    openDisk: (file) => shell.openPath(file),
    quit: () => app.quit(),
    runInstaller: (file, reopen) => {
      if (!app.isPackaged) throw new Error('a development copy never installs');
      const proc = spawn(file, reopen ? WINDOWS_INSTALLER_ARGS : WINDOWS_QUIT_INSTALLER_ARGS, { detached: true, stdio: 'ignore', windowsHide: true });
      if (!proc.pid) throw new Error('no process');
      proc.unref();
    },
    onInstallStart: (version, via) => auto?.installStarted(version, via),
  });
  auto = new AutoUpdater({
    service,
    currentVersion: app.getVersion(),
    enabled: deps.autoUpdate,
    busy: deps.busy,
    file: path.join(app.getPath('userData'), 'update-auto.json'),
    firstCheckMs: test.firstCheckMs,
    mac: process.platform === 'darwin',
    onReady: (version, firstTime) => {
      deps.refreshTray();
      if (!firstTime || !Notification.isSupported()) return;
      const n = new Notification({ title: `Updraft ${version} is ready`, body: process.platform === 'darwin' ? 'Click Install update in the menu bar or in Settings.' : 'Restart to update. It also installs when you quit Updraft.' });
      n.once('click', deps.openUpdates);
      n.show();
    },
  });
  const activeAuto = auto;
  ipcMain.handle(UpdatesChannel.State, () => service.current);
  ipcMain.handle(UpdatesChannel.Check, () => service.check());
  ipcMain.handle(UpdatesChannel.Download, () => service.download());
  ipcMain.handle(UpdatesChannel.Cancel, () => service.cancel());
  ipcMain.handle(UpdatesChannel.Install, () => activeAuto.clickInstall());
  ipcMain.handle(UpdatesChannel.OpenDisk, () => service.openDisk());
  ipcMain.handle(UpdatesChannel.QuitForUpdate, () => service.quitForUpdate());
  // Read what's busy before the app's own quit handler stops meetings (it's registered first, so this goes in front),
  // and install, if at all, only at will-quit, after the helper, engine and meetings have stopped.
  app.prependListener('before-quit', () => activeAuto.quitStarted());
  app.on('will-quit', () => activeAuto.willQuit());
  activeAuto.start();
  const tray: UpdatesTray = {
    label: () => {
      const s = service.current;
      if (s.stage !== 'ready-to-install' || !s.automatic) return null;
      return process.platform === 'darwin' ? `Install update (Updraft ${s.version})` : `Restart to update (Updraft ${s.version})`;
    },
    click: () => {
      const after = activeAuto.clickInstall();
      // Mac: the disk's steps show there. Busy: the line saying what to finish first shows there.
      if (process.platform === 'darwin' || after.stage === 'ready-to-install') deps.openUpdates();
    },
  };
  return { service, tray, autoChanged: () => activeAuto.settingChanged() };
}
