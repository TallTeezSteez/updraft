// The bench itself: samples + silence pack through an engine, scored with the same code as Improvement → Run the check.
// No Electron in here. The engine is passed in, so tests use a fake one.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyReplacements, normalizeReplacements, normalizeWords, type Replacement } from '../shared/dictionary';
import { parseTimings, summarizeTimings } from '../shared/bench-timings.js';
import {
  BENCH_FORMAT,
  medianRunIndex,
  spreadOfRuns,
  type BenchResult,
  type RunSummary,
  type ScoreGroup,
  type SilenceReport,
} from '../shared/bench-verdict.js';
import type { CheckResult, PhraseCategory, Score, VoiceSample } from '../shared/voice-test.js';
import { config } from '../main/config';
import { runCheck, type CheckEngine } from '../main/improvement/check';
import { VoiceStore } from '../main/improvement/voice-store';
import { WhisperServerProvider, defaultWhisperDir } from '../main/stt/whisper-server';
import { fluidCpuThreads, fluidModelDir, ParakeetProvider } from '../main/stt/parakeet';
import { cudaRuntimeDir } from '../main/live/engines';
import type { SpeechEngine } from '../shared/settings';
import { BenchError, type BenchOptions } from './args';
import { silencePack, type PackClip } from './silence-pack';

export interface BenchEngine extends CheckEngine {
  readonly name: string;
  readonly modelName: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface EngineSetup {
  dir: string | null;
  model: string | null;
  language: string;
  threads: number;
  vocabulary: string[];
  retryOnCrash?: boolean;
  /** 'parakeet': measure Fluid Speech Pro alone (no Whisper fallback, so a failure shows). Default Whisper. */
  speechEngine?: SpeechEngine;
}

/** What the app has saved: the parts of settings.json the engine and the scoring use. */
interface AppSettings {
  model: string | null;
  language: string;
  threads: number;
  vocabulary: string[];
  replacements: Replacement[];
  retryOnCrash: boolean;
  speechEngine: SpeechEngine;
}

/** Reads settings.json from the data folder (missing or damaged file: the app's defaults), then applies --setting overrides. */
function loadSettings(dataDir: string, overrides: Record<string, string> = {}): AppSettings {
  let raw: Record<string, unknown> = {};
  const file = path.join(dataDir, 'settings.json');
  if (existsSync(file)) {
    try {
      raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      throw new BenchError(`Couldn't read ${file}. It may be damaged; the bench won't guess your settings.`);
    }
  }
  const s: AppSettings = {
    model: typeof raw.whisperModel === 'string' && raw.whisperModel ? raw.whisperModel : null,
    language: typeof raw.language === 'string' && raw.language ? raw.language : 'en',
    threads: config.whisperThreads,
    vocabulary: normalizeWords(raw.vocabulary),
    replacements: normalizeReplacements(raw.replacements),
    retryOnCrash: raw.whisperRetryOnCrash !== false,
    speechEngine: raw.speechEngine === 'parakeet' ? 'parakeet' : 'whisper',
  };
  if (overrides.model !== undefined) s.model = overrides.model || null;
  if (overrides.language !== undefined) s.language = overrides.language || 'en';
  if (overrides.threads !== undefined) {
    if (!/^\d+$/.test(overrides.threads) || Number(overrides.threads) < 1) throw new BenchError(`--setting threads needs a whole number (got "${overrides.threads}").`);
    s.threads = Number(overrides.threads);
  }
  if (overrides.whisperRetryOnCrash !== undefined) {
    if (overrides.whisperRetryOnCrash !== 'true' && overrides.whisperRetryOnCrash !== 'false') throw new BenchError(`--setting whisperRetryOnCrash needs true or false (got "${overrides.whisperRetryOnCrash}").`);
    s.retryOnCrash = overrides.whisperRetryOnCrash === 'true';
  }
  if (overrides.speechEngine !== undefined) {
    if (overrides.speechEngine !== 'whisper' && overrides.speechEngine !== 'parakeet') throw new BenchError(`--setting speechEngine needs whisper or parakeet (got "${overrides.speechEngine}").`);
    s.speechEngine = overrides.speechEngine;
  }
  if (overrides.vocabulary !== undefined) s.vocabulary = normalizeWords(overrides.vocabulary.split(','));
  return s;
}

/** The real engine, the same one the app uses (whisper.cpp server, same flags). Fails with plain words if it isn't installed. */
export function realEngine(setup: EngineSetup): BenchEngine {
  if (setup.speechEngine === 'parakeet') return fluidBenchEngine(setup);
  const dir = setup.dir ?? defaultWhisperDir();
  try {
    return new WhisperServerProvider({ dir, model: setup.model, language: setup.language, threads: setup.threads, vocabulary: setup.vocabulary, retryOnCrash: setup.retryOnCrash, label: 'bench' });
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new BenchError(`Speech engine not found at ${dir}.\n${why}\nInstall it with "npm run setup:whisper", or point to it with --engine-dir <folder>.`);
  }
}

/**
 * Fluid Speech Pro through the live engine (`live-engine --final`), the same program and model the app uses. The
 * program is cargo's build in this copy (or UPDRAFT_LIVE_ENGINE); the model is in the live folder (setup:live --fluid).
 */
function fluidBenchEngine(setup: EngineSetup): BenchEngine {
  const exeName = process.platform === 'win32' ? 'live-engine.exe' : 'live-engine';
  const exe = process.env.UPDRAFT_LIVE_ENGINE ?? path.join(__dirname, '..', '..', 'live-engine', 'target', 'release', exeName);
  if (!existsSync(exe)) throw new BenchError(`The live engine isn't built at ${exe}.\nBuild it with "npm run build:live", or point to it with UPDRAFT_LIVE_ENGINE.`);
  if (!fluidModelDir()) throw new BenchError('Fluid Speech Pro is not installed. Download it on the Speech Models page, or run "npm run setup:live -- --fluid".');
  const engine = new ParakeetProvider({
    label: 'bench',
    exe: () => exe,
    modelDir: () => fluidModelDir(),
    device: () => {
      const cudaDir = process.platform === 'win32' ? cudaRuntimeDir() : null;
      return cudaDir ? { provider: 'cuda', cudaDir, threads: 2 } : { provider: 'cpu', cudaDir: null, threads: fluidCpuThreads() };
    },
    hotwords: () => setup.vocabulary,
    retryOnCrash: setup.retryOnCrash,
  });
  return Object.assign(engine, { modelName: 'fluid-speech-pro-int8' });
}

interface Clip {
  sample: VoiceSample;
  wav: Buffer;
}

const CATEGORIES: PhraseCategory[] = ['hvac', 'daikin', 'names', 'numbers', 'punctuation', 'sentences', 'mistake'];

/** WAV + same-name .txt pairs in a folder (a name starting "numbers-" or "hvac-" sets the kind of phrase). */
export function loadExtraClips(dir: string): { clips: Clip[]; skipped: number } {
  if (!existsSync(dir)) throw new BenchError(`The --extra folder doesn't exist: ${dir}`);
  const clips: Clip[] = [];
  let skipped = 0;
  for (const f of readdirSync(dir).filter((x) => x.toLowerCase().endsWith('.wav')).sort()) {
    const base = f.slice(0, -4);
    const txt = path.join(dir, `${base}.txt`);
    const text = existsSync(txt) ? readFileSync(txt, 'utf8').replace(/\s+/g, ' ').trim() : '';
    if (!text) {
      skipped++;
      continue;
    }
    const prefix = base.split('-')[0] as PhraseCategory;
    clips.push({
      wav: readFileSync(path.join(dir, f)),
      sample: {
        id: `extra-${clips.length + 1}`,
        text,
        category: CATEGORIES.includes(prefix) ? prefix : 'sentences',
        phraseId: null,
        mic: 'Extra clips',
        place: 'Extra clips',
        source: 'phrase',
        createdAt: new Date(0).toISOString(),
        durationMs: 0,
      },
    });
  }
  return { clips, skipped };
}

export interface BenchDeps {
  createEngine(setup: EngineSetup): BenchEngine;
  now?: () => Date;
  log?: (line: string) => void;
}

const group = (s: Score): ScoreGroup => ({
  samples: s.samples,
  wer: Number((s.wer * 100).toFixed(2)),
  nameMisses: s.nameErrors,
  numberMisses: s.numberErrors,
  punctuationErrors: s.punctuationErrors,
  p50Ms: s.delayMedianMs,
  p95Ms: s.delayP95Ms,
});
const groups = (r: Record<string, Score>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, group(v)]));

