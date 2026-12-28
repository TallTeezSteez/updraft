import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultWhisperDir } from '../stt/whisper-server';
import { decodeWav } from '../wav';
import { TrackWriter } from './track-writer';

// Turns a recording made elsewhere (iPhone Voice Memos .m4a, .mp3, .wav, video files...) into the
// "room" track of a meeting: 16 kHz mono chunks, the same format live meetings use. ffmpeg does the
// decoding, streamed, so a 2-hour file never has to fit in memory.

const LOG_TAIL_LINES = 8;

export interface ImportedAudio {
  seconds: number;
  /** When the recording was made, from the file's metadata, if it says. */
  recordedAt: Date | null;
}

/** The ffmpeg inside the installed Mac app, so importing needs nothing else installed. */
function bundledFfmpeg(): string[] {
  return process.platform === 'darwin' && process.resourcesPath ? [path.join(process.resourcesPath, 'ffmpeg', 'ffmpeg')] : [];
}

/** ffmpeg installed by `setup:whisper` (next to the whisper folder), the bundled one, or UPDRAFT_FFMPEG. */
export function ffmpegPath(): string | null {
  const candidates = [process.env.UPDRAFT_FFMPEG, path.join(path.dirname(defaultWhisperDir()), 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'), ...bundledFfmpeg()];
  return candidates.find((p): p is string => Boolean(p && existsSync(p))) ?? null;
}

export class MissingFfmpegError extends Error {
  constructor() {
    super('Audio file support (ffmpeg) is not installed on this PC yet, so only plain WAV files can be imported. See README → "Recordings from your phone".');
  }
}

/** "00:12:34.56" -> seconds */
function hms(text: string): number {
  const [h, m, s] = text.split(':').map(Number);
  return h * 3600 + m * 60 + s;
}

/** Reads the details ffmpeg prints about its input. */
export function parseFfmpegInfo(stderr: string): { durationSeconds: number | null; recordedAt: Date | null } {
  const duration = /Duration:\s*(\d+:\d+:\d+(?:\.\d+)?)/.exec(stderr);
  const created = /creation_time\s*:\s*(\S+)/.exec(stderr);
  const recordedAt = created ? new Date(created[1]) : null;
  return {
    durationSeconds: duration ? hms(duration[1]) : null,
    recordedAt: recordedAt && !Number.isNaN(recordedAt.getTime()) && recordedAt.getFullYear() > 2000 ? recordedAt : null,
  };
}

export async function convertRecording(
  input: string,
  audioDir: string,
  opts: { sampleRate: number; onProgress?: (fraction: number) => void },
): Promise<ImportedAudio> {
  const writer = new TrackWriter(audioDir, 'room', opts.sampleRate);
  const ffmpeg = ffmpegPath();
  if (!ffmpeg) {
    // Without ffmpeg, a WAV already in the right format still works.
    let wav: { pcm: Buffer; sampleRate: number };
    try {
      wav = decodeWav(readFileSync(input));
    } catch {
      throw new MissingFfmpegError();
    }
    if (wav.sampleRate !== opts.sampleRate) throw new MissingFfmpegError();
    writer.write(wav.pcm);
    writer.close();
    opts.onProgress?.(1);
    return { seconds: wav.pcm.length / 2 / opts.sampleRate, recordedAt: null };
  }

  const args = ['-hide_banner', '-nostdin', '-i', input, '-vn', '-ac', '1', '-ar', String(opts.sampleRate), '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1'];
  const proc = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  try {
    if (proc.pid) os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Not important.
  }
  let stderr = '';
  let duration: number | null = null;
  let carry: Buffer = Buffer.alloc(0);
  let bytes = 0;
  let writeError: Error | null = null;

  proc.stdout.on('data', (chunk: Buffer) => {
    // Keep samples whole: ffmpeg's pipe chunks can split one.
    const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    const usable = data.length - (data.length % 2);
    carry = data.subarray(usable);
    try {
      writer.write(data.subarray(0, usable));
    } catch (err) {
      writeError ??= err instanceof Error ? err : new Error(String(err));
      proc.kill();
    }
    bytes += usable;
    if (duration) opts.onProgress?.(Math.min(1, bytes / 2 / opts.sampleRate / duration));
  });
  proc.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
    if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    duration ??= parseFfmpegInfo(stderr).durationSeconds;
  });

  const code = await new Promise<number | null>((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', resolve);
  });
  writer.close();
  if (writeError) throw writeError;
  if (code !== 0) {
    const tail = stderr.trim().split(/\r?\n/).slice(-LOG_TAIL_LINES).join(' | ');
    throw new Error(`Couldn't read this audio file (ffmpeg exit ${code}): ${tail}`);
  }
  opts.onProgress?.(1);
  return { seconds: bytes / 2 / opts.sampleRate, recordedAt: parseFfmpegInfo(stderr).recordedAt };
}
