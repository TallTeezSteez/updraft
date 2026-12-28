// Picks the engine for each dictation's final text: Whisper (today's path, the default) or Fluid Speech Pro
// (setting `speechEngine: 'parakeet'`, off by default). Whisper stays loaded either way, because it is the way back:
// whenever Fluid Speech Pro isn't installed, isn't ready yet, can't take the audio or fails, that dictation goes to
// Whisper, and the log says why (never with any words). A dictation never waits for Fluid Speech Pro to load, not
// even after a crash: that dictation goes to Whisper and Fluid Speech Pro restarts in the background.
import type { SpeechEngine } from '../../shared/settings';
import { unfitAudio, type ParakeetState } from './parakeet';
import type { SttProvider, Transcript } from './provider';

/**
 * The 25 languages on Fluid Speech Pro's model card (it detects which one on its own). Any other Language setting,
 * and "Detect automatically" (you might speak Japanese or Chinese), goes to Whisper.
 */
export const FLUID_LANGUAGES: readonly string[] = [
  'bg', 'hr', 'cs', 'da', 'nl', 'en', 'et', 'fi', 'fr', 'de', 'el', 'hu', 'it', 'lv', 'lt', 'mt', 'pl', 'pt', 'ro', 'sk', 'sl', 'es', 'sv', 'ru', 'uk',
];

/** After a failed start, wait this long before trying to start it again. */
export const RESTART_COOLDOWN_MS = 60_000;

export type FinalEngineChoice = { use: 'parakeet' } | { use: 'whisper'; why: string | null };

export interface ChoiceInput {
  setting: SpeechEngine;
  /** The Language setting ("en", "es", "auto", ...). */
  language: string;
  installed: boolean;
  state: ParakeetState;
  /** Why this audio can't go to Fluid Speech Pro, or null if it can. */
  unfit: string | null;
}

/** Pure: which engine makes this dictation's text, and why it isn't Fluid Speech Pro when it was asked for. */
export function chooseFinalEngine(input: ChoiceInput): FinalEngineChoice {
  if (input.setting !== 'parakeet') return { use: 'whisper', why: null };
  if (!FLUID_LANGUAGES.includes(input.language)) return { use: 'whisper', why: `Fluid Speech Pro doesn't cover the language "${input.language}"` };
  if (!input.installed) return { use: 'whisper', why: 'Fluid Speech Pro is not installed (Speech Models page)' };
  if (input.state === 'starting') return { use: 'whisper', why: 'Fluid Speech Pro is still loading' };
  if (input.state === 'failed') return { use: 'whisper', why: 'Fluid Speech Pro failed to start' };
  if (input.state === 'off') return { use: 'whisper', why: 'Fluid Speech Pro is not running yet' };
  if (input.unfit) return { use: 'whisper', why: input.unfit };
  return { use: 'parakeet' };
}

/** Should the switch (re)start Fluid Speech Pro in the background now? */
export function shouldStart(state: ParakeetState, failedAt: number, now: number): boolean {
  return state === 'off' || (state === 'failed' && now - failedAt >= RESTART_COOLDOWN_MS);
}

/** What the switch needs from Fluid Speech Pro's provider (parakeet.ts). */
export interface FinalEngine extends SttProvider {
  readonly state: ParakeetState;
  readonly failedAt: number;
}

export interface SwitchDeps {
  whisper: SttProvider;
  parakeet: FinalEngine;
  setting(): SpeechEngine;
  language(): string;
  /** The live-engine program and the model are both there. */
  installed(): boolean;
  now?(): number;
}

const short = (err: unknown) => (err instanceof Error ? err.message : String(err)).split('\n')[0].slice(0, 200);

export class SpeechEngineSwitch implements SttProvider {
  private used: SttProvider;

  constructor(private readonly deps: SwitchDeps) {
    this.used = deps.whisper;
  }

  /** The engine that made the last text (for the timing line); Whisper until Fluid Speech Pro has made one. */
  get name(): string {
    return this.used.name;
  }

  /** Whisper as before; Fluid Speech Pro too, in the background, when it's chosen and installed. */
  start(): Promise<void> {
    this.apply();
    return this.deps.whisper.start();
  }

  /** Starts or stops Fluid Speech Pro to match the settings (engine, language). Never waits for it, never throws. */
  apply(): void {
    const p = this.deps.parakeet;
    if (this.deps.setting() !== 'parakeet' || !FLUID_LANGUAGES.includes(this.deps.language()) || !this.deps.installed()) {
      if (p.state !== 'off') void p.stop().catch(() => undefined);
      return;
    }
    if (shouldStart(p.state, p.failedAt, this.now())) this.startInBackground();
  }

  /** Stops Fluid Speech Pro (its files are about to change); apply() starts it again. */
  async stopParakeet(): Promise<void> {
    await this.deps.parakeet.stop().catch(() => undefined);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private startInBackground(): void {
    console.log('[stt] starting Fluid Speech Pro in the background');
    void this.deps.parakeet.start().then(
      () => console.log('[stt] Fluid Speech Pro is ready; it makes the text from the next dictation on'),
      (err: unknown) => console.warn(`[stt] Fluid Speech Pro didn't start (${short(err)}); dictation keeps using Whisper`),
    );
  }

  async transcribe(wav: Buffer): Promise<Transcript> {
    const p = this.deps.parakeet;
    const setting = this.deps.setting();
    const installed = setting === 'parakeet' && this.deps.installed();
    const language = this.deps.language();
    const choice = chooseFinalEngine({ setting, language, installed, state: p.state, unfit: setting === 'parakeet' ? unfitAudio(wav) : null });
    if (choice.use === 'parakeet') {
      try {
        const result = await p.transcribe(wav);
        this.used = p;
        return result;
      } catch (err) {
        // No waiting for a reload: this dictation goes to the warm Whisper now. If the engine went away (crash or
        // timeout), a fresh copy loads in the background for the next one.
        console.warn(`[stt] Fluid Speech Pro failed (${short(err)}); using Whisper for this dictation`);
        if (shouldStart(p.state, p.failedAt, this.now())) this.startInBackground();
      }
    } else if (choice.why) {
      console.log(`[stt] using Whisper for this dictation: ${choice.why}`);
      if (installed && FLUID_LANGUAGES.includes(language) && shouldStart(p.state, p.failedAt, this.now())) this.startInBackground();
    }
    this.used = this.deps.whisper;
    return this.deps.whisper.transcribe(wav);
  }

  async stop(): Promise<void> {
    await Promise.allSettled([this.deps.parakeet.stop(), this.deps.whisper.stop()]);
  }
}
