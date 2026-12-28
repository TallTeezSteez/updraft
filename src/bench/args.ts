// Command-line options for `npm run bench`. Pure, so tests can call it.
import { parseArgs } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { DATA_FOLDER, LEGACY_DATA_FOLDER } from '../shared/app-identity';
import { pickAppData, type Exists } from '../main/folder-rule';

/** Something the person running the bench can fix (a missing folder, a wrong flag). Printed as plain words, no stack. */
export class BenchError extends Error {}

export interface BenchOptions {
  model: string | null;
  engineDir: string | null;
  /** key=value overrides for a candidate. */
  settings: Record<string, string>;
  runs: number;
  label: string;
  out: string | null;
  compare: string | null;
  /** A finished candidate result to judge against --compare, instead of running the engine. */
  against: string | null;
  fieldDays: number | null;
  fieldOnly: boolean;
  /** The folder that contains voice-test\ (default: the app's data folder). */
  samplesDir: string | null;
  extra: string | null;
  help: boolean;
}

/** Settings the bench engine reads. Anything else is refused, so a typo can't silently measure nothing. */
const KNOWN_SETTINGS = ['model', 'language', 'threads', 'vocabulary', 'whisperRetryOnCrash', 'speechEngine'] as const;

export const USAGE = `Updraft bench: how accurate and how fast is the speech engine on this PC?

  npm run bench -- [options]

  --label <name>          name for this run (default "run")
  --runs <n>              how many times to run it (default 3; the middle run is reported)
  --model <name or path>  a speech model to try instead of the one the app uses
  --engine-dir <folder>   where the speech engine is (default: the app's own folder)
  --setting key=value     change a setting for this run only; repeat for more.
                          Known: ${KNOWN_SETTINGS.join(', ')} (vocabulary is comma-separated)
  --extra <folder>        also use WAV files with a same-name .txt holding the correct text
  --samples-dir <folder>  the folder that contains voice-test\\ (default: the app's data folder)
  --out <file.json>       where to save the result (default: <data folder>/bench/<date>-<label>.json)
  --compare <baseline>    compare with a saved baseline and print KEEP / DROP / INCONCLUSIVE
  --against <result.json> with --compare: judge a saved result, don't run the engine
  --field-days <n>        also summarize real dictation timings from the app's log, last n days
  --field-only            only the log summary (no engine needed)
`;

function positiveInt(name: string, v: string | undefined, fallback: number, min: number): number {
  if (v === undefined) return fallback;
  if (!/^\d+$/.test(v) || Number(v) < min) throw new BenchError(`${name} needs a whole number of at least ${min} (got "${v}").`);
  return Number(v);
}

export function parseBenchArgs(argv: readonly string[]): BenchOptions {
  let values: ReturnType<typeof parseArgs>['values'];
  try {
    values = parseArgs({
      args: [...argv],
      allowPositionals: false,
      options: {
        label: { type: 'string' },
        runs: { type: 'string' },
        model: { type: 'string' },
        'engine-dir': { type: 'string' },
        setting: { type: 'string', multiple: true },
        extra: { type: 'string' },
        'samples-dir': { type: 'string' },
        out: { type: 'string' },
        compare: { type: 'string' },
        against: { type: 'string' },
        'field-days': { type: 'string' },
        'field-only': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }).values;
  } catch (err) {
    throw new BenchError(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
  }
  const str = (k: string) => (typeof values[k] === 'string' ? (values[k] as string) : null);
  const settings: Record<string, string> = {};
  for (const kv of (values.setting as string[] | undefined) ?? []) {
    const i = kv.indexOf('=');
    if (i <= 0) throw new BenchError(`--setting needs key=value (got "${kv}").`);
    const key = kv.slice(0, i).trim();
    if (!(KNOWN_SETTINGS as readonly string[]).includes(key)) {
      throw new BenchError(`The bench doesn't know a setting called "${key}". Known: ${KNOWN_SETTINGS.join(', ')}.`);
    }
    settings[key] = kv.slice(i + 1).trim();
  }
  const model = str('model');
  if (model) settings.model = model;
  const label = (str('label') ?? 'run').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'run';
  if (str('against') && !str('compare')) throw new BenchError('--against needs --compare <baseline.json>.');
  return {
    model,
    engineDir: str('engine-dir'),
    settings,
    runs: positiveInt('--runs', str('runs') ?? undefined, 3, 1),
    label,
    out: str('out'),
    compare: str('compare'),
    against: str('against'),
    fieldDays: str('field-days') === null ? null : positiveInt('--field-days', str('field-days') ?? undefined, 14, 1),
    fieldOnly: values['field-only'] === true,
    samplesDir: str('samples-dir'),
    extra: str('extra'),
    help: values.help === true,
  };
}

/** The app's data folder (settings.json, voice-test\, logs\): where Updraft keeps it on each system. */
export function dataFolder(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform, home: string = os.homedir(), exists: Exists = existsSync): string {
  if (env.UPDRAFT_USER_DATA_DIR) return env.UPDRAFT_USER_DATA_DIR;
  // Each OS's own path rules, so the answer is the same whichever machine runs it.
  // "updraft" once the data is in it, "wisper-clone" while the app hasn't moved it yet (main/folder-rule.ts).
  const pick = (base: string, join: (...p: string[]) => string) => pickAppData(join(base, DATA_FOLDER), join(base, LEGACY_DATA_FOLDER), exists, join);
  if (platform === 'win32') return pick(env.APPDATA ?? path.win32.join(home, 'AppData', 'Roaming'), path.win32.join);
  if (platform === 'darwin') return pick(path.posix.join(home, 'Library', 'Application Support'), path.posix.join);
  return pick(env.XDG_CONFIG_HOME ?? path.posix.join(home, '.config'), path.posix.join);
}

/** Default result file: <data folder>/bench/<date>-<label>.json (outside the repo). */
export function defaultOutFile(data: string, label: string, now: Date = new Date()): string {
  const stamp = now.toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '');
  return path.join(data, 'bench', `${stamp}-${label}.json`);
}
