// Drift's notes folder, found on its own (Nov 15, 2026: "Updraft captures, Drift keeps").
// Drift keeps the folder's location in drift-config.json (`notesFolder`) in its settings folder: %APPDATA%\Drift on
// Windows, ~/Library/Application Support/Drift on the Mac (Electron's appData is the same place). With no setting,
// Drift uses Documents\Drift. No Drift on this computer = null, and nothing is ever sent.
// Updraft only ever adds new files inside it (Notes/Meetings, Inbox) and never
// overwrites, renames or deletes anything there.
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export interface DriftPaths {
  appData: string;
  documents: string;
}

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Drift's notes folder, or null when Drift isn't on this computer. */
export function findDriftRoot(p: DriftPaths): string | null {
  try {
    const raw = JSON.parse(readFileSync(path.join(p.appData, 'Drift', 'drift-config.json'), 'utf8')) as { notesFolder?: unknown };
    if (typeof raw.notesFolder === 'string' && path.isAbsolute(raw.notesFolder) && isDir(raw.notesFolder)) return raw.notesFolder;
  } catch {
    /* no config: the default place */
  }
  const def = path.join(p.documents, 'Drift');
  // Drift makes Inbox and Notes on its first start; both there = it's really Drift's folder.
  return isDir(path.join(def, 'Inbox')) && isDir(path.join(def, 'Notes')) ? def : null;
}

/** A folder inside Drift's notes folder (made if missing), or null when Drift isn't here. `parts` are fixed names. */
export function driftSubfolder(p: DriftPaths, ...parts: string[]): string | null {
  const root = findDriftRoot(p);
  if (!root) return null;
  const dir = path.join(root, ...parts);
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    return isDir(dir) ? dir : null;
  } catch {
    return null;
  }
}

/** "- [ ] ..." lines from the "## Action items" part of a meeting's notes (empty when there are none). */
export function actionLines(notes: string): string[] {
  const m = /^## Action items\s*\n([\s\S]*?)(?=^## |^---\s*$|$(?![\s\S]))/m.exec(notes);
  if (!m) return [];
  return m[1].split('\n').map((l) => l.trim()).filter((l) => l.startsWith('- [ ] '));
}

/** The Inbox note for a meeting's to-dos: a link back to the meeting page, then the open items. */
export function inboxNote(title: string, meetingFile: string, lines: string[]): string {
  const page = meetingFile.replace(/\.md$/i, '');
  return ['---', 'tags: [meeting, todo]', 'source: updraft', '---', '', `# To-dos: ${title}`, '', `From [[${page}]].`, '', ...lines, ''].join('\n');
}

/** Writes `name` (or "name (2)", "name (3)"...) in `dir` without ever replacing a file. Returns the name used. */
export async function writeNew(dir: string, stem: string, ext: string, data: string | Buffer): Promise<string> {
  const { writeFile } = await import('node:fs/promises');
  for (let n = 1; n <= 99; n++) {
    const name = `${stem}${n === 1 ? '' : ` (${n})`}${ext}`;
    try {
      await writeFile(path.join(dir, name), data, { flag: 'wx' });
      return name;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error('too-many-copies');
}

/** File name without its folder or extension (safe for Drift: no characters Windows or Obsidian dislike). */
const plainStem = (file: string) => path.basename(file, path.extname(file)).replace(/[\\/:*?"<>|#^[\]]/g, ' ').trim().slice(0, 100) || 'Note';

/** One Scratchpad note as a Drift Inbox page (name = its first words). */
export function scratchPage(n: { text: string; createdAt: string }): { stem: string; body: string } {
  const first = n.text.trim().split(/\s+/).slice(0, 6).join(' ');
  const stem = plainStem(`Scratchpad - ${first || 'note'}.md`);
  return { stem, body: ['---', 'tags: [scratchpad]', 'source: updraft', `created: ${n.createdAt}`, '---', '', n.text.trim(), ''].join('\n') };
}

/** Copies every Scratchpad note into Drift's Inbox (Updraft's own copy is kept). Returns how many, or null without Drift. */
export async function moveScratchpadToDrift(p: DriftPaths, notes: { text: string; createdAt: string }[]): Promise<number | null> {
  const inbox = driftSubfolder(p, 'Inbox');
  if (!inbox) return null;
  let n = 0;
  for (const note of notes) {
    if (!note.text.trim()) continue;
    const { stem, body } = scratchPage(note);
    await writeNew(inbox, stem, '.md', body);
    n++;
  }
  return n;
}
