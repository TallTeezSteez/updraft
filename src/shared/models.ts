// The Speech Models page: what it shows. Pure, for the page, the main process and the tests.

export type ModelGroup = 'dictation' | 'extras' | 'nvidia';

export interface ModelView {
  id: string;
  name: string;
  technical: string;
  description: string;
  sizeMb: number;
  group: ModelGroup;
  status: 'available' | 'installed' | 'included' | 'downloading';
  /** A dictation model you can choose. */
  selectable: boolean;
  inUse: boolean;
  recommended: boolean;
  removable: boolean;
  /** Why this can't be downloaded on this computer, in plain words. */
  unavailable: string | null;
  percent: number | null;
  error: string | null;
}

export interface ModelsView {
  items: ModelView[];
  /** A new install: show the first-run card. */
  firstRun: boolean;
  recommendedId: string;
  recommendedWhy: string;
  /** NVIDIA card status on Windows, in plain words; null where it doesn't apply. */
  gpuNote: string | null;
  downloading: boolean;
}

export const ModelsChannel = {
  View: 'models:view',
  Download: 'models:download',
  Cancel: 'models:cancel',
  Remove: 'models:remove',
  Use: 'models:use',
  FinishFirstRun: 'models:finishFirstRun',
  Changed: 'models:changed',
} as const;

export interface ModelsApi {
  view(): Promise<ModelsView>;
  download(id: string): Promise<ModelsView>;
  cancel(): Promise<ModelsView>;
  remove(id: string): Promise<ModelsView>;
  use(id: string): Promise<ModelsView>;
  finishFirstRun(): Promise<ModelsView>;
  onChanged(callback: (view: ModelsView) => void): void;
}

export interface SystemFacts {
  platform: string;
  arch: string;
  ramGb: number;
  cores: number;
  /** A usable NVIDIA card, with its memory, on Windows. */
  nvidiaMemoryMb: number | null;
}

/** The dictation model that fits this computer, and why, in plain words. */
export function recommendModel(s: SystemFacts): { id: string; why: string } {
  if (s.platform === 'darwin') {
    if (s.arch === 'arm64' && s.ramGb >= 8) return { id: 'large-v3-turbo-q5_0', why: "This Mac's graphics chip runs it quickly." };
    return { id: 'small.en', why: 'It balances speed and accuracy on this Mac.' };
  }
  if (s.nvidiaMemoryMb !== null && s.nvidiaMemoryMb >= 4000) return { id: 'large-v3-turbo-q5_0', why: 'Your NVIDIA graphics card runs it quickly.' };
  if (s.ramGb >= 16 && s.cores >= 8) return { id: 'small.en', why: "This PC's processor can run it comfortably without a graphics card." };
  return { id: 'base.en', why: 'It stays quick on this PC without a graphics card.' };
}

const MODEL_NAMES: Record<string, string> = {
  'base.en': 'Fast',
  'small.en': 'Balanced',
  'large-v3-turbo-q5_0': 'Accurate',
  base: 'Fast, any language',
  small: 'Balanced, any language',
};

// --- Language and model ------------------------------------------------------------------------------------------
// Models whose name ends in ".en" only understand English. Any other language (and "Detect automatically") needs a
// model that knows many languages. English is never changed by any of this.

/** Installed models, best first, when no model is chosen. English keeps its old order; the rest come after. */
export const MODEL_PREFERENCE = ['large-v3-turbo-q5_0', 'large-v3-turbo-q8_0', 'small.en', 'base.en', 'small', 'base'];

/** The many-language model closest in speed to each English-only one, then the next best. */
const MULTILINGUAL_FOR: Record<string, string[]> = {
  'base.en': ['base', 'small', 'large-v3-turbo-q5_0', 'large-v3-turbo-q8_0'],
  'small.en': ['small', 'base', 'large-v3-turbo-q5_0', 'large-v3-turbo-q8_0'],
};
const MULTILINGUAL_DEFAULT = ['large-v3-turbo-q5_0', 'large-v3-turbo-q8_0', 'small', 'base'];

