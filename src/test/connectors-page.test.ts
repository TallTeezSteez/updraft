// Settings › Connectors (step 3): finding and running Claude Code, the clients file, the read-log view in a worker
// thread, Disconnect all, one step at a time, the page's rows and a fresh install writing nothing.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { SETTINGS_SECTIONS } from '../shared/app';
import {
  AI_APPS,
  ALL_APPS,
  DELETED_MEETING,
  EMPTY_LOG,
  MESSAGES,
  appRow,
  filterRows,
  friendlyClient,
  logFilters,
  statusLine,
  type AiApp,
} from '../shared/connectors';
import { ClientStore, clientStatus, keyFingerprint } from '../main/connectors/clients';
import { CLAUDE_TIMEOUT_MS, NOT_IN_LIST, failureMessage, findClaude, runClaude, runOptions, type ClaudeLaunch, type ExecFileLike, type FindDeps, type RunResult } from '../main/connectors/claude-cli';
import { ConnectorsService, SecretCache, bindSwitch, type ConnectorsHost } from '../main/connectors/connectors-ipc';
import { MeetingIndex } from '../main/connectors/index-cache';
import { LogView, runLogViewWorker } from '../main/connectors/log-view';
import { buildRows, parseEntries, readTail, titleFromFolder } from '../main/connectors/log-view-worker';
import type { ConnectorState } from '../main/connectors/manager';
import { CLIENTS_FILE, READ_LOG_FILE, claudeRemoveArgs, claudeSetupArgs, claudeSetupCommand } from '../main/connectors/protocol';
import { ReadLog, shortHash, type ReadEntry } from '../main/connectors/read-log';
import { ConnectorServer } from '../main/connectors/server';
import { callTool } from '../main/connectors/tools';
import { MeetingsFolderWatch } from '../main/meetings/folder-watch';
import { lstat } from 'node:fs/promises';
import { sleep, tempDir } from './helpers';

const KEY = 'page-test-key-0123456789abcdefghijklmnopqrstuvwxyz';
const KEY2 = 'page-test-key-NEW-0123456789abcdefghijklmnopqrstuv';
const SALT = 'salt-0123456789abcdefghijklmnopqrstuvwxyz';
const repo = path.join(__dirname, '..', '..');

// ---- Finding Claude Code ----

function fakeFs(platform: NodeJS.Platform, files: Record<string, string>, extra: Partial<FindDeps> = {}): FindDeps {
  const norm = (p: string) => (platform === 'win32' ? p.toLowerCase() : p);
  const map = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]));
  return {
    platform,
    env: {},
    home: platform === 'win32' ? 'C:\\Users\\jamie' : '/Users/jamie',
    execPath: platform === 'win32' ? 'C:\\Program Files\\Updraft\\Updraft.exe' : '/Applications/Updraft.app/Contents/MacOS/Updraft',
    electron: true,
    isFile: async (p) => map.has(norm(p)),
    realpath: async (p) => (map.get(norm(p))?.startsWith('->') ? map.get(norm(p))!.slice(2) : p),
    head: async (p, n) => map.get(norm(p))?.slice(0, n) ?? null,
    ...extra,
  };
}

test('claude finder (Windows): the native claude.exe in .local\\bin comes first', async () => {
  const deps = fakeFs('win32', { 'C:\\Users\\jamie\\.local\\bin\\claude.exe': 'MZ', 'C:\\Tools\\claude.exe': 'MZ' }, { env: { PATH: 'C:\\Tools' } });
  assert.deepEqual(await findClaude(deps), { file: 'C:\\Users\\jamie\\.local\\bin\\claude.exe', prefix: [], env: {}, how: 'exe' });
});

test('claude finder (Windows): claude.exe on PATH; relative PATH entries are ignored', async () => {
  const deps = fakeFs('win32', { 'C:\\Tools\\claude.exe': 'MZ', 'tools\\claude.exe': 'MZ' }, { env: { PATH: 'tools;"C:\\Tools"' } });
  assert.equal((await findClaude(deps))?.file, 'C:\\Tools\\claude.exe');
});

test('claude finder (Windows): an npm install runs its cli.js with Updraft as Node, never claude.cmd', async () => {
  const npm = 'C:\\Users\\jamie\\AppData\\Roaming\\npm';
  const pkg = `${npm}\\node_modules\\@anthropic-ai\\claude-code`;
  const files = { [`${npm}\\claude.cmd`]: '@node ...', [`${pkg}\\package.json`]: JSON.stringify({ bin: { claude: 'cli.js' } }), [`${pkg}\\cli.js`]: '#!/usr/bin/env node' };
  const deps = fakeFs('win32', files, { env: { APPDATA: 'C:\\Users\\jamie\\AppData\\Roaming', PATH: npm } });
  const launch = await findClaude(deps);
  assert.deepEqual(launch, { file: deps.execPath, prefix: [`${pkg}\\cli.js`], env: { ELECTRON_RUN_AS_NODE: '1' }, how: 'npm-electron' });
  assert.ok(!launch!.file.endsWith('.cmd'));
  // Outside Electron, a node.exe found on PATH runs it.
  const plain = fakeFs('win32', { ...files, 'C:\\Program Files\\nodejs\\node.exe': 'MZ' }, { electron: false, env: { APPDATA: 'C:\\Users\\jamie\\AppData\\Roaming', PATH: `${npm};C:\\Program Files\\nodejs` } });
  assert.deepEqual(await findClaude(plain), { file: 'C:\\Program Files\\nodejs\\node.exe', prefix: [`${pkg}\\cli.js`], env: {}, how: 'npm-node' });
  // No node and not Electron: not found (Copy setup instead).
  assert.equal(await findClaude(fakeFs('win32', files, { electron: false, env: { APPDATA: 'C:\\Users\\jamie\\AppData\\Roaming' } })), null);
});