export interface BenchOutput {
  /** Scores and timings only. Safe for the repo. */
  result: BenchResult;
  /** Worst misses WITH the expected and heard text. Local only: never into the repo. */
  localWorst: CheckResult['worst'];
}

/** Runs the whole bench. Throws BenchError for things the person can fix. */
export async function runBench(opts: BenchOptions, dataDir: string, deps: BenchDeps): Promise<BenchOutput> {
  const log = deps.log ?? (() => undefined);
  const settings = loadSettings(dataDir, opts.settings);

  // Samples: the Voice Test recordings, and any --extra pairs.
  const store = new VoiceStore(opts.samplesDir ?? dataDir);
  const stored = store.samples();
  const extra = opts.extra ? loadExtraClips(opts.extra) : { clips: [] as Clip[], skipped: 0 };
  if (extra.skipped) log(`Skipped ${extra.skipped} extra WAV file(s) with no matching .txt.`);
  const samples = [...stored, ...extra.clips.map((c) => c.sample)];
  if (!samples.length) {
    throw new BenchError(
      `No Voice Test recordings found in ${store.dir}.\nRecord some in Updraft (Improvement, Voice Test), or pass --extra <folder> with WAV + .txt pairs.`,
    );
  }
  const extraAudio = new Map(extra.clips.map((c) => [c.sample.id, c.wav]));
  const audio = (id: string) => extraAudio.get(id) ?? store.audio(id);
  const names = [...new Set([...store.state().names, ...settings.vocabulary])];

  const engine = deps.createEngine({ dir: opts.engineDir, model: settings.model, language: settings.language, threads: settings.threads, vocabulary: settings.vocabulary, retryOnCrash: settings.retryOnCrash, speechEngine: settings.speechEngine });
  const pack = silencePack();
  const runs: { summary: RunSummary; check: CheckResult; silence: SilenceReport }[] = [];
  let startMs = 0;
  try {
    const t0 = Date.now();
    try {
      await engine.start();
    } catch (err) {
      throw new BenchError(`The speech engine would not start: ${err instanceof Error ? err.message : String(err)}`);
    }
    startMs = Date.now() - t0;
    log(`Engine ready in ${startMs} ms: ${engine.name}`);
    for (let n = 1; n <= opts.runs; n++) {
      log(`Run ${n} of ${opts.runs}: ${samples.length} clips and ${pack.length} silence clips...`);
      runs.push(await oneRun(engine, samples, audio, settings, names, pack, deps.now));
    }
  } finally {
    await engine.stop().catch(() => undefined);
  }

  const summaries = runs.map((r) => r.summary);
  const mid = runs[medianRunIndex(summaries)];
  const result: BenchResult = {
    format: BENCH_FORMAT,
    version: 1,
    label: opts.label,
    at: (deps.now?.() ?? new Date()).toISOString(),
    machine: machineInfo(),
    engine: {
      name: engine.name,
      model: engine.modelName,
      language: settings.language,
      threads: settings.threads,
      dictionaryWords: settings.vocabulary.length,
      replacements: settings.replacements.length,
      startMs,
    },
    overrides: opts.settings,
    median: {
      ...mid.summary,
      byMic: groups(mid.check.byMic),
      byPlace: groups(mid.check.byPlace),
      byCategory: groups(mid.check.byCategory as Record<string, Score>),
      silence: mid.silence,
    },
    runs: summaries,
    spread: spreadOfRuns(summaries),
    field: null,
  };
  return { result, localWorst: mid.check.worst };
}

