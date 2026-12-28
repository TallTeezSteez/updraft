import path from 'node:path';

// On a Mac, cloud services keep their folders in known places under your Library.
const CLOUD_STORAGE: [RegExp, string][] = [
  [/^OneDrive(-(.+))?$/i, 'OneDrive'],
  [/^Dropbox/i, 'Dropbox'],
  [/^GoogleDrive/i, 'Google Drive'],
  [/^Box/i, 'Box'],
];

function isInside(dir: string, parent: string): boolean {
  const rel = path.relative(parent, dir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * The cloud service that copies `dir` off this Mac, or null if it stays here. Desktop and Documents only count when
 * iCloud's "Desktop & Documents" is on, which `icloudDesktopDocuments` says.
 */
export function macSyncedFolderService(dir: string, home: string, icloudDesktopDocuments: boolean): string | null {
  const full = path.resolve(dir);
  if (isInside(full, path.join(home, 'Library', 'Mobile Documents'))) return 'iCloud Drive';
  if (icloudDesktopDocuments && (isInside(full, path.join(home, 'Desktop')) || isInside(full, path.join(home, 'Documents')))) return 'iCloud Drive';
  const storage = path.join(home, 'Library', 'CloudStorage');
  if (isInside(full, storage) && full !== storage) {
    const name = path.relative(storage, full).split(path.sep)[0];
    for (const [pattern, service] of CLOUD_STORAGE) {
      if (pattern.test(name)) {
        const org = service === 'OneDrive' ? /^OneDrive-(.+)$/i.exec(name)?.[1] : undefined;
        return org && org !== 'Personal' ? `OneDrive (${org})` : service;
      }
    }
    return name.split('-')[0];
  }
  return null;
}
