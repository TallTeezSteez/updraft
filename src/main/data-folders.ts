// The one-time move from the old "wisper-clone" folder names to "updraft" names (Nov 2026). Runs at the very top of
// startup, before anything opens a file in these folders. Folders are renamed in place (same drive, so it's
// instant and nothing is copied). If a rename fails (another copy of the app has a file open), the old folder keeps
// being used and the move is tried again next start. Only the installed app moves folders (so a development copy
// can't move data out from under an older installed version); everything else just picks (folder-rule.ts).
//
// A new-named folder can already be there without the data in it, so each kind of folder has its own move:
//  - App data moves whole, never file by file (saved keys are tied to the folder's own "Local State" file). A
//    stray new folder with no Updraft data in it is set aside under another name first, never deleted.
//  - ~/.wisper-clone moves whole if ~/.updraft isn't there. If it is (it holds the release key on a computer that
//    makes releases), each piece inside moves on its own; a piece already at the new place is left alone.
//  - Meetings folders move whole; if both names are there, the new one is used and the old one is left alone.
import { existsSync, readdirSync, renameSync, rmdirSync } from 'node:fs';
import path from 'node:path';
import {
  DATA_FOLDER,
  DOT_FOLDER,
  LEGACY_DATA_FOLDER,
  LEGACY_DOT_FOLDER,
  LEGACY_MEETINGS_FOLDER,
  MEETINGS_FOLDER,
} from '../shared/app-identity';
import { holdsAppData, pickAppData, pickFolder, type FolderPair } from './folder-rule';

export interface MoveFs {
  existsSync(p: string): boolean;
  renameSync(from: string, to: string): void;
  /** Names inside a folder. */
  readdirSync(p: string): string[];
  /** Removes a folder only if it is empty (throws otherwise). */
  rmdirSync(p: string): void;
}

/** What happened to one folder: moved now, already moved before, never existed, both there, or couldn't move. */
export type MoveResult = 'moved' | 'already' | 'none' | 'both' | 'failed';

export interface FolderMove extends FolderPair {
  result: MoveResult;
  /** The folder to use from now on. (For ~/.updraft each piece is picked on its own: folder-rule's dotPiece.) */
  use: string;
  error?: string;
  /** App data: where a stray new-named folder was put so the real one could take its name. */
  setAside?: string;
  /** ~/.updraft when both names were there: what happened to each piece of the old folder. */
  pieces?: { moved: string[]; kept: string[]; failed: string[] };
}

const realFs: MoveFs = { existsSync, renameSync, readdirSync: (p) => readdirSync(p), rmdirSync };

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Moves `from` to `to` if only `from` is there. Never deletes or overwrites anything. */
export function moveOnce(from: string, to: string, fs: MoveFs = realFs): FolderMove {
  const hasNew = fs.existsSync(to);
  const hasOld = fs.existsSync(from);
  if (hasNew) return { from, to, use: to, result: hasOld ? 'both' : 'already' };
  if (!hasOld) return { from, to, use: to, result: 'none' };
  try {
    fs.renameSync(from, to);
    return { from, to, use: to, result: 'moved' };
  } catch (e) {
    return { from, to, use: from, result: 'failed', error: message(e) };
  }
}

/**
 * The app data folder (settings, saved keys, history). Moves whole. If the new name is already taken by a folder
 * with none of Updraft's own files in it (a stray: graphics caches from some earlier run), that stray is removed if
 * empty or renamed to "<name>-set-aside" first. If the new folder holds real data, nothing moves and it is used.
 */
export function moveAppData(from: string, to: string, fs: MoveFs = realFs): FolderMove {
  const hasNew = fs.existsSync(to);
  if (!fs.existsSync(from)) return { from, to, use: to, result: hasNew ? 'already' : 'none' };
  if (!hasNew) return moveOnce(from, to, fs);
  if (holdsAppData(to, (p) => fs.existsSync(p))) return { from, to, use: to, result: 'both' };
  let setAside: string | undefined;
  try {
    fs.rmdirSync(to);
  } catch {
    setAside = freeName(`${to}-set-aside`, fs);
    try {
      fs.renameSync(to, setAside);
    } catch (e) {
      return { from, to, use: from, result: 'failed', error: `a leftover folder is in the way and couldn't be set aside: ${message(e)}` };
    }
  }
  try {
    fs.renameSync(from, to);
    return { from, to, use: to, result: 'moved', setAside };
  } catch (e) {
    return { from, to, use: from, result: 'failed', error: message(e), setAside };
  }
}

/** `base`, or `base-2`, `base-3`… if that name is taken. */
function freeName(base: string, fs: MoveFs): string {
  if (!fs.existsSync(base)) return base;
  for (let n = 2; ; n++) if (!fs.existsSync(`${base}-${n}`)) return `${base}-${n}`;
}

/**
 * ~/.wisper-clone → ~/.updraft. Whole if ~/.updraft isn't there yet. Otherwise piece by piece: each thing inside
 * the old folder moves unless the new folder already has one of that name with something in it (that one is left
 * alone, and the new one is used; an empty one in the way is removed first). The old folder is removed only once it is empty.
 */
