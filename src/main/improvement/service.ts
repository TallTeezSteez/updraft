// Updraft's local improvement system. Everything here runs on this PC and only when you ask:
//   - Voice Test recordings (and Save This Mistake), kept in the Voice Test folder (voice-store.ts)
//   - the improvement check of the current setup, and a comparison with other models already on this PC
//   - Dictionary suggestions from corrections you made more than once (saved only when you approve one)
//   - switching models with one-click rollback (the old model is kept until you remove it)
//   - a monthly reminder that only shows a card; it never runs a check, downloads, sends or changes anything.
import { existsSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { mergeByKey, normalizeReplacements, normalizeSnippets, normalizeWords } from '../../shared/dictionary';
import type { Settings } from '../../shared/settings';
import { clearlyBetter, suggestionsFrom } from '../../shared/voice-score';
import {
  BUILTIN_PHRASES,
  WHISPER_PHRASES,
  EXPORT_WARNING,
  namePhrases,
  type Candidate,
  type CheckProgress,
  type CheckResult,
  type CheckSetup,
  type Comparison,
  type ImportSummary,
  type ImprovementView,
  type PhraseCategory,
  type VoiceSample,
  type VoiceTestView,
} from '../../shared/voice-test';
import { decodeWav, encodeWav } from '../wav';

function wavMs(wav: Buffer): number {
  try {
    const { pcm, sampleRate } = decodeWav(wav);
    return Math.round((pcm.length / 2 / sampleRate) * 1000);
  } catch {
    return 0;
  }
}
import { whisperModeWavFile } from '../stt/whisper-mode';
import { runCheck, type CheckEngine } from './check';
import { parseExport, VoiceStore, type ExportFile } from './voice-store';

const DAY_MS = 86_400_000;
export const REMINDER_DAYS = 30;
const SNOOZE_DAYS = 7;
const MIN_SAMPLE_MS = 500;
/** Below about -60 dBFS: nothing was said. */
const SILENT_PEAK = 0.001;

export interface CaptureResult {
  pcm: Buffer;
  sampleRate: number;
  durationMs: number;
  peak: number;
}

/** A speech engine for checks: its own low-priority copy, started for the check and stopped after. */
export interface CheckEngineHandle extends CheckEngine {
  stop(): Promise<void>;
}

export interface ImprovementDeps {
  store: VoiceStore;
  settings: { get(): Settings; update(patch: Partial<Settings>): unknown };
  /** A separate engine for `model` and `language` with your Dictionary words (never the one you dictate with). */
  createEngine(setup: { model: string; language: string; vocabulary: string[]; whisperMode?: boolean }): CheckEngineHandle;
  /** Models on this PC, best first, and the folder your own models are in (only those can be removed). */
  installedModels(): string[];
  userModelsDir(): string;
  /** The model the dictation engine runs now (the "best installed" one when none is chosen). */
  currentModel(): string;
  /** Waits until the dictation engine has started with the settings just saved; throws if it can't. */
  verifyEngine(): Promise<void>;
  liveEngine(): string;
  /** The microphone, when dictation isn't using it. */
  mic: { busy(): boolean; start(): Promise<void>; stop(): Promise<CaptureResult | null>; cancel(): Promise<void> };
  /** A recent dictation's audio and text, held in memory for Save This Mistake (null when it's gone). */
  recentDictation(historyId: string): { wav: Buffer; text: string } | null;
  /** Any dictation's text, for Fix text. */
  historyText(historyId: string): string | null;
  /** The recent dictation was saved: its audio no longer needs holding. */
  forgetRecent(historyId: string): void;
  notify(): void;
  now?: () => number;
}

export class ImprovementService {
  private recording = false;
  private progress: CheckProgress | null = null;
  private busyCheck: Promise<unknown> | null = null;

  constructor(private readonly deps: ImprovementDeps) {
    if (!deps.store.state().firstSeenAt) deps.store.setState({ firstSeenAt: new Date(this.now()).toISOString() });
    deps.store.tidy();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  // ---- Voice Test page ----

  view(): VoiceTestView {
    const state = this.deps.store.state();
    return {
      samples: this.deps.store.samples().sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      names: state.names,
      phrases: [...BUILTIN_PHRASES, ...namePhrases(state.names), ...WHISPER_PHRASES],
      mic: state.mic,
      place: state.place,
      recording: this.recording,
      micBusy: !this.recording && this.deps.mic.busy(),
    };
  }

  setLabels(mic: string, place: string): void {
    this.deps.store.setState({ mic: String(mic).slice(0, 40) || 'Other mic', place: String(place).slice(0, 40) || 'Other place' });
  }

  setNames(names: string[]): VoiceTestView {
    const clean = normalizeWords(names).slice(0, 50);
    this.deps.store.setState({ names: clean });
    this.deps.notify();
    return this.view();
  }

  get isRecording(): boolean {
    return this.recording;
  }

  async startRecording(): Promise<void> {
    if (this.recording) return;
    if (this.deps.mic.busy()) throw new Error('Dictation is using the microphone. Try again in a moment.');
    this.recording = true;
    try {
      await this.deps.mic.start();
    } catch (err) {
      this.recording = false;
      throw err;
    }
  }

  async stopRecording(phrase: { id: string | null; text: string; category: PhraseCategory }): Promise<VoiceSample> {
    if (!this.recording) throw new Error('Not recording');
    this.recording = false;
    const rec = await this.deps.mic.stop();
    if (!rec || rec.durationMs < MIN_SAMPLE_MS) throw new Error('That was too short. Hold Record a little longer.');
    if (rec.peak < SILENT_PEAK) throw new Error("Nothing was heard. Check the microphone in Settings → Speaking.");
    const state = this.deps.store.state();
    const sample = this.deps.store.add(
      { text: phrase.text, category: phrase.category, phraseId: phrase.id, mic: state.mic, place: state.place, source: 'phrase', durationMs: Math.round(rec.durationMs) },
      encodeWav(rec.pcm, rec.sampleRate),
    );
    this.deps.notify();
    return sample;
  }

  async cancelRecording(): Promise<void> {
    if (!this.recording) return;
    this.recording = false;
    await this.deps.mic.cancel();
  }

  /** A sample's recording, to play it. */
  audio(id: string): Buffer | null {
    return this.deps.store.audio(id);
  }

  edit(id: string, patch: { text?: string; mic?: string; place?: string }): VoiceTestView {
    this.deps.store.edit(id, patch);
    this.deps.notify();
    return this.view();
  }

  remove(id: string): VoiceTestView {
    this.deps.store.remove(id);
    this.deps.notify();
    return this.view();
  }

  removeAll(): VoiceTestView {
    this.deps.store.removeAll();
    this.deps.notify();
    return this.view();
  }

  // ---- Save This Mistake, Fix text ----

  /** A recent dictation's audio and your corrected text become a Voice Test sample (you confirmed it). */
  saveMistake(historyId: string, corrected: string, mic: string, place: string): VoiceSample {
    const recent = this.deps.recentDictation(historyId);
    if (!recent) throw new Error("That dictation's audio is no longer held (it's kept in memory for 2 hours).");
    const text = corrected.replace(/\s+/g, ' ').trim();
    if (!text) throw new Error('Type what you meant first');
    const sample = this.deps.store.add(
      { text, category: 'mistake', phraseId: null, mic, place, source: 'mistake', heard: recent.text, durationMs: wavMs(recent.wav) },
      recent.wav,
    );
    this.deps.store.recordCorrection(recent.text, text);
    this.deps.forgetRecent(historyId);
    this.deps.notify();
    return sample;
  }

  /** Only the words you changed are kept (for suggestions); no audio. */
  fixText(historyId: string, corrected: string): ImprovementView {
    const original = this.deps.historyText(historyId);
    if (original === null) throw new Error('That dictation is no longer in your history');
    this.deps.store.recordCorrection(original, corrected);
    this.deps.notify();
    return this.improvementView();
  }

  // ---- The check ----

  private setup(model: string, language: string): CheckSetup {
    const s = this.deps.settings.get();
    return { model, language, dictionaryWords: s.vocabulary.length, replacements: s.replacements.length };
  }

  private async checkWith(setup: CheckSetup, kind: CheckResult['kind'], label: string, samples: VoiceSample[], whisperMode = this.deps.settings.get().whisperMode): Promise<CheckResult> {
    const s = this.deps.settings.get();
    const raw = this.deps.createEngine({ model: setup.model, language: setup.language, vocabulary: s.vocabulary, whisperMode });
    // Whisper Mode: the same louder audio dictation would send.
    const engine: CheckEngineHandle = whisperMode ? { transcribe: (wav) => raw.transcribe(whisperModeWavFile(wav)), stop: () => raw.stop() } : raw;
    this.progress = { running: true, label, done: 0, total: samples.length };
    this.deps.notify();
    try {
      return await runCheck({
        samples,
        audio: (id) => this.deps.store.audio(id),
        engine,
        replacements: s.replacements,
        names: [...this.deps.store.state().names, ...s.vocabulary],
        setup,
        kind,
        onProgress: (done, total) => {
          this.progress = { running: true, label, done, total };
          if (done % 3 === 0 || done === total) this.deps.notify();
        },
        now: () => new Date(this.now()),
      });
    } finally {
      await engine.stop().catch(() => {});
    }
  }

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    if (this.busyCheck) return Promise.reject(new Error('A check is already running'));
    const p = run().finally(() => {
      this.busyCheck = null;
      this.progress = null;
      this.deps.notify();
    });
    this.busyCheck = p;
    return p;
  }

  /** The current setup against every sample; saved to the score history. */
  runCheck(): Promise<CheckResult> {
    return this.exclusive(async () => {
      const samples = this.deps.store.samples();
      if (!samples.length) throw new Error('Record some Voice Test phrases first');
      const result = await this.checkWith(this.setup(this.deps.currentModel(), this.deps.settings.get().language), 'check', 'Checking your current setup', samples);
      this.deps.store.addCheck(result);
      this.deps.store.setState({ lastCheckAt: result.at, snoozedUntil: null });
      console.log(`[improve] check: ${samples.length} samples, ${(result.score.wer * 100).toFixed(1)}% word errors`);
      return result;
    });
  }

  /**
   * You approved it: the current setup and every other model already on this PC (plus English instead of "auto"
   * when language is auto) on your samples. Nothing is downloaded and nothing changes; it recommends a switch
   * only when one clearly wins.
   */
  compare(): Promise<Comparison> {
    return this.exclusive(async () => {
      const samples = this.deps.store.samples();
      if (samples.length < 10) throw new Error('Record at least 10 Voice Test samples to compare setups');
      const s = this.deps.settings.get();
      const currentModel = this.deps.currentModel();
      const current = await this.checkWith(this.setup(currentModel, s.language), 'check', `Checking your current setup (${currentModel})`, samples);
      this.deps.store.addCheck(current);
      const options: { label: string; setup: CheckSetup }[] = this.deps
        .installedModels()
        .filter((m) => m !== currentModel)
        .map((m) => ({ label: `Model ${m}`, setup: this.setup(m, s.language) }));
      if (s.language === 'auto') options.push({ label: 'Language set to English', setup: this.setup(currentModel, 'en') });
      const candidates: Candidate[] = [];
      for (const o of options) {
        const result = await this.checkWith(o.setup, 'candidate', `Trying ${o.label}`, samples);
        candidates.push({ label: o.label, setup: o.setup, result, ...clearlyBetter(current.score, result.score) });
      }
      // Whisper Mode, on the whispered set only, against the current setup's whispered score. Never recommended as a
      // switch here: whether Whisper Mode is kept is the owner's call after his whispered Voice Test.
      const whispers = samples.filter((x) => x.category === 'whisper');
      if (whispers.length && current.whispered) {
        const flip = !s.whisperMode;
        const label = flip ? 'Whisper Mode on (whispered set)' : 'Whisper Mode off (whispered set)';
        const result = await this.checkWith(current.setup, 'candidate', `Trying ${label}`, whispers, flip);
        const verdict = clearlyBetter(current.whispered, result.score);
        candidates.push({ label, setup: current.setup, result, better: false, reason: `${verdict.better ? 'Clearly better on whispers. ' : ''}${verdict.reason} Turn Whisper Mode on or off yourself in Settings › Speaking.` });
      }
      // The best clearly-better one, by word errors.
      let recommended: number | null = null;
      candidates.forEach((c, i) => {
        if (c.better && (recommended === null || c.result.score.wer < candidates[recommended].result.score.wer)) recommended = i;
      });
      const comparison: Comparison = { at: new Date(this.now()).toISOString(), current, candidates, recommended };
      this.deps.store.setState({ comparison, lastCheckAt: current.at, snoozedUntil: null });
      console.log(`[improve] compared ${candidates.length} other setup(s); ${recommended === null ? 'keeping the current one' : `recommend ${candidates[recommended].label}`}`);
      return comparison;
    });
  }

  // ---- Switching and rollback ----

  /** Switches to a candidate you picked from the last comparison. If it doesn't start, the old setup comes back. */
  async switchTo(index: number): Promise<ImprovementView> {
    const comparison = this.deps.store.state().comparison;
    const c = comparison?.candidates[index];
    if (!c) throw new Error('Run the comparison again first');
    await this.applySetup({ model: c.setup.model, language: c.setup.language });
    return this.improvementView();
  }

  async rollback(): Promise<ImprovementView> {
    const prev = this.deps.store.state().previous;
    if (!prev) throw new Error('There is no earlier setup to go back to');
    await this.applySetup({ model: prev.model, language: prev.language });
    return this.improvementView();
  }

  private async applySetup(next: { model: string | null; language: string }): Promise<void> {
    const s = this.deps.settings.get();
    const before = { model: s.whisperModel, language: s.language, label: this.deps.currentModel() };
    this.deps.settings.update({ whisperModel: next.model, language: next.language });
    try {
      await this.deps.verifyEngine();
    } catch (err) {
      this.deps.settings.update({ whisperModel: before.model, language: before.language });
      await this.deps.verifyEngine().catch(() => {});
      throw new Error(`${next.model ?? 'That model'} didn't start, so ${before.label} is still in use. (${err instanceof Error ? err.message.split('\n')[0] : String(err)})`);
    }
    this.deps.store.setState({ previous: { ...before, at: new Date(this.now()).toISOString() } });
    console.log(`[improve] switched speech model: ${before.label} -> ${this.deps.currentModel()} (rollback kept)`);
    this.deps.notify();
  }

  /** Deletes a model file from your own speech folder (never the one in use). */
  removeModel(name: string): ImprovementView {
    if (!/^[a-z0-9._-]+$/i.test(name)) throw new Error('Invalid model');
    if (name === this.deps.currentModel()) throw new Error("That's the model in use. Switch first.");
    const file = path.join(this.deps.userModelsDir(), `ggml-${name}.bin`);
    if (!existsSync(file)) throw new Error("That model isn't in your own speech folder");
    rmSync(file);
    const prev = this.deps.store.state().previous;
    if (prev && (prev.model === name || prev.label === name)) this.deps.store.setState({ previous: null });
    console.log(`[improve] removed model ${name}`);
    this.deps.notify();
    return this.improvementView();
  }

  // ---- Suggestions ----

  suggestions() {
    const s = this.deps.settings.get();
    const c = this.deps.store.corrections();
    return suggestionsFrom(c.tally, { vocabulary: s.vocabulary, replacements: s.replacements }, new Set(c.dismissed));
  }

  /** You approved a suggestion: now (and only now) it's saved to your Dictionary. */
  approve(id: string): ImprovementView {
    const sug = this.suggestions().find((x) => x.id === id);
    if (!sug) throw new Error('That suggestion is gone');
    const s = this.deps.settings.get();
    if (sug.kind === 'word') this.deps.settings.update({ vocabulary: normalizeWords([...s.vocabulary, sug.to]) });
    else this.deps.settings.update({ replacements: normalizeReplacements([...s.replacements, { from: sug.from, to: sug.to }]) });
    const c = this.deps.store.corrections();
    c.approved.push({ kind: sug.kind, from: sug.from, to: sug.to, at: new Date(this.now()).toISOString() });
    this.deps.store.saveCorrections(c);
    this.deps.notify();
    return this.improvementView();
  }

  dismiss(id: string): ImprovementView {
    const c = this.deps.store.corrections();
    if (!c.dismissed.includes(id)) c.dismissed.push(id);
    this.deps.store.saveCorrections(c);
    this.deps.notify();
    return this.improvementView();
  }

  // ---- Reminder ----

  /** Due 30 days after the last check (or after first use), unless you chose "Remind me later". */
  reminderDue(): boolean {
    const st = this.deps.store.state();
    const now = this.now();
    if (st.snoozedUntil && now < Date.parse(st.snoozedUntil)) return false;
    const from = st.lastCheckAt ?? st.firstSeenAt;
    return from ? now - Date.parse(from) >= REMINDER_DAYS * DAY_MS : false;
  }

  snooze(): ImprovementView {
    this.deps.store.setState({ snoozedUntil: new Date(this.now() + SNOOZE_DAYS * DAY_MS).toISOString() });
    this.deps.notify();
    return this.improvementView();
  }

  // ---- Export and import ----

  exportFile(): ExportFile {
    const s = this.deps.settings.get();
    return this.deps.store.exportData({ vocabulary: s.vocabulary, replacements: s.replacements, snippets: s.snippets }, EXPORT_WARNING);
  }

  /** What an import would add (shown before you confirm). */
  previewImport(text: string): { file: ExportFile; summary: ImportSummary } {
    const file = parseExport(text);
    const s = this.deps.settings.get();
    const have = new Set(this.deps.store.samples().map((x) => x.id));
    const words = normalizeWords(file.dictionary.vocabulary).filter((w) => !s.vocabulary.includes(w)).length;
    const reps = normalizeReplacements(file.dictionary.replacements).filter((r) => !s.replacements.some((x) => x.from.toLowerCase() === r.from.toLowerCase())).length;
    const snippets = normalizeSnippets(file.dictionary.snippets).filter((r) => !s.snippets.some((x) => x.trigger.toLowerCase() === r.trigger.toLowerCase())).length;
    return {
      file,
      summary: {
        samples: file.samples.filter((x) => x && typeof x.id === 'string' && !have.has(x.id)).length,
        words,
        replacements: reps,
        snippets,
        corrections: (file.approvedCorrections ?? []).length,
        names: (file.names ?? []).length,
      },
    };
  }

  /** Adds what's in an export (you confirmed it). Existing entries win; nothing is deleted. */
  importFile(file: ExportFile): ImportSummary {
    const s = this.deps.settings.get();
    const vocabulary = mergeByKey(s.vocabulary, normalizeWords(file.dictionary.vocabulary), (w) => w.toLowerCase());
    const replacements = mergeByKey(s.replacements, normalizeReplacements(file.dictionary.replacements), (r) => r.from.toLowerCase());
    const snippets = mergeByKey(s.snippets, normalizeSnippets(file.dictionary.snippets), (r) => r.trigger.toLowerCase());
    this.deps.settings.update({ vocabulary: vocabulary.list, replacements: replacements.list, snippets: snippets.list });
    const r = this.deps.store.importData(file);
    this.deps.notify();
    return { samples: r.samples, words: vocabulary.added, replacements: replacements.added, snippets: snippets.added, corrections: r.corrections, names: r.names };
  }

  // ---- Improvement page ----

  improvementView(): ImprovementView {
    const s = this.deps.settings.get();
    const st = this.deps.store.state();
    const current = this.deps.currentModel();
    const checks = this.deps.store.checks().filter((c) => c.kind === 'check');
    const userDir = this.deps.userModelsDir();
    return {
      model: current,
      modelSetting: s.whisperModel,
      language: s.language,
      liveEngine: this.deps.liveEngine(),
      dictionaryWords: s.vocabulary.length,
      replacements: s.replacements.length,
      installed: this.deps.installedModels().map((name) => {
        const file = path.join(userDir, `ggml-${name}.bin`);
        const mine = existsSync(file);
        return {
          name,
          current: name === current,
          previous: Boolean(st.previous && (st.previous.label === name || st.previous.model === name)),
          removable: mine && name !== current,
          sizeMb: mine ? Math.round(statSync(file).size / 1e6) : 0,
        };
      }),
      previous: st.previous,
      lastCheck: checks[0] ?? null,
      history: checks.map((c) => ({
        at: c.at,
        model: c.setup.model,
        wer: c.score.wer,
        nameErrors: c.score.nameErrors,
        names: c.score.names,
        numberErrors: c.score.numberErrors,
        numbers: c.score.numbers,
        delayMedianMs: c.score.delayMedianMs,
        samples: c.score.samples,
      })),
      comparison: st.comparison,
      reminderDue: this.reminderDue(),
      suggestions: this.suggestions(),
      samples: this.deps.store.samples().length,
      progress: this.progress,
    };
  }
}
