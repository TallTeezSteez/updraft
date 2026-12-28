// Updraft's local improvement system: Voice Test recordings, the improvement check, suggestions, safe model
// switching. Everything stays on this PC. Shared by the main process and the window (and the tests).

/** Where a sample was recorded: the mic, and the place (scores are shown for each). */
export const MIC_LABELS = ['AirPods', 'Headset', 'Laptop mic', 'Desk mic', 'Phone', 'Other mic'] as const;
export const PLACE_LABELS = ['Office', 'Home', 'Truck', 'Job site', 'Other place'] as const;

export type PhraseCategory = 'hvac' | 'daikin' | 'names' | 'numbers' | 'punctuation' | 'sentences' | 'mistake' | 'whisper';

export const CATEGORY_LABELS: Record<PhraseCategory, string> = {
  hvac: 'HVAC terms',
  daikin: 'Daikin model numbers',
  names: 'Names',
  numbers: 'Numbers',
  punctuation: 'Punctuation',
  sentences: 'Everyday sentences',
  mistake: 'Saved mistakes',
  whisper: 'Whispered',
};

export interface Phrase {
  /** Stable id ("hvac-3"); names phrases are "name-<n>-<i>". */
  id: string;
  category: PhraseCategory;
  /** Exactly what should come out, as you'd want it written. */
  text: string;
}

/** Built-in phrases to read aloud: short, one breath each. */
export const BUILTIN_PHRASES: readonly Phrase[] = [
  { id: 'hvac-1', category: 'hvac', text: 'Check the superheat and subcooling on the condenser.' },
  { id: 'hvac-2', category: 'hvac', text: 'The TXV is stuck closed, so the evaporator coil is starving.' },
  { id: 'hvac-3', category: 'hvac', text: 'Replace the run capacitor and the contactor on the outdoor unit.' },
  { id: 'hvac-4', category: 'hvac', text: 'Pull a vacuum to 500 microns before you release the R-410A.' },
  { id: 'hvac-5', category: 'hvac', text: 'The heat pump is stuck in defrost and the reversing valve is buzzing.' },
  { id: 'hvac-6', category: 'hvac', text: 'Measure the static pressure across the air handler and the return plenum.' },
  { id: 'hvac-7', category: 'hvac', text: 'Install a MERV 13 filter and a new condensate pump.' },
  { id: 'hvac-8', category: 'hvac', text: 'Torque the flare nuts on the mini split line set to spec.' },
  { id: 'daikin-1', category: 'daikin', text: 'Order a Daikin FTXS18LVJU wall mount.' },
  { id: 'daikin-2', category: 'daikin', text: 'The outdoor unit is an RXS24LVJU.' },
  { id: 'daikin-3', category: 'daikin', text: 'Quote the DZ6VSA3610 heat pump for the Miller job.' },
  { id: 'daikin-4', category: 'daikin', text: 'We need two FXSQ24TAVJU air handlers.' },
  { id: 'daikin-5', category: 'daikin', text: 'Swap the CTXS07LVJU for a bigger head.' },
  { id: 'daikin-6', category: 'daikin', text: 'The Daikin RZQ36TAVJU is throwing a U4 error.' },
  { id: 'numbers-1', category: 'numbers', text: 'The unit is 3 tons with a 16 SEER rating.' },
  { id: 'numbers-2', category: 'numbers', text: 'Set the thermostat to 72 degrees at 6:30 in the morning.' },
  { id: 'numbers-3', category: 'numbers', text: 'The quote comes to $4,850 with 2 years of labor.' },
  { id: 'numbers-4', category: 'numbers', text: 'Suction pressure is 118 PSI and head pressure is 340.' },
  { id: 'numbers-5', category: 'numbers', text: 'Call me back at 555 0142 after 3 PM.' },
  { id: 'punct-1', category: 'punctuation', text: 'Yes, the unit is running. Is the filter clean?' },
  { id: 'punct-2', category: 'punctuation', text: 'First, shut off the power; then, open the panel.' },
  { id: 'punct-3', category: 'punctuation', text: "It's not cooling, and the fan won't stop!" },
  { id: 'punct-4', category: 'punctuation', text: 'Bring the gauges, the vacuum pump, and the scale.' },
  { id: 'sent-1', category: 'sentences', text: 'I will be there around noon tomorrow.' },
  { id: 'sent-2', category: 'sentences', text: 'Thanks for the update, that works for me.' },
  { id: 'sent-3', category: 'sentences', text: 'Can you send me the invoice by Friday?' },
  { id: 'sent-4', category: 'sentences', text: 'The customer wants a second opinion before we start.' },
  { id: 'sent-5', category: 'sentences', text: 'Let me know when the parts come in.' },
];

/**
 * Whisper Mode's set: read these WHISPERED, as you would at your desk at work. Scored on their own (CheckResult.whispered),
 * never mixed into the normal score, so whispering can't make the normal numbers look worse.
 */
