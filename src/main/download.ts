// Downloads one file and checks it against a known SHA-256. The file only appears under its real name once it has passed,
// so a failed or damaged download never replaces anything. Used by Check for updates and the Speech Models page.
import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, renameSync, rmSync, statfsSync } from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export type DownloadFailure = 'network' | 'server' | 'damaged' | 'disk' | 'cancelled';

export class DownloadError extends Error {
  constructor(readonly kind: DownloadFailure, message: string) {
    super(message);
  }
}

export type FetchLike = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<Response>;

export interface DownloadOptions {
  url: string;
  dest: string;
  sha256: string;
  fetch?: FetchLike;
  signal?: AbortSignal;
  /** Called with how many more bytes arrived. */
  onBytes?(bytes: number): void;
}

/** What to tell you, in plain words. */
export function plainDownloadError(err: unknown): string {
  const kind = err instanceof DownloadError ? err.kind : 'network';
  switch (kind) {
    case 'damaged':
      return "The download was damaged, so it wasn't installed. Nothing changed. Please try again.";
    case 'disk':
      return err instanceof Error ? err.message : 'There is not enough free disk space.';
    case 'server':
      return "The download server didn't have the file. Nothing changed. Please try again later.";
    case 'cancelled':
      return 'Download cancelled.';
    default:
      return "Couldn't finish the download. Check your internet connection and try again. Nothing changed.";
  }
}

/** Throws a plain message when the disk can't hold `bytes` more. */
export function requireFreeSpace(folder: string, bytes: number): void {
  mkdirSync(folder, { recursive: true });
  const info = statfsSync(folder);
  const free = info.bavail * info.bsize;
  if (free < bytes * 1.1) {
    const gb = (n: number) => (n / 1e9).toFixed(1);
    throw new DownloadError('disk', `There isn't enough free disk space. This needs ${gb(bytes * 1.1)} GB and ${gb(free)} GB is free.`);
  }
}

export async function downloadVerified(o: DownloadOptions): Promise<void> {
  const { dest } = o;
  const partial = `${dest}.partial`;
  mkdirSync(path.dirname(dest), { recursive: true });
  const hash = createHash('sha256');
  try {
    let res: Response;
    try {
      res = await (o.fetch ?? fetch)(o.url, { signal: o.signal, headers: { 'User-Agent': 'Updraft' } });
    } catch (err) {
      throw o.signal?.aborted ? new DownloadError('cancelled', 'cancelled') : new DownloadError('network', String(err));
    }
    if (!res.ok || !res.body) throw new DownloadError('server', `HTTP ${res.status}`);
    const meter = new Transform({
      transform(chunk: Buffer, _enc, done) {
        hash.update(chunk);
        o.onBytes?.(chunk.length);
        done(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(res.body as never), meter, createWriteStream(partial), { signal: o.signal });
    } catch (err) {
      if (o.signal?.aborted) throw new DownloadError('cancelled', 'cancelled');
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOSPC') throw new DownloadError('disk', 'The disk filled up during the download. Free some space and try again.');
      throw new DownloadError('network', String(err));
    }
    if (hash.digest('hex') !== o.sha256.toLowerCase()) throw new DownloadError('damaged', 'SHA-256 mismatch');
    renameSync(partial, dest);
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
}
