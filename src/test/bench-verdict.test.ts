import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BENCH_FORMAT,
  compareResults,
  judge,
  keepVerdict,
  medianRunIndex,
  parseBenchResult,
  spreadOfRuns,
  type BenchResult,
  type RunSummary,
} from '../shared/bench-verdict';

const run = (patch: Partial<RunSummary> = {}): RunSummary => ({
  samples: 40,
  words: 400,
  wordErrors: 20,
  werPoints: 5,
  nameMisses: 2,
  numberMisses: 3,
  punctuationErrors: 6,
  failedSamples: 0,
  p50Ms: 400,
  p95Ms: 800,
  silentClipFailures: 0,
  ...patch,
});

test('KEEP when nothing is worse and word errors are clearly lower', () => {
  const v = keepVerdict(run(), run({ werPoints: 4.5 }));
  assert.equal(v.verdict, 'KEEP');
  assert.equal(v.rule, 'real improvement');
  assert.match(v.reason, /word errors 4\.50% vs 5\.00%/);
});

test('KEEP for each kind of real improvement on its own', () => {
  assert.equal(keepVerdict(run(), run({ nameMisses: 1 })).verdict, 'KEEP');
  assert.equal(keepVerdict(run(), run({ numberMisses: 2 })).verdict, 'KEEP');
  assert.equal(keepVerdict(run(), run({ p50Ms: 360 })).verdict, 'KEEP');
  assert.equal(keepVerdict(run(), run({ p95Ms: 700 })).verdict, 'KEEP');
  assert.equal(keepVerdict(run({ failedSamples: 2 }), run({ failedSamples: 1 })).verdict, 'KEEP');
});

test('DROP when word errors are more than 0.3 points higher; exactly 0.3 higher is allowed (but is no improvement)', () => {
  const worse = keepVerdict(run(), run({ werPoints: 5.31, p95Ms: 500 }));
  assert.equal(worse.verdict, 'DROP');
  assert.equal(worse.rule, 'word errors');
  const edge = keepVerdict(run(), run({ werPoints: 5.3, p95Ms: 500 }));
  assert.equal(edge.verdict, 'KEEP', 'allowed on word errors; faster p95 is the real improvement');
  assert.deepEqual(edge.improvements.length, 1);
  const edgeOnly = keepVerdict(run(), run({ werPoints: 5.3 }));
  assert.equal(edgeOnly.rule, 'no real improvement');
});

test('DROP on one more missed name, or one more missed number', () => {
  const names = keepVerdict(run(), run({ werPoints: 3, nameMisses: 3 }));
  assert.deepEqual([names.verdict, names.rule], ['DROP', 'names']);
  const numbers = keepVerdict(run(), run({ werPoints: 3, numberMisses: 4 }));
  assert.deepEqual([numbers.verdict, numbers.rule], ['DROP', 'numbers']);
});

test('DROP when p95 is more than 5% higher; exactly 5% higher is allowed', () => {
  const slow = keepVerdict(run(), run({ werPoints: 3, p95Ms: 841 }));
  assert.deepEqual([slow.verdict, slow.rule], ['DROP', 'p95 delay']);
  assert.equal(keepVerdict(run(), run({ werPoints: 3, p95Ms: 840 })).verdict, 'KEEP');
});

test('DROP when any silent or noise-only clip produced text, however good the rest is', () => {
  const v = keepVerdict(run(), run({ werPoints: 1, p95Ms: 300, silentClipFailures: 1 }));
  assert.deepEqual([v.verdict, v.rule], ['DROP', 'silent clips']);
});

test('DROP when it is the same: no real improvement', () => {
  const v = keepVerdict(run(), run());
  assert.deepEqual([v.verdict, v.rule], ['DROP', 'no real improvement']);
  assert.equal(keepVerdict(run(), run({ werPoints: 4.8, p50Ms: 390, p95Ms: 790 })).verdict, 'DROP', 'inside the tolerances is not a real improvement');
});

test('DROP when the two were not run on the same samples', () => {
  const v = keepVerdict(run(), run({ samples: 41, werPoints: 1 }));
  assert.deepEqual([v.verdict, v.rule], ['DROP', 'not comparable']);
});

test('the first rule that fails decides, in the order of AGENTS.md', () => {
  const v = keepVerdict(run(), run({ werPoints: 6, nameMisses: 9, p95Ms: 2000, silentClipFailures: 3 }));
  assert.equal(v.rule, 'word errors');
});