export const WHISPER_PHRASES: readonly Phrase[] = [
  { id: 'whisper-1', category: 'whisper', text: 'Move the Smith install to Thursday morning.' },
  { id: 'whisper-2', category: 'whisper', text: 'Order two FXSQ24TAVJU air handlers for the Miller job.' },
  { id: 'whisper-3', category: 'whisper', text: 'The quote comes to $6,200 with 10 years of parts.' },
  { id: 'whisper-4', category: 'whisper', text: 'Ask the warehouse to stage the line set and the pad.' },
  { id: 'whisper-5', category: 'whisper', text: 'Call me back at 3:30, I am in a meeting.' },
  { id: 'whisper-6', category: 'whisper', text: 'Check the superheat before you leave the job.' },
  { id: 'whisper-7', category: 'whisper', text: 'Thanks, that works for me.' },
  { id: 'whisper-8', category: 'whisper', text: 'Send the invoice to the customer by Friday.' },
  { id: 'whisper-9', category: 'whisper', text: 'The heat pump is a 3 ton with a 17 SEER rating.' },
  { id: 'whisper-10', category: 'whisper', text: 'Let the crew know the furnace is in the garage.' },
];

/** Sentences a name is read in (so each name is heard in a few places). */
const NAME_TEMPLATES = ['Please call {name} about the job.', '{name} approved the quote this morning.'];

/** Phrases for the names you add on the Voice Test page. */
export function namePhrases(names: readonly string[]): Phrase[] {
  return names.flatMap((name) =>
    NAME_TEMPLATES.map((t, i) => ({ id: `name-${slug(name)}-${i + 1}`, category: 'names' as const, text: t.replace('{name}', name) })),
  );
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'x';
}

/** A recording you made (or saved from a dictation), with the text it should come out as. */
export interface VoiceSample {
  id: string;
  /** The correct text. */
  text: string;
  category: PhraseCategory;
  /** The phrase it was read from (built-in or a name phrase); null for saved mistakes. */
  phraseId: string | null;
  mic: string;
  place: string;
  /** 'phrase': read on the Voice Test page. 'mistake': saved from a dictation with Save This Mistake. */
  source: 'phrase' | 'mistake';
  /** Saved mistakes: what Updraft wrote at the time. */
  heard?: string;
  createdAt: string;
  durationMs: number;
}

/** Scores for a set of samples. Rates are 0..1. */
export interface Score {
  samples: number;
  words: number;
  wordErrors: number;
  /** Word error rate: (substitutions + deletions + insertions) / words. */
  wer: number;
  names: number;
  nameErrors: number;
  numbers: number;
  numberErrors: number;
  punctuation: number;
  punctuationErrors: number;
  /** Time to text after you stop talking, per sample. */
  delayMedianMs: number;
  delayP95Ms: number;
}

export interface SampleResult {
  id: string;
  expected: string;
  heard: string;
  mic: string;
  place: string;
  category: PhraseCategory;
  words: number;
  wordErrors: number;
  missedNames: string[];
  missedNumbers: string[];
  delayMs: number;
  /** The engine failed on this sample. */
  error?: string;
}

/** What a check ran with. */
export interface CheckSetup {
  /** The speech model, e.g. "large-v3-turbo-q5_0". */
  model: string;
  language: string;
  /** Dictionary words sent to the model, and replacements applied after. */
  dictionaryWords: number;
  replacements: number;
}

export interface CheckResult {
  id: string;
  at: string;
  /** 'check': the current setup. 'candidate': another local model or setting, in a comparison. */
  kind: 'check' | 'candidate';
  setup: CheckSetup;
  score: Score;
  byMic: Record<string, Score>;
  byPlace: Record<string, Score>;
  byCategory: Partial<Record<PhraseCategory, Score>>;
  /** The worst samples, worst first. */
  worst: SampleResult[];
  /**
   * Whispered samples (Whisper Mode's set), scored on their own. `score`, byMic and byPlace leave them out; byCategory
   * shows them as "Whispered". Absent when none were recorded.
   */
  whispered?: Score;
}

export interface Candidate {
  /** What's different from the current setup, e.g. "Model small.en". */
  label: string;
  setup: CheckSetup;
  result: CheckResult;
  /** Clearly better than the current setup (see clearlyBetter). */
  better: boolean;
  reason: string;
}

export interface Comparison {
  at: string;
  current: CheckResult;
  candidates: Candidate[];
  /** The candidate to switch to, if one clearly wins; null keeps the current setup. */
  recommended: number | null;
}

/** A Dictionary entry suggested from corrections you made more than once. Never saved until you approve it. */
export interface Suggestion {
  id: string;
  /** 'replacement': `from` becomes `to`. 'word': add `to` to Dictionary words (only its spelling was fixed). */
  kind: 'replacement' | 'word';
  from: string;
  to: string;
  count: number;
}

export interface InstalledModel {
  name: string;
  current: boolean;
  /** The model you switched from: one click rolls back to it. */
  previous: boolean;
  /** In your own speech folder (removable); bundled models can't be removed. */
  removable: boolean;
  sizeMb: number;
}

