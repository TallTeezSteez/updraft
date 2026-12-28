// Settings › Connectors › Obsidian: Pick folder, Change and Stop. ObsidianService holds the rules (Electron-free
// apart from the dialogs passed in, so it's unit-tested); registerObsidianIpc binds it to ipcMain and Electron's
// dialogs. Work happens only when a button is clicked.
import { realpath } from 'node:fs/promises';
import { dialog, ipcMain, type BrowserWindow } from 'electron';
import { OBSIDIAN_MESSAGES, ObsidianChannel, type ObsidianPickResult, type ObsidianView } from '../../shared/obsidian';
import type { Settings } from '../../shared/settings';
import { localizeText } from '../../shared/platform-words';
import { folderProblem, type ObsidianExporter } from './obsidian-export';

export interface ObsidianServiceDeps {
  store: { get(): Settings; update(patch: Partial<Settings>): unknown };
  exporter: Pick<ObsidianExporter, 'lastError' | 'clearError'>;
  meetingsRoot(): string;
  /** The cloud service that syncs a folder (e.g. "OneDrive"), or null. */
  syncedBy(dir: string): string | null;
  /** The folder picker: a folder, or null when cancelled. */
  chooseFolder(defaultPath: string | undefined): Promise<string | null>;
  /** The cloud-folder warning, once per pick: true to use the folder anyway. */
  confirmSynced(service: string): Promise<boolean>;
  /** The real path (follows junctions and links); defaults to fs.realpath. */
  realpath?(p: string): Promise<string>;
}

export class ObsidianService {
  constructor(private readonly deps: ObsidianServiceDeps) {}

  view(): ObsidianView {
    const s = this.deps.store.get();
    return { enabled: s.obsidianExportEnabled, folder: s.obsidianFolder, lastError: s.obsidianExportEnabled ? this.deps.exporter.lastError : null };
  }

  /**
   * Refuses a folder inside the meetings folder or holding it: saving there would fire the meetings folder watch,
   * and the Meetings page would re-read every meeting on main.
   */
  async problem(folder: string): Promise<string | null> {
    const root = this.deps.meetingsRoot();
    const say = (p: ReturnType<typeof folderProblem>) => (p === 'inside-meetings' ? OBSIDIAN_MESSAGES.insideMeetings : p === 'contains-meetings' ? OBSIDIAN_MESSAGES.containsMeetings : null);
    // By the paths first, so a folder inside a meeting is refused without opening it.
    const byPath = say(folderProblem(folder, root));
    if (byPath) return byPath;
    // Then by the real paths, in case a junction or link leads into (or around) the meetings folder.
    const real = this.deps.realpath ?? ((p: string) => realpath(p));
    const [rf, rr] = await Promise.all([real(folder).catch(() => folder), real(root).catch(() => root)]);
    return say(folderProblem(rf, rr));
  }

  async pick(): Promise<ObsidianPickResult> {
    const s = this.deps.store.get();
    const folder = await this.deps.chooseFolder(s.obsidianFolder ?? undefined);
    if (!folder) return { ok: false, reason: 'cancelled', message: '', view: this.view() };
    const refused = await this.problem(folder);
    if (refused) return { ok: false, reason: 'refused', message: refused, view: this.view() };
    const service = this.deps.syncedBy(folder);
    if (service && !(await this.deps.confirmSynced(service))) return { ok: false, reason: 'cancelled', message: '', view: this.view() };
    this.deps.exporter.clearError();
    this.deps.store.update({ obsidianExportEnabled: true, obsidianFolder: folder });
    return { ok: true, view: this.view() };
  }

  stop(): ObsidianView {
    this.deps.exporter.clearError();
    if (this.deps.store.get().obsidianExportEnabled) this.deps.store.update({ obsidianExportEnabled: false });
    return this.view();
  }
}

export function registerObsidianIpc(opts: {
  store: ObsidianServiceDeps['store'] & { on(event: 'change', fn: (s: Settings, prev: Settings) => void): unknown };
  exporter: ObsidianExporter;
  meetingsRoot(): string;
  syncedBy(dir: string): string | null;
  parent(): BrowserWindow | null;
  send(channel: string): void;
}): ObsidianService {
  const show = <T>(fn: (parent: BrowserWindow | null) => Promise<T>) => fn(opts.parent());
  const service = new ObsidianService({
    store: opts.store,
    exporter: opts.exporter,
    meetingsRoot: opts.meetingsRoot,
    syncedBy: opts.syncedBy,
    chooseFolder: (defaultPath) =>
      show(async (parent) => {
        const options: Electron.OpenDialogOptions = { title: 'Where should meeting notes be saved? (your Obsidian vault)', defaultPath, properties: ['openDirectory'] };
        const r = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
        return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
      }),
    confirmSynced: (service) =>
      show(async (parent) => {
        const warning: Electron.MessageBoxOptions = {
          type: 'warning',
          title: 'This folder syncs to the cloud',
          message: `This folder is copied to ${service}.`,
          detail: localizeText('Meeting notes saved here will be uploaded there, and anyone with access to that account can see them.', process.platform === 'darwin'),
          buttons: ['Choose another folder', 'Use it anyway'],
          defaultId: 0,
          cancelId: 0,
        };
        const answer = parent ? await dialog.showMessageBox(parent, warning) : await dialog.showMessageBox(warning);
        return answer.response === 1;
      }),
  });
  ipcMain.handle(ObsidianChannel.View, () => service.view());
  ipcMain.handle(ObsidianChannel.Pick, () => service.pick());
  ipcMain.handle(ObsidianChannel.Stop, () => service.stop());
  opts.store.on('change', (s, prev) => {
    if (s.obsidianExportEnabled !== prev.obsidianExportEnabled || s.obsidianFolder !== prev.obsidianFolder) opts.send(ObsidianChannel.Changed);
  });
  return service;
}
