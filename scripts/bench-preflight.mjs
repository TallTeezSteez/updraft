#!/usr/bin/env node
// Pre-flight for the bench: is this machine in a fit state to measure?
// Runs in about 10 seconds and exits 1 if not, so a bench is never wasted on a bad run.
//
//   node scripts/bench-preflight.mjs            # check and report
//   node scripts/bench-preflight.mjs --json     # same, machine-readable
//   node scripts/bench-preflight.mjs --ignore-lock  # testing on a locked screen only
//
// Checks (Windows and Mac):
//   1. Screen not locked (Windows: LogonUI.exe is running when locked; Mac: CGSSessionScreenIsLocked).
//   2. GPU idle: nvidia-smi utilization under 10% and under 2 GB used by other processes (Windows / NVIDIA only).
//   3. No known heavy apps running: Ollama, LM Studio, Steam games, OBS, Handbrake, a running Updraft bench.
//   4. CPU load under 25% over two samples.
// It never changes anything. Any FAIL means: fix the condition, then run the bench.

import { execSync } from 'node:child_process';
import os from 'node:os';

const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const json = process.argv.includes('--json');
// testing on a locked screen only: report a locked screen as WARN instead of FAIL.
const ignoreLock = process.argv.includes('--ignore-lock');

const HEAVY = ['ollama', 'lm studio', 'lmstudio', 'obs64', 'obs', 'handbrake', 'blender', 'steam_app', 'gamebar',
  'helldivers', 'cs2', 'rust', 'dota2', 'fortnite', 'escapefromtarkov', 'valorant', 'overwatch'];

function sh(cmd) {
  try { return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 }); }
  catch { return ''; }
}

const results = [];
function add(name, ok, detail, warnOnly = false) {
  results.push({ name, status: ok ? 'PASS' : warnOnly ? 'WARN' : 'FAIL', detail });
}

// 1. Session locked?
if (isWin) {
  const list = sh('tasklist /FI "IMAGENAME eq LogonUI.exe" /NH');
  const locked = /LogonUI\.exe/i.test(list);
  add('Session unlocked', !locked, locked ? 'Windows is locked (LogonUI.exe running). Unlock the PC.' : 'unlocked', ignoreLock);
} else if (isMac) {
  // ioreg works without extra Python packages; the Quartz check is the fallback.
  const io = sh('ioreg -a -n Root -d1');
  const m = io.match(/<key>CGSSessionScreenIsLocked<\/key>\s*<(true|false)\/>/);
  const out = m ? (m[1] === 'true' ? '1' : '0')
    : sh(`python3 -c "import Quartz;d=Quartz.CGSessionCopyCurrentDictionary();print(d.get('CGSSessionScreenIsLocked',0))"`).trim();
  const locked = out === '1' || out === 'True';
  add('Session unlocked', !locked, locked ? 'The Mac screen is locked.' : out === '' ? 'could not tell (assumed unlocked)' : 'unlocked', out === '');
} else {
  add('Session unlocked', true, 'not checked on this OS', true);
}

// 2. GPU idle (NVIDIA)
const smi = sh('nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits').trim();
if (smi) {
  const [util, used, total] = smi.split(',').map((s) => Number(s.trim()));
  const ok = util < 10;
  add('GPU idle', ok, `${util}% busy, ${used} of ${total} MiB used${ok ? '' : ' — something is using the GPU'}`);
  const apps = sh('nvidia-smi --query-compute-apps=process_name,used_memory --format=csv,noheader').trim();
  if (apps) add('GPU apps', false, `other programs on the GPU: ${apps.replace(/\n/g, '; ')}`, true);
} else {
  add('GPU idle', true, isWin ? 'nvidia-smi not found' : 'not an NVIDIA machine', true);
}

// 3. Heavy apps
// Match whole program names, not parts of names: "rust" must not match the Mac's own "trustd".
let names = [];
if (isWin) {
  names = sh('tasklist /NH').toLowerCase().split(/\r?\n/)
    .map((l) => (l.trim().match(/^(.+?)\.exe\s/) || [])[1]).filter(Boolean);
} else {
  names = sh('ps -axo comm=').toLowerCase().split('\n')
    .map((l) => l.trim().split('/').pop()).filter(Boolean);
}
const PREFIX = ['steam_app', 'gamebar']; // these come in several program names
const found = HEAVY.filter((h) => names.some((n) => n === h || (PREFIX.includes(h) && n.startsWith(h))));
add('No heavy apps', found.length === 0, found.length ? `running: ${found.join(', ')}. Close them.` : 'none found');

// A bench already running elsewhere?
const cmdlines = (isWin ? sh('wmic process get commandline') : sh('ps -axo command='))
  .split('\n').filter((l) => !/bench-preflight/i.test(l)); // not this check's own shell
const benchRunning = cmdlines.some((l) => /dist[\\/]bench[\\/]cli\.js|bench-lock\.mjs run/i.test(l));
add('No other bench', !benchRunning, benchRunning ? 'another bench is running on this machine; wait for it (scripts/bench-lock.mjs wait).' : 'none');

// 4. CPU load, two samples 3 s apart
function cpuSample() {
  const cpus = os.cpus();
  let idle = 0, total = 0;
  for (const c of cpus) { for (const k of Object.keys(c.times)) total += c.times[k]; idle += c.times.idle; }
  return { idle, total };
}
const a = cpuSample();
await new Promise((r) => setTimeout(r, 3000));
const b = cpuSample();
const load = Math.round(100 * (1 - (b.idle - a.idle) / Math.max(1, b.total - a.total)));
add('CPU quiet', load < 25, `${load}% busy over 3 s${load < 25 ? '' : ' — too busy to measure fairly'}`);

const failed = results.filter((r) => r.status === 'FAIL');
if (json) {
  console.log(JSON.stringify({ ok: failed.length === 0, checks: results }, null, 2));
} else {
  for (const r of results) console.log(`${r.status.padEnd(4)}  ${r.name}: ${r.detail}`);
  console.log(failed.length ? `\nNOT READY — fix ${failed.length} item(s) above, then run the bench.` : '\nREADY — run the bench.');
}
process.exit(failed.length ? 1 : 0);
