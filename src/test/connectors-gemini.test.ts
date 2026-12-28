// Settings › Connectors: Gemini CLI's Connect and Disconnect. Finding `gemini` (Windows and Mac, with fakes), the
// exact arguments, the runner (no shell, hidden, 15 s, home folder, below-normal priority), "removed" only on exit 0
// plus Gemini CLI's exact words, the key in no message, Disconnect all covering both apps, the read log's name for
// Gemini CLI, and the server accepting what Gemini CLI 0.67.0 really sends.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AI_APPS, DESKTOP_MESSAGES, MESSAGES, appMessages, appRow, friendlyClient } from '../shared/connectors';
import { ClientStore } from '../main/connectors/clients';
import { CLAUDE_TIMEOUT_MS, NODE_VERSION_BUDGET_MS, budgetedNodeVersion, findClaude, nodeAtLeast, runClaude, type ClaudeLaunch, type ExecFileLike, type FindDeps, type RunResult } from '../main/connectors/claude-cli';
import { ConnectorsService, type ConnectorsHost } from '../main/connectors/connectors-ipc';
import { GEMINI_NOT_IN_LIST, GEMINI_REMOVED, findGemini, geminiRemoveArgs, geminiRemoved, geminiSetupArgs, geminiSetupCommand } from '../main/connectors/gemini-cli';
import { MeetingIndex } from '../main/connectors/index-cache';
import { LogView } from '../main/connectors/log-view';
import { buildRows } from '../main/connectors/log-view-worker';
import type { ConnectorState } from '../main/connectors/manager';
import { CLIENTS_FILE, READ_LOG_FILE, claudeRemoveArgs } from '../main/connectors/protocol';
import { ReadLog, shortHash } from '../main/connectors/read-log';
import { ConnectorServer } from '../main/connectors/server';
import { sleep, tempDir } from './helpers';

const KEY = 'gemini-test-key-0123456789abcdefghijklmnopqrstuvwxyz';
const KEY2 = 'gemini-test-key-NEW-0123456789abcdefghijklmnopqrstu';
const SALT = 'salt-0123456789abcdefghijklmnopqrstuvwxyz';
const repo = path.join(__dirname, '..', '..');

// ---- Finding Gemini CLI ----

/** Files (path -> contents; "->x" is a link to x) and each node's `--version`. */
function fakeFs(platform: NodeJS.Platform, files: Record<string, string>, extra: Partial<FindDeps> = {}, nodeVersions: Record<string, string> = {}): FindDeps & { versionAsks: string[] } {
  const norm = (p: string) => (platform === 'win32' ? p.toLowerCase() : p);
  const map = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]));
  const versions = new Map(Object.entries(nodeVersions).map(([k, v]) => [norm(k), v]));
  const versionAsks: string[] = [];
  return {
    platform,
    env: {},
    home: platform === 'win32' ? 'C:\\Users\\jamie' : '/Users/jamie',
    execPath: platform === 'win32' ? 'C:\\Program Files\\Updraft\\Updraft.exe' : '/Applications/Updraft.app/Contents/MacOS/Updraft',
    electron: true,
    ownNodeVersion: '24.22.1',
    isFile: async (p) => map.has(norm(p)),
    realpath: async (p) => (map.get(norm(p))?.startsWith('->') ? map.get(norm(p))!.slice(2) : p),
    head: async (p, n) => map.get(norm(p))?.slice(0, n) ?? null,
    nodeVersion: async (p) => (versionAsks.push(p), versions.get(norm(p)) ?? null),
    versionAsks,
    ...extra,
  };
}

const NPM = 'C:\\Users\\jamie\\AppData\\Roaming\\npm';
const PKG = `${NPM}\\node_modules\\@google\\gemini-cli`;
const ENTRY = `${PKG}\\bundle\\gemini.js`;
const NODE = 'C:\\Program Files\\nodejs\\node.exe';
/** What `npm install -g @google/gemini-cli` 0.67.0 really puts on disk (checked in a throwaway prefix). */
const NPM_FILES = {
  [`${NPM}\\gemini.cmd`]: '@ECHO off ... "%dp0%\\..\\@google\\gemini-cli\\bundle\\gemini.js" %*',
  [`${PKG}\\package.json`]: JSON.stringify({ name: '@google/gemini-cli', version: '0.67.0', type: 'module', bin: { gemini: 'bundle/gemini.js' }, engines: { node: '>=20' } }),
  [ENTRY]: '#!/usr/bin/env node\nconst require = ...',
};