test('claude finder (Windows): a package "bin" pointing outside its folder is refused', async () => {
  const npm = 'C:\\npm';
  const pkg = `${npm}\\node_modules\\@anthropic-ai\\claude-code`;
  const deps = fakeFs('win32', { [`${npm}\\claude.cmd`]: '', [`${pkg}\\package.json`]: JSON.stringify({ bin: '..\\..\\..\\evil.js' }), 'C:\\evil.js': '' }, { env: { PATH: npm } });
  assert.equal(await findClaude(deps), null);
});

test('claude finder (Mac): ~/.local/bin, /opt/homebrew/bin and /usr/local/bin; an npm script runs with a found node', async () => {
  assert.deepEqual(await findClaude(fakeFs('darwin', { '/Users/jamie/.local/bin/claude': '\u00cf\u00fa\u00ed\u00fe binary' })), { file: '/Users/jamie/.local/bin/claude', prefix: [], env: {}, how: 'exe' });
  assert.equal((await findClaude(fakeFs('darwin', { '/usr/local/bin/claude': 'binary' })))?.file, '/usr/local/bin/claude');
  const cli = '/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js';
  const npm = fakeFs('darwin', { '/opt/homebrew/bin/claude': `->${cli}`, [cli]: '#!/usr/bin/env node\n', '/opt/homebrew/bin/node': 'binary' });
  // Never Updraft-as-Node on a Mac (runAsNode is off there).
  assert.deepEqual(await findClaude(npm), { file: '/opt/homebrew/bin/node', prefix: [cli], env: {}, how: 'npm-node' });
  // A script with no node anywhere: not found.
  assert.equal(await findClaude(fakeFs('darwin', { '/opt/homebrew/bin/claude': `->${cli}`, [cli]: '#!/usr/bin/env node\n' })), null);
});

test('claude finder: nothing installed means null, and Connect offers Copy setup', async (t) => {
  assert.equal(await findClaude(fakeFs('win32', {}, { env: { PATH: 'C:\\Windows' } })), null);
  assert.equal(await findClaude(fakeFs('darwin', {})), null);
  const rig = serviceRig(t, { find: async () => null });
  const r = await rig.service.connect('claude-code');
  assert.deepEqual(r, { ok: false, reason: 'not-found', message: MESSAGES.notFound });
  assert.equal((await rig.service.copySetup()).message, MESSAGES.copied);
  assert.equal(rig.host.copies, 1);
});

// ---- Running it ----

test('claude runner: exact arguments, no shell ever, hidden, 15 s limit, ELECTRON_RUN_AS_NODE only when asked', async () => {
  assert.deepEqual(claudeSetupArgs(KEY), ['mcp', 'add', '--scope', 'user', '--transport', 'http', 'updraft', 'http://127.0.0.1:47821/mcp', '--header', `Authorization: Bearer ${KEY}`]);
  assert.deepEqual(claudeRemoveArgs(), ['mcp', 'remove', '--scope', 'user', 'updraft']);
  // The pasted command is still exactly what step 1 copied.
  assert.equal(claudeSetupCommand('abc'), 'claude mcp add --scope user --transport http updraft http://127.0.0.1:47821/mcp --header "Authorization: Bearer abc"');
  const calls: { file: string; args: string[]; opts: Record<string, unknown> }[] = [];
  const exec: ExecFileLike = (file, args, opts, cb) => {
    calls.push({ file, args, opts: opts as unknown as Record<string, unknown> });
    cb(null, '', '');
  };
  const exe: ClaudeLaunch = { file: 'C:\\claude.exe', prefix: [], env: {}, how: 'exe' };
  const r = await runClaude(exe, claudeSetupArgs(KEY), { exec, env: { PATH: 'x', ELECTRON_RUN_AS_NODE: '1' } });
  assert.equal(r.ok, true);
  assert.equal(calls[0].file, 'C:\\claude.exe');
  assert.deepEqual(calls[0].args, claudeSetupArgs(KEY));
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].opts.timeout, CLAUDE_TIMEOUT_MS);
  assert.equal(CLAUDE_TIMEOUT_MS, 15_000);
  assert.equal((calls[0].opts.env as NodeJS.ProcessEnv).ELECTRON_RUN_AS_NODE, undefined);
  const npm: ClaudeLaunch = { file: 'Updraft.exe', prefix: ['C:\\npm\\cli.js'], env: { ELECTRON_RUN_AS_NODE: '1' }, how: 'npm-electron' };
  await runClaude(npm, claudeRemoveArgs(), { exec });
  assert.deepEqual(calls[1].args, ['C:\\npm\\cli.js', ...claudeRemoveArgs()]);
  assert.equal((calls[1].opts.env as NodeJS.ProcessEnv).ELECTRON_RUN_AS_NODE, '1');
  assert.equal(runOptions(exe, {}, 1000).shell, false);
});