/** The model's plain id from a name or a file path ("C:\\...\\ggml-base.en.bin" -> "base.en"). */
function bareId(model: string): string {
  return model.replace(/^.*[\\/]/, '').replace(/^ggml-/, '').replace(/\.bin$/, '');
}

/** True for models that only understand English (base.en, small.en, ...). */
export function isEnglishOnlyModel(model: string): boolean {
  return /\.en$/.test(bareId(model));
}

/** True when the language setting needs a many-language model. "auto" does: English-only models can't detect. */
export function needsMultilingual(language: string): boolean {
  return language !== 'en';
}

export interface ModelChoice {
  /** The model to load, or null if nothing fits (the caller falls back to its old behavior). */
  id: string | null;
  /** The chosen model was English only, so another one is used for this language. */
  swapped: boolean;
  /** No installed model understands this language. */
  missing: boolean;
}

/**
 * Which installed model to load for this language. `requested` is the saved model (a name, a .bin path, or null for
 * the best installed). For English this is exactly the old rule. For other languages an English-only choice is swapped
 * for the closest many-language model that's installed; if there's none, `missing` is set and the English one is kept.
 */
export function modelForLanguage(language: string, requested: string | null | undefined, installed: string[]): ModelChoice {
  const englishPick = (): string | null => (requested ? requested : (MODEL_PREFERENCE.find((m) => installed.includes(m)) ?? installed[0] ?? null));
  if (!needsMultilingual(language)) return { id: englishPick(), swapped: false, missing: false };
  // A path or a model that already knows many languages: use it as chosen.
  if (requested && !isEnglishOnlyModel(requested)) return { id: requested, swapped: false, missing: false };
  const order = requested ? (MULTILINGUAL_FOR[bareId(requested)] ?? MULTILINGUAL_DEFAULT) : MULTILINGUAL_DEFAULT;
  const found = order.find((m) => installed.includes(m)) ?? installed.find((m) => !isEnglishOnlyModel(m));
  if (found) return { id: found, swapped: Boolean(requested), missing: false };
  return { id: englishPick(), swapped: false, missing: true };
}

/** The small, quick model the live preview uses on a CPU for this language, if one is installed. */
export function fastModelFor(language: string, installed: string[]): string | undefined {
  const wanted = needsMultilingual(language) ? ['base', 'small'] : ['base.en', 'small.en'];
  return wanted.find((m) => installed.includes(m));
}

const LANGUAGE_NAMES: Record<string, string> = {
  auto: 'Detect automatically',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  it: 'Italian',
  pt: 'Portuguese',
  nl: 'Dutch',
  ja: 'Japanese',
  zh: 'Chinese',
};

/** A line for Settings under Language, or '' when there's nothing to say. */
export function languageNote(language: string, requested: string | null, installed: string[]): string {
  if (!needsMultilingual(language)) return '';
  const name = LANGUAGE_NAMES[language] ?? language;
  const what = language === 'auto' ? 'Detecting the language' : name;
  const choice = modelForLanguage(language, requested, installed);
  if (choice.missing) {
    return `${what} needs a model that knows more than English. Download "Fast, any language" on the Speech Models page.`;
  }
  if (choice.swapped && choice.id) {
    return `Your speech model is English only, so ${modelLabel(choice.id)} is used for ${language === 'auto' ? 'detecting the language' : name}.`;
  }
  return '';
}

/** The model to suggest for this computer and language: an English-only pick becomes its many-language twin. */
export function recommendModelFor(s: SystemFacts, language: string): { id: string; why: string } {
  const r = recommendModel(s);
  if (!needsMultilingual(language) || !isEnglishOnlyModel(r.id)) return r;
  return { id: r.id.replace(/\.en$/, ''), why: `${r.why} This one also understands languages other than English.` };
}

/** A speech model as Settings lists it: its plain name, with the technical one beside it. */
export function modelLabel(id: string): string {
  return MODEL_NAMES[id] ? `${MODEL_NAMES[id]} (${id})` : id;
}

