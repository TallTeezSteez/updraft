// The scripts' copy of src/main/folder-rule.ts (scripts run before a build, so they can't import it). A test keeps
// the two in step. Only the app moves folders; scripts never do.
//
// A new-named folder being there proves nothing (~/.updraft holds the release key; a stray %APPDATA%\updraft can
// hold only caches), so the rule goes by where the data is.
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The new folder if it's there; otherwise the old one if it's there; otherwise the new one. */
export function pickFolder(newPath, oldPath, exists = existsSync) {
  if (exists(newPath)) return newPath;
  if (exists(oldPath)) return oldPath;
  return newPath;
}

/** Files and folders only Updraft itself puts in its app data folder (same list as folder-rule.ts). */
export const APP_DATA_MARKERS = ['settings.json', 'history', 'clipboard', 'voice-test', 'models-setup.json', 'mac-dictation-key.json'];

/** The new app data folder once it holds Updraft's own files; the old one while it's still there; else the new one. */
export function pickAppData(newPath, oldPath, exists = existsSync) {
  if (APP_DATA_MARKERS.some((name) => exists(path.join(newPath, name)))) return newPath;
  if (exists(oldPath)) return oldPath;
  return newPath;
}

/** One piece of ~/.updraft ('whisper', 'live', 'capture', 'training'), or of ~/.wisper-clone if it hasn't moved yet
 * (an empty new piece doesn't count while the old one is there). */
export function dotPiece(piece, home = os.homedir(), exists = existsSync, isEmpty = emptyFolder) {
  const neu = path.join(home, '.updraft', piece);
  const old = path.join(home, '.wisper-clone', piece);
  if (exists(neu) && !(exists(old) && isEmpty(neu))) return neu;
  if (exists(old)) return old;
  return neu;
}

function emptyFolder(dir) {
  try {
    return readdirSync(dir).length === 0;
  } catch {
    return false;
  }
}

/** The app data folder: %APPDATA%\updraft (Mac: Application Support/updraft), or the old wisper-clone one. */
export function appDataFolder(platform = process.platform, env = process.env, home = os.homedir(), exists = existsSync) {
  const base =
    platform === 'win32'
      ? (env.APPDATA ?? path.join(home, 'AppData', 'Roaming'))
      : platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support')
        : (env.XDG_CONFIG_HOME ?? path.join(home, '.config'));
  return pickAppData(path.join(base, 'updraft'), path.join(base, 'wisper-clone'), exists);
}