/** A stand-in `claude` (a Node script) that records its arguments and behaves as told. */
function fakeClaude(dir: string, behaviour: 'ok' | 'fail' | 'hang' | 'echo'): ClaudeLaunch {
  const script = path.join(dir, `fake-claude-${behaviour}.js`);
  writeFileSync(
    script,
    `require('fs').appendFileSync(${JSON.stringify(path.join(dir, 'calls.jsonl'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
const b = ${JSON.stringify(behaviour)};
if (b === 'hang') setTimeout(() => {}, 60000);
else if (b === 'fail') { process.stderr.write('Error: something broke'); process.exit(3); }
else if (b === 'echo') { process.stderr.write('Bad header: ' + process.argv.slice(2).join(' ')); process.exit(1); }`,
  );
  return { file: process.execPath, prefix: [script], env: {}, how: 'npm-node' };
}

test('claude runner: a real child process; a hang is stopped at the time limit; failures carry no key', async (t) => {
  const dir = tempDir(t);
  const ok = await runClaude(fakeClaude(dir, 'ok'), claudeSetupArgs(KEY));
  assert.equal(ok.ok, true);
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').trim()), claudeSetupArgs(KEY));
  const started = Date.now();
  const hang = await runClaude(fakeClaude(dir, 'hang'), claudeSetupArgs(KEY), { timeoutMs: 400 });
  assert.equal(hang.timedOut, true);
  assert.ok(Date.now() - started < 5000);
  const fail = await runClaude(fakeClaude(dir, 'fail'), claudeSetupArgs(KEY));
  assert.equal(fail.code, 3);
  const missing = await runClaude({ file: path.join(dir, 'no-such-claude.exe'), prefix: [], env: {}, how: 'exe' }, claudeSetupArgs(KEY));
  assert.equal(missing.missing, true);
  for (const r of [hang, fail, missing]) for (const step of ['add', 'remove'] as const) assert.ok(!failureMessage(step, r).includes(KEY));
  assert.match(failureMessage('add', hang), /15 seconds/);
});

// ---- The key never shows ----

test('connect: the key is in no message and no log line, whatever goes wrong', async (t) => {
  const dir = tempDir(t);
  const cases: { name: string; find: () => Promise<ClaudeLaunch | null>; run?: (l: ClaudeLaunch, a: string[]) => Promise<RunResult> }[] = [
    { name: 'not found', find: async () => null },
    { name: 'timeout', find: async () => fakeClaude(dir, 'hang'), run: (l, a) => runClaude(l, a, { timeoutMs: 300 }) },
    { name: 'exit code', find: async () => fakeClaude(dir, 'fail') },
    { name: 'echoes its arguments', find: async () => fakeClaude(dir, 'echo') },
    { name: 'cannot start', find: async () => ({ file: path.join(dir, 'missing.exe'), prefix: [], env: {}, how: 'exe' }) },
    { name: 'throws with the key', find: async () => fakeClaude(dir, 'ok'), run: async (_l, a) => { throw new Error(`boom ${a.join(' ')}`); } },
  ];
  for (const c of cases) {
    const notes: string[] = [];
    const rig = serviceRig(t, { find: c.find, run: c.run ?? ((l, a) => runClaude(l, a)) }, notes);
    const r = await rig.service.connect('claude-code');
    assert.equal(r.ok, false, c.name);
    assert.ok(!r.message.includes(KEY), `${c.name}: ${r.message}`);
    for (const n of notes) assert.ok(!n.includes(KEY), `${c.name} logged: ${n}`);
    const d = await rig.service.disconnect('claude-code');
    assert.ok(!d.message.includes(KEY), c.name);
    assert.ok(!JSON.stringify(await rig.service.disconnectAll()).includes(KEY), c.name);
    assert.ok(!existsSync(path.join(rig.dir, CLIENTS_FILE)) || !readFileSync(path.join(rig.dir, CLIENTS_FILE), 'utf8').includes(KEY));
  }
});

// ---- Dictation Guard: Connectors must never make the Meetings page reload (that's a sync re-read on main) ----

test("connectors reads never fire the Meetings page's folder watch (the first-use stall on main)", async (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'Meetings');
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) {
    const id = `2026-11-01 10-${String(i).padStart(2, '0')} Meeting ${i}`;
    ids.push(id);
    mkdirSync(path.join(root, id), { recursive: true });
    writeFileSync(path.join(root, id, 'meeting.json'), JSON.stringify({ version: 1, title: `Meeting ${i}`, startedAt: `2026-11-01T10:${String(i).padStart(2, '0')}:00Z`, durationMs: 60000, status: 'done' }));
    writeFileSync(path.join(root, id, 'transcript.md'), 'We went over the plan. '.repeat(120));
    writeFileSync(path.join(root, id, 'notes.md'), 'Action items. '.repeat(20));
  }
  const index = new MeetingIndex({ root });
  await index.refresh(true);
  await sleep(600);
  let changes = 0;
  const watch = new MeetingsFolderWatch(() => root, () => changes++, { debounceMs: 20, retryMs: 60_000 });
  watch.start();
  t.after(() => watch.stop());
  await sleep(300);
  changes = 0;
  // Everything an AI app can do, on every meeting, plus the page's log view.
  await callTool(index, 'list_recent_meetings', {});
  await callTool(index, 'search_meetings', { query: 'plan' });
  for (const id of ids.slice(0, 10)) {
    await callTool(index, 'get_transcript', { id });
    await callTool(index, 'get_meeting_notes', { id });
  }
  await runLogViewWorker({ logFile: path.join(dir, 'none.jsonl'), root, salt: SALT, now: Date.now() });
  await sleep(400);
  assert.equal(changes, 0, 'a Connectors read made the Meetings page reload every meeting on main');
  // Control: on Windows, opening a meeting folder itself (what realpath/lstat of the folder did) does fire it.
  if (process.platform === 'win32') {
    await lstat(path.join(root, ids[11]));
    await sleep(400);
    t.diagnostic(`control (lstat of a meeting folder) fired the watch ${changes} time(s)`);
  }
});

