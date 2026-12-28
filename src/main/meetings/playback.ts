// Play buttons on transcript lines, and how long meeting audio is kept for them.
//
//   transcript.json   every line of transcript.md with its exact start and end (seconds) and its track.
//                     Written next to transcript.md since this version; older meetings don't have it, so
//                     they open as before with no play buttons.
//   audio/            the recording, kept for Settings → Meetings → "Keep meeting audio" (default 30 days),
//                     unencrypted, then deleted. The transcript always stays.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { TimedTranscript, TimedRow, TrackId } from '../../shared/meetings';
import type { MeetingAudioRetention } from '../../shared/settings';
import { writeFileAtomic } from '../fs-atomic';
import { encodeWav } from '../wav';
import { AUDIO_DIR, audioExpiresAt, deleteAudio, META_FILE, readMeta, TIMED_FILE, TRANSCRIPT_FILE } from './library';
import { chunkPcmBytes, listChunks, readChunkPcm } from './track-writer';

export { audioExpiresAt, TIMED_FILE };
const TRACKS: TrackId[] = ['you', 'them', 'room'];
/** A line's clip never runs longer than this (a runaway end time can't load a whole meeting into memory). */
const MAX_CLIP_SECONDS = 600;

export function writeTimedTranscript(folder: string, rows: TimedRow[]): void {
  const data: TimedTranscript = {
    version: 1,
    rows: rows.map((r) => ({
      track: r.track,
      start: round(r.start),
      end: round(Math.max(r.start, r.end)),
      text: r.text,
      ...(r.speaker ? { speaker: r.speaker } : {}),
    })),
  };
  writeFileAtomic(path.join(folder, TIMED_FILE), JSON.stringify(data, null, 1));
}

const round = (s: number) => Math.round(s * 1000) / 1000;

/** The timed transcript, or null when there isn't one (older meetings) or it can't be read. */
export function readTimedTranscript(folder: string): TimedTranscript | null {
  const file = path.join(folder, TIMED_FILE);
  if (!existsSync(file)) return null;
  try {
    const data = JSON.parse(readFileSync(file, 'utf8')) as TimedTranscript;
    if (data?.version !== 1 || !Array.isArray(data.rows)) return null;
    const rows = data.rows.filter(
      (r) =>
        r &&
        TRACKS.includes(r.track) &&
        Number.isFinite(r.start) &&
        Number.isFinite(r.end) &&
        r.end >= r.start &&
        r.start >= 0 &&
        typeof r.text === 'string' &&
        (r.speaker === undefined || (typeof r.speaker === 'string' && /^S\d{1,2}$/.test(r.speaker))),
    );
    return rows.length === data.rows.length ? { version: 1, rows } : null;
  } catch {
    return null;
  }
}

/**
 * Exactly `start`..`end` seconds of one track, as 16-bit PCM. Reads only the chunk files that overlap.
 * Returns null when the audio for that range is gone (deleted, or shorter than the line). With `partial`, a line
 * whose end runs past the audio (Whisper's end times can overshoot by a moment) gets what is there instead.
 */
export function readTrackRange(audioDir: string, track: TrackId, sampleRate: number, start: number, end: number, partial = false): Buffer | null {
  const from = Math.max(0, Math.round(start * sampleRate)) * 2;
  const to = Math.max(from, Math.round(Math.min(end, start + MAX_CLIP_SECONDS) * sampleRate) * 2);
  const parts: Buffer[] = [];
  let offset = 0;
  for (const file of listChunks(audioDir, track)) {
    const bytes = chunkPcmBytes(file);
    const fileStart = offset;
    offset += bytes;
    if (offset <= from) continue;
    if (fileStart >= to) break;
    const pcm = readChunkPcm(file);
    parts.push(pcm.subarray(Math.max(0, from - fileStart), Math.min(pcm.length, to - fileStart)));
  }
  if (offset < to && (!partial || offset <= from)) return null;
  return Buffer.concat(parts);
}

/** One line of a meeting as a WAV file, for its play button. */
export function lineClip(folder: string, index: number): Buffer | null {
  const timed = readTimedTranscript(folder);
  const row = timed?.rows[index];
  if (!row) return null;
  const meta = readMeta(folder);
  const pcm = readTrackRange(path.join(folder, AUDIO_DIR), row.track, meta.sampleRate, row.start, row.end, true);
  return pcm && pcm.length ? encodeWav(pcm, meta.sampleRate) : null;
}

/** A little audio either side of a live line, so its first and last words aren't clipped. */
const LIVE_PAD_SECONDS = 0.25;

/**
 * A live line (heard while the meeting records) as a WAV: only its track and time range, read from the audio
 * already saved to disk. The recorder writes to disk about once a second, so a line said a moment ago may not be
 * there yet: then this returns null and the Play button tries again shortly. Reading never touches the recording.
 */
export function liveLineClip(folder: string, track: TrackId, start: number, end: number): Buffer | null {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || start < 0) return null;
  const meta = readMeta(folder);
  const pcm = readTrackRange(path.join(folder, AUDIO_DIR), track, meta.sampleRate, Math.max(0, start - LIVE_PAD_SECONDS), end + LIVE_PAD_SECONDS);
  return pcm && pcm.length ? encodeWav(pcm, meta.sampleRate) : null;
}

/**
 * Audio this setting removes: only from finished meetings whose transcript is saved. Never from a meeting
 * that is recording, being transcribed, waiting, failed (the audio is its only copy), or whose transcript
 * came out empty (kept so you can check the mic).
 */
function expiredFolders(root: string, retention: MeetingAudioRetention, now: number, busy: ReadonlySet<string>): string[] {
  if (retention === 'forever') return [];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    const folder = path.join(root, name);
    if (busy.has(name) || !existsSync(path.join(folder, META_FILE))) continue;
    try {
      const meta = readMeta(folder);
      if (meta.status !== 'done' && meta.status !== 'notes-failed') continue;
      if (meta.error && meta.status === 'done') continue;
      if (!existsSync(path.join(folder, TRANSCRIPT_FILE))) continue;
      if (!existsSync(path.join(folder, AUDIO_DIR)) || readdirSync(path.join(folder, AUDIO_DIR)).length === 0) continue;
      const due = audioExpiresAt(meta, retention);
      if (due !== null && now >= due) out.push(folder);
    } catch {
      // An unreadable meeting.json: leave it alone.
    }
  }
  return out;
}

/** How many meetings would lose their audio if this setting were chosen now (for the confirmation). */
export function countExpiredAudio(root: string, retention: MeetingAudioRetention, now: number, busy: ReadonlySet<string> = new Set()): number {
  return expiredFolders(root, retention, now, busy).length;
}

/** Deletes expired audio (transcripts stay); returns how many meetings it was removed from. */
export function sweepMeetingAudio(root: string, retention: MeetingAudioRetention, now: number, busy: ReadonlySet<string> = new Set()): number {
  let removed = 0;
  for (const folder of expiredFolders(root, retention, now, busy)) {
    try {
      deleteAudio(folder);
      removed++;
    } catch (err) {
      // A file open in another app: tried again on the next sweep.
      console.warn(`[meetings] could not delete the audio of ${path.basename(folder)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (removed) console.log(`[meetings] deleted expired audio from ${removed} meeting(s); transcripts kept`);
  return removed;
}
