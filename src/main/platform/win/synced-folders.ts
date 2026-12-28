import path from 'node:path';

// Folders that a cloud service copies off this PC. OneDrive sets environment variables for its
// folders (including when it has taken over Documents/Desktop); the others are recognized by name.
const ONEDRIVE_VARS = ['OneDrive', 'OneDriveCommercial', 'OneDriveConsumer'];
const BY_FOLDER_NAME: [RegExp, string][] = [
  [/^OneDrive( - .+)?$/i, 'OneDrive'],
  [/^Dropbox( \(.+\))?$/i, 'Dropbox'],
  [/^(Google Drive|My Drive)$/i, 'Google Drive'],
  [/^iCloud ?Drive$/i, 'iCloud Drive'],
  [/^Box$/i, 'Box'],
];

function isInside(dir: string, parent: string): boolean {
  const rel = path.win32.relative(parent.toLowerCase(), dir.toLowerCase());
  return rel === '' || (!rel.startsWith('..') && !path.win32.isAbsolute(rel));
}

/** The cloud service that syncs `dir`, like "OneDrive (Blue Ridge Electric)", or null if it stays on this PC. */
export function syncedFolderService(dir: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const full = path.win32.resolve(dir);
  for (const name of ONEDRIVE_VARS) {
    const root = env[name];
    if (root && isInside(full, root)) {
      const org = /^OneDrive - (.+)$/i.exec(path.win32.basename(root))?.[1];
      return org ? `OneDrive (${org})` : 'OneDrive';
    }
  }
  for (const part of full.split(/[\\/]/)) {
    for (const [pattern, service] of BY_FOLDER_NAME) if (pattern.test(part)) return service;
  }
  return null;
}
