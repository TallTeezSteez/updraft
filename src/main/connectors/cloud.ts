// Is a file really on this PC, or only in the cloud (OneDrive "Files On-Demand", iCloud "Optimise Mac Storage")?
// Reading a cloud-only file makes the sync app download it, so Connectors never reads one: it says "not on this PC".
//
// The check never opens a file's contents:
// - A cloud-only file has a size but no disk space given to it (stat's `blocks` is 0). Checked against real OneDrive
//   placeholders on the gaming PC: every one had 0 blocks and a cloud attribute; no local file had either.
// - Windows keeps very small files (under about 700 bytes, up to 4 KB on some drives) inside the file table, and
//   those show 0 blocks too. So on Windows a small file with 0 blocks gets its attributes asked for (one batched,
//   hidden PowerShell call, cached until the file changes; only one call at a time): Offline, Recall on open or
//   Recall on data access mean cloud-only. If that can't be asked, the file is treated as cloud-only (never downloaded
//   by mistake) and asked again no sooner than 5 minutes later.
// - On a Mac, an evicted iCloud file has 0 blocks ("dataless"); older macOS replaces it with ".name.icloud".
// - Links are never followed (lstat): a link counts as no file at all, so nothing outside the folder is read.
import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import path from 'node:path';

export interface FileState {
  size: number;
  mtimeMs: number;
  cloudOnly: boolean;
}

/** FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_OPEN | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS */
export const WINDOWS_CLOUD_ATTRIBUTES = 0x1000 | 0x40000 | 0x400000;
/** No file this big can live inside Windows' file table, so 0 blocks means cloud-only for sure. */
const RESIDENT_MAX = 4096;
/** A file whose attributes couldn't be had is asked about again no sooner than this. */
export const ATTRIBUTE_RETRY_MS = 5 * 60_000;

export interface ProbeDeps {
  platform: NodeJS.Platform;
  /** Like lstat: a link is reported as a link (isFile() false), never followed. */
  stat(file: string): Promise<{ size: number; blocks: number; mtimeMs: number; isFile(): boolean } | null>;
  /** Windows attributes for each file (NaN if unknown). */
  attributes(files: string[]): Promise<number[]>;
  now?(): number;
}

/**
 * Windows file attributes through one hidden PowerShell call. Paths go in on stdin as UTF-8 (so accented names
 * work and nothing needs quoting); one number per line comes back, -1 for a file that couldn't be asked about.
 */
const ATTRIBUTE_SCRIPT =
  '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false); [Console]::In.ReadToEnd() -split "`n" | ForEach-Object { $p=$_.TrimEnd("`r"); if ($p) { try { [int][System.IO.File]::GetAttributes($p) } catch { -1 } } }';

function windowsAttributes(files: string[]): Promise<number[]> {
  if (!files.length) return Promise.resolve([]);
  return new Promise((resolve) => {
    const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ATTRIBUTE_SCRIPT], { windowsHide: true, timeout: 15_000, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) return resolve(files.map(() => NaN));
      const nums = String(stdout).trim().split(/\s+/).map(Number);
      resolve(files.map((_, i) => (Number.isInteger(nums[i]) && nums[i] >= 0 ? nums[i] : NaN)));
    });
    child.stdin?.end(`${files.join('\n')}\n`, 'utf8');
  });
}

export const realProbeDeps: ProbeDeps = {
  platform: process.platform,
  stat: async (file) => {
    try {
      return await lstat(file);
    } catch {
      return null;
    }
  },
  attributes: windowsAttributes,
};

interface Answer {
  key: string;
  cloudOnly: boolean;
  /** Set when the attributes couldn't be had: treated as cloud-only until then, then asked again. */
  retryAt?: number;
}

/** Looks at files without reading them. Windows attribute answers are kept until the file's size or time changes. */
export class FileProbe {
  private readonly answers = new Map<string, Answer>();
  /** Only one PowerShell call at a time; later ones wait their turn (and usually find their answer cached). */
  private queue: Promise<unknown> = Promise.resolve();
  /** How many PowerShell attribute calls were made (for tests). */
  attributeCalls = 0;

  constructor(private readonly deps: ProbeDeps = realProbeDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private cached(file: string, key: string): Answer | null {
    const a = this.answers.get(file);
    if (!a || a.key !== key) return null;
    if (a.retryAt !== undefined && this.now() >= a.retryAt) return null;
    return a;
  }

  /** For each file: null if it isn't there (or is a link, and isn't an iCloud stub), else its size, time and whether it's cloud-only. */
  async probe(files: string[]): Promise<(FileState | null)[]> {
    const stats = await Promise.all(files.map((f) => this.deps.stat(f)));
    const out: (FileState | null)[] = [];
    const ask: { i: number; file: string; key: string }[] = [];
    for (let i = 0; i < files.length; i++) {
      const s = stats[i];
      if (!s || !s.isFile()) {
        out.push(!s && (await this.icloudStub(files[i])) ? { size: 0, mtimeMs: 0, cloudOnly: true } : null);
        continue;
      }
      const state: FileState = { size: s.size, mtimeMs: s.mtimeMs, cloudOnly: false };
      out.push(state);
      if (s.size === 0 || s.blocks !== 0) continue;
      if (this.deps.platform !== 'win32' || s.size > RESIDENT_MAX) {
        state.cloudOnly = true;
        continue;
      }
      const key = `${s.size}:${s.mtimeMs}`;
      const known = this.cached(files[i], key);
      if (known) state.cloudOnly = known.cloudOnly;
      else ask.push({ i, file: files[i], key });
    }
    if (ask.length) {
      const run = this.queue.then(async () => {
        // Another call may have asked about the same files while this one waited.
        const still = ask.filter((a) => !this.cached(a.file, a.key));
        if (!still.length) return;
        this.attributeCalls++;
        const attrs = await this.deps.attributes(still.map((a) => a.file));
        still.forEach((a, n) => {
          const attr = attrs[n];
          if (Number.isFinite(attr)) this.answers.set(a.file, { key: a.key, cloudOnly: (attr & WINDOWS_CLOUD_ATTRIBUTES) !== 0 });
          else this.answers.set(a.file, { key: a.key, cloudOnly: true, retryAt: this.now() + ATTRIBUTE_RETRY_MS });
        });
      });
      this.queue = run.catch(() => {});
      await run.catch(() => {});
      for (const a of ask) out[a.i]!.cloudOnly = this.answers.get(a.file)?.key === a.key ? this.answers.get(a.file)!.cloudOnly : true;
    }
    return out;
  }

  /** Older macOS swaps an evicted iCloud file for ".name.icloud" beside it. */
  private async icloudStub(file: string): Promise<boolean> {
    if (this.deps.platform !== 'darwin') return false;
    const stub = path.join(path.dirname(file), `.${path.basename(file)}.icloud`);
    const s = await this.deps.stat(stub);
    return Boolean(s?.isFile());
  }
}
