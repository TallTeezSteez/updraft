import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DictationController } from '../main/dictation';
import {
  formatTimingLine,
  parseTimingLine,
  parseTimings,
  percentileOf,
  sanitizeTiming,
  summarizeTimings,
  type DictationTiming,
} from '../shared/bench-timings';
import { captureConsole, dictationRig, drain, holdHotkey } from './helpers';

const timing = (patch: Partial<DictationTiming> = {}): DictationTiming => ({
  outcome: 'pasted',
  engine: 'whisper.cpp (cuda, ggml-base.en.bin)',
  keyDownToMicMs: 40,
  recordMs: 3000,
  recorderStopMs: 12,
  wavEncodeMs: 2,
  transcribeMs: 300,
  cleanupMs: null,
  transformMs: null,
  pasteMs: 280,
  pasteRestoreDelayMs: 250,
  releaseToDoneMs: 620,
  releaseToTextMsEstimate: 370,
  words: 9,
  ...patch,
});

test('a timing line round-trips through the parser, with and without the log time stamp', () => {
  const line = formatTimingLine(timing());
  assert.ok(line.startsWith('[timing] {'));
  assert.deepEqual(parseTimingLine(line)?.timing, timing());
  const logged = parseTimingLine(`2026-11-06T10:00:00.123Z INFO  ${line}`);
  assert.equal(logged?.at?.toISOString(), '2026-11-06T10:00:00.123Z');
  assert.equal(parseTimingLine('2026-11-06T10:00:00.123Z INFO  [dictation] pasted into x'), null);
  assert.equal(parseTimingLine('[timing] {not json'), null);
});

test('a timing line holds only known fields: extra text handed to it is dropped', () => {
  const secret = 'the superheat on the Miller job is forty two';
  const dirty = { ...timing(), text: secret, transcript: secret, engine: `whisper\n${secret}`.slice(0, 7) } as unknown as DictationTiming;
  const line = formatTimingLine(dirty);
  assert.ok(!line.includes('Miller'));
  assert.ok(!line.includes('superheat'));
  assert.deepEqual(Object.keys(JSON.parse(line.slice('[timing] '.length))).sort(), Object.keys(timing()).sort());
  // Bad values are repaired, not passed along.
  const bad = sanitizeTiming({ outcome: 'weird', transcribeMs: -5, words: 'many', recordMs: NaN });
  assert.equal(bad.outcome, 'error');
  assert.equal(bad.transcribeMs, null);
  assert.equal(bad.words, 0);
  assert.equal(bad.recordMs, 0);
});

test('percentiles are nearest-rank', () => {
  assert.equal(percentileOf([], 0.5), 0);
  assert.equal(percentileOf([5], 0.95), 5);
  assert.equal(percentileOf([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5), 5);
  assert.equal(percentileOf([10, 1, 9, 2, 8, 3, 7, 4, 6, 5], 0.95), 10);
  const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentileOf(hundred, 0.95), 95);
});

test('the summary gives p50 and p95 per stage and skips stages that did not happen', () => {
  const entries = [100, 200, 300, 400, 1000].map((t, i) => ({ at: null, timing: timing({ transcribeMs: t, cleanupMs: i === 0 ? 500 : null, words: i + 1 }) }));
  entries.push({ at: null, timing: timing({ outcome: 'cancelled', transcribeMs: null, releaseToDoneMs: null }) });
  const s = summarizeTimings(entries);
  assert.equal(s.dictations, 6);
  assert.deepEqual(s.byOutcome, { pasted: 5, cancelled: 1 });
  assert.deepEqual(s.stages.transcribeMs, { n: 5, p50: 300, p95: 1000 });
  assert.deepEqual(s.stages.cleanupMs, { n: 1, p50: 500, p95: 500 });
  assert.equal(s.stages.releaseToDoneMs.n, 5);
  assert.deepEqual(summarizeTimings([]).stages.pasteMs, { n: 0, p50: 0, p95: 0 });
});