test('gemini finder (Windows): an npm install runs bundle\\gemini.js with a found node.exe (20+), never gemini.cmd and never Updraft as Node', async () => {
  const env = { APPDATA: 'C:\\Users\\jamie\\AppData\\Roaming', PATH: `${NPM};C:\\Program Files\\nodejs` };
  const deps = fakeFs('win32', { ...NPM_FILES, [NODE]: 'MZ' }, { env }, { [NODE]: 'v22.11.0' });
  const launch = await findGemini(deps);
  assert.deepEqual(launch, { file: NODE, prefix: [ENTRY], env: {}, how: 'npm-node' });
  assert.ok(!launch!.file.endsWith('.cmd'));
  assert.equal(launch!.env.ELECTRON_RUN_AS_NODE, undefined);
  // Inside Updraft (Electron) with no node.exe anywhere: not found, so the page offers Copy setup.
  assert.equal(await findGemini(fakeFs('win32', NPM_FILES, { env })), null);
  // Outside Electron: the same.
  assert.deepEqual(await findGemini(fakeFs('win32', { ...NPM_FILES, [NODE]: 'MZ' }, { env, electron: false }, { [NODE]: 'v20.0.0' })), launch);
});

test('gemini finder (Windows): a node older than 20 is passed over; a newer one later on PATH is used; none means null', async () => {
  const old = 'C:\\old\\node.exe';
  const env = { APPDATA: 'C:\\Users\\jamie\\AppData\\Roaming', PATH: `${NPM};C:\\old;C:\\Program Files\\nodejs` };
  const deps = fakeFs('win32', { ...NPM_FILES, [old]: 'MZ', [NODE]: 'MZ' }, { env }, { [old]: 'v18.19.0', [NODE]: 'v22.1.0' });
  assert.equal((await findGemini(deps))?.file, NODE);
  assert.equal(await findGemini(fakeFs('win32', { ...NPM_FILES, [old]: 'MZ' }, { env }, { [old]: 'v18.19.0' })), null);
  // A node that won't say its version: not used.
  assert.equal(await findGemini(fakeFs('win32', { ...NPM_FILES, [NODE]: 'MZ' }, { env })), null);
  assert.ok(nodeAtLeast('v20.0.0', 20) && nodeAtLeast('24.22.1', 20));
  assert.ok(!nodeAtLeast('v19.9.0', 20) && !nodeAtLeast('', 20) && !nodeAtLeast(null, 20) && !nodeAtLeast('garbage', 20));
});

test('gemini finder: all node --version checks of one search share one time limit; after it, Copy setup', async () => {
  // A clock the test moves: each node "takes" 3 s to answer, and every one is too old, so all are tried.
  let clock = 0;
  const asked: string[] = [];
  const slow = async (file: string) => (asked.push(file), (clock += 3000), 'v18.0.0');
  const ask = budgetedNodeVersion({ nodeVersion: slow } as unknown as FindDeps, NODE_VERSION_BUDGET_MS, () => clock)!;
  for (const n of ['a', 'b', 'c', 'd', 'e']) await ask(n);
  assert.equal(NODE_VERSION_BUDGET_MS, 8000);
  assert.deepEqual(asked, ['a', 'b', 'c']);
  // A node that never answers: the search still ends at the limit (real time, a short limit here).
  const hang = budgetedNodeVersion({ nodeVersion: () => new Promise<string | null>(() => {}) } as unknown as FindDeps, 50)!;
  const started = Date.now();
  assert.equal(await hang('x'), null);
  assert.ok(Date.now() - started < 2000);
  // Through findGemini: many old nodes on PATH, each slow, and the search ends with null within the limit.
  const dirs = Array.from({ length: 6 }, (_, i) => `C:\\n${i}`);
  const files: Record<string, string> = { ...NPM_FILES };
  for (const d of dirs) files[`${d}\\node.exe`] = 'MZ';
  let calls = 0;
  const deps = fakeFs('win32', files, { env: { APPDATA: 'C:\\Users\\jamie\\AppData\\Roaming', PATH: [NPM, ...dirs].join(';') }, nodeVersion: async () => (calls++, await sleep(30), 'v18.0.0') });
  assert.equal(await findGemini(deps), null);
  assert.equal(calls, 6);
});