/** The setup you switched from: one click goes back to it. Kept until you remove that model. */
export interface PreviousSetup {
  /** The model setting (null = "best installed"). */
  model: string | null;
  language: string;
  /** The model it ran, e.g. "base.en". */
  label: string;
  at: string;
}

export interface CheckProgress {
  running: boolean;
  label: string;
  done: number;
  total: number;
}

export interface ImprovementView {
  /** The dictation model in use ("best installed" resolved), the language, and the live engine. */
  model: string;
  modelSetting: string | null;
  language: string;
  liveEngine: string;
  dictionaryWords: number;
  replacements: number;
  installed: InstalledModel[];
  /** The model to roll back to, or null. */
  previous: PreviousSetup | null;
  lastCheck: CheckResult | null;
  /** Past checks of the current setup, newest first. */
  history: { at: string; model: string; wer: number; nameErrors: number; names: number; numberErrors: number; numbers: number; delayMedianMs: number; samples: number }[];
  comparison: Comparison | null;
  /** The monthly reminder is due (never runs anything on its own). */
  reminderDue: boolean;
  suggestions: Suggestion[];
  samples: number;
  progress: CheckProgress | null;
}

export interface VoiceTestView {
  samples: VoiceSample[];
  names: string[];
  phrases: Phrase[];
  /** The last mic and place you picked. */
  mic: string;
  place: string;
  recording: boolean;
  /** Dictation is recording or busy: Voice Test can't use the mic right now. */
  micBusy: boolean;
}

/** What an export file holds, and its warning. */
export const EXPORT_WARNING =
  'This file contains your voice recordings, the text they should be, your Dictionary and approved corrections. Keep it private: anyone with it can hear your voice samples. It is saved only where you choose.';

export const EXPORT_FORMAT = 'updraft-voice-data';

export type ImportSummary = { samples: number; words: number; replacements: number; snippets: number; corrections: number; names: number };

export const VoiceTestChannel = {
  View: 'voice:view',
  SetLabels: 'voice:setLabels',
  SetNames: 'voice:setNames',
  StartRecording: 'voice:startRecording',
  StopRecording: 'voice:stopRecording',
  CancelRecording: 'voice:cancelRecording',
  Audio: 'voice:audio',
  Edit: 'voice:edit',
  Remove: 'voice:remove',
  RemoveAll: 'voice:removeAll',
  RunCheck: 'voice:runCheck',
  Changed: 'voice:changed',
  ImprovementView: 'improve:view',
  Compare: 'improve:compare',
  Switch: 'improve:switch',
  Rollback: 'improve:rollback',
  RemoveModel: 'improve:removeModel',
  Snooze: 'improve:snooze',
  Approve: 'improve:approve',
  Dismiss: 'improve:dismiss',
  Export: 'improve:export',
  Import: 'improve:import',
  SaveMistake: 'improve:saveMistake',
  FixText: 'improve:fixText',
} as const;

/** Exposed to the main window by its preload script as `window.voiceApi`. */
export interface VoiceApi {
  view(): Promise<VoiceTestView>;
  setLabels(mic: string, place: string): Promise<void>;
  setNames(names: string[]): Promise<VoiceTestView>;
  /** Starts the mic for one phrase (not while dictating). */
  startRecording(): Promise<void>;
  /** Stops and saves the sample with the phrase it was read from. */
  stopRecording(phrase: { id: string | null; text: string; category: PhraseCategory }): Promise<VoiceSample>;
  cancelRecording(): Promise<void>;
  /** A sample's audio as a WAV, to play it. */
  audio(id: string): Promise<ArrayBuffer | null>;
  edit(id: string, patch: { text?: string; mic?: string; place?: string }): Promise<VoiceTestView>;
  remove(id: string): Promise<VoiceTestView>;
  removeAll(): Promise<VoiceTestView>;
  /** The improvement check of the current setup against every sample. */
  runCheck(): Promise<CheckResult>;
  improvement(): Promise<ImprovementView>;
  /** Compares other models already on this PC (and settings) with the current setup. Never downloads. */
  compare(): Promise<Comparison>;
  /** Switches to a candidate from the last comparison (you clicked it); keeps the old model for rollback. */
  switchTo(candidate: number): Promise<ImprovementView>;
  rollback(): Promise<ImprovementView>;
  removeModel(name: string): Promise<ImprovementView>;
  snoozeReminder(): Promise<ImprovementView>;
  approve(id: string): Promise<ImprovementView>;
  dismiss(id: string): Promise<ImprovementView>;
  /** Shows a save dialog (after the voice-recordings warning); resolves with the file written, or null. */
  exportData(): Promise<string | null>;
  /** Shows an open dialog and a confirmation; resolves with what was added, or null. */
  importData(): Promise<ImportSummary | null>;
  /** Save This Mistake: a recent dictation's audio and your corrected text become a Voice Test sample. */
  saveMistake(historyId: string, corrected: string, mic: string, place: string): Promise<VoiceSample>;
  /** Fix text: records what you corrected (the words only, no audio) for Dictionary suggestions. */
  fixText(historyId: string, corrected: string): Promise<ImprovementView>;
  onChanged(callback: () => void): void;
}