// ---- Disconnect: only Claude Code's own "not in the list" counts as done ----

test('disconnect: only "No MCP server named ..." counts as already removed; any other "not found" keeps the record', async (t) => {
  // Claude Code 2.1.319's real text for removing an entry that isn't there.
  assert.ok(NOT_IN_LIST.test('No MCP server named "updraft" in user scope'));
  for (const other of ['Error: config file not found', 'node: cli.js not found', 'Module not found', 'The system cannot find the path specified. File does not exist']) assert.ok(!NOT_IN_LIST.test(other), other);
  const exe = async (): Promise<ClaudeLaunch> => ({ file: 'claude.exe', prefix: [], env: {}, how: 'exe' });
  // A different "not found": a failure, and the app stays Connected (its entry and key are still in Claude Code).
  let output = 'Error: config file not found';
  const rig = serviceRig(t, { find: exe, run: async (_l, a) => (a[1] === 'add' ? ok() : fail(output)) });
  await rig.service.connect('claude-code');
  const r = await rig.service.disconnect('claude-code');
  assert.equal(r.ok, false);
  assert.equal(reasonOf(r), 'failed');
  assert.equal((await rig.service.view()).clients['claude-code']?.kind, 'connected');
  // Claude Code says it isn't in its list: done, and the record goes.
  output = 'No MCP server named "updraft" in user scope\n';
  assert.equal((await rig.service.disconnect('claude-code')).ok, true);
  assert.equal((await rig.service.view()).clients['claude-code']?.kind, 'not-connected');
});

test('secrets: the key file is decrypted once per change, not on every page refresh', () => {
  let key = 'k1';
  let loads = 0;
  const cache = new SecretCache({ load: () => (loads++, key), salt: () => 'salt' });
  for (let i = 0; i < 5; i++) {
    assert.equal(cache.key(), 'k1');
    assert.equal(cache.salt(), 'salt');
  }
  assert.equal(loads, 1);
  assert.equal(cache.loads, 1);
  key = 'k2';
  cache.forget(); // a new key (setup.ts forgets on newKey and on every Connectors change)
  assert.equal(cache.key(), 'k2');
  assert.equal(loads, 2);
});

test('Windows build: the package script refuses an Updraft.exe with RunAsNode off, and never flips fuses', () => {
  const script = readFileSync(path.join(repo, 'scripts', 'package.mjs'), 'utf8');
  assert.match(script, /getCurrentFuseWire\(path\.join\(repo, 'release', 'win-unpacked', 'Updraft\.exe'\)\)\)\[FuseV1Options\.RunAsNode\] !== 49\) throw/);
  assert.ok(!/flipFuses|electronFuses/.test(script));
});

// ---- Connected / Key changed ----

test('clients file: a fingerprint, never the key; connected until the key changes', async (t) => {
  const dir = tempDir(t);
  const store = new ClientStore(dir);
  assert.deepEqual(await store.read(), {});
  assert.equal(existsSync(store.file), false);
  await store.record('claude-code', KEY, SALT, new Date('2026-11-07T10:00:00Z'));
  const text = readFileSync(store.file, 'utf8');
  assert.ok(!text.includes(KEY));
  const records = await store.read();
  assert.equal(records['claude-code'].fingerprint, keyFingerprint(KEY, SALT));
  assert.notEqual(keyFingerprint(KEY, SALT), keyFingerprint(KEY2, SALT));
  assert.deepEqual(clientStatus(records['claude-code'], KEY, SALT, '2026-11-07T10:05:00Z'), { kind: 'connected', lastRead: '2026-11-07T10:05:00Z' });
  assert.deepEqual(clientStatus(records['claude-code'], KEY2, SALT, null), { kind: 'key-changed' });
  assert.deepEqual(clientStatus(records['claude-code'], null, SALT, null), { kind: 'key-changed' });
  assert.deepEqual(clientStatus(undefined, KEY, SALT, null), { kind: 'not-connected' });
  await store.remove('claude-code');
  assert.equal(existsSync(store.file), false);
  // Status lines.
  const now = Date.parse('2026-11-07T10:10:00Z');
  assert.equal(statusLine({ kind: 'connected', lastRead: '2026-11-07T10:05:00Z' }, now), 'Connected. Last read 5 minutes ago.');
  assert.equal(statusLine({ kind: 'connected', lastRead: null }, now), 'Connected.');
  assert.equal(statusLine({ kind: 'not-connected' }, now), 'Not connected.');
  assert.equal(statusLine({ kind: 'key-changed' }, now), 'Key changed: Connect again');
});