test('gemini finder (Windows): a native gemini.exe on PATH; an npm folder found by its gemini.cmd on PATH; a "bin" outside the package is refused', async () => {
  assert.deepEqual(await findGemini(fakeFs('win32', { 'C:\\Tools\\gemini.exe': 'MZ' }, { env: { PATH: 'tools;"C:\\Tools"' } })), { file: 'C:\\Tools\\gemini.exe', prefix: [], env: {}, how: 'exe' });
  // nvm/volta-style: an npm folder that isn't %APPDATA%\npm, found by its gemini.cmd.
  const dir = 'D:\\node22';
  const files = { [`${dir}\\gemini.cmd`]: '', [`${dir}\\node_modules\\@google\\gemini-cli\\package.json`]: JSON.stringify({ bin: { gemini: 'bundle/gemini.js' } }), [`${dir}\\node_modules\\@google\\gemini-cli\\bundle\\gemini.js`]: '', [`${dir}\\node.exe`]: 'MZ' };
  assert.deepEqual(await findGemini(fakeFs('win32', files, { env: { PATH: dir } }, { [`${dir}\\node.exe`]: 'v22.0.0' })), { file: `${dir}\\node.exe`, prefix: [`${dir}\\node_modules\\@google\\gemini-cli\\bundle\\gemini.js`], env: {}, how: 'npm-node' });
  const evil = { [`${NPM}\\gemini.cmd`]: '', [`${PKG}\\package.json`]: JSON.stringify({ bin: { gemini: '..\\..\\..\\evil.js' } }), 'C:\\Users\\jamie\\AppData\\evil.js': '', [NODE]: 'MZ' };
  assert.equal(await findGemini(fakeFs('win32', evil, { env: { APPDATA: 'C:\\Users\\jamie\\AppData\\Roaming', PATH: 'C:\\Program Files\\nodejs' } }, { [NODE]: 'v22.0.0' })), null);
  assert.equal(await findGemini(fakeFs('win32', {}, { env: { PATH: 'C:\\Windows' } })), null);
});

test('gemini finder (Mac): Homebrew and npm links to bundle/gemini.js run with a found node (20+); never Updraft as Node', async () => {
  const brew = '/opt/homebrew/Cellar/gemini-cli/0.67.0/libexec/lib/node_modules/@google/gemini-cli/bundle/gemini.js';
  const files = { '/opt/homebrew/bin/gemini': `->${brew}`, [brew]: '#!/usr/bin/env node\n', '/opt/homebrew/bin/node': 'binary' };
  assert.deepEqual(await findGemini(fakeFs('darwin', files, {}, { '/opt/homebrew/bin/node': 'v24.1.0' })), { file: '/opt/homebrew/bin/node', prefix: [brew], env: {}, how: 'npm-node' });
  // ~/.local/bin (npm with a user prefix) and a node in /usr/local/bin.
  const local = '/Users/jamie/.local/lib/node_modules/@google/gemini-cli/bundle/gemini.js';
  const files2 = { '/Users/jamie/.local/bin/gemini': `->${local}`, [local]: '#!/usr/bin/env node\n', '/usr/local/bin/node': 'binary' };
  assert.deepEqual(await findGemini(fakeFs('darwin', files2, {}, { '/usr/local/bin/node': 'v20.11.0' })), { file: '/usr/local/bin/node', prefix: [local], env: {}, how: 'npm-node' });
  // Only Node 18: not found (Copy setup instead). No node at all: the same.
  assert.equal(await findGemini(fakeFs('darwin', files, {}, { '/opt/homebrew/bin/node': 'v18.20.0' })), null);
  assert.equal(await findGemini(fakeFs('darwin', { '/opt/homebrew/bin/gemini': `->${brew}`, [brew]: '#!/usr/bin/env node\n' })), null);
  assert.equal(await findGemini(fakeFs('darwin', {})), null);
});

test('claude finder is unchanged: Updraft as Node still runs an npm Claude Code, and no node version is asked', async () => {
  const npm = 'C:\\Users\\jamie\\AppData\\Roaming\\npm';
  const pkg = `${npm}\\node_modules\\@anthropic-ai\\claude-code`;
  const deps = fakeFs('win32', { [`${npm}\\claude.cmd`]: '', [`${pkg}\\package.json`]: JSON.stringify({ bin: { claude: 'cli.js' } }), [`${pkg}\\cli.js`]: '' }, { env: { APPDATA: 'C:\\Users\\jamie\\AppData\\Roaming' }, ownNodeVersion: '16.0.0' });
  assert.equal((await findClaude(deps))?.how, 'npm-electron');
  assert.deepEqual(deps.versionAsks, []);
});

// ---- Running it ----

test('gemini: exact add and remove arguments; the pasted setup is the same command', () => {
  assert.deepEqual(geminiSetupArgs(KEY), ['mcp', 'add', '--scope', 'user', '--transport', 'http', 'updraft', 'http://127.0.0.1:47821/mcp', '--header', `Authorization: Bearer ${KEY}`, '--header', 'User-Agent: gemini-cli']);
  assert.deepEqual(geminiRemoveArgs(), ['mcp', 'remove', '--scope', 'user', 'updraft']);
  assert.equal(geminiSetupCommand('abc'), 'gemini mcp add --scope user --transport http updraft http://127.0.0.1:47821/mcp --header "Authorization: Bearer abc" --header "User-Agent: gemini-cli"');
});

