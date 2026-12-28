// `npm run bench`: runs the speech engine over your Voice Test recordings and a silence pack, prints a short table
// and saves the scores. Needs no Electron. See docs/optimization/bench.md.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseBenchResult, compareResults } from '../shared/bench-verdict.js';
import { BenchError, dataFolder, defaultOutFile, parseBenchArgs, USAGE } from './args';
import { formatComparison, formatField, formatResult } from './report';
import { fieldSummary, realEngine, runBench } from './run';

function readResult(file: string) {
  if (!existsSync(file)) throw new BenchError(`File not found: ${file}`);
  return parseBenchResult(readFileSync(file, 'utf8'));
}

/** Inside the repo (the current folder or below)? Then the sidecar with the worst misses is not written. */
function insideCwd(file: string): boolean {
  const rel = path.relative(process.cwd(), path.resolve(file));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function main(): Promise<void> {
  const opts = parseBenchArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  const data = dataFolder();

  if (opts.against) {
    const base = readResult(opts.compare!);
    const cand = readResult(opts.against);
    console.log(formatComparison(base, cand, compareResults(base, cand)));
    return;
  }

  if (opts.fieldOnly) {
    const days = opts.fieldDays ?? 14;
    console.log(formatField(fieldSummary(data, days).summary, days));
    return;
  }

  const baseline = opts.compare ? readResult(opts.compare) : null; // fail early, before a long run
  const { result, localWorst } = await runBench(opts, data, { createEngine: realEngine, log: (l) => console.error(l) });
  if (opts.fieldDays) result.field = fieldSummary(data, opts.fieldDays);

  const out = opts.out ?? defaultOutFile(data, opts.label);
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  console.log(formatResult(result));
  console.log(`\nSaved: ${out}   (scores and timings only; no audio, no text)`);
  if (localWorst.length && !insideCwd(out)) {
    // The expected and heard words of the worst clips: for you to read locally. Never copy this file into the repo.
    const worst = out.replace(/\.json$/i, '') + '.local-worst.json';
    writeFileSync(worst, JSON.stringify(localWorst, null, 2) + '\n');
    console.log(`Worst misses (contains words from your recordings, keep it local): ${worst}`);
  }
  if (baseline) console.log('\n' + formatComparison(baseline, result, compareResults(baseline, result)));
}

main().catch((err: unknown) => {
  if (err instanceof BenchError) console.error(`\nbench: ${err.message}`);
  else console.error(`\nbench: something unexpected went wrong: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