// ---- Noise guard ----

const result = (m: Partial<RunSummary>, spread: Partial<BenchResult['spread']> = {}, machine: Partial<BenchResult['machine']> = {}): BenchResult => ({
  format: BENCH_FORMAT,
  version: 1,
  label: 'x',
  at: '2026-11-06T00:00:00.000Z',
  machine: { platform: 'win32', arch: 'x64', cpu: 'i9-14900K', cores: 32, memoryGb: 64, ...machine },
  engine: { name: 'e', model: 'm', language: 'en', threads: 4, dictionaryWords: 0, replacements: 0, startMs: 1 },
  overrides: {},
  median: { ...run(m), byMic: {}, byPlace: {}, byCategory: {}, silence: { clips: 6, failed: [], errors: [] } },
  runs: [run(m)],
  spread: { werPoints: 0, p50Ms: 5, p95Ms: 10, ...spread },
  field: null,
});

test('INCONCLUSIVE when run-to-run p95 spread is bigger than the p95 difference that earned the KEEP', () => {
  const base = result({}, { p95Ms: 120 });
  const cand = result({ p95Ms: 700 }, { p95Ms: 90 });
  const v = judge(base, cand);
  assert.deepEqual([v.verdict, v.rule], ['INCONCLUSIVE', 'noise']);
  assert.match(v.reason, /Would be KEEP/);
  // A clear gap beats the noise.
  assert.equal(judge(result({}, { p95Ms: 20 }), result({ p95Ms: 500 }, { p95Ms: 20 })).verdict, 'KEEP');
});

test('INCONCLUSIVE when a p95 DROP is smaller than the spread', () => {
  const v = judge(result({}, { p95Ms: 100 }), result({ werPoints: 3, p95Ms: 860 }, { p95Ms: 100 }));
  assert.deepEqual([v.verdict, v.rule], ['INCONCLUSIVE', 'noise']);
});

test('noise in delay does not cloud a clear word-error or silent-clip answer', () => {
  const noisy = { p95Ms: 5000 };
  assert.equal(judge(result({}, noisy), result({ werPoints: 9 }, noisy)).verdict, 'DROP');
  assert.equal(judge(result({}, noisy), result({ werPoints: 9 }, noisy)).rule, 'word errors');
  assert.equal(judge(result({}, noisy), result({ werPoints: 3, silentClipFailures: 1 }, noisy)).rule, 'silent clips');
  assert.equal(judge(result({}, noisy), result({ nameMisses: 0 }, noisy)).verdict, 'KEEP');
});

test('INCONCLUSIVE when word-error runs vary more than the difference', () => {
  const v = judge(result({}, { werPoints: 0.8 }), result({ werPoints: 4.5 }, { werPoints: 0.1 }));
  assert.equal(v.verdict, 'INCONCLUSIVE');
});

test('results from different machines are never compared', () => {
  const v = compareResults(result({}), result({ werPoints: 1 }, {}, { cpu: 'Apple M2 Pro', platform: 'darwin' }));
  assert.deepEqual([v.verdict, v.rule], ['DROP', 'not comparable']);
  assert.equal(compareResults(result({}), result({ werPoints: 3 })).verdict, 'KEEP');
});

test('the middle run is chosen by word errors, then p95', () => {
  assert.equal(medianRunIndex([{ wordErrors: 9, p95Ms: 1 }, { wordErrors: 3, p95Ms: 1 }, { wordErrors: 5, p95Ms: 1 }]), 2);
  assert.equal(medianRunIndex([{ wordErrors: 5, p95Ms: 900 }, { wordErrors: 5, p95Ms: 100 }, { wordErrors: 5, p95Ms: 500 }]), 2);
  assert.equal(medianRunIndex([{ wordErrors: 1, p95Ms: 1 }]), 0);
});

test('spread is highest minus lowest, and a result file is checked when read', () => {
  assert.deepEqual(spreadOfRuns([run({ p95Ms: 800, werPoints: 5 }), run({ p95Ms: 950, werPoints: 5.4 }), run({ p95Ms: 780, werPoints: 5.1 })]), { werPoints: 0.4, p50Ms: 0, p95Ms: 170 });
  assert.throws(() => parseBenchResult('nope'), /isn't a bench result/);
  assert.throws(() => parseBenchResult('{"format":"other"}'), /isn't a bench result/);
  assert.equal(parseBenchResult(JSON.stringify(result({}))).label, 'x');
});
