// The improvement check: every Voice Test sample through a speech setup, scored against its correct text.
// Runs on this PC only. Claude cleanup is never used here (it would send text to Anthropic), so the check measures
// what the speech model and your Dictionary do. Dictionary replacements run after, as they do when you dictate.
import { randomUUID } from 'node:crypto';
import { applyReplacements, type Replacement } from '../../shared/dictionary';
import { aggregate, scoreSample, summarize } from '../../shared/voice-score';
import type { CheckResult, CheckSetup, VoiceSample } from '../../shared/voice-test';

export interface CheckEngine {
  transcribe(wav: Buffer): Promise<{ text: string; elapsedMs: number }>;
}

export interface CheckInput {
  samples: readonly VoiceSample[];
  audio(id: string): Buffer | null;
  engine: CheckEngine;
  replacements: readonly Replacement[];
  /** Names you added and your Dictionary words: each must come out spelled exactly. */
  names: readonly string[];
  setup: CheckSetup;
  kind: CheckResult['kind'];
  onProgress?(done: number, total: number): void;
  now?: () => Date;
}

export async function runCheck(input: CheckInput): Promise<CheckResult> {
  const scored = [];
  let done = 0;
  // A first, untimed run: the engine's first request warms it up and would make the first delay look slow.
  const first = input.samples.find((s) => input.audio(s.id));
  if (first) await input.engine.transcribe(input.audio(first.id)!).catch(() => undefined);
  for (const s of input.samples) {
    const wav = input.audio(s.id);
    let heard = '';
    let delayMs = 0;
    let error: string | undefined;
    if (!wav) error = 'audio missing';
    else {
      try {
        const t = await input.engine.transcribe(wav);
        heard = applyReplacements(t.text, input.replacements).text;
        delayMs = t.elapsedMs;
      } catch (err) {
        error = err instanceof Error ? err.message.slice(0, 200) : String(err);
      }
    }
    scored.push(scoreSample({ id: s.id, expected: s.text, heard, mic: s.mic, place: s.place, category: s.category, delayMs, error }, input.names));
    input.onProgress?.(++done, input.samples.length);
  }
  // Whispered samples are scored on their own, so they never move the normal numbers.
  const normal = scored.filter((x) => x.category !== 'whisper');
  const whispered = scored.filter((x) => x.category === 'whisper');
  const all = summarize(scored);
  const result: CheckResult = { id: randomUUID(), at: (input.now?.() ?? new Date()).toISOString(), kind: input.kind, setup: input.setup, ...summarize(normal) };
  if (whispered.length) {
    result.whispered = aggregate(whispered);
    result.byCategory = all.byCategory;
    // A run of only whispered samples (Whisper Mode's comparison) keeps its scores in `score` too.
    if (!normal.length) Object.assign(result, all);
  }
  return result;
}
