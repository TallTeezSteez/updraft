// The Voice Test data on this PC, separate from dictation history:
//   <userData>\voice-test\
//     samples.json      your samples: the correct text, the mic and place, where it came from
//     audio\<id>.wav    each sample's recording (unencrypted, like kept meeting audio)
//     checks.json       past improvement checks (scores only; no audio)
//     corrections.json  words you corrected (Fix text, Save This Mistake), dismissed and approved suggestions
//     state.json        names you added, last mic and place, reminder, the model to roll back to, last comparison
// Deleting a sample removes its audio and its entry, so it's gone from future checks and exports.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Replacement, Snippet } from '../../shared/dictionary';
import { correctionKey, correctionPairs, type CorrectionTally } from '../../shared/voice-score';
import {
  EXPORT_FORMAT,
  MIC_LABELS,
  PLACE_LABELS,
  type CheckResult,
  type Comparison,
  type PhraseCategory,
  type PreviousSetup,
  type VoiceSample,
} from '../../shared/voice-test';
import { writeFileAtomic } from '../fs-atomic';

const CATEGORIES: PhraseCategory[] = ['hvac', 'daikin', 'names', 'numbers', 'punctuation', 'sentences', 'mistake', 'whisper'];
const MAX_CHECKS = 120;
const MAX_TEXT = 1000;

export interface ImprovementState {
  names: string[];
  mic: string;
  place: string;
  /** ISO time of the last check of the current setup, or null. */
  lastCheckAt: string | null;
  /** The monthly reminder is quiet until then (ISO). */
  snoozedUntil: string | null;
  /** The setup you switched from; kept until you remove its model. */
  previous: PreviousSetup | null;
  comparison: Comparison | null;
  /** First time the improvement system ran (the first monthly reminder counts from here). */
  firstSeenAt: string | null;
}

export interface Corrections {
  tally: CorrectionTally[];
  /** Suggestion keys you dismissed: never suggested again. */
  dismissed: string[];
  /** Corrections you approved into the Dictionary (exported with it). */
  approved: { kind: 'replacement' | 'word'; from: string; to: string; at: string }[];
}

/** An export file: everything needed to move your improvement data to another PC. */
export interface ExportFile {
  format: typeof EXPORT_FORMAT;
  version: 1;
  exportedAt: string;
  warning: string;
  dictionary: { vocabulary: string[]; replacements: Replacement[]; snippets: Snippet[] };
  approvedCorrections: Corrections['approved'];
  names: string[];
  samples: (VoiceSample & { wav: string })[];
}

const DEFAULT_STATE: ImprovementState = {
  names: [],
  mic: MIC_LABELS[0],
  place: PLACE_LABELS[0],
  lastCheckAt: null,
  snoozedUntil: null,
  previous: null,
  comparison: null,
  firstSeenAt: null,
};

function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    // A damaged file: keep it for inspection, start from the fallback.
    console.warn(`[voice-test] could not read ${path.basename(file)}; it was left as it is`);
    return fallback;
  }
}

const clean = (s: unknown, max = MAX_TEXT) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const label = (s: unknown, fallback: string) => clean(s, 40) || fallback;

/** Validates a sample read from disk or an import file; null if it isn't one. */
function cleanSample(raw: unknown): VoiceSample | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' && /^[a-z0-9-]{8,64}$/i.test(r.id) ? r.id : null;
  const text = clean(r.text);
  if (!id || !text) return null;
  const category = CATEGORIES.includes(r.category as PhraseCategory) ? (r.category as PhraseCategory) : 'sentences';
  return {
    id,
    text,
    category,
    phraseId: typeof r.phraseId === 'string' ? clean(r.phraseId, 80) : null,
    mic: label(r.mic, 'Other mic'),
    place: label(r.place, 'Other place'),
    source: r.source === 'mistake' ? 'mistake' : 'phrase',
    ...(typeof r.heard === 'string' ? { heard: clean(r.heard) } : {}),
    createdAt: typeof r.createdAt === 'string' && !Number.isNaN(Date.parse(r.createdAt)) ? r.createdAt : new Date().toISOString(),
    durationMs: Number.isFinite(r.durationMs) ? Math.max(0, Math.round(r.durationMs as number)) : 0,
  };
}

