// Automatic speaker labels (Settings → Meetings → Speaker labels, off by default).
//
// After a meeting is transcribed, one track is split into Speaker 1, 2, 3... on this PC:
//   calls:      the "them" track (the computer's audio). "You" always stays You: it's your own microphone.
//   in-person:  the "room" track (an imported or iPhone recording: everyone on one microphone).
// The engine is NVIDIA Nemotron-3 Diarization (Sortformer v3) run by the live-engine program (`--diarize`), on the
// NVIDIA GPU when its runtime is installed, otherwise the CPU. It returns only time ranges with a speaker number.
// No voice fingerprint (embedding) is returned, saved, or reused: every meeting starts from nothing, and the only
// thing kept is the label on each transcript line. If anything fails, the transcript keeps You and Them.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { autoSpeakerLabel, TRACK_LABELS, type SpeakerEdit, type TimedRow, type TrackId } from '../../shared/meetings';
import { parseTranscript } from '../../shared/meeting-text';
import { liveDir } from '../live/engines';
import { AUDIO_DIR, readMeta, TRANSCRIPT_FILE, updateMeta } from './library';
import { clock, rowsMarkdown } from './markdown';
import { readTimedTranscript, writeTimedTranscript } from './playback';
import { listChunks, readChunkPcm } from './track-writer';
import type { TranscriptLine } from './transcriber';

const SPEAKERS_DIR_NAME = 'nemotron-3-diarization';
const SPEAKERS_MODEL_FILE = 'nemotron3_diar_v3.onnx';

/** The speaker model installed by `npm run setup:live -- --speakers`, or null. */
export function speakerModelPath(dir = liveDir()): string | null {
  const file = path.join(dir, SPEAKERS_DIR_NAME, SPEAKERS_MODEL_FILE);
  return existsSync(file) ? file : null;
}

/** A stretch of the track where one speaker talks (seconds from the start of the track). Speakers count from 0. */
export interface SpeakerSegment {
  start: number;
  end: number;
  speaker: number;
}

export interface SpeakerSeparator {
  /** Shown in Settings, e.g. "Nemotron-3 Diarization on your NVIDIA GPU". */
  readonly label: string;
  separate(folder: string, track: TrackId, sampleRate: number): Promise<SpeakerSegment[]>;
}

/** live-engine --diarize: the track's audio goes in on stdin; one JSON line of segments comes back. */
export class SortformerSeparator implements SpeakerSeparator {
  constructor(private readonly opts: { exe: string; model: string; cudaDir: string | null; threads?: number; timeoutMs?: number }) {}

  get label(): string {
    return `Nemotron-3 Diarization on ${this.opts.cudaDir ? 'your NVIDIA GPU' : 'the CPU'}`;
  }