test('connect: runs claude mcp add once with the key, records the app, shows Connected; a new key shows Key changed', async (t) => {
  const calls: string[][] = [];
  const rig = serviceRig(t, {
    find: async () => ({ file: 'claude.exe', prefix: [], env: {}, how: 'exe' }),
    run: async (_l, a) => {
      calls.push(a);
      return ok();
    },
  });
  const r = await rig.service.connect('claude-code');
  assert.deepEqual(r, { ok: true, message: MESSAGES.connected });
  assert.deepEqual(calls, [claudeSetupArgs(KEY, rig.host.port)]);
  let v = await rig.service.view();
  assert.equal(v.clients['claude-code']?.kind, 'connected');
  rig.host.newKey();
  v = await rig.service.view();
  assert.deepEqual(v.clients['claude-code'], { kind: 'key-changed' });
  // Connect again: Claude Code says the old entry exists, so only Updraft's entry is replaced.
  calls.length = 0;
  const rig2 = serviceRig(t, {
    find: async () => ({ file: 'claude.exe', prefix: [], env: {}, how: 'exe' }),
    run: async (_l, a) => {
      calls.push(a);
      return calls.length === 1 ? fail('MCP server updraft already exists in user config') : ok();
    },
  });
  assert.equal((await rig2.service.connect('claude-code')).ok, true);
  assert.deepEqual(calls, [claudeSetupArgs(KEY, rig2.host.port), claudeRemoveArgs(), claudeSetupArgs(KEY, rig2.host.port)]);
});

test('connect: refused while the switch is off, and for apps that are not ready', async (t) => {
  let found = 0;
  const rig = serviceRig(t, { find: async () => (found++, null) });
  rig.host.on = false;
  assert.equal(reasonOf(await rig.service.connect('claude-code')), 'off');
  assert.equal((await rig.service.connect('gemini-cli')).ok, false);
  assert.equal(found, 0);
});

// ---- One step at a time ----

test('busy: one Connect, Disconnect or Disconnect all at a time; buttons are disabled while one runs', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const rig = serviceRig(t, {
    find: async () => ({ file: 'claude.exe', prefix: [], env: {}, how: 'exe' }),
    run: async () => {
      await gate;
      return ok();
    },
  });
  let events = 0;
  rig.service.onChanged(() => events++);
  const first = rig.service.connect('claude-code');
  await sleep(10);
  const v = await rig.service.view();
  assert.equal(v.busy, 'connect');
  assert.equal(reasonOf(await rig.service.connect('claude-code')), 'busy');
  assert.equal(reasonOf(await rig.service.disconnect('claude-code')), 'busy');
  assert.equal((await rig.service.disconnectAll()).message, MESSAGES.busy);
  const row = appRow(AI_APPS[0], v.clients['claude-code'], { enabled: true, busy: v.busy !== null, now: Date.now() });
  assert.equal(row.button?.disabled, true);
  release();
  assert.equal((await first).ok, true);
  assert.equal((await rig.service.view()).busy, null);
  assert.ok(events >= 2, 'the page is told when a step starts and ends');
});

// ---- The read log view ----

function entry(t: string, client: string, tool: string, ids: string[]): ReadEntry {
  return { t, client, tool, ids: ids.map((id) => shortHash(id, SALT)) };
}

test('log view: last 30 days, newest first, titles from hashes, deleted meetings, friendly names and the filter', () => {
  const now = Date.parse('2026-11-07T12:00:00Z');
  const ids = ['2026-11-01 10-00 Budget review', '2026-11-02 09-00 Standup (2)'];
  const entries = [
    entry('2026-09-01T10:00:00Z', 'claude-code/2.1.319', 'get_transcript', [ids[0]]), // over 30 days
    entry('2026-11-06T10:00:00Z', 'claude-code/2.1.319', 'get_transcript', [ids[0]]),
    entry('2026-11-07T09:00:00Z', 'claude-code/2.1.319', 'search_meetings', [ids[0], ids[1], '2026-10-01 08-00 Gone']),
    entry('2026-11-07T11:00:00Z', 'cursor/1.0', 'get_meeting_notes', ['2026-10-01 08-00 Gone']),
    entry('2026-11-07T11:30:00Z', 'claude-code/2.1.319', 'list_recent_meetings', []),
  ];
  const log = buildRows(entries, ids, SALT, now);
  assert.equal(log.total, 4);
  assert.deepEqual(log.rows.map((r) => [r.app, r.did, r.meeting]), [
    ['Claude Code', 'Listed meetings', ''],
    ['Other (cursor/1.0)', 'Read AI notes', DELETED_MEETING],
    ['Claude Code', 'Searched meetings', 'Budget review and 2 more'],
    ['Claude Code', 'Read a transcript', 'Budget review'],
  ]);
  assert.deepEqual(log.apps, ['Claude Code', 'Other (cursor/1.0)']);
  assert.equal(log.lastRead['claude-code'], '2026-11-07T11:30:00Z');
  assert.deepEqual(logFilters(log), [ALL_APPS, 'Claude Code', 'Other (cursor/1.0)']);
  assert.equal(filterRows(log.rows, 'Other (cursor/1.0)').length, 1);
  assert.equal(filterRows(log.rows, ALL_APPS).length, 4);
  assert.equal(titleFromFolder('2026-11-02 09-00 Standup (2)'), 'Standup');
  assert.equal(friendlyClient('claude-code/2.1.319').name, 'Claude Code');
  assert.equal(friendlyClient('claude-code').app, 'claude-code');
  assert.equal(friendlyClient('claude-codex/1').name, 'Other (claude-codex/1)');
  assert.equal(friendlyClient('').name, 'Other (unknown)');
  // A wrong salt matches nothing.
  assert.equal(buildRows(entries, ids, 'other-salt', now).rows[3].meeting, DELETED_MEETING);
});

