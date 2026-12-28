// Which data folder to use while the old "wisper-clone" names move to "updraft" names. No Electron here, so the
// bench, the scripts' tests and the app all use the same rule. Only the app itself moves folders
// (main/data-folders.ts).
//
// A new-named folder being there proves nothing: ~/.updraft has always held the release signing key, and a stray
// %APPDATA%\updraft with only graphics caches can be left by any run. So the rule goes by where the data is:
//  - App data (%APPDATA%\updraft): the new folder once it holds the app's own files; until then the old folder if
//    it's there; otherwise the new one.
//  - ~/.updraft: decided piece by piece (whisper, live, capture, training). Each piece: the new place if it has
//    something in it (or the old one isn't there); otherwise the old place if it's there; otherwise the new one.
//  - Meetings folders: the new name if it's there; otherwise the old one if it's there; otherwise the new one.
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DOT_FOLDER, LEGACY_DOT_FOLDER } from '../shared/app-identity';

export type Exists = (p: string) => boolean;
type Join = (...parts: string[]) => string;
export type IsEmpty = (dir: string) => boolean;

/** True for an empty folder; false for a folder with something in it, or one that can't be read. */
export function emptyFolder(dir: string): boolean {
  try {
    return readdirSync(dir).length === 0;
  } catch {
    return false;
  }
}

/** The folder to use out of a new name and its old name, going only by which is there (meetings, dot-folder pieces). */
export function pickFolder(newPath: string, oldPath: string, exists: Exists = existsSync): string {
  if (exists(newPath)) return newPath;
  if (exists(oldPath)) return oldPath;
  return newPath;
}

/**
 * Files and folders only Updraft itself puts in its app data folder. Chromium's own files (graphics caches,
 * "Local State", Preferences) are not here on purpose: a stray folder has those too. Neither is `logs`: every start
 * makes it, so a stray left by any run of a newer build can have it.
 */
export const APP_DATA_MARKERS = ['settings.json', 'history', 'clipboard', 'voice-test', 'models-setup.json', 'mac-dictation-key.json'];

/** Does this folder hold Updraft's own data (not just caches a stray run left)? */
export function holdsAppData(dir: string, exists: Exists = existsSync, join: Join = path.join): boolean {
  return APP_DATA_MARKERS.some((name) => exists(join(dir, name)));
}

/** The app data folder to use: the new one once the data is in it, the old one while it's still there, else new. */
export function pickAppData(newPath: string, oldPath: string, exists: Exists = existsSync, join: Join = path.join): string {
  if (holdsAppData(newPath, exists, join)) return newPath;
  if (exists(oldPath)) return oldPath;
  return newPath;
}

/**
 * One piece of ~/.updraft ('whisper', 'live', 'capture', 'training'), or of ~/.wisper-clone if that piece hasn't
 * moved yet. Never pick the whole folder: ~/.updraft exists on every computer that makes releases. An empty new
 * piece (left by a setup script) doesn't count while the old one is there.
 */
export function dotPiece(piece: string, home: string = os.homedir(), exists: Exists = existsSync, isEmpty: IsEmpty = emptyFolder): string {
  const neu = path.join(home, DOT_FOLDER, piece);
  const old = path.join(home, LEGACY_DOT_FOLDER, piece);
  if (exists(neu) && !(exists(old) && isEmpty(neu))) return neu;
  if (exists(old)) return old;
  return neu;
}

/** The ~/.wisper-clone → ~/.updraft pair, for followMove. */
export function dotMove(home: string = os.homedir()): FolderPair {
  return { from: path.join(home, LEGACY_DOT_FOLDER), to: path.join(home, DOT_FOLDER) };
}

export interface FolderPair {
  from: string;
  to: string;
}

/**
 * A full path saved before a folder moved (a voice-capture clip, a meetings folder in settings). If it points into
 * an old folder: the path as saved while it's still there; the same path in the new folder once that's there (or
 * once the old folder is gone and the new one exists). Anything else is returned as it is.
 */
export function followMove(p: string, pairs: readonly FolderPair[], exists: Exists = existsSync): string {
  for (const { from, to } of pairs) {
    const rest = under(p, from);
    if (rest === null) continue;
    const moved = rest === '' ? to : path.join(to, rest);
    if (exists(p)) return p;
    if (exists(moved)) return moved;
    return !exists(from) && exists(to) ? moved : p;
  }
  return p;
}

/** The part of `p` after `root` ('' for root itself), or null if `p` isn't inside it. Case-insensitive on Windows. */
function under(p: string, root: string): string | null {
  const win = process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(root);
  const norm = (s: string) => (win ? s.replace(/\//g, '\\').toLowerCase() : s).replace(/[\\/]+$/, '');
  const a = norm(p);
  const b = norm(root);
  if (a === b) return '';
  const sep = win ? '\\' : '/';
  return a.startsWith(b + sep) ? p.slice(b.length + 1) : null;
}