test('runner: no shell, hidden, 15 s, the home folder, and the child lowered to below-normal right after it starts', async () => {
  const calls: { file: string; args: string[]; opts: Record<string, unknown> }[] = [];
  const exec: ExecFileLike = (file, args, opts, cb) => {
    calls.push({ file, args, opts: opts as unknown as Record<string, unknown> });
    setImmediate(() => cb(null, '', 'MCP server "updraft" added to user settings. (http)\n'));
    return { pid: 4242 };
  };
  const lowered: number[] = [];
  const launch: ClaudeLaunch = { file: NODE, prefix: [ENTRY], env: {}, how: 'npm-node' };
  const r = await runClaude(launch, geminiSetupArgs(KEY), { exec, env: { PATH: 'x', ELECTRON_RUN_AS_NODE: '1' }, setPriority: (pid) => lowered.push(pid) });
  assert.equal(r.ok, true);
  assert.deepEqual(calls[0].args, [ENTRY, ...geminiSetupArgs(KEY)]);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].opts.timeout, CLAUDE_TIMEOUT_MS);
  assert.equal(calls[0].opts.cwd, os.homedir());
  assert.equal((calls[0].opts.env as NodeJS.ProcessEnv).ELECTRON_RUN_AS_NODE, undefined);
  assert.deepEqual(lowered, [4242]);
  // Lowering can fail (the child already ended): the run still finishes normally.
  const r2 = await runClaude(launch, geminiRemoveArgs(), { exec, setPriority: () => { throw new Error('ESRCH'); } });
  assert.equal(r2.ok, true);
  // A child that never started has no pid: nothing to lower.
  const none: number[] = [];
  const noPid: ExecFileLike = (_f, _a, _o, cb) => (setImmediate(() => cb(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), '', '')), { pid: undefined });
  assert.equal((await runClaude(launch, geminiRemoveArgs(), { exec: noPid, setPriority: (p) => none.push(p) })).missing, true);
  assert.deepEqual(none, []);
});

test('runner: a real child really runs at below-normal priority', async (t) => {
  const dir = tempDir(t);
  const script = path.join(dir, 'slow.js');
  writeFileSync(script, 'setTimeout(() => {}, 1500);');
  let seen: number | null = null;
  const r = await runClaude({ file: process.execPath, prefix: [script], env: {}, how: 'npm-node' }, [], {
    setPriority: (pid) => {
      os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      seen = os.getPriority(pid);
    },
  });
  assert.equal(r.ok, true);
  assert.equal(seen, os.constants.priority.PRIORITY_BELOW_NORMAL);
});

// ---- Removed only on exit 0 plus Gemini CLI's exact words ----

function result(code: number | null, output: string, extra: Partial<RunResult> = {}): RunResult {
  return { ok: code === 0, code, timedOut: false, missing: false, output, ...extra };
}

