// Unpacks the NVIDIA speed files, which arrive as zip files. Windows' own tar reads zip files; on a Mac (in tests) so does macOS's.
import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

const TAR = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';

function untar(archive: string, into: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(TAR, ['-xf', archive, '-C', into], { windowsHide: true, timeout: 10 * 60_000 }, (err) => (err ? reject(err) : resolve()));
  });
}

function dllsIn(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return dllsIn(full);
    return name.toLowerCase().endsWith('.dll') ? [full] : [];
  });
}

/** "engine": a fresh copy of everything, so old DLLs can't mix in. "dlls": adds only the DLLs to the folder. */
export async function unpackArchive(kind: 'engine' | 'dlls', archive: string, into: string): Promise<void> {
  const staging = mkdtempSync(path.join(path.dirname(archive), 'unpack-'));
  try {
    await untar(archive, staging);
    if (kind === 'engine') {
      rmSync(into, { recursive: true, force: true });
      mkdirSync(path.dirname(into), { recursive: true });
      mkdirSync(into, { recursive: true });
      await untar(archive, into);
      return;
    }
    mkdirSync(into, { recursive: true });
    for (const dll of dllsIn(staging)) copyFileSync(dll, path.join(into, path.basename(dll)));
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