test('log view: reads at most the last 1 MB of a file and skips broken lines', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'log.jsonl');
  const line = `${JSON.stringify(entry('2026-11-07T10:00:00Z', 'claude-code/2', 'get_transcript', ['x']))}\n`;
  writeFileSync(file, `not json\n${line.repeat(Math.ceil((1.5 * 1024 * 1024) / line.length))}`);
  const text = await readTail(file);
  assert.ok(text.length <= 1024 * 1024);
  const parsed = parseEntries(text);
  assert.ok(parsed.length > 1000);
  assert.ok(parsed.every((e) => e.client === 'claude-code/2'));
  assert.equal(await readTail(path.join(dir, 'missing')), '');
});

test('log view: the read log never gets titles; viewing it writes nothing; Clear log deletes both files', async (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'Meetings');
  const id = '2026-11-01 10-00 Secret pineapple merger';
  mkdirSync(path.join(root, id), { recursive: true });
  const logFile = path.join(dir, READ_LOG_FILE);
  await new ReadLog(logFile, SALT).record('claude-code/2.1.319 (sdk-cli)', 'get_transcript', [id]);
  writeFileSync(`${logFile}.old`, `${JSON.stringify(entry(new Date().toISOString(), 'claude-code/2', 'get_meeting_notes', [id]))}\n`);
  const before = readFileSync(logFile, 'utf8');
  assert.ok(!/pineapple|Secret/.test(before));
  const view = new LogView({ logFile, meetingsFolder: () => root, salt: () => SALT });
  const data = await view.read();
  assert.deepEqual(data.rows.map((r) => r.meeting), ['Secret pineapple merger', 'Secret pineapple merger']);
  assert.equal(readFileSync(logFile, 'utf8'), before);
  assert.deepEqual(readdirSync(dir).sort(), ['Meetings', READ_LOG_FILE, `${READ_LOG_FILE}.old`].sort());
  // Cached until a file changes.
  await view.read();
  assert.equal(view.runs, 1);
  await new ReadLog(logFile, SALT).record('claude-code/2', 'search_meetings', []);
  await view.read();
  assert.equal(view.runs, 2);
  await view.clear();
  assert.equal(existsSync(logFile), false);
  assert.equal(existsSync(`${logFile}.old`), false);
  assert.deepEqual(await view.read(), EMPTY_LOG);
});

test('log view: the worker thread parses a 2 MB log and 500 meetings while main stays responsive', async (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'Meetings');
  const ids: string[] = [];
  for (let i = 0; i < 500; i++) {
    const id = `2026-10-${String((i % 28) + 1).padStart(2, '0')} ${String(i % 24).padStart(2, '0')}-00 Meeting number ${i}`;
    ids.push(id);
    mkdirSync(path.join(root, id), { recursive: true });
  }
  const logFile = path.join(dir, READ_LOG_FILE);
  const now = Date.now();
  const lines = (n: number, offset: number) => {
    const out: string[] = [];
    let size = 0;
    for (let i = 0; size < n; i++) {
      const l = JSON.stringify(entry(new Date(now - (i + offset) * 60_000).toISOString(), 'claude-code/2.1.319', 'search_meetings', [ids[i % 500], ids[(i * 7) % 500], ids[(i * 13) % 500]]));
      out.push(l);
      size += l.length + 1;
    }
    return `${out.join('\n')}\n`;
  };
  writeFileSync(logFile, lines(1000 * 1024, 0));
  writeFileSync(`${logFile}.old`, lines(1000 * 1024, 20_000));
  // Main's event loop: the longest gap between 5 ms ticks while the worker runs.
  let last = performance.now();
  let worst = 0;
  const tick = setInterval(() => {
    const n = performance.now();
    worst = Math.max(worst, n - last);
    last = n;
  }, 5);
  const data = await runLogViewWorker({ logFile, root, salt: SALT, now });
  clearInterval(tick);
  assert.equal(data.rows.length, 500);
  assert.ok(data.total > 10_000);
  assert.match(data.rows[0].meeting, /^Meeting number \d+ and 2 more$/);
  assert.ok(worst < 150, `main's event loop stalled for ${worst.toFixed(0)} ms`);
});

// ---- Disconnect all ----

test('disconnect all: a new key (the old one is refused by the server at once), removes only Updraft\'s entry, reports failures', async (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'Meetings');
  mkdirSync(root);
  const server = new ConnectorServer({ port: 0, key: KEY, index: new MeetingIndex({ root }), log: new ReadLog(null), version: 'test' });
  const port = await server.start();
  t.after(() => server.stop());
  const calls: string[][] = [];
  const rig = serviceRig(t, {
    find: async () => ({ file: 'claude.exe', prefix: [], env: {}, how: 'exe' }),
    run: async (_l, a) => {
      calls.push(a);
      return ok();
    },
  });
  rig.host.onNewKey = (k) => server.setKey(k);
  await rig.service.connect('claude-code');
  assert.equal(await ping(port, KEY), 200);
  calls.length = 0;
  const r = await rig.service.disconnectAll();
  assert.deepEqual(r, { ok: true, newKey: true, failures: [], message: MESSAGES.allDone });
  assert.equal(await ping(port, KEY), 401);
  assert.equal(await ping(port, rig.host.currentKey!), 200);
  assert.deepEqual(calls, [claudeRemoveArgs()]);
  assert.equal((await rig.service.view()).clients['claude-code']?.kind, 'not-connected');

  // Claude Code fails to remove the entry: the key still changed, and the page says what didn't work.
  const rig2 = serviceRig(t, { find: async () => ({ file: 'claude.exe', prefix: [], env: {}, how: 'exe' }), run: async (_l, a) => (a[1] === 'add' ? ok() : fail('boom')) });
  await rig2.service.connect('claude-code');
  const before = rig2.host.currentKey;
  const r2 = await rig2.service.disconnectAll();
  assert.equal(r2.ok, false);
  assert.equal(r2.newKey, true);
  assert.notEqual(rig2.host.currentKey, before);
  assert.equal(r2.failures.length, 1);
  assert.match(r2.failures[0], /^Claude Code: .*Its key no longer works\./);
  // Claude Code not found: also reported.
  const rig3 = serviceRig(t, { find: async () => ({ file: 'claude.exe', prefix: [], env: {}, how: 'exe' }), run: async () => ok() });
  await rig3.service.connect('claude-code');
  rig3.claude.find = async () => null;
  const r3 = await rig3.service.disconnectAll();
  assert.equal(r3.newKey, true);
  assert.match(r3.failures[0], /not found/);
  // No key at all: nothing to make, nothing to remove.
  const rig4 = serviceRig(t, {});
  rig4.host.currentKey = null;
  assert.deepEqual(await rig4.service.disconnectAll(), { ok: true, newKey: true, failures: [], message: MESSAGES.allDone });
  assert.equal(rig4.host.keysMade, 0);
});