test('gemini remove: done only on exit code 0 with "removed" or "not found in user settings"; anything else keeps the record', async (t) => {
  // Gemini CLI 0.67.0's real output (stderr; stdout is empty).
  assert.equal(GEMINI_REMOVED, 'Server "updraft" removed from user settings.');
  assert.equal(GEMINI_NOT_IN_LIST, 'Server "updraft" not found in user settings.');
  assert.equal(geminiRemoved(result(0, '\nServer "updraft" removed from user settings.\n')), true);
  assert.equal(geminiRemoved(result(0, '\nServer "updraft" not found in user settings.\n')), true);
  assert.equal(geminiRemoved(result(0, '\u001b[33mServer "updraft" not found in user settings.\u001b[0m\r\n')), true);
  for (const [code, text] of [
    [1, 'Server "updraft" not found in user settings.'], // right words, wrong code
    [52, 'Error in settings.json: Expected property name. Please fix the configuration file(s) and try again.'], // a broken settings file
    [0, ''], // nothing said
    [0, 'Server "updraft" not found in project settings.'], // another scope
    [0, 'Server "updraft-old" not found in user settings.'], // another entry
    [0, 'Error: config file not found'],
    [null, 'Server "updraft" removed from user settings.'], // killed
  ] as const) assert.equal(geminiRemoved(result(code, text)), false, `${code}: ${text}`);
  assert.equal(geminiRemoved(result(null, '', { timedOut: true })), false);

  let output = 'Error: config file not found';
  let code = 1;
  const rig = serviceRig(t, { gemini: { run: async (_l, a) => (a[1] === 'add' ? result(0, 'MCP server "updraft" added to user settings. (http)') : result(code, output)) } });
  assert.equal((await rig.service.connect('gemini-cli')).ok, true);
  const r = await rig.service.disconnect('gemini-cli');
  assert.equal(r.ok, false);
  assert.equal((r as { reason: string }).reason, 'failed');
  assert.match(r.message, /^Gemini CLI couldn't remove Updraft \(it stopped with code 1\)\.$/);
  assert.equal((await rig.service.view()).clients['gemini-cli']?.kind, 'connected');
  // Exit 0 but words Updraft doesn't know: still kept.
  code = 0;
  output = 'Something else happened.';
  assert.equal((await rig.service.disconnect('gemini-cli')).ok, false);
  assert.equal((await rig.service.view()).clients['gemini-cli']?.kind, 'connected');
  // Gemini CLI says it isn't there: done, the record goes.
  output = '\nServer "updraft" not found in user settings.\n';
  assert.deepEqual(await rig.service.disconnect('gemini-cli'), { ok: true, message: 'Gemini CLI is disconnected.' });
  assert.equal((await rig.service.view()).clients['gemini-cli']?.kind, 'not-connected');
});

// ---- Connect ----

test('gemini connect: runs gemini mcp add once with the key, records it, shows Connected; Claude Code is not touched', async (t) => {
  const geminiCalls: string[][] = [];
  const claudeCalls: string[][] = [];
  const rig = serviceRig(t, {
    gemini: { run: async (_l, a) => (geminiCalls.push(a), result(0, 'MCP server "updraft" is already configured within user settings.\nMCP server "updraft" updated in user settings.')) },
    claude: { run: async (_l, a) => (claudeCalls.push(a), result(0, '')) },
  });
  const r = await rig.service.connect('gemini-cli');
  assert.deepEqual(r, { ok: true, message: 'Gemini CLI is connected. Start a new Gemini CLI chat to use it.' });
  // Adding again replaces Updraft's entry itself: one run, no remove step.
  assert.deepEqual(geminiCalls, [geminiSetupArgs(KEY, rig.host.port)]);
  assert.deepEqual(claudeCalls, []);
  const v = await rig.service.view();
  assert.equal(v.clients['gemini-cli']?.kind, 'connected');
  assert.equal(v.clients['claude-code']?.kind, 'not-connected');
  const text = readFileSync(path.join(rig.dir, CLIENTS_FILE), 'utf8');
  assert.ok(!text.includes(KEY));
  rig.host.newKey();
  assert.deepEqual((await rig.service.view()).clients['gemini-cli'], { kind: 'key-changed' });
  // Not found: the page offers Copy setup, and copies Gemini CLI's command.
  const rig2 = serviceRig(t, { gemini: { find: async () => null } });
  assert.deepEqual(await rig2.service.connect('gemini-cli'), { ok: false, reason: 'not-found', message: "Gemini CLI wasn't found on this PC." });
  assert.equal((await rig2.service.copySetup('gemini-cli')).message, MESSAGES.copied);
  assert.deepEqual(rig2.host.copied, ['gemini-cli']);
  // Off: refused before anything is looked for.
  let found = 0;
  const rig3 = serviceRig(t, { gemini: { find: async () => (found++, null) } });
  rig3.host.on = false;
  assert.equal(((await rig3.service.connect('gemini-cli')) as { reason: string }).reason, 'off');
  assert.equal(found, 0);
});

test('one step at a time across apps: a Gemini CLI Connect waits for a Claude Code Connect', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const rig = serviceRig(t, { claude: { run: async () => (await gate, result(0, '')) } });
  const first = rig.service.connect('claude-code');
  await sleep(10);
  assert.equal(((await rig.service.connect('gemini-cli')) as { reason: string }).reason, 'busy');
  assert.equal(((await rig.service.disconnect('gemini-cli')) as { reason: string }).reason, 'busy');
  release();
  assert.equal((await first).ok, true);
});

// ---- The key never shows ----

/** A stand-in `gemini` (a Node script) that behaves as told. */
function fakeGemini(dir: string, behaviour: 'ok' | 'fail' | 'hang' | 'echo'): ClaudeLaunch {
  const script = path.join(dir, `fake-gemini-${behaviour}.js`);
  writeFileSync(
    script,
    `const b = ${JSON.stringify(behaviour)};
if (b === 'hang') setTimeout(() => {}, 60000);
else if (b === 'fail') { process.stderr.write('Error in settings.json'); process.exit(52); }
else if (b === 'echo') { process.stderr.write('Unknown arguments: ' + process.argv.slice(2).join(' ')); process.exit(1); }
else process.stderr.write('MCP server "updraft" added to user settings. (http)\\n');`,
  );
  return { file: process.execPath, prefix: [script], env: {}, how: 'npm-node' };
}