export function moveDot(from: string, to: string, fs: MoveFs = realFs): FolderMove {
  const hasNew = fs.existsSync(to);
  if (!fs.existsSync(from)) return { from, to, use: to, result: hasNew ? 'already' : 'none' };
  if (!hasNew) return moveOnce(from, to, fs);
  const pieces = { moved: [] as string[], kept: [] as string[], failed: [] as string[] };
  let error: string | undefined;
  let names: string[];
  try {
    names = fs.readdirSync(from).sort();
  } catch (e) {
    return { from, to, use: to, result: 'failed', error: message(e), pieces };
  }
  for (const name of names) {
    const target = path.join(to, name);
    if (fs.existsSync(target)) {
      // An empty folder in the way (a setup script made it) is removed; anything with content is left alone.
      try {
        fs.rmdirSync(target);
      } catch {
        pieces.kept.push(name);
        continue;
      }
    }
    try {
      fs.renameSync(path.join(from, name), path.join(to, name));
      pieces.moved.push(name);
    } catch (e) {
      pieces.failed.push(name);
      error ??= message(e);
    }
  }
  if (pieces.kept.length === 0 && pieces.failed.length === 0) {
    try {
      fs.rmdirSync(from);
    } catch {
      // something appeared in it meanwhile; it stays
    }
  }
  const result: MoveResult = pieces.failed.length ? 'failed' : pieces.kept.length ? 'both' : 'moved';
  return { from, to, use: to, result, error, pieces };
}

export interface DataFolderPaths {
  /** Electron's appData (Windows %APPDATA%, Mac ~/Library/Application Support). */
  appData: string;
  home: string;
  documents: string;
}

/** The folder pairs, old → new. */
export function folderPairs(p: DataFolderPaths): { data: FolderPair; dot: FolderPair; meetings: FolderPair[] } {
  return {
    data: { from: path.join(p.appData, LEGACY_DATA_FOLDER), to: path.join(p.appData, DATA_FOLDER) },
    dot: { from: path.join(p.home, LEGACY_DOT_FOLDER), to: path.join(p.home, DOT_FOLDER) },
    // Meetings lived in Documents in early versions, then in the home folder. Each moves where it is.
    meetings: [
      { from: path.join(p.home, LEGACY_MEETINGS_FOLDER), to: path.join(p.home, MEETINGS_FOLDER) },
      { from: path.join(p.documents, LEGACY_MEETINGS_FOLDER), to: path.join(p.documents, MEETINGS_FOLDER) },
    ],
  };
}

export interface MoveReport {
  /** The app data folder to give Electron as userData. */
  userData: string;
  moves: FolderMove[];
}

/**
 * Moves every old-named folder that's still there. `move: false` (a development or test copy) only works out which
 * folder to use, by the same rule as the bench and the scripts (folder-rule.ts).
 */
export function moveDataFolders(p: DataFolderPaths, opts: { move: boolean }, fs: MoveFs = realFs): MoveReport {
  const pairs = folderPairs(p);
  const exists = (f: string) => fs.existsSync(f);
  const pickOnly = (pair: FolderPair, use: string): FolderMove => ({ ...pair, result: 'none', use });
  const moves: FolderMove[] = opts.move
    ? [moveAppData(pairs.data.from, pairs.data.to, fs), moveDot(pairs.dot.from, pairs.dot.to, fs), ...pairs.meetings.map((m) => moveOnce(m.from, m.to, fs))]
    : [
        pickOnly(pairs.data, pickAppData(pairs.data.to, pairs.data.from, exists)),
        pickOnly(pairs.dot, pairs.dot.to),
        ...pairs.meetings.map((m) => pickOnly(m, pickFolder(m.to, m.from, exists))),
      ];
  return { userData: moves[0].use, moves };
}

/**
 * Mac and Linux only: is another copy of the app (an older version) running from this data folder? Electron keeps a
 * SingletonLock link there pointing at "<computer>-<process id>". On those systems a folder can be renamed while
 * it's in use, so the move waits until that copy has quit. (Windows refuses the rename by itself.)
 */
export function otherCopyRunning(dataFolder: string, deps: { readlink(p: string): string; alive(pid: number): boolean }): boolean {
  let target: string;
  try {
    target = deps.readlink(path.join(dataFolder, 'SingletonLock'));
  } catch {
    return false;
  }
  const pid = Number(/-(\d+)$/.exec(target)?.[1]);
  return Number.isInteger(pid) && pid > 0 && pid !== process.pid && deps.alive(pid);
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** One log line per folder that was moved, couldn't move, or is there under both names; nothing when all is quiet. */
export function describeMoves(moves: readonly FolderMove[]): string[] {
  const out: string[] = [];
  for (const m of moves) {
    if (m.setAside) out.push(`Data folders: a leftover ${m.to} with no Updraft data in it was renamed to ${m.setAside} (safe to delete)`);
    if (m.pieces) {
      const p = m.pieces;
      if (p.moved.length) out.push(`Data folders: moved ${p.moved.join(', ')} from ${m.from} to ${m.to}`);
      if (p.kept.length) out.push(`Data folders: ${p.kept.join(', ')} already in ${m.to}; the old ones in ${m.from} are left alone`);
      if (p.failed.length) out.push(`Data folders: couldn't move ${p.failed.join(', ')} out of ${m.from} (${m.error}); using them there for now, will try again next start`);
      if (!p.moved.length && !p.kept.length && !p.failed.length && m.result === 'failed') out.push(`Data folders: couldn't read ${m.from} (${m.error}); will try again next start`);
    } else if (m.result === 'moved') out.push(`Data folders: moved ${m.from} to ${m.to}`);
    else if (m.result === 'failed') out.push(`Data folders: couldn't move ${m.from} (${m.error}); using it for now, will try again next start`);
    else if (m.result === 'both') out.push(`Data folders: both ${m.from} and ${m.to} exist; using ${m.to}, the old one is left alone`);
  }
  return out;
}