// ---- The page ----

test('page: Connectors sits just above About & updates with a New pill; the off note and approval texts are there', () => {
  const html = readFileSync(path.join(repo, 'static', 'app.html'), 'utf8');
  const nav = [...html.matchAll(/<button class="nav navbtn" data-section="([a-z]+)"[^>]*>/g)].map((m) => m[1]);
  assert.deepEqual(nav, [...SETTINGS_SECTIONS]);
  const i = SETTINGS_SECTIONS.indexOf('connectors');
  assert.deepEqual(SETTINGS_SECTIONS.slice(i - 1, i + 2), ['privacy', 'connectors', 'about']);
  assert.match(html, /data-section="connectors"><svg class="icon"[^]*?<\/svg><span>Connectors<\/span> <span class="pill accent newtag">New<\/span>/);
  const groups = [...html.matchAll(/<section class="setgroup cx" data-section="connectors" aria-label="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(groups, ['Connectors', 'AI apps', 'Your accounts', 'What AI apps read', 'Safety']);
  for (const text of [
    'Let AI apps search my meetings',
    'Read-only. AI apps can search your meeting transcripts and AI notes, never change or delete them. Each app asks for your OK first.',
    'Off. Nothing is running and no AI app can connect.',
    'Click Connect. You approve what each app can read.',
    'Last 30 days. Search words are never kept.',
    'Nothing read yet.',
    'If something looks wrong. Every AI app loses access until you click Connect again.',
    'Connect Claude Code',
    'Claude Code on this computer will be able to:',
    'Search your meeting titles and dates',
    'Read meeting transcripts',
    'Read AI meeting notes',
    'Your dictation history, your own My notes, audio or Claude key',
    'Change or delete anything',
    MESSAGES.setUpWorking,
  ]) assert.ok(html.includes(text), text);
  // The off note doesn't promise accounts that don't exist yet.
  assert.ok(!/Your accounts below stay signed in/.test(html));
});

test('page rows: only ready apps have a button; Connect is off while the switch is off; badges and notes', () => {
  const now = Date.now();
  const rows = AI_APPS.map((a: AiApp) => appRow(a, undefined, { enabled: true, busy: false, now }));
  assert.deepEqual(rows.filter((r) => r.button).map((r) => r.id), AI_APPS.filter((a) => a.availability === 'ready').map((a) => a.id));
  assert.deepEqual(rows.filter((r) => r.button).map((r) => r.id), ['claude-code', 'gemini-cli', 'claude-desktop']);
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(byId['gemini-cli'].badge, null);
  assert.equal(byId['claude-desktop'].badge, null);
  // Step 6: claude.ai and the phone app are one row (the phone uses claude.ai's connectors); both web rows have no
  // button or badge, their controls are in the web-access box.
  assert.equal(byId['claude-ai'].name, 'claude.ai and Claude phone app');
  assert.equal(byId['claude-ai'].badge, null);
  assert.equal(byId['claude-ai'].status, 'Not connected.');
  assert.equal('claude-phone' in byId, false);
  assert.equal(byId.chatgpt.badge, null);
  // Step 6c: ChatGPT is live under the same web-access box.
  assert.equal(byId.chatgpt.status, 'Not connected. Read-only search on Pro.');
  assert.equal(byId.chatgpt.button, null);
  const chatgptOn = appRow(AI_APPS.find((a) => a.id === 'chatgpt')!, { kind: 'connected', lastRead: null }, { enabled: true, busy: false, now });
  assert.equal(chatgptOn.dot, 'on');
  assert.match(chatgptOn.status, /Through web access\. Read-only search on Pro\.$/);
  assert.equal(byId['gemini-app'].badge, 'Not yet');
  assert.equal(byId.grok.status, "They don't support custom connectors yet.");
  assert.deepEqual(byId['claude-code'].button, { label: 'Connect', action: 'connect', disabled: false });
  assert.equal(appRow(AI_APPS[0], undefined, { enabled: false, busy: false, now }).button?.disabled, true);
  const connected = appRow(AI_APPS[0], { kind: 'connected', lastRead: null }, { enabled: true, busy: false, now });
  assert.deepEqual([connected.dot, connected.button?.label], ['on', 'Disconnect']);
  assert.equal(appRow(AI_APPS[0], { kind: 'connected', lastRead: null }, { enabled: false, busy: false, now }).dot, 'off');
});

test('tray and page share one switch: either one saves it, and both are told', () => {
  const store = new (class extends EventEmitter {
    s = { connectorsEnabled: false };
    get() {
      return this.s;
    }
    update(patch: { connectorsEnabled: boolean }) {
      const prev = this.s;
      this.s = { ...prev, ...patch };
      this.emit('change', this.s, prev);
    }
  })();
  let applied = 0;
  let changed = 0;
  const power = bindSwitch(store, { apply: () => applied++, changed: () => changed++ });
  power.toggle(); // the tray's check mark
  assert.equal(store.get().connectorsEnabled, true);
  assert.deepEqual([applied, changed], [1, 1]);
  power.setEnabled(false); // the page's switch
  assert.equal(store.get().connectorsEnabled, false);
  assert.deepEqual([applied, changed], [2, 2]);
  power.setEnabled(false); // no change, nothing happens
  assert.deepEqual([applied, changed], [2, 2]);
  // Changed elsewhere (Settings file, another window) before startup: both are told, the worker waits for startup.
  const store2 = new (class extends EventEmitter {
    s = { connectorsEnabled: false };
    get() {
      return this.s;
    }
    update(patch: { connectorsEnabled: boolean }) {
      const prev = this.s;
      this.s = { ...prev, ...patch };
      this.emit('change', this.s, prev);
    }
  })();
  let a2 = 0;
  let c2 = 0;
  bindSwitch(store2, { apply: () => a2++, changed: () => c2++ });
  store2.update({ connectorsEnabled: true });
  assert.deepEqual([a2, c2], [0, 1]);
});

test('fresh install: opening the page writes no files, starts no worker, reads no key; everything is off and Not connected', async (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'Meetings');
  let keyReads = 0;
  const host = new FakeHost();
  host.on = false;
  host.currentKey = null;
  const realKey = host.key.bind(host);
  host.key = () => (keyReads++, realKey());
  let runs = 0;
  const service = new ConnectorsService({
    host,
    clients: new ClientStore(dir),
    log: new LogView({ logFile: path.join(dir, READ_LOG_FILE), meetingsFolder: () => root, salt: () => null, run: async () => (runs++, EMPTY_LOG) }),
    claude: { find: async () => null, run: async () => ok() },
    note: () => {},
  });
  const v = await service.view();
  assert.equal(v.enabled, false);
  assert.equal(v.state, 'off');
  assert.deepEqual(v.clients, { 'claude-code': { kind: 'not-connected' }, 'gemini-cli': { kind: 'not-connected' }, 'claude-desktop': { kind: 'not-connected' }, 'claude-ai': { kind: 'not-connected' }, chatgpt: { kind: 'not-connected' } });
  // Web access (step 6) is off too.
  assert.equal(v.remote.state, 'off');
  assert.deepEqual(v.remote.apps, []);
  assert.deepEqual(v.log, EMPTY_LOG);
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(runs, 0);
  assert.equal(keyReads, 0);
});

// ---- Rig ----

function reasonOf(r: { ok: boolean; reason?: string }): string | undefined {
  return r.reason;
}

function ok(): RunResult {
  return { ok: true, code: 0, timedOut: false, missing: false, output: '' };
}
function fail(output: string): RunResult {
  return { ok: false, code: 1, timedOut: false, missing: false, output };
}

class FakeHost implements ConnectorsHost {
  readonly port = 47999;
  on = true;
  currentKey: string | null = KEY;
  keysMade = 0;
  copies = 0;
  onNewKey: (key: string) => void = () => {};
  shared = false;
  home = true;
  historySets: boolean[] = [];
  enabled() {
    return this.on;
  }
  setEnabled(on: boolean) {
    this.on = on;
  }
  historyShared() {
    return this.shared;
  }
  setHistoryShared(on: boolean) {
    this.historySets.push(on);
    this.shared = on;
  }
  homeHistory() {
    return this.home;
  }
  state(): ConnectorState {
    return this.on ? { status: 'on', port: this.port } : { status: 'off' };
  }
  key() {
    return this.currentKey;
  }
  salt() {
    return SALT;
  }
  newKey() {
    this.keysMade++;
    this.currentKey = `${KEY2}${this.keysMade}`;
    this.onNewKey(this.currentKey);
    return true;
  }
  async copySetup() {
    this.copies++;
    return this.currentKey ? ('copied' as const) : ('no-key' as const);
  }
  onChanged() {}
}

function serviceRig(t: { after(fn: () => void): void }, claude: { find?: () => Promise<ClaudeLaunch | null>; run?: (l: ClaudeLaunch, a: string[]) => Promise<RunResult> }, notes: string[] = []) {
  const dir = tempDir(t);
  const host = new FakeHost();
  const runner = { find: claude.find ?? (async () => null), run: claude.run ?? (async () => ok()) };
  const service = new ConnectorsService({
    host,
    clients: new ClientStore(dir),
    log: new LogView({ logFile: path.join(dir, READ_LOG_FILE), meetingsFolder: () => path.join(dir, 'Meetings'), salt: () => SALT }),
    claude: { find: () => runner.find(), run: (l, a) => runner.run(l, a) },
    note: (line) => notes.push(line),
  });
  return { dir, host, service, claude: runner };
}

function ping(port: number, key: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
  });
}