test('gemini: the key is in no message and no log line, whatever goes wrong (Connect, Disconnect, Disconnect all)', async (t) => {
  const dir = tempDir(t);
  const cases: { name: string; find: () => Promise<ClaudeLaunch | null>; run?: (l: ClaudeLaunch, a: string[]) => Promise<RunResult> }[] = [
    { name: 'not found', find: async () => null },
    { name: 'timeout', find: async () => fakeGemini(dir, 'hang'), run: (l, a) => runClaude(l, a, { timeoutMs: 300 }) },
    { name: 'exit code', find: async () => fakeGemini(dir, 'fail') },
    { name: 'echoes its arguments', find: async () => fakeGemini(dir, 'echo') },
    { name: 'cannot start', find: async () => ({ file: path.join(dir, 'missing.exe'), prefix: [], env: {}, how: 'exe' }) },
    { name: 'throws with the key', find: async () => fakeGemini(dir, 'ok'), run: async (_l, a) => { throw new Error(`boom ${a.join(' ')}`); } },
  ];
  for (const c of cases) {
    const notes: string[] = [];
    const rig = serviceRig(t, { gemini: { find: c.find, run: c.run ?? ((l, a) => runClaude(l, a)) } }, notes);
    const r = await rig.service.connect('gemini-cli');
    assert.equal(r.ok, false, c.name);
    assert.ok(!r.message.includes(KEY), `${c.name}: ${r.message}`);
    // Pretend an earlier Connect worked, so Disconnect and Disconnect all really run gemini.
    await new ClientStore(rig.dir).record('gemini-cli', KEY, SALT);
    const d = await rig.service.disconnect('gemini-cli');
    assert.ok(!d.message.includes(KEY), c.name);
    assert.ok(!JSON.stringify(await rig.service.disconnectAll()).includes(KEY), c.name);
    for (const n of notes) assert.ok(!n.includes(KEY), `${c.name} logged: ${n}`);
    assert.ok(!existsSync(path.join(rig.dir, CLIENTS_FILE)) || !readFileSync(path.join(rig.dir, CLIENTS_FILE), 'utf8').includes(KEY));
  }
});

// ---- Disconnect all ----

