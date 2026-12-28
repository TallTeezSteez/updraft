// Settings › Connectors › Your accounts: binds AccountsService to ipcMain, the browser and the file picker, and gives
// the meetings pipeline its calendar lookup. Nothing runs until a button is clicked or a recording stops.
import { readFile } from 'node:fs/promises';
import { app, dialog, ipcMain, shell, type BrowserWindow } from 'electron';
import { AccountsChannel, isMailLink, type AccountId } from '../../shared/accounts';
import type { MeetingMeta } from '../../shared/meetings';
import type { Settings } from '../../shared/settings';
import { safeStorageCipher } from '../history/cipher';
import { AccountsService } from './service';
import { TokenStore } from './token-store';
import type { FetchLike } from './oauth';

const isId = (v: unknown): v is AccountId => v === 'google' || v === 'microsoft';

export function registerAccountsIpc(opts: {
  /** A meeting's meeting.json by its ID (folder name), or null. */
  meetingMeta(id: string): MeetingMeta | null;
  driveError(): string | null;
  store: { get(): Settings; update(patch: Partial<Settings>): unknown; on(event: 'change', fn: (s: Settings, prev: Settings) => void): unknown };
  parent(): BrowserWindow | null;
  send(channel: string): void;
}): AccountsService {
  const dir = app.getPath('userData');
  const service = new AccountsService({
    store: opts.store,
    tokens: new TokenStore(dir, safeStorageCipher),
    dir,
    fetch: globalThis.fetch as unknown as FetchLike,
    openBrowser: (url) => shell.openExternal(url),
    chooseFile: async () => {
      const parent = opts.parent();
      const options: Electron.OpenDialogOptions = {
        title: 'Pick the Google Cloud client file (Desktop app, .json)',
        properties: ['openFile'],
        filters: [{ name: 'Client file', extensions: ['json'] }],
      };
      const r = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
      if (r.canceled || !r.filePaths[0]) return null;
      const text = await readFile(r.filePaths[0], 'utf8').catch(() => '');
      return text.length > 20_000 ? '' : text;
    },
    onChanged: () => opts.send(AccountsChannel.Changed),
    driveError: () => opts.driveError(),
  });
  ipcMain.handle(AccountsChannel.View, () => service.view());
  ipcMain.handle(AccountsChannel.SetSwitch, (_e, which: unknown, on: unknown) =>
    which === 'calendarNames' || which === 'mailSearch' || which === 'driveSave' ? service.setSwitch(which, on === true) : service.view(),
  );
  ipcMain.handle(AccountsChannel.SearchMail, async (_e, id: unknown) => {
    const meta = typeof id === 'string' && /^[^/\\]+$/.test(id) && id !== '.' && id !== '..' ? opts.meetingMeta(id) : null;
    if (!meta) return { ok: false, message: 'That meeting is gone.' };
    return service.searchMail(meta);
  });
  ipcMain.handle(AccountsChannel.OpenMail, async (_e, url: unknown) => {
    if (isMailLink(url)) await shell.openExternal(url);
  });
  ipcMain.handle(AccountsChannel.SignIn, (_e, id: unknown) => (isId(id) ? service.signIn(id) : { ok: false, message: '', view: service.view() }));
  ipcMain.handle(AccountsChannel.Cancel, (_e, id: unknown) => (isId(id) ? service.cancel(id) : service.view()));
  ipcMain.handle(AccountsChannel.SignOut, (_e, id: unknown) => (isId(id) ? service.signOut(id) : service.view()));
  ipcMain.handle(AccountsChannel.ChooseGoogleFile, () => service.chooseGoogleFile());
  ipcMain.handle(AccountsChannel.SetMicrosoftIds, (_e, c: unknown, t: unknown) => service.setMicrosoftIds(c, t));
  opts.store.on('change', (s, prev) => {
    if (s.calendarNamesEnabled !== prev.calendarNamesEnabled || s.mailSearchEnabled !== prev.mailSearchEnabled || s.driveSaveEnabled !== prev.driveSaveEnabled || s.microsoftClientId !== prev.microsoftClientId || s.microsoftTenantId !== prev.microsoftTenantId) {
      opts.send(AccountsChannel.Changed);
    }
  });
  return service;
}