  async separate(folder: string, track: TrackId, sampleRate: number): Promise<SpeakerSegment[]> {
    if (this.opts.cudaDir) {
      try {
        return await this.run(folder, track, sampleRate, 'cuda');
      } catch (err) {
        console.warn(`[speakers] GPU didn't work, using the CPU: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return this.run(folder, track, sampleRate, 'cpu');
  }

  private run(folder: string, track: TrackId, sampleRate: number, provider: 'cuda' | 'cpu'): Promise<SpeakerSegment[]> {
    const env = { ...process.env };
    if (provider === 'cuda' && this.opts.cudaDir) env.PATH = `${this.opts.cudaDir};${env.PATH ?? ''}`;
    const threads = this.opts.threads ?? Math.max(2, Math.min(8, Math.floor(os.availableParallelism() / 2)));
    const args = ['--diarize', '--model', this.opts.model, '--provider', provider, '--threads', String(threads), '--rate', String(sampleRate)];
    const proc = spawn(this.opts.exe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env, cwd: path.dirname(this.opts.exe) });
    if (provider === 'cpu' && proc.pid) {
      try {
        os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // not important
      }
    }
    return new Promise<SpeakerSegment[]>((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => {
        proc.kill();
        reject(new Error('speaker labels took too long'));
      }, this.opts.timeoutMs ?? 15 * 60_000);
      proc.stdout!.setEncoding('utf8');
      proc.stdout!.on('data', (d: string) => (out += d));
      proc.stderr!.on('data', () => {}); // never logged
      proc.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      proc.on('exit', (code) => {
        clearTimeout(timer);
        let msg: { type?: string; message?: string; segments?: SpeakerSegment[]; ms?: number } = {};
        try {
          msg = JSON.parse(out.trim().split('\n').pop() ?? '');
        } catch {
          // fall through
        }
        if (msg.type === 'speakers' && Array.isArray(msg.segments)) {
          console.log(`[speakers] ${provider}: ${msg.segments.length} stretches in ${msg.ms} ms`);
          resolve(msg.segments.filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start && Number.isInteger(s.speaker)));
        } else reject(new Error(String(msg.message ?? `the speaker engine stopped (code ${code})`).slice(0, 300)));
      });
      proc.stdin!.on('error', () => {});
      // One chunk file at a time, so a long meeting is never held in memory twice.
      void (async () => {
        for (const file of listChunks(path.join(folder, AUDIO_DIR), track)) {
          if (!proc.stdin!.write(readChunkPcm(file))) await new Promise((r) => proc.stdin!.once('drain', r));
        }
        proc.stdin!.end();
      })().catch(() => proc.kill());
    });
  }
}

const FLOOR_STEP = 0.01;

/**
 * Where the speaker changes (seconds), for cutting speech before it's transcribed so each line is one person's.
 * At each moment the person "with the floor" is the one whose current stretch is longest, so a short "yeah" over
 * someone doesn't split their sentence. A change is placed in the middle of the pause between two people.
 */
export function speakerCuts(segments: SpeakerSegment[]): number[] {
  const end = Math.max(0, ...segments.map((s) => s.end));
  const n = Math.ceil(end / FLOOR_STEP) + 1;
  const floor = new Int32Array(n).fill(-1);
  const length = new Float64Array(n);
  for (const s of segments) {
    const len = s.end - s.start;
    for (let i = Math.max(0, Math.floor(s.start / FLOOR_STEP)); i < Math.min(n, Math.ceil(s.end / FLOOR_STEP)); i++) {
      if (len > length[i]) {
        length[i] = len;
        floor[i] = s.speaker;
      }
    }
  }
  const cuts: number[] = [];
  let who = -1;
  let lastHeard = 0;
  for (let i = 0; i < n; i++) {
    if (floor[i] < 0) continue;
    if (who >= 0 && floor[i] !== who) cuts.push(((lastHeard + 1 + i) / 2) * FLOOR_STEP);
    who = floor[i];
    lastHeard = i;
  }
  return cuts;
}

/** Lines closer than this to a speaker's stretch take that speaker when no stretch overlaps them. */
const NEAR_SECONDS = 1.0;

/**
 * Gives every line on `track` the speaker heard most during it. Speakers are numbered by when they first speak in
 * the transcript (S1, S2...). Lines on other tracks (You) are unchanged. A line no stretch overlaps takes the
 * nearest stretch within a second, else its nearest labeled line's speaker. Returns null when fewer than two
 * speakers were found: then the track keeps its usual label (Them), which is already right.
 */
export function assignSpeakers(lines: TranscriptLine[], track: TrackId, segments: SpeakerSegment[]): TranscriptLine[] | null {
  const raw: (number | null)[] = lines.map((l) => {
    if (l.track !== track) return null;
    const tally = new Map<number, number>();
    for (const s of segments) {
      const overlap = Math.min(l.end, s.end) - Math.max(l.start, s.start);
      if (overlap > 0) tally.set(s.speaker, (tally.get(s.speaker) ?? 0) + overlap);
    }
    if (tally.size) return [...tally.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
    let best: { d: number; speaker: number } | null = null;
    for (const s of segments) {
      const d = Math.max(s.start - l.end, l.start - s.end, 0);
      if (d <= NEAR_SECONDS && (!best || d < best.d)) best = { d, speaker: s.speaker };
    }
    return best ? best.speaker : -1;
  });
  // Lines still without one take the nearest labeled line's speaker on the same track.
  const onTrack = lines.map((l, i) => i).filter((i) => lines[i].track === track);
  for (const i of onTrack) {
    if (raw[i] !== -1) continue;
    let nearest: { d: number; speaker: number } | null = null;
    for (const j of onTrack) {
      const s = raw[j];
      if (s === null || s === -1) continue;
      const d = Math.abs(lines[j].start - lines[i].start);
      if (!nearest || d < nearest.d) nearest = { d, speaker: s };
    }
    raw[i] = nearest ? nearest.speaker : null;
  }
  const order = new Map<number, string>();
  for (const s of raw) if (s !== null && s !== -1 && !order.has(s)) order.set(s, `S${order.size + 1}`);
  if (order.size < 2) return null;
  return lines.map((l, i) => (raw[i] === null || raw[i] === -1 ? { ...l } : { ...l, speaker: order.get(raw[i]!)! }));
}

/** Which track Speaker labels split: an in-person recording's one microphone, or a call's computer audio. */
export function splitTrack(meta: { tracks: Partial<Record<TrackId, boolean>> }, tracks: TrackId[]): TrackId | null {
  if (meta.tracks.room) return tracks.includes('room') ? 'room' : null;
  return tracks.includes('them') ? 'them' : null;
}

// ---- Fixing labels: rename, merge, move a line ----

function speakersIn(rows: TimedRow[]): Set<string> {
  return new Set(rows.map((r) => r.speaker).filter((s): s is string => Boolean(s)));
}

/**
 * Applies one fix to a meeting's automatic speaker labels and saves it: transcript.json and transcript.md for
 * merges and moves (the same lines, in the same order, so Play keeps working), meeting.json for names.
 */
export function editSpeakers(folder: string, edit: SpeakerEdit): void {
  const timed = readTimedTranscript(folder);
  if (!timed) throw new Error("This meeting's transcript has no speaker labels to change");
  const rows = timed.rows.map((r) => ({ ...r }));
  const present = speakersIn(rows);
  if (!present.size) throw new Error('This meeting has no automatic speaker labels');
  const meta = readMeta(folder);
  const others: Record<string, string> = { ...(meta.speakers?.others ?? {}) };
  const known = (key: unknown): key is string => typeof key === 'string' && present.has(key);
  const saveNames = () => {
    const { others: _old, ...rest } = meta.speakers ?? {};
    updateMeta(folder, { speakers: Object.keys(others).length ? { ...rest, others } : rest });
  };

  if (edit?.kind === 'rename') {
    if (!known(edit.speaker)) throw new Error('That speaker is no longer in this transcript');
    const name = String(edit.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (name && name !== autoSpeakerLabel(edit.speaker)) others[edit.speaker] = name;
    else delete others[edit.speaker];
    saveNames();
    return;
  }
  if (edit?.kind === 'merge') {
    if (!known(edit.from) || !known(edit.into) || edit.from === edit.into) throw new Error('Pick two different speakers to merge');
    for (const r of rows) if (r.speaker === edit.from) r.speaker = edit.into;
    delete others[edit.from];
  } else if (edit?.kind === 'move') {
    const row = Number.isInteger(edit.index) ? rows[edit.index] : undefined;
    if (!row?.speaker) throw new Error('That line has no speaker label to change');
    let to = edit.to;
    if (to === 'new') {
      const top = Math.max(0, ...[...present].map((k) => Number(k.slice(1))));
      to = `S${top + 1}`;
    } else if (!known(to)) throw new Error('That speaker is no longer in this transcript');
    const from = row.speaker;
    row.speaker = to;
    if (!rows.some((r) => r.speaker === from)) delete others[from];
  } else {
    throw new Error('Unknown change');
  }
  writeTimedTranscript(folder, rows);
  relabelTranscript(folder, rows);
  saveNames();
}

const SPOKEN_LINE = /^\*\*(.+?)\*\* \((\d\d:\d\d:\d\d)\): (.*)$|^\*\*(\d\d:\d\d:\d\d)\*\* (.*)$/;

/**
 * Rewrites the labels in transcript.md to match `rows`. When the file has exactly one spoken line per row (always,
 * unless it was edited by hand), only each line's label changes and its text is kept as it is; otherwise the
 * transcript is written again from `rows`.
 */
function relabelTranscript(folder: string, rows: TimedRow[]): void {
  const file = path.join(folder, TRANSCRIPT_FILE);
  const meta = readMeta(folder);
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const lines = text.split('\n');
  const spoken = lines.map((l, i) => (SPOKEN_LINE.test(l.replace(/\r$/, '')) ? i : -1)).filter((i) => i >= 0);
  if (!text || spoken.length !== rows.length || parseTranscript(text).length !== rows.length) {
    writeFileSync(file, rowsMarkdown(meta, rows));
    return;
  }
  spoken.forEach((at, k) => {
    const cr = lines[at].endsWith('\r') ? '\r' : '';
    const m = SPOKEN_LINE.exec(lines[at].replace(/\r$/, ''))!;
    const said = m[3] ?? m[5];
    const row = rows[k];
    const label = row.speaker ? autoSpeakerLabel(row.speaker) : row.track === 'room' ? null : TRACK_LABELS[row.track];
    lines[at] = `${label ? `**${label}** (${clock(row.start)}): ` : `**${clock(row.start)}** `}${said}${cr}`;
  });
  writeFileSync(file, lines.join('\n'));
}
