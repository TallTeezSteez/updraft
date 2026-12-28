// The bench's result file, the "keep only clear wins" rule (AGENTS.md, rule 4) and the noise guard. Pure.
// A result holds scores and timings only: no audio, no transcripts, no expected text.
import type { TimingSummary } from './bench-timings.js';

export const BENCH_FORMAT = 'updraft-bench';

/** What one run of the whole sample set scored. */
export interface RunSummary {
  samples: number;
  words: number;
  wordErrors: number;
  /** Word error rate in points (0-100), e.g. 4.2. */
  werPoints: number;
  nameMisses: number;
  numberMisses: number;
  punctuationErrors: number;
  /** Clips where the engine failed (not "heard it wrong": it gave an error). */
  failedSamples: number;
  /** Engine time per clip after the audio was handed over (the lab stand-in for release-to-text). */
  p50Ms: number;
  p95Ms: number;
  /** Silence pack clips that produced text. Must be 0. */
  silentClipFailures: number;
}

export interface SilenceReport {
  clips: number;
  /** Names of the clips that produced text ("keyboard-clicks"); never the text. */
  failed: string[];
  /** Names of the clips the engine errored on (no text, but not a clean pass). */
  errors: string[];
}

export interface ScoreGroup {
  samples: number;
  wer: number;
  nameMisses: number;
  numberMisses: number;
  punctuationErrors: number;
  p50Ms: number;
  p95Ms: number;
}

export interface BenchResult {
  format: typeof BENCH_FORMAT;
  version: 1;
  label: string;
  at: string;
  machine: { platform: string; arch: string; cpu: string; cores: number; memoryGb: number };
  engine: { name: string; model: string; language: string; threads: number; dictionaryWords: number; replacements: number; startMs: number };
  /** Settings changed with --setting for this run (candidates). */
  overrides: Record<string, string>;
  /** The run chosen as the middle of all runs (by word errors, then p95). */
  median: RunSummary & {
    byMic: Record<string, ScoreGroup>;
    byPlace: Record<string, ScoreGroup>;
    byCategory: Record<string, ScoreGroup>;
    silence: SilenceReport;
  };
  /** Every run, in the order they ran. */
  runs: RunSummary[];
  /** Spread (highest minus lowest) across the runs. */
  spread: { werPoints: number; p50Ms: number; p95Ms: number };
  /** Real dictation timings from the app's log, if asked for with --field-days. */
  field: { days: number; summary: TimingSummary } | null;
}

export type Verdict = 'KEEP' | 'DROP' | 'INCONCLUSIVE';

/** The rule that decided, named as in AGENTS.md rule 4. */
type DecidingRule =
  | 'not comparable'
  | 'word errors'
  | 'names'
  | 'numbers'
  | 'p95 delay'
  | 'silent clips'
  | 'no real improvement'
  | 'real improvement'
  | 'noise';

export interface VerdictResult {
  verdict: Verdict;
  rule: DecidingRule;
  reason: string;
  /** What improved, when the verdict is KEEP. */
  improvements: string[];
}

/** Tolerances from AGENTS.md rule 4. */
const WER_ALLOWANCE_POINTS = 0.3;
const P95_ALLOWANCE = 0.05;
const EPS = 1e-9;

const pts = (n: number) => `${n.toFixed(2)} points`;

/**
 * AGENTS.md rule 4, exactly. KEEP only if ALL hold:
 *  - word errors not higher than baseline + 0.3 points
 *  - no more missed names, no more missed numbers
 *  - p95 delay not higher than baseline + 5%
 *  - zero text on the silent and noise-only clips
 *  - and a real improvement in at least one of: word errors, names, numbers, p50 or p95 delay, reliability.
 * "Real improvement" here: word errors down by more than 0.3 points (the same size as the allowance); fewer missed
 * names or numbers; p50 or p95 down by more than 5% (the same size as the allowance); fewer failed clips.
 * Tests and typecheck are not known here: the caller checks them (`npm run typecheck`, `npm test`).
 * The checks run in rule order and the first one that fails is the deciding rule.
 */
