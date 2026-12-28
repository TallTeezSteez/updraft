import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TrackId } from '../../shared/meetings';
import type { TimedSegment } from '../stt/whisper-server';
import { encodeWav, peakOf } from '../wav';
import { chunkPcmBytes, listChunks, readChunkPcm } from './track-writer';

/** Audio is sent to Whisper in pieces this long: small enough for steady progress and quick retries. */
const WINDOW_SECONDS = 60;
/** Pieces quieter than this (about -60 dBFS) have no speech; skipping them saves a lot of time. */
const SILENCE_PEAK = 0.001;
const PROGRESS_FILE = 'transcript-progress.json';

export interface TranscriptLine {
  track: TrackId;
  /** Seconds from the start of the meeting. */
  start: number;
  end: number;
  text: string;
  /** Speaker labels only: the automatic speaker ("S1"...) on the split track. */
  speaker?: string;
}

/** What the transcriber needs from a speech engine. */
export interface SegmentTranscriber {
  transcribeSegments(wav: Buffer): Promise<{ segments: TimedSegment[]; elapsedMs: number }>;
}

export interface TranscribeProgress {
  done: number;
  total: number;
  /** Seconds of meeting audio covered so far. */
  audioSeconds: number;
}

interface Window {
  key: string;
  track: TrackId;
  offset: number;
  pcm: Buffer;
}

/**
 * Splits a track's chunk files into fixed-length windows, reading one chunk file at a time. `tag` marks windows
 * transcribed differently (split at speaker changes), so progress saved without it is never reused for them.
 */
function* windows(audioDir: string, track: TrackId, sampleRate: number, tag = ''): Generator<Window> {
  const windowBytes = WINDOW_SECONDS * sampleRate * 2;
  let carry = Buffer.alloc(0);
  let offsetBytes = 0;
  let index = 0;
  const take = (pcm: Buffer): Window => {
    const w = { key: `${track}:${index++}${tag}`, track, offset: offsetBytes / 2 / sampleRate, pcm };
    offsetBytes += pcm.length;
    return w;
  };
  for (const file of listChunks(audioDir, track)) {
    carry = Buffer.concat([carry, readChunkPcm(file)]);
    while (carry.length >= windowBytes) {
      yield take(carry.subarray(0, windowBytes));
      carry = carry.subarray(windowBytes);
    }
  }
  if (carry.length >= sampleRate) yield take(carry); // a last piece of at least half a second
}

function countWindows(audioDir: string, track: TrackId, sampleRate: number): number {
  const bytes = listChunks(audioDir, track).reduce((sum, f) => sum + chunkPcmBytes(f), 0);
  const windowBytes = WINDOW_SECONDS * sampleRate * 2;
  return Math.floor(bytes / windowBytes) + (bytes % windowBytes >= sampleRate ? 1 : 0);
}

type ProgressFile = Record<string, TranscriptLine[]>;

function loadProgress(file: string): ProgressFile {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as ProgressFile;
  } catch {
    return {};
  }
}

function saveProgress(file: string, progress: ProgressFile): void {
  writeFileSync(`${file}.tmp`, JSON.stringify(progress));
  renameSync(`${file}.tmp`, file);
}

/**
 * Transcribes both tracks of a meeting and returns every line in time order. Finished pieces are
 * saved to transcript-progress.json as it goes, so a crash or a retry picks up where it stopped.
 */
export async function transcribeMeeting(
  folder: string,
  opts: {
    sampleRate: number;
    tracks: TrackId[];
    engine: SegmentTranscriber;
    onProgress?: (p: TranscribeProgress) => void;
    /**
     * Speaker labels: times (seconds from the start of the track) where the speaker changes on a track. Speech is
     * cut there before it's sent to Whisper, so every line is one person's.
     */
    cuts?: Partial<Record<TrackId, number[]>>;
  },
): Promise<TranscriptLine[]> {
  const audioDir = path.join(folder, 'audio');
  const progressFile = path.join(folder, PROGRESS_FILE);
  const progress = loadProgress(progressFile);
  const total = opts.tracks.reduce((sum, t) => sum + countWindows(audioDir, t, opts.sampleRate), 0);
  let done = 0;
  let audioSeconds = 0;
  opts.onProgress?.({ done, total, audioSeconds });

  for (const track of opts.tracks) {
    const cuts = opts.cuts?.[track];
    for (const w of windows(audioDir, track, opts.sampleRate, cuts ? ':s' : '')) {
      if (!progress[w.key]) {
        progress[w.key] = peakOf(w.pcm) < SILENCE_PEAK ? [] : await transcribeWindow(opts.engine, w, opts.sampleRate, cuts);
        saveProgress(progressFile, progress);
      }
      done++;
      audioSeconds += w.pcm.length / 2 / opts.sampleRate;
      opts.onProgress?.({ done, total, audioSeconds });
    }
  }

  return Object.entries(progress)
    .filter(([key]) => opts.tracks.some((t) => key.startsWith(`${t}:`)))
    .flatMap(([, lines]) => lines)
    .sort((a, b) => a.start - b.start || (a.track === b.track ? 0 : a.track === 'them' ? -1 : 1));
}

