import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, shell } from 'electron';
import { makeIco } from './icon';

/**
 * Registry value name under HKCU\...\CurrentVersion\Run. Kept as-is so the app never starts twice at sign-in:
 * the installed Updraft.exe rewrites this same entry, and Windows shows it by the exe's name, Updraft.
 */
// The Windows "start with Windows" entry keeps its old internal name, so an older entry is replaced, never doubled.
const LOGIN_ITEM_NAME = 'WisperClone';
/** New shortcuts use the visible name. Older "Wisper.lnk" / "Wisper Clone.lnk" shortcuts are left alone. */
const SHORTCUT_NAME = 'Updraft.lnk';

/**
 * How to start this app without a terminal. Packaged builds are their own exe; in development
 * it's Electron's exe pointed at the project folder (which must have been built: npm.cmd run build).
 */
function launchCommand(): { exe: string; args: string[] } {
  return app.isPackaged ? { exe: process.execPath, args: [] } : { exe: process.execPath, args: [app.getAppPath()] };
}

/** Add or remove the "start when I sign in" entry. Re-applied at every launch so a moved project stays correct. */
export function applyLaunchAtLogin(enabled: boolean): void {
  const { exe, args } = launchCommand();
  if (process.platform === 'darwin') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { setLoginAgent } = require('./platform/mac/login-item') as typeof import('./platform/mac/login-item');
    setLoginAgent(enabled, [exe, ...args], os.homedir());
    return;
  }
  app.setLoginItemSettings({ openAtLogin: enabled, path: exe, args, name: LOGIN_ITEM_NAME });
}

/** The icon for shortcuts: the installed app's own exe icon, or (in development) an .ico in the app's data folder. */
function writeIcon(): string {
  if (app.isPackaged) return process.execPath;
  const file = path.join(app.getPath('userData'), 'updraft.ico');
  writeFileSync(file, makeIco());
  return file;
}

/** Start Menu + Desktop shortcuts that launch the app straight into the tray. */
export function createShortcuts(): string[] {
  const { exe, args } = launchCommand();
  const icon = writeIcon();
  const targets = [
    path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', SHORTCUT_NAME),
    path.join(app.getPath('desktop'), SHORTCUT_NAME),
  ];
  const written: string[] = [];
  for (const file of targets) {
    const ok = shell.writeShortcutLink(file, 'create', {
      target: exe,
      args: args.map((a) => `"${a}"`).join(' '),
      cwd: app.isPackaged ? path.dirname(exe) : app.getAppPath(),
      description: 'Hold a hotkey, speak, release: text appears where your cursor is.',
      icon,
      iconIndex: 0,
    });
    if (ok) written.push(file);
    else console.error(`[launch] could not write shortcut ${file}`);
  }
  return written;
}