function machineInfo(): BenchResult['machine'] {
  return {
    platform: process.platform,
    arch: process.arch,
    cpu: os.cpus()[0]?.model?.replace(/\s+/g, ' ').trim() ?? 'unknown',
    cores: os.availableParallelism(),
    memoryGb: Math.round(os.totalmem() / 2 ** 30),
  };
}

async function oneRun(
  engine: BenchEngine,
  samples: readonly VoiceSample[],
  audio: (id: string) => Buffer | null,
  settings: AppSettings,
  names: readonly string[],
  pack: readonly PackClip[],
  now?: () => Date,
) {
  // Count engine errors on real clips. The first call is runCheck's untimed warm-up, which is repeated for real after.
  let calls = 0;
  let errors = 0;
  const counting: CheckEngine = {
    async transcribe(wav) {
      const index = calls++;
      try {
        return await engine.transcribe(wav);
      } catch (err) {
        if (index > 0) errors++;
        throw err;
      }
    },
  };
  const check = await runCheck({
    samples,
    audio,
    engine: counting,
    replacements: settings.replacements,
    names,
    setup: { model: engine.modelName, language: settings.language, dictionaryWords: settings.vocabulary.length, replacements: settings.replacements.length },
    kind: 'check',
    now,
  });
  const silence: SilenceReport = { clips: pack.length, failed: [], errors: [] };
  for (const clip of pack) {
    try {
      const t = await engine.transcribe(clip.wav);
      // The same cleaning the app does after the engine: Dictionary replacements. Any text left counts.
      if (applyReplacements(t.text, settings.replacements).text.trim()) silence.failed.push(clip.name);
    } catch {
      silence.errors.push(clip.name);
    }
  }
  const s = check.score;
  const summary: RunSummary = {
    samples: s.samples,
    words: s.words,
    wordErrors: s.wordErrors,
    werPoints: Number((s.wer * 100).toFixed(2)),
    nameMisses: s.nameErrors,
    numberMisses: s.numberErrors,
    punctuationErrors: s.punctuationErrors,
    failedSamples: errors + silence.errors.length,
    p50Ms: s.delayMedianMs,
    p95Ms: s.delayP95Ms,
    silentClipFailures: silence.failed.length,
  };
  return { summary, check, silence };
}

/** Real dictation timings from the app's log (main.log and the older main.log.1), last `days` days. */
export function fieldSummary(dataDir: string, days: number, now: Date = new Date()): NonNullable<BenchResult['field']> {
  const since = new Date(now.getTime() - days * 86_400_000);
  const logs = path.join(dataDir, 'logs');
  let text = '';
  for (const f of ['main.log.1', 'main.log']) {
    const file = path.join(logs, f);
    if (existsSync(file)) text += readFileSync(file, 'utf8') + '\n';
  }
  return { days, summary: summarizeTimings(parseTimings(text, { since })) };
}