test('the date window keeps only lines inside it; lines with no time stamp are left out', () => {
  const at = (day: string, t: Partial<DictationTiming> = {}) => `${day}T09:00:00.000Z INFO  ${formatTimingLine(timing(t))}`;
  const log = [at('2026-10-01'), at('2026-10-20', { words: 2 }), 'junk line', at('2026-11-05', { words: 3 }), formatTimingLine(timing({ words: 4 }))].join('\n');
  assert.equal(parseTimings(log).length, 4);
  const w = parseTimings(log, { since: new Date('2026-10-15T00:00:00Z') });
  assert.deepEqual(w.map((e) => e.timing.words), [2, 3]);
  const between = parseTimings(log, { since: new Date('2026-10-15T00:00:00Z'), until: new Date('2026-11-01T00:00:00Z') });
  assert.deepEqual(between.map((e) => e.timing.words), [2]);
});

// ---- In the real controller ----

const SAID = 'zebra crossing quokka';

async function timingLines(setup: (rig: ReturnType<typeof dictationRig>) => void, patch = {}) {
  const rig = dictationRig(patch);
  setup(rig);
  const controller = new DictationController(rig.deps);
  const lines = await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await drain(controller);
  });
  return { lines, rig, timings: lines.filter((l) => l.startsWith('[timing] ')).map((l) => parseTimingLine(l)!.timing) };
}

test('a pasted dictation logs exactly one timing line, with no words in it', async () => {
  const { lines, timings, rig } = await timingLines((r) => (r.stt.results = [SAID]));
  assert.equal(timings.length, 1);
  const t = timings[0];
  assert.equal(t.outcome, 'pasted');
  assert.equal(t.engine, 'fake-stt');
  assert.equal(t.words, 3);
  assert.equal(t.cleanupMs, null);
  assert.equal(t.transformMs, null);
  assert.ok(t.keyDownToMicMs !== null && t.transcribeMs !== null && t.pasteMs !== null && t.releaseToDoneMs !== null);
  assert.equal(t.pasteRestoreDelayMs, rig.deps.settings().pasteRestoreDelayMs);
  assert.equal(t.releaseToTextMsEstimate, Math.max(0, t.releaseToDoneMs! - t.pasteRestoreDelayMs!));
  assert.ok(t.recorderStopMs !== null && t.wavEncodeMs !== null);
  assert.equal(rig.inserter.pastes.length, 1);
  for (const line of lines.filter((l) => l.startsWith('[timing] '))) {
    for (const word of SAID.split(' ')) assert.ok(!line.includes(word), `timing line must not hold "${word}"`);
  }
});

test('cleanup time is logged when cleanup runs', async () => {
  const { timings } = await timingLines((r) => (r.stt.results = [SAID]), { cleanupEnabled: true });
  assert.equal(timings.length, 1);
  assert.ok(timings[0].cleanupMs !== null);
});

test('no speech, a failed engine and a failed paste each log one line with their outcome', async () => {
  const empty = await timingLines((r) => (r.stt.results = ['']));
  assert.deepEqual(empty.timings.map((t) => t.outcome), ['empty']);
  assert.equal(empty.timings[0].releaseToDoneMs, null);
  const failed = await timingLines((r) => (r.stt.results = [new Error('engine crashed')]));
  assert.deepEqual(failed.timings.map((t) => t.outcome), ['error']);
  assert.equal(failed.timings[0].transcribeMs, null);
  const paste = await timingLines((r) => {
    r.stt.results = [SAID];
    r.inserter.result = { ok: false, error: 'boom' };
  });
  assert.deepEqual(paste.timings.map((t) => t.outcome), ['error']);
  const admin = await timingLines((r) => {
    r.stt.results = [SAID];
    r.inserter.result = { ok: false, blocked: 'elevated' };
  });
  assert.deepEqual(admin.timings.map((t) => t.outcome), ['copied']);
  assert.ok(admin.timings[0].releaseToDoneMs !== null);
  assert.equal(admin.timings[0].releaseToTextMsEstimate, null, 'the estimate is only for pasted text');
});

test('a quiet recording that is skipped logs "empty"; a too-short tap logs "cancelled"', async () => {
  const quiet = await timingLines((r) => (r.recorder.peak = 0.0001));
  assert.deepEqual(quiet.timings.map((t) => t.outcome), ['empty']);
  const rig = dictationRig();
  const controller = new DictationController(rig.deps);
  const lines = await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings(), 50);
    await drain(controller);
  });
  const t = lines.filter((l) => l.startsWith('[timing] ')).map((l) => parseTimingLine(l)!.timing);
  assert.deepEqual(t.map((x) => x.outcome), ['cancelled']);
});