const FRAME_SECONDS = 0.03;
/** Speech separated by less silence than this is sent together (fewer requests, same accuracy). */
const MERGE_GAP_SECONDS = 2;
/** In a room recording, people take turns on one mic; a shorter merge gap keeps each turn on its own line. */
const ROOM_MERGE_GAP_SECONDS = 0.8;
const PAD_SECONDS = 0.25;
const MIN_SPEECH_SECONDS = 0.15;
/**
 * Whisper learned these from video captions and "hears" them in faint noise or a mic picking up the
 * speakers. Nobody says them in a work meeting as a whole line, so a line that is only this is dropped.
 */
const STOCK_PHRASES = /^(thanks|thank you) (so much )?for watching[.!]?$|^(please )?(like and )?subscribe[.!]?$|^see you (in the )?next (time|video)[.!]?$/i;

/**
 * Finds the stretches of a window that contain sound, as [start, end) sample offsets.
 * Whisper's own voice detection removes the silences before transcribing, so its timestamps
 * collapse: two remarks 20 s apart come back as one line at the first one's time. Sending each
 * stretch on its own keeps every line at the time it was actually said, so "You" and "Them"
 * interleave correctly.
 */
export function speechSpans(pcm: Buffer, sampleRate: number, mergeGapSeconds = MERGE_GAP_SECONDS): [number, number][] {
  const frame = Math.round(sampleRate * FRAME_SECONDS);
  const frames = Math.floor(pcm.length / 2 / frame);
  const rms: number[] = [];
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = 0; i < frame; i++) {
      const s = pcm.readInt16LE((f * frame + i) * 2) / 0x8000;
      sum += s * s;
    }
    rms.push(Math.sqrt(sum / frame));
  }
  // Threshold just above the background noise (10th-percentile level): never below about -48 dBFS,
  // and never above about -36 dBFS, so steady sound with no pauses still counts as sound.
  const floor = [...rms].sort((a, b) => a - b)[Math.floor(rms.length * 0.1)] ?? 0;
  const threshold = Math.min(0.015, Math.max(0.004, floor * 4));
  const spans: [number, number][] = [];
  const pad = Math.round(PAD_SECONDS / FRAME_SECONDS);
  const gap = Math.round(mergeGapSeconds / FRAME_SECONDS);
  for (let f = 0; f < frames; f++) {
    if (rms[f] <= threshold) continue;
    const start = Math.max(0, f - pad);
    let end = f;
    while (end < frames && rms[end] > threshold) end++;
    const last = spans[spans.length - 1];
    if (last && start - last[1] <= gap) last[1] = Math.min(frames, end + pad);
    else spans.push([start, Math.min(frames, end + pad)]);
    f = end;
  }
  const total = pcm.length / 2;
  return spans
    .filter(([a, b]) => (b - a) * FRAME_SECONDS >= MIN_SPEECH_SECONDS + PAD_SECONDS)
    .map(([a, b]) => [a * frame, b === frames ? total : Math.min(total, b * frame)]);
}

/** A piece shorter than this after cutting at a speaker change joins its neighbour instead. */
const MIN_PIECE_SECONDS = 0.4;

/**
 * Cuts speech spans (sample offsets in a window starting `offsetSeconds` into the track) at speaker changes
 * (`cuts`, seconds from the start of the track). Nothing is dropped: every sample of every span stays in a piece.
 */
export function splitSpans(spans: [number, number][], cuts: number[], offsetSeconds: number, sampleRate: number): [number, number][] {
  const min = Math.round(MIN_PIECE_SECONDS * sampleRate);
  const out: [number, number][] = [];
  for (const [a, b] of spans) {
    const at = cuts
      .map((c) => Math.round((c - offsetSeconds) * sampleRate))
      .filter((s) => s - a >= min && b - s >= min)
      .sort((x, y) => x - y);
    let from = a;
    for (const s of at) {
      if (s - from < min) continue;
      out.push([from, s]);
      from = s;
    }
    out.push([from, b]);
  }
  return out;
}

async function transcribeWindow(engine: SegmentTranscriber, w: Window, sampleRate: number, cuts?: number[]): Promise<TranscriptLine[]> {
  const lines: TranscriptLine[] = [];
  const spans = speechSpans(w.pcm, sampleRate, w.track === 'room' ? ROOM_MERGE_GAP_SECONDS : MERGE_GAP_SECONDS);
  for (const [a, b] of cuts ? splitSpans(spans, cuts, w.offset, sampleRate) : spans) {
    const wav = encodeWav(w.pcm.subarray(a * 2, b * 2), sampleRate);
    let result: Awaited<ReturnType<SegmentTranscriber['transcribeSegments']>>;
    try {
      result = await engine.transcribeSegments(wav);
    } catch (err) {
      // One retry: the engine restarts itself if it crashed.
      console.warn(`[meetings] ${w.key} failed, retrying: ${err instanceof Error ? err.message : String(err)}`);
      result = await engine.transcribeSegments(wav);
    }
    const offset = w.offset + a / sampleRate;
    for (const s of result.segments) {
      if (STOCK_PHRASES.test(s.text)) continue;
      lines.push({ track: w.track, start: offset + s.start, end: offset + s.end, text: s.text });
    }
  }
  return lines;
}

export function clearProgress(folder: string): void {
  rmSync(path.join(folder, PROGRESS_FILE), { force: true });
}