export function keepVerdict(baseline: RunSummary, candidate: RunSummary): VerdictResult {
  const drop = (rule: DecidingRule, reason: string): VerdictResult => ({ verdict: 'DROP', rule, reason, improvements: [] });
  if (baseline.samples !== candidate.samples || baseline.words !== candidate.words) {
    return drop('not comparable', `Not the same samples: baseline ${baseline.samples} clips / ${baseline.words} words, candidate ${candidate.samples} clips / ${candidate.words} words.`);
  }
  const werDiff = candidate.werPoints - baseline.werPoints;
  if (werDiff > WER_ALLOWANCE_POINTS + EPS) {
    return drop('word errors', `Word errors ${candidate.werPoints.toFixed(2)}% vs ${baseline.werPoints.toFixed(2)}%: ${pts(werDiff)} higher, the limit is ${WER_ALLOWANCE_POINTS}.`);
  }
  if (candidate.nameMisses > baseline.nameMisses) {
    return drop('names', `Missed names ${candidate.nameMisses} vs ${baseline.nameMisses}.`);
  }
  if (candidate.numberMisses > baseline.numberMisses) {
    return drop('numbers', `Missed numbers ${candidate.numberMisses} vs ${baseline.numberMisses}.`);
  }
  if (candidate.p95Ms > baseline.p95Ms * (1 + P95_ALLOWANCE) + EPS) {
    return drop('p95 delay', `p95 delay ${candidate.p95Ms} ms vs ${baseline.p95Ms} ms: more than ${P95_ALLOWANCE * 100}% higher.`);
  }
  if (candidate.silentClipFailures > 0) {
    return drop('silent clips', `${candidate.silentClipFailures} silent or noise-only clip(s) produced text. It must be zero.`);
  }
  const improvements: string[] = [];
  if (werDiff < -WER_ALLOWANCE_POINTS - EPS) improvements.push(`word errors ${candidate.werPoints.toFixed(2)}% vs ${baseline.werPoints.toFixed(2)}%`);
  if (candidate.nameMisses < baseline.nameMisses) improvements.push(`missed names ${candidate.nameMisses} vs ${baseline.nameMisses}`);
  if (candidate.numberMisses < baseline.numberMisses) improvements.push(`missed numbers ${candidate.numberMisses} vs ${baseline.numberMisses}`);
  if (candidate.p50Ms < baseline.p50Ms * (1 - P95_ALLOWANCE) - EPS) improvements.push(`p50 delay ${candidate.p50Ms} ms vs ${baseline.p50Ms} ms`);
  if (candidate.p95Ms < baseline.p95Ms * (1 - P95_ALLOWANCE) - EPS) improvements.push(`p95 delay ${candidate.p95Ms} ms vs ${baseline.p95Ms} ms`);
  if (candidate.failedSamples < baseline.failedSamples) improvements.push(`failed clips ${candidate.failedSamples} vs ${baseline.failedSamples}`);
  if (!improvements.length) {
    return drop('no real improvement', 'Nothing got worse, but nothing clearly got better either (word errors, names, numbers, p50, p95, failed clips).');
  }
  return { verdict: 'KEEP', rule: 'real improvement', reason: `Nothing got worse; better: ${improvements.join('; ')}.`, improvements };
}

/**
 * The noise guard. If the runs of either side vary by more than the difference being judged, the number can't be
 * trusted and the answer is INCONCLUSIVE (ask for more runs). Only checked for the measure that decided or earned
 * the verdict: delay for the p95 rule or a delay-only win, word errors for the word-error rule or a word-error-only win.
 */
