import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeSync } from 'node:fs';
import path from 'node:path';
import type { TrackId } from '../../shared/meetings';

const HEADER_BYTES = 44;
/** Write to disk at least this often, so a crash loses at most about a second of audio. */
const FLUSH_SECONDS = 1;
/** Ask Windows to commit the file to the physical disk this often (survives power loss too). */
const FSYNC_SECONDS = 30;

function wavHeader(dataBytes: number, sampleRate: number): Buffer {
  const h = Buffer.alloc(HEADER_BYTES);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

function chunkName(track: TrackId, index: number): string {
  return `${track}-${String(index).padStart(4, '0')}.wav`;
}

/**
 * Streams one track of a meeting to numbered WAV files ("you-0001.wav", ...), starting a new file
 * every `chunkSeconds`. Each file is playable once closed; after a crash the header sizes are stale,
 * but readers here use the file length, so nothing written is lost.
 */
export class TrackWriter {
  private fd: number | null = null;
  private index = 0;
  private fileBytes = 0;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private sinceFsync = 0;
  private totalBytes = 0;
  private readonly bytesPerSecond: number;

  /** `startIndex`: chunk files already written (a resumed meeting carries on after them, never over them). */
  constructor(
    private readonly dir: string,
    private readonly track: TrackId,
    private readonly sampleRate: number,
    private readonly chunkSeconds = 300,
    startIndex = 0,
  ) {
    this.bytesPerSecond = sampleRate * 2;
    this.index = startIndex;
    mkdirSync(dir, { recursive: true });
  }

  /** Bytes of PCM accepted so far (written or about to be). */
  get bytes(): number {
    return this.totalBytes;
  }

  write(pcm: Buffer): void {
    this.pending.push(pcm);
    this.pendingBytes += pcm.length;
    this.totalBytes += pcm.length;
    if (this.pendingBytes >= this.bytesPerSecond * FLUSH_SECONDS) this.flush();
  }

  flush(): void {
    let data = Buffer.concat(this.pending, this.pendingBytes);
    this.pending = [];
    this.pendingBytes = 0;
    const chunkBytes = this.bytesPerSecond * this.chunkSeconds;
    while (data.length > 0) {
      if (this.fd === null || this.fileBytes >= chunkBytes) this.rotate();
      const take = Math.min(data.length, chunkBytes - this.fileBytes);
      writeSync(this.fd!, data, 0, take);
      this.fileBytes += take;
      this.sinceFsync += take;
      data = data.subarray(take);
    }
    if (this.fd !== null && this.sinceFsync >= this.bytesPerSecond * FSYNC_SECONDS) {
      fsyncSync(this.fd);
      this.sinceFsync = 0;
    }
  }

  close(): void {
    this.flush();
    this.closeFile();
  }

  private rotate(): void {
    this.closeFile();
    this.index++;
    this.fd = openSync(path.join(this.dir, chunkName(this.track, this.index)), 'w');
    writeSync(this.fd, wavHeader(0, this.sampleRate));
    this.fileBytes = 0;
  }

  private closeFile(): void {
    if (this.fd === null) return;
    writeSync(this.fd, wavHeader(this.fileBytes, this.sampleRate), 0, HEADER_BYTES, 0);
    fsyncSync(this.fd);
    closeSync(this.fd);
    this.fd = null;
    this.sinceFsync = 0;
  }
}

/** A track's chunk files in recording order. */
export function listChunks(dir: string, track: TrackId): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => new RegExp(`^${track}-\\d{4}\\.wav$`).test(n))
    .sort()
    .map((n) => path.join(dir, n));
}

/** PCM bytes in a chunk file, from its length (headers may be stale after a crash). */
export function chunkPcmBytes(file: string): number {
  const bytes = Math.max(0, statSync(file).size - HEADER_BYTES);
  return bytes - (bytes % 2);
}

export function readChunkPcm(file: string): Buffer {
  const data = readFileSync(file).subarray(HEADER_BYTES);
  return data.subarray(0, data.length - (data.length % 2));
}

/** Seconds of audio recorded on a track. */
export function trackSeconds(dir: string, track: TrackId, sampleRate: number): number {
  return listChunks(dir, track).reduce((sum, f) => sum + chunkPcmBytes(f), 0) / 2 / sampleRate;
}
