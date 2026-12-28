// Stage timings for one dictation, and the summary of many of them. Pure: no Electron, no files.
// A timing line holds numbers and names of engines only. It never holds what was said (see formatTimingLine).

const TIMING_OUTCOMES = ['pasted', 'copied', 'shown', 'empty', 'error', 'cancelled'] as const;
export type TimingOutcome = (typeof TIMING_OUTCOMES)[number];

/** One dictation, start to finish. Times are milliseconds; null means that step did not happen. */
export interface DictationTiming {
  outcome: TimingOutcome;
  /** The speech engine's name, e.g. "whisper.cpp (cuda, ggml-large-v3-turbo-q5_0.bin, voice detection)". */
  engine: string;
  /** Key down until the mic was open. */
  keyDownToMicMs: number | null;
  /** How much audio was recorded. */
  recordMs: number;
  /** Key up until the recorder had stopped and handed over the audio (stop, flush and the message between windows). */
  recorderStopMs: number | null;
  /** Turning the audio into a WAV file in memory. */
  wavEncodeMs: number | null;
  transcribeMs: number | null;
  /** null when Claude cleanup is off or did not run. */
  cleanupMs: number | null;
  /** null when no transform ran. */
  transformMs: number | null;
  /** The paste step as the helper reports it. It only answers after the clipboard-restore wait, so it runs long. */
  pasteMs: number | null;
  /** The wait before the clipboard is put back (the setting). The text itself appears before this wait. */
  pasteRestoreDelayMs: number | null;
  /** Key up until the paste step answered (pasted or copied). null when nothing was produced. */
  releaseToDoneMs: number | null;
  /**
   * ESTIMATE of key up until the text appeared: releaseToDoneMs minus pasteRestoreDelayMs. Only for pasted dictations.
   * It is an estimate because the helper has no "Ctrl+V sent" time stamp.
   */
  releaseToTextMsEstimate: number | null;
  /** How many words came out (a count, not the words). */
  words: number;
}

const TIMING_PREFIX = '[timing] ';

/** Stages summarized from the log, in the order they happen. */
export const TIMING_STAGES = [
  'keyDownToMicMs',
  'recordMs',
  'recorderStopMs',
  'wavEncodeMs',
  'transcribeMs',
  'cleanupMs',
  'transformMs',
  'pasteMs',
  'releaseToDoneMs',
  'releaseToTextMsEstimate',
] as const;
type TimingStage = (typeof TIMING_STAGES)[number];

const ms = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

/** Keeps only the known fields, with the right types. Anything else (including any text) is dropped. */
export function sanitizeTiming(raw: Partial<Record<keyof DictationTiming, unknown>>): DictationTiming {
  const outcome = (TIMING_OUTCOMES as readonly unknown[]).includes(raw.outcome) ? (raw.outcome as TimingOutcome) : 'error';
  // The engine name is a short label; control characters and long strings are cut so nothing else can ride along.
  const engine = typeof raw.engine === 'string' ? raw.engine.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 120) : '';
  return {
    outcome,
    engine,
    keyDownToMicMs: ms(raw.keyDownToMicMs),
    recordMs: ms(raw.recordMs) ?? 0,
    recorderStopMs: ms(raw.recorderStopMs),
    wavEncodeMs: ms(raw.wavEncodeMs),
    transcribeMs: ms(raw.transcribeMs),
    cleanupMs: ms(raw.cleanupMs),
    transformMs: ms(raw.transformMs),
    pasteMs: ms(raw.pasteMs),
    pasteRestoreDelayMs: ms(raw.pasteRestoreDelayMs),
    releaseToDoneMs: ms(raw.releaseToDoneMs),
    releaseToTextMsEstimate: ms(raw.releaseToTextMsEstimate),
    words: ms(raw.words) ?? 0,
  };
}

/** The one log line for a dictation: `[timing] {json}`. */
export function formatTimingLine(t: DictationTiming): string {
  return TIMING_PREFIX + JSON.stringify(sanitizeTiming(t));
}

export interface TimingEntry {
  /** When the line was logged (from the log's own time stamp); null if the line had none. */
  at: Date | null;
  timing: DictationTiming;
}

/** Reads one log line (with or without the "2026-11-06T10:00:00.000Z INFO  " start); null if it isn't a timing line. */
export function parseTimingLine(line: string): TimingEntry | null {
  const i = line.indexOf(TIMING_PREFIX);
  if (i < 0) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(line.slice(i + TIMING_PREFIX.length).trim());
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const stamp = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\b/.exec(line.trimStart());
  const at = stamp ? new Date(stamp[1]) : null;
  return { at: at && !Number.isNaN(at.getTime()) ? at : null, timing: sanitizeTiming(raw as Record<string, unknown>) };
}

export interface TimingWindow {
  /** Only lines at or after this time. Lines with no time stamp are left out when a window is given. */
  since?: Date;
  until?: Date;
}

/** Every timing line in some log text, optionally only those inside a date window. */
export function parseTimings(logText: string, window: TimingWindow = {}): TimingEntry[] {
  const out: TimingEntry[] = [];
  for (const line of logText.split(/\r?\n/)) {
    const e = parseTimingLine(line);
    if (!e) continue;
    if (window.since || window.until) {
      if (!e.at) continue;
      if (window.since && e.at < window.since) continue;
      if (window.until && e.at > window.until) continue;
    }
    out.push(e);
  }
  return out;
}

/** Nearest-rank percentile of numbers (0 when there are none). */
export function percentileOf(values: readonly number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

interface StageSummary {
  /** How many dictations had this stage. */
  n: number;
  p50: number;
  p95: number;
}

export interface TimingSummary {
  dictations: number;
  byOutcome: Partial<Record<TimingOutcome, number>>;
  /** The engines seen, with how many dictations each. */
  engines: Record<string, number>;
  stages: Record<TimingStage, StageSummary>;
  words: { total: number; p50: number };
}

/** p50 and p95 of each stage, over the dictations given. Stages a dictation skipped (null) are not counted. */
export function summarizeTimings(entries: readonly TimingEntry[]): TimingSummary {
  const byOutcome: Partial<Record<TimingOutcome, number>> = {};
  const engines: Record<string, number> = {};
  for (const { timing } of entries) {
    byOutcome[timing.outcome] = (byOutcome[timing.outcome] ?? 0) + 1;
    if (timing.engine) engines[timing.engine] = (engines[timing.engine] ?? 0) + 1;
  }
  const stages = {} as Record<TimingStage, StageSummary>;
  for (const stage of TIMING_STAGES) {
    const values = entries.map((e) => e.timing[stage]).filter((v): v is number => v !== null);
    stages[stage] = { n: values.length, p50: percentileOf(values, 0.5), p95: percentileOf(values, 0.95) };
  }
  const words = entries.map((e) => e.timing.words);
  return { dictations: entries.length, byOutcome, engines, stages, words: { total: words.reduce((a, b) => a + b, 0), p50: percentileOf(words, 0.5) } };
}