export function judge(
  base: Pick<BenchResult, 'median' | 'spread'>,
  cand: Pick<BenchResult, 'median' | 'spread'>,
): VerdictResult {
  const v = keepVerdict(base.median, cand.median);
  const spreadMs = Math.max(base.spread.p95Ms, cand.spread.p95Ms);
  const diffMs = Math.abs(cand.median.p95Ms - base.median.p95Ms);
  const spreadWer = Math.max(base.spread.werPoints, cand.spread.werPoints);
  const diffWer = Math.abs(cand.median.werPoints - base.median.werPoints);
  const only = (prefixes: string[]) => v.improvements.length > 0 && v.improvements.every((i) => prefixes.some((p) => i.startsWith(p)));
  const delayDecided = v.rule === 'p95 delay' || (v.verdict === 'KEEP' && only(['p50', 'p95']));
  const werDecided = v.rule === 'word errors' || (v.verdict === 'KEEP' && only(['word errors']));
  if (delayDecided && spreadMs > diffMs) {
    return {
      verdict: 'INCONCLUSIVE',
      rule: 'noise',
      reason: `The p95 delay varied by ${spreadMs} ms between runs, more than the ${diffMs} ms difference being judged. Run more samples. (Would be ${v.verdict}: ${v.reason})`,
      improvements: [],
    };
  }
  if (werDecided && spreadWer > diffWer + EPS) {
    return {
      verdict: 'INCONCLUSIVE',
      rule: 'noise',
      reason: `Word errors varied by ${pts(spreadWer)} between runs, more than the ${pts(diffWer)} difference being judged. Run more samples. (Would be ${v.verdict}: ${v.reason})`,
      improvements: [],
    };
  }
  return v;
}

// ---- Building a result ----

/** The middle run: runs sorted by word errors, then p95; the middle one. For 3 runs, the second. */
export function medianRunIndex(runs: readonly Pick<RunSummary, 'wordErrors' | 'p95Ms'>[]): number {
  const order = runs.map((r, i) => ({ r, i })).sort((a, b) => a.r.wordErrors - b.r.wordErrors || a.r.p95Ms - b.r.p95Ms || a.i - b.i);
  return order[Math.floor(order.length / 2)].i;
}

const spreadOf = (values: number[]) => (values.length ? Math.max(...values) - Math.min(...values) : 0);

export function spreadOfRuns(runs: readonly RunSummary[]): BenchResult['spread'] {
  return {
    werPoints: Number(spreadOf(runs.map((r) => r.werPoints)).toFixed(4)),
    p50Ms: spreadOf(runs.map((r) => r.p50Ms)),
    p95Ms: spreadOf(runs.map((r) => r.p95Ms)),
  };
}

// ---- Reading a result file ----

export function parseBenchResult(text: string): BenchResult {
  let data: BenchResult;
  try {
    data = JSON.parse(text) as BenchResult;
  } catch {
    throw new Error("That file isn't a bench result (not valid JSON).");
  }
  if (data?.format !== BENCH_FORMAT || data.version !== 1 || !data.median || !Array.isArray(data.runs) || !data.spread) {
    throw new Error("That file isn't a bench result from this version of the bench.");
  }
  return data;
}

/** Same PC? The bench never compares across machines (AGENTS.md rule 7). */
function sameMachine(a: BenchResult['machine'], b: BenchResult['machine']): boolean {
  return a.platform === b.platform && a.arch === b.arch && a.cpu === b.cpu && a.cores === b.cores;
}

/** The verdict for a candidate against a baseline: refuses (DROP, "not comparable") when they ran on different PCs. */
export function compareResults(baseline: BenchResult, candidate: BenchResult): VerdictResult {
  if (!sameMachine(baseline.machine, candidate.machine)) {
    return {
      verdict: 'DROP',
      rule: 'not comparable',
      reason: `Different machines (baseline: ${baseline.machine.cpu}, ${baseline.machine.platform}; candidate: ${candidate.machine.cpu}, ${candidate.machine.platform}). Numbers can't be compared across PCs.`,
      improvements: [],
    };
  }
  return judge(baseline, candidate);
}
