#!/usr/bin/env node
// One bench at a time, across every terminal and worktree on this machine, plus a waiting list so several
// branches can be measured together against ONE baseline run.
//
// The lock and the list live in the machine's temp folder, so every Updraft copy (main checkout, worktrees,
// another Claude Code session) sees the same ones. Nothing is written into the repo.
//
//   node scripts/bench-lock.mjs status                     who holds the bench, what is waiting
//   node scripts/bench-lock.mjs run --owner "R3 bench" -- npm run bench -- --label r3
//                                                          wait for the bench to be free, run the command, release
//   node scripts/bench-lock.mjs wait [--minutes 90]        just wait until the bench is free
//   node scripts/bench-lock.mjs queue add <branch> [--setting key=value] [--note "..."]
//                                                          "measure this branch too, next time someone benches"
//   node scripts/bench-lock.mjs queue list                 show the waiting list
//   node scripts/bench-lock.mjs queue take                 print the list as JSON and clear it (the bench keeper
//                                                          holding the lock takes everything and runs it in one go)
//   node scripts/bench-lock.mjs release --force            break a lock whose owner died
//
// Exit code 0 = ok, 1 = could not get the lock in time (or the command it ran failed).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const LOCK = path.join(os.tmpdir(), 'updraft-bench.lock');
const QUEUE = path.join(os.tmpdir(), 'updraft-bench-queue.json');
const STALE_MIN = 120; // a lock older than this whose process is gone is taken over

const argv = process.argv.slice(2);
const cmd = argv[0];
function flag(name, def) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
}
const has = (name) => argv.includes(`--${name}`);

function readJson(p, def) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return def; } }
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
function minutesOld(iso) { return (Date.now() - new Date(iso).getTime()) / 60000; }

function holder() {
  const l = readJson(LOCK, null);
  if (!l) return null;
  if (!alive(l.pid) && minutesOld(l.started) > 1) return { ...l, dead: true };
  return l;
}

function tryAcquire(owner) {
  const h = holder();
  if (h && !h.dead) return false;
  if (h && h.dead) { try { fs.unlinkSync(LOCK); } catch {} }
  try {
    fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, owner, started: new Date().toISOString(), host: os.hostname() }), { flag: 'wx' });
    return true;
  } catch { return false; }
}
function release() { const h = readJson(LOCK, null); if (h && h.pid === process.pid) { try { fs.unlinkSync(LOCK); } catch {} } }

async function waitFree(minutes, owner) {
  const until = Date.now() + minutes * 60000;
  let said = false;
  while (Date.now() < until) {
    if (!owner) { const h = holder(); if (!h || h.dead) return true; }
    else if (tryAcquire(owner)) return true;
    const h = holder();
    if (!said) { console.error(`Bench is busy (${h?.owner ?? 'unknown'}, since ${h?.started ?? '?'}). Waiting...`); said = true; }
    await new Promise((r) => setTimeout(r, 10000));
  }
  return false;
}

function fmtQueue(q) {
  if (!q.length) return '(nothing waiting)';
  return q.map((e, i) => `${i + 1}. ${e.branch}${e.setting ? `  --setting ${e.setting}` : ''}${e.note ? `  — ${e.note}` : ''}  (asked ${e.requestedAt} by ${e.owner})`).join('\n');
}

switch (cmd) {
  case 'status': {
    const h = holder();
    console.log(h ? (h.dead ? `Lock left behind by a dead process (${h.owner}, pid ${h.pid}). Use: release --force` : `Bench held by: ${h.owner} (pid ${h.pid}, since ${h.started})`) : 'Bench is free.');
    console.log('Waiting list:\n' + fmtQueue(readJson(QUEUE, [])));
    break;
  }
  case 'wait': {
    const ok = await waitFree(Number(flag('minutes', 90)));
    if (!ok) { console.error('Gave up waiting.'); process.exit(1); }
    console.log('Bench is free.');
    break;
  }
  case 'run': {
    const owner = flag('owner', `pid ${process.pid}`);
    const sep = argv.indexOf('--');
    const command = sep >= 0 ? argv.slice(sep + 1) : [];
    if (!command.length) { console.error('run needs a command after --'); process.exit(1); }
    const ok = await waitFree(Number(flag('minutes', 90)), owner);
    if (!ok) { console.error('Could not get the bench in time.'); process.exit(1); }
    const cleanup = () => { release(); };
    process.on('exit', cleanup); process.on('SIGINT', () => { cleanup(); process.exit(130); }); process.on('SIGTERM', () => { cleanup(); process.exit(143); });
    const child = spawn(command[0], command.slice(1), { stdio: 'inherit', shell: process.platform === 'win32' });
    child.on('exit', (code) => { cleanup(); process.exit(code ?? 1); });
    break;
  }
  case 'release': {
    const h = holder();
    if (!h) { console.log('Nothing to release.'); break; }
    if (h.pid === process.pid || h.dead || has('force')) { try { fs.unlinkSync(LOCK); } catch {} console.log(`Released (${h.owner}).`); }
    else { console.error(`Held by a live process (${h.owner}, pid ${h.pid}). Add --force only if you are sure it is stuck.`); process.exit(1); }
    break;
  }
  case 'queue': {
    const sub = argv[1];
    const q = readJson(QUEUE, []);
    if (sub === 'add') {
      const branch = argv[2];
      if (!branch || branch.startsWith('--')) { console.error('queue add needs a branch name'); process.exit(1); }
      if (!q.some((e) => e.branch === branch)) {
        q.push({ branch, setting: flag('setting', ''), note: flag('note', ''), owner: flag('owner', os.userInfo().username), requestedAt: new Date().toISOString() });
        fs.writeFileSync(QUEUE, JSON.stringify(q, null, 2));
      }
      console.log(`Waiting list now:\n${fmtQueue(q)}`);
    } else if (sub === 'list') {
      console.log(fmtQueue(q));
    } else if (sub === 'take') {
      console.log(JSON.stringify(q, null, 2));
      try { fs.unlinkSync(QUEUE); } catch {}
    } else { console.error('queue add|list|take'); process.exit(1); }
    break;
  }
  default:
    console.error('Commands: status | wait | run --owner <name> -- <command> | release [--force] | queue add|list|take');
    process.exit(1);
}