export class VoiceStore {
  readonly dir: string;
  private readonly audioDir: string;

  constructor(userData: string) {
    this.dir = path.join(userData, 'voice-test');
    this.audioDir = path.join(this.dir, 'audio');
  }

  private file(name: string): string {
    return path.join(this.dir, name);
  }

  private write(name: string, data: unknown): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileAtomic(this.file(name), JSON.stringify(data, null, 1));
  }

  // ---- Samples ----

  samples(): VoiceSample[] {
    const raw = readJson<unknown[]>(this.file('samples.json'), []);
    // A sample whose audio is gone can't be checked: it's dropped from the list.
    return (Array.isArray(raw) ? raw : [])
      .map(cleanSample)
      .filter((s): s is VoiceSample => s !== null && existsSync(this.audioPath(s.id)));
  }

  audioPath(id: string): string {
    if (!/^[a-z0-9-]{8,64}$/i.test(id)) throw new Error('Invalid sample');
    return path.join(this.audioDir, `${id}.wav`);
  }

  audio(id: string): Buffer | null {
    const file = this.audioPath(id);
    return existsSync(file) ? readFileSync(file) : null;
  }

  add(sample: Omit<VoiceSample, 'id' | 'createdAt'> & { id?: string; createdAt?: string }, wav: Buffer): VoiceSample {
    const s = cleanSample({ ...sample, id: sample.id ?? randomUUID(), createdAt: sample.createdAt ?? new Date().toISOString() });
    if (!s) throw new Error('Type the correct text first');
    mkdirSync(this.audioDir, { recursive: true });
    writeFileSync(this.audioPath(s.id), wav);
    this.write('samples.json', [...this.samples().filter((x) => x.id !== s.id), s]);
    return s;
  }

  edit(id: string, patch: { text?: string; mic?: string; place?: string }): VoiceSample {
    const list = this.samples();
    const s = list.find((x) => x.id === id);
    if (!s) throw new Error('That sample was deleted');
    const next = cleanSample({ ...s, ...(patch.text !== undefined ? { text: patch.text } : {}), ...(patch.mic ? { mic: patch.mic } : {}), ...(patch.place ? { place: patch.place } : {}) });
    if (!next) throw new Error('Type the correct text first');
    this.write('samples.json', list.map((x) => (x.id === id ? next : x)));
    return next;
  }

  remove(id: string): void {
    rmSync(this.audioPath(id), { force: true });
    this.write('samples.json', this.samples().filter((x) => x.id !== id));
  }

  /** Every sample and its audio. Checks, scores and corrections stay (they hold no audio). */
  removeAll(): void {
    rmSync(this.audioDir, { recursive: true, force: true });
    this.write('samples.json', []);
  }

  /** Audio files with no sample (left by a crash), removed. */
  tidy(): void {
    if (!existsSync(this.audioDir)) return;
    const keep = new Set(this.samples().map((s) => `${s.id}.wav`));
    for (const f of readdirSync(this.audioDir)) if (!keep.has(f)) rmSync(path.join(this.audioDir, f), { force: true });
  }

  // ---- State, checks, corrections ----

  state(): ImprovementState {
    const s = readJson<Partial<ImprovementState>>(this.file('state.json'), {});
    return {
      ...DEFAULT_STATE,
      ...s,
      names: Array.isArray(s.names) ? s.names.map((n) => clean(n, 60)).filter(Boolean) : [],
      mic: label(s.mic, DEFAULT_STATE.mic),
      place: label(s.place, DEFAULT_STATE.place),
    };
  }

  setState(patch: Partial<ImprovementState>): ImprovementState {
    const next = { ...this.state(), ...patch };
    this.write('state.json', next);
    return next;
  }

  checks(): CheckResult[] {
    const list = readJson<CheckResult[]>(this.file('checks.json'), []);
    return Array.isArray(list) ? list : [];
  }

  addCheck(result: CheckResult): void {
    this.write('checks.json', [result, ...this.checks()].slice(0, MAX_CHECKS));
  }

  corrections(): Corrections {
    const c = readJson<Partial<Corrections>>(this.file('corrections.json'), {});
    return { tally: Array.isArray(c.tally) ? c.tally : [], dismissed: Array.isArray(c.dismissed) ? c.dismissed : [], approved: Array.isArray(c.approved) ? c.approved : [] };
  }

  saveCorrections(c: Corrections): void {
    this.write('corrections.json', c);
  }

  /** Records what you corrected in a dictation: only the changed words are kept, never the whole text. */
  recordCorrection(original: string, corrected: string, at = new Date().toISOString()): number {
    const pairs = correctionPairs(original, corrected);
    if (!pairs.length) return 0;
    const c = this.corrections();
    for (const p of pairs) {
      const key = correctionKey(p);
      const t = c.tally.find((x) => correctionKey(x) === key);
      if (t) {
        t.count++;
        t.lastAt = at;
      } else c.tally.push({ from: p.from, to: p.to, count: 1, lastAt: at });
    }
    this.saveCorrections(c);
    return pairs.length;
  }

  // ---- Export and import ----

  exportData(dictionary: ExportFile['dictionary'], warning: string): ExportFile {
    return {
      format: EXPORT_FORMAT,
      version: 1,
      exportedAt: new Date().toISOString(),
      warning,
      dictionary,
      approvedCorrections: this.corrections().approved,
      names: this.state().names,
      // Only samples that exist now: deleted ones are never exported.
      samples: this.samples().map((s) => ({ ...s, wav: this.audio(s.id)!.toString('base64') })),
    };
  }

  /** Adds an export's samples, names and approved corrections (Dictionary entries are merged by the caller). */
  importData(file: ExportFile): { samples: number; names: number; corrections: number } {
    const have = new Set(this.samples().map((s) => s.id));
    let samples = 0;
    for (const raw of file.samples ?? []) {
      const s = cleanSample(raw);
      if (!s || have.has(s.id) || typeof raw.wav !== 'string') continue;
      const wav = Buffer.from(raw.wav, 'base64');
      if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF') continue;
      this.add(s, wav);
      have.add(s.id);
      samples++;
    }
    const state = this.state();
    const names = [...state.names];
    for (const n of file.names ?? []) {
      const name = clean(n, 60);
      if (name && !names.some((x) => x.toLowerCase() === name.toLowerCase())) names.push(name);
    }
    this.setState({ names });
    const c = this.corrections();
    let corrections = 0;
    for (const a of file.approvedCorrections ?? []) {
      if (!a || typeof a.from !== 'string' || typeof a.to !== 'string') continue;
      if (c.approved.some((x) => x.from === a.from && x.to === a.to)) continue;
      c.approved.push({ kind: a.kind === 'word' ? 'word' : 'replacement', from: clean(a.from, 80), to: clean(a.to, 80), at: typeof a.at === 'string' ? a.at : new Date().toISOString() });
      corrections++;
    }
    this.saveCorrections(c);
    return { samples, names: names.length - state.names.length, corrections };
  }
}

/** Reads and checks an export file. Throws with a plain reason if it isn't one. */
export function parseExport(text: string): ExportFile {
  let data: ExportFile;
  try {
    data = JSON.parse(text) as ExportFile;
  } catch {
    throw new Error("This isn't an Updraft voice data file");
  }
  if (data?.format !== EXPORT_FORMAT || data.version !== 1) throw new Error("This isn't an Updraft voice data file");
  if (!Array.isArray(data.samples)) data.samples = [];
  if (!data.dictionary || typeof data.dictionary !== 'object') data.dictionary = { vocabulary: [], replacements: [], snippets: [] };
  return data;
}
