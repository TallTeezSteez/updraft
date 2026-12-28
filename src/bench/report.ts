// The short plain-words tables the bench prints. Pure text in, text out.
import { TIMING_STAGES, type TimingSummary } from '../shared/bench-timings.js';
import type { BenchResult, VerdictResult } from '../shared/bench-verdict.js';

const pad = (s: string | number, n: number) => String(s).padEnd(n);
const padL = (s: string | number, n: number) => String(s).padStart(n);

const STAGE_LABELS: Record<(typeof TIMING_STAGES)[number], string> = {
  keyDownToMicMs: 'key down to mic open',
  recordMs: 'audio recorded',
  recorderStopMs: 'recorder stop and hand-over',
  wavEncodeMs: 'make the WAV',
  transcribeMs: 'speech to text',
  cleanupMs: 'Claude cleanup',
  transformMs: 'transform',
  pasteMs: 'paste step (includes clipboard wait)',
  releaseToDoneMs: 'key up to paste step done',
  releaseToTextMsEstimate: 'key up to text (estimate)',
};

export function formatResult(r: BenchResult): string {
  const m = r.median;
  const lines: string[] = [];
  lines.push(`Bench "${r.label}" on ${r.machine.cpu} (${r.machine.platform}), ${r.runs.length} run(s), middle run shown`);
  lines.push(`Engine: ${r.engine.name}`);
  lines.push(`Model ${r.engine.model}, language ${r.engine.language}, ${r.engine.threads} threads, ${r.engine.dictionaryWords} Dictionary words`);
  if (Object.keys(r.overrides).length) lines.push(`Changed for this run: ${Object.entries(r.overrides).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  lines.push('');
  lines.push(`Clips: ${m.samples}   Words: ${m.words}`);
  lines.push(`Word errors:        ${m.wordErrors} (${m.werPoints.toFixed(2)}%)`);
  lines.push(`Missed names:       ${m.nameMisses}`);
  lines.push(`Missed numbers:     ${m.numberMisses}`);
  lines.push(`Punctuation missed: ${m.punctuationErrors}`);
  lines.push(`Failed clips:       ${m.failedSamples}`);
  lines.push(`Delay p50 / p95:    ${m.p50Ms} ms / ${m.p95Ms} ms (engine time per clip)`);
  lines.push(`Run to run spread:  ${r.spread.werPoints.toFixed(2)} points, p95 ${r.spread.p95Ms} ms`);
  lines.push(
    `Silent clips:       ${m.silentClipFailures === 0 ? 'none made up text' : `${m.silentClipFailures} made up text: ${m.silence.failed.join(', ')}`} (${m.silence.clips} clips)` +
      (m.silence.errors.length ? `; engine errored on: ${m.silence.errors.join(', ')}` : ''),
  );
  const table = (title: string, g: Record<string, BenchResult['median']['byMic'][string]>) => {
    const keys = Object.keys(g);
    if (!keys.length) return;
    lines.push('', title);
    lines.push(`  ${pad('', 22)}${padL('clips', 6)}${padL('errors%', 9)}${padL('names', 7)}${padL('numbers', 9)}${padL('p50', 7)}${padL('p95', 7)}`);
    for (const k of keys) {
      const x = g[k];
      lines.push(`  ${pad(k, 22)}${padL(x.samples, 6)}${padL(x.wer.toFixed(1), 9)}${padL(x.nameMisses, 7)}${padL(x.numberMisses, 9)}${padL(x.p50Ms, 7)}${padL(x.p95Ms, 7)}`);
    }
  };
  table('By mic', m.byMic);
  table('By kind of phrase', m.byCategory);
  if (r.field) lines.push('', formatField(r.field.summary, r.field.days));
  return lines.join('\n');
}

export function formatField(s: TimingSummary, days: number): string {
  const lines = [`Real dictation, last ${days} days: ${s.dictations} dictation(s)`];
  if (!s.dictations) {
    lines.push('  No [timing] lines in the log yet. They appear after you dictate with a build that has stage timings.');
    return lines.join('\n');
  }
  lines.push(`  Outcomes: ${Object.entries(s.byOutcome).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  lines.push(`  ${pad('step', 40)}${padL('count', 7)}${padL('p50 ms', 9)}${padL('p95 ms', 9)}`);
  for (const stage of TIMING_STAGES) {
    const x = s.stages[stage];
    if (!x.n) continue;
    lines.push(`  ${pad(STAGE_LABELS[stage], 40)}${padL(x.n, 7)}${padL(x.p50, 9)}${padL(x.p95, 9)}`);
  }
  return lines.join('\n');
}

/** Baseline and candidate side by side, then the verdict. */
export function formatComparison(base: BenchResult, cand: BenchResult, v: VerdictResult): string {
  const b = base.median;
  const c = cand.median;
  const row = (name: string, x: string | number, y: string | number) => `  ${pad(name, 24)}${padL(x, 12)}${padL(y, 12)}`;
  return [
    `Compare "${cand.label}" with baseline "${base.label}" (baseline from ${base.at.slice(0, 10)})`,
    `  ${pad('', 24)}${padL('baseline', 12)}${padL('candidate', 12)}`,
    row('Word errors %', b.werPoints.toFixed(2), c.werPoints.toFixed(2)),
    row('Word errors (count)', b.wordErrors, c.wordErrors),
    row('Missed names', b.nameMisses, c.nameMisses),
    row('Missed numbers', b.numberMisses, c.numberMisses),
    row('Punctuation missed', b.punctuationErrors, c.punctuationErrors),
    row('Failed clips', b.failedSamples, c.failedSamples),
    row('p50 delay ms', b.p50Ms, c.p50Ms),
    row('p95 delay ms', b.p95Ms, c.p95Ms),
    row('Silent clips w/ text', b.silentClipFailures, c.silentClipFailures),
    row('Run spread p95 ms', base.spread.p95Ms, cand.spread.p95Ms),
    row('Run spread errors pts', base.spread.werPoints.toFixed(2), cand.spread.werPoints.toFixed(2)),
    '',
    `VERDICT: ${v.verdict} (rule: ${v.rule})`,
    `  ${v.reason}`,
    '  Not checked here: "npm run typecheck" and "npm test" must also pass for a KEEP (AGENTS.md rule 4).',
  ].join('\n');
}