test('disconnect all: removes Updraft from Claude Code and Gemini CLI, each with its own command; failures are listed per app', async (t) => {
  const geminiCalls: string[][] = [];
  const claudeCalls: string[][] = [];
  const rig = serviceRig(t, {
    gemini: { run: async (_l, a) => (geminiCalls.push(a), result(0, a[1] === 'remove' ? GEMINI_REMOVED : 'added')) },
    claude: { run: async (_l, a) => (claudeCalls.push(a), result(0, '')) },
  });
  await rig.service.connect('claude-code');
  await rig.service.connect('gemini-cli');
  geminiCalls.length = 0;
  claudeCalls.length = 0;
  assert.deepEqual(await rig.service.disconnectAll(), { ok: true, newKey: true, failures: [], message: MESSAGES.allDone });
  assert.deepEqual(claudeCalls, [claudeRemoveArgs()]);
  assert.deepEqual(geminiCalls, [geminiRemoveArgs()]);
  const v = await rig.service.view();
  assert.equal(v.clients['claude-code']?.kind, 'not-connected');
  assert.equal(v.clients['gemini-cli']?.kind, 'not-connected');

  // Gemini CLI fails (or says something Updraft doesn't know) and Claude Code isn't found: both listed.
  const rig2 = serviceRig(t, { gemini: { run: async (_l, a) => (a[1] === 'add' ? result(0, '') : result(0, 'Something else.')) } });
  await rig2.service.connect('claude-code');
  await rig2.service.connect('gemini-cli');
  rig2.runners.claude.find = async () => null;
  const r2 = await rig2.service.disconnectAll();
  assert.equal(r2.ok, false);
  assert.equal(r2.newKey, true);
  assert.equal(r2.failures.length, 2);
  assert.ok(r2.failures.some((f) => /^Claude Code: not found/.test(f)));
  assert.ok(r2.failures.some((f) => /^Gemini CLI: Gemini CLI couldn't remove Updraft.*Its key no longer works\.$/.test(f)));
  // The records go either way: the old key no longer works.
  assert.equal((await rig2.service.view()).clients['gemini-cli']?.kind, 'not-connected');
});

test('with Claude Desktop too: Copy setup never copies another app\'s command; Disconnect all covers all three', async (t) => {
  const geminiCalls: string[][] = [];
  const claudeCalls: string[][] = [];
  const rig = serviceRig(t, {
    gemini: { run: async (_l, a) => (geminiCalls.push(a), result(0, a[1] === 'remove' ? GEMINI_REMOVED : 'added')) },
    claude: { run: async (_l, a) => (claudeCalls.push(a), result(0, '')) },
  });
  // Copy setup: Claude Code (also when no app is given) and Gemini CLI only.
  assert.equal((await rig.service.copySetup()).ok, true);
  assert.equal((await rig.service.copySetup('gemini-cli')).ok, true);
  const desktop = await rig.service.copySetup('claude-desktop');
  assert.deepEqual(desktop, { ok: false, message: 'Claude Desktop has no setup to copy.' });
  assert.deepEqual(rig.host.copied, ['claude-code', 'gemini-cli']);
  // All three connected (Claude Desktop's record is saved by its own "Done, I clicked Install").
  await rig.service.connect('claude-code');
  await rig.service.connect('gemini-cli');
  await new ClientStore(rig.dir).record('claude-desktop', KEY, SALT);
  claudeCalls.length = 0;
  geminiCalls.length = 0;
  const r = await rig.service.disconnectAll();
  assert.deepEqual(r, { ok: true, newKey: true, failures: [], message: MESSAGES.allDone });
  assert.deepEqual(claudeCalls, [claudeRemoveArgs()]);
  assert.deepEqual(geminiCalls, [geminiRemoveArgs()]);
  const v = await rig.service.view();
  for (const id of ['claude-code', 'gemini-cli', 'claude-desktop'] as const) assert.equal(v.clients[id]?.kind, 'not-connected', id);
  // Claude Desktop's sheet keeps its own words.
  const words = appMessages('claude-desktop');
  assert.deepEqual([words.title, words.intro, words.working, words.notFound], ['Connect Claude Desktop', 'Claude Desktop on this computer will be able to:', DESKTOP_MESSAGES.working, DESKTOP_MESSAGES.notFound]);
});

// ---- The page and the read log ----

test('page: Gemini CLI has Connect; the approval sheet uses each app\'s own name; the read log says names are labels', () => {
  const gemini = AI_APPS.find((a) => a.id === 'gemini-cli')!;
  assert.equal(gemini.availability, 'ready');
  assert.deepEqual(appRow(gemini, undefined, { enabled: true, busy: false, now: Date.now() }).button, { label: 'Connect', action: 'connect', disabled: false });
  assert.deepEqual(appMessages('gemini-cli'), {
    title: 'Connect Gemini CLI',
    intro: 'Gemini CLI on this computer will be able to:',
    working: 'Setting up Gemini CLI for you…',
    connected: 'Gemini CLI is connected. Start a new Gemini CLI chat to use it.',
    disconnected: 'Gemini CLI is disconnected.',
    notFound: "Gemini CLI wasn't found on this PC.",
  });
  // Claude Code's words are exactly what they were.
  const claude = appMessages('claude-code');
  assert.deepEqual([claude.title, claude.intro, claude.working, claude.connected, claude.disconnected, claude.notFound], ['Connect Claude Code', 'Claude Code on this computer will be able to:', MESSAGES.setUpWorking, MESSAGES.connected, MESSAGES.disconnected, MESSAGES.notFound]);
  const html = readFileSync(path.join(repo, 'static', 'app.html'), 'utf8');
  assert.match(html, /<span id="cx-approve-title">Connect Claude Code<\/span>/);
  assert.match(html, /<p id="cx-approve-intro">Claude Code on this computer will be able to:<\/p>/);
  assert.match(html, /id="cx-approve-working"[^>]*>Setting up Claude Code for you…</);
  assert.ok(html.includes("App names are what each app says it is. They're labels, not proof."));
  const page = readFileSync(path.join(repo, 'src', 'app', 'connectors-page.ts'), 'utf8');
  assert.match(page, /a\.copySetup\(approving\)/);
  assert.match(page, /api\(\)!\.connect\(app\)/);
});

test('read log: "gemini-cli" is shown as Gemini CLI and counts as its last read', () => {
  assert.deepEqual(friendlyClient('gemini-cli'), { app: 'gemini-cli', name: 'Gemini CLI' });
  assert.deepEqual(friendlyClient('gemini-cli/0.67.0'), { app: 'gemini-cli', name: 'Gemini CLI' });
  assert.deepEqual(friendlyClient('gemini-client'), { app: null, name: 'Other (gemini-client)' });
  const now = Date.parse('2026-11-07T12:00:00Z');
  const log = buildRows([{ t: '2026-11-07T11:00:00Z', client: 'gemini-cli', tool: 'list_recent_meetings', ids: [] }, { t: '2026-11-07T10:00:00Z', client: 'claude-code/2.1.319', tool: 'search_meetings', ids: [shortHash('x', SALT)] }], [], SALT, now);
  assert.deepEqual(log.apps, ['Gemini CLI', 'Claude Code']);
  assert.equal(log.lastRead['gemini-cli'], '2026-11-07T11:00:00Z');
});

// ---- The server and what Gemini CLI really sends ----

function post(port: number, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('server: accepts what Gemini CLI 0.67.0 sends (initialize 2025-06-18, its headers), and logs its reads as gemini-cli', async (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'Meetings');
  mkdirSync(root);
  const logFile = path.join(dir, READ_LOG_FILE);
  const server = new ConnectorServer({ port: 0, key: KEY, index: new MeetingIndex({ root }), log: new ReadLog(logFile, SALT), version: 'test' });
  const port = await server.start();
  t.after(() => server.stop());
  // The headers Gemini CLI really sent in the real check (Authorization and User-Agent are the ones Connect gives it).
  const headers = { Authorization: `Bearer ${KEY}`, 'User-Agent': 'gemini-cli', Accept: 'application/json, text/event-stream', 'Accept-Language': '*', 'Sec-Fetch-Mode': 'cors' };
  const init = await post(port, { method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-test-client', version: '0.0.1' } }, jsonrpc: '2.0', id: 0 }, headers);
  assert.equal(init.status, 200);
  assert.equal(JSON.parse(init.body).result.protocolVersion, '2025-06-18');
  assert.equal((await post(port, { method: 'notifications/initialized', jsonrpc: '2.0' }, headers)).status, 202);
  assert.equal((await post(port, { method: 'ping', jsonrpc: '2.0', id: 1 }, { ...headers, 'MCP-Protocol-Version': '2025-06-18' })).status, 200);
  const call = await post(port, { method: 'tools/call', params: { name: 'list_recent_meetings', arguments: {} }, jsonrpc: '2.0', id: 2 }, { ...headers, 'MCP-Protocol-Version': '2025-06-18' });
  assert.equal(call.status, 200);
  await sleep(100);
  const line = JSON.parse(readFileSync(logFile, 'utf8').trim().split('\n').pop()!) as { client: string; tool: string };
  assert.deepEqual([line.client, line.tool], ['gemini-cli', 'list_recent_meetings']);
  assert.equal(friendlyClient(line.client).name, 'Gemini CLI');
});

// ---- Rig ----

class FakeHost implements ConnectorsHost {
  readonly port = 47998;
  on = true;
  currentKey: string | null = KEY;
  keysMade = 0;
  copied: string[] = [];
  enabled() {
    return this.on;
  }
  setEnabled(on: boolean) {
    this.on = on;
  }
  historyShared() {
    return false;
  }
  setHistoryShared() {}
  homeHistory() {
    return true;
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
    return true;
  }
  async copySetup(app?: 'claude-code' | 'gemini-cli') {
    this.copied.push(app ?? 'claude-code');
    return this.currentKey ? ('copied' as const) : ('no-key' as const);
  }
  onChanged() {}
}

type Runner = { find: () => Promise<ClaudeLaunch | null>; run: (l: ClaudeLaunch, a: string[]) => Promise<RunResult> };

function serviceRig(t: { after(fn: () => void): void }, opts: { claude?: Partial<Runner>; gemini?: Partial<Runner> }, notes: string[] = []) {
  const dir = tempDir(t);
  const host = new FakeHost();
  const found = async (): Promise<ClaudeLaunch> => ({ file: 'tool.exe', prefix: [], env: {}, how: 'exe' });
  const runners: Record<'claude' | 'gemini', Runner> = {
    claude: { find: opts.claude?.find ?? found, run: opts.claude?.run ?? (async () => result(0, '')) },
    gemini: { find: opts.gemini?.find ?? found, run: opts.gemini?.run ?? (async () => result(0, '')) },
  };
  const service = new ConnectorsService({
    host,
    clients: new ClientStore(dir),
    log: new LogView({ logFile: path.join(dir, READ_LOG_FILE), meetingsFolder: () => path.join(dir, 'Meetings'), salt: () => SALT }),
    claude: { find: () => runners.claude.find(), run: (l, a) => runners.claude.run(l, a) },
    gemini: { find: () => runners.gemini.find(), run: (l, a) => runners.gemini.run(l, a) },
    note: (line) => notes.push(line),
  });
  return { dir, host, service, runners };
}
