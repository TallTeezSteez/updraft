// Connectors step 5: Claude Desktop. The relay inside updraft.mcpb, the .mcpb itself (manifest, zip, no key, packed
// outside app.asar), finding Claude Desktop, opening the file without Windows' "pick an app" box, and the page's
// Connect › "Done, I clicked Install" › Waiting for first use › Connected path.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { AI_APPS, DESKTOP_MESSAGES, appRow, friendlyClient, statusLine } from '../shared/connectors';
import { ClientStore, clientStatus, keyFingerprint } from '../main/connectors/clients';
import { ConnectorsService, type ConnectorsHost, type DesktopRunner } from '../main/connectors/connectors-ipc';
import { CLAUDE_SCHEME_KEYS, OPEN_CLAUDE_URL, claudeSchemeWindows, desktopPlaces, findClaudeDesktop, mcpbAssociatedWindows, openInstaller, regSaysAssociated, regSaysScheme, type OpenDeps } from '../main/connectors/desktop';
import { MCPB_ENTRY, MCPB_FILE, MCPB_RELAY, MCPB_STARTER, MCPB_KEY_FIELD, MCPB_TOOLS, buildMcpb, mcpbManifest, readZip, relayForMcpb, writeZip } from '../main/connectors/desktop-mcpb';
import { RELAY_ERRORS, RELAY_KEY_ENV, RELAY_NAME, optionsFromEnv, relayLine, runRelay, scrubKey } from '../main/connectors/desktop-relay';
import { MeetingIndex } from '../main/connectors/index-cache';
import { LogView } from '../main/connectors/log-view';
import type { ConnectorState } from '../main/connectors/manager';
import { READ_LOG_FILE } from '../main/connectors/protocol';
import { ReadLog } from '../main/connectors/read-log';
import { ConnectorServer } from '../main/connectors/server';
import { TOOLS } from '../main/connectors/tools';
import { tempDir } from './helpers';

const KEY = 'desktop-test-key-0123456789abcdefghijklmnopqrstuvwxyz';
const SALT = 'salt-desktop-0123456789abcdefghijklmnop';
const repo = path.join(__dirname, '..', '..');
const relayJs = path.join(repo, 'dist', 'main', 'connectors', 'desktop-relay.js');

// ---- A stand-in for Updraft's server ----

interface Seen {
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function fakeUpdraft(t: { after(fn: () => void): void }, reply: (seen: Seen, res: http.ServerResponse) => void): Promise<{ port: number; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const s = { headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      seen.push(s);
      reply(s, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { port: (server.address() as AddressInfo).port, seen };
}

async function freePort(): Promise<number> {
  const s = http.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

const req = (id: number | string, method = 'tools/list') => JSON.stringify({ jsonrpc: '2.0', id, method });
const errOf = (line: string | null) => (JSON.parse(line ?? 'null') as { id: unknown; error: { code: number; message: string } } | null);

// ---- The relay ----

test('relay: passes a line to Updraft with the key, its own name and no Origin, and writes the answer back', async (t) => {
  const answer = { jsonrpc: '2.0', id: 7, result: { tools: [] } };
  const up = await fakeUpdraft(t, (_s, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer, null, 2)));
  const out = await relayLine(req(7), { key: KEY, port: up.port, version: '0.6.1' });
  // One line out, the same message.
  assert.ok(out && !out.includes('\n'));
  assert.deepEqual(JSON.parse(out!), answer);
  const h = up.seen[0].headers;
  assert.equal(h.authorization, `Bearer ${KEY}`);
  assert.equal(h['user-agent'], `${RELAY_NAME}/0.6.1`);
  assert.equal(h.origin, undefined);
  assert.equal(h.host, `127.0.0.1:${up.port}`);
  assert.match(String(h['content-type']), /^application\/json/);
  assert.equal(up.seen[0].body, req(7));
});

test('relay: a 202 (a notification) writes nothing back', async (t) => {
  const up = await fakeUpdraft(t, (_s, res) => res.writeHead(202).end());
  assert.equal(await relayLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), { key: KEY, port: up.port }), null);
  assert.equal(up.seen.length, 1);
});

test('relay: HTTP errors become JSON-RPC errors for the same id, made only from the status', async (t) => {
  let status = 401;
  const up = await fakeUpdraft(t, (_s, res) => res.writeHead(status, { 'Content-Type': 'text/plain' }).end(`secret detail ${KEY}`));
  const wrongKey = errOf(await relayLine(req(1), { key: KEY, port: up.port }));
  assert.deepEqual([wrongKey?.id, wrongKey?.error.code, wrongKey?.error.message], [1, -32603, RELAY_ERRORS.wrongKey]);
  status = 500;
  const server = errOf(await relayLine(req('a'), { key: KEY, port: up.port }));
  assert.equal(server?.id, 'a');
  assert.equal(server?.error.message, 'Updraft refused the request (HTTP 500).');
  assert.ok(!JSON.stringify(server).includes('secret detail'));
  // A batch gets one error per request; a notification gets none.
  const batch = JSON.parse((await relayLine(`[${req(1)},${req(2)},{"jsonrpc":"2.0","method":"notifications/x"}]`, { key: KEY, port: up.port }))!) as { id: number }[];
  assert.deepEqual(batch.map((e) => e.id), [1, 2]);
  assert.equal(await relayLine('{"jsonrpc":"2.0","method":"notifications/x"}', { key: KEY, port: up.port }), null);
});

test("relay: Updraft's own JSON-RPC errors (HTTP 400 with JSON) pass through", async (t) => {
  const body = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
  const up = await fakeUpdraft(t, (_s, res) => res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)));
  assert.deepEqual(JSON.parse((await relayLine(req(3), { key: KEY, port: up.port }))!), body);
});

test('relay: a request that gets no answer times out with a clear error', async (t) => {
  const up = await fakeUpdraft(t, () => {
    /* never answers */
  });
  const start = Date.now();
  const e = errOf(await relayLine(req(4), { key: KEY, port: up.port, timeoutMs: 200 }));
  assert.equal(e?.error.message, RELAY_ERRORS.timeout);
  assert.equal(e?.id, 4);
  assert.ok(Date.now() - start < 5000);
});

test('relay: an answer over the size cap is refused', async (t) => {
  const up = await fakeUpdraft(t, (_s, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: 5, result: { x: 'y'.repeat(5000) } })));
  assert.equal(errOf(await relayLine(req(5), { key: KEY, port: up.port, maxAnswerBytes: 1000 }))?.error.message, RELAY_ERRORS.tooLarge);
});

test("relay: Updraft not running says so (and a missing key, and a line that isn't JSON)", async () => {
  const port = await freePort();
  const e = errOf(await relayLine(req(6), { key: KEY, port }));
  assert.equal(e?.error.message, "Updraft isn't running or Connectors is off. Open Updraft and turn on Settings › Connectors.");
  assert.equal(errOf(await relayLine(req(6), { key: '', port }))?.error.message, RELAY_ERRORS.noKey);
  assert.equal(errOf(await relayLine('not json', { key: KEY, port }))?.error.code, -32700);
  assert.equal(await relayLine('   ', { key: KEY, port }), null);
  // Claude Desktop leaves the placeholder if no key was entered: that counts as no key.
  assert.equal(optionsFromEnv({ [RELAY_KEY_ENV]: '${user_config.updraft_key}' }).key, '');
  assert.deepEqual(optionsFromEnv({ [RELAY_KEY_ENV]: ` ${KEY} ` }), { key: KEY, port: 47821, version: '0' });
  // Nothing in the environment moves it off Updraft's fixed port.
  assert.equal(optionsFromEnv({ [RELAY_KEY_ENV]: KEY, UPDRAFT_PORT: '8080', PORT: '8080' }).port, 47821);
  assert.ok(!readFileSync(relayJs, 'utf8').includes('UPDRAFT_PORT'));
});

test('relay: the key never appears in what it writes or logs, even if an answer echoes it', async (t) => {
  const up = await fakeUpdraft(t, (s, res) => {
    const id = (JSON.parse(s.body) as { id: number }).id;
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: { echo: s.headers.authorization } }));
  });
  const input = new PassThrough();
  const output = new PassThrough();
  let written = '';
  output.on('data', (c: Buffer) => (written += c.toString()));
  const logs: string[] = [];
  const done = runRelay({ key: KEY, port: up.port }, { input, output, log: (l) => logs.push(l) });
  input.write(`${req(1)}\n${req(2)}\n`);
  input.end(req(3));
  await done;
  assert.equal(written.trim().split('\n').length, 3);
  assert.ok(!written.includes(KEY));
  assert.ok(written.includes('[key]'));
  assert.ok(logs.length > 0 && logs.every((l) => !l.includes(KEY)));
  assert.equal(scrubKey(`a ${KEY} b`, KEY), 'a [key] b');
});

test('relay end to end: plain node runs the relay from the .mcpb against a real Connectors server', async (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'Meetings');
  const folder = path.join(root, '2026-11-01 09-00 Budget review');
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'meeting.json'), JSON.stringify({ version: 1, title: 'Budget review', startedAt: '2026-11-01T09:00:00.000Z', durationMs: 60_000, status: 'done' }));
  writeFileSync(path.join(folder, 'transcript.md'), 'We agreed on the budget.');
  const logFile = path.join(dir, READ_LOG_FILE);
  const server = new ConnectorServer({ port: 0, key: KEY, index: new MeetingIndex({ root }), log: new ReadLog(logFile, SALT), version: 'test' });
  const port = await server.start();
  t.after(() => server.stop());
  // The relay exactly as it is inside updraft.mcpb.
  const entries = readZip(buildMcpb('9.9.9', readFileSync(relayJs, 'utf8')));
  const relayFile = path.join(dir, 'ext', MCPB_RELAY);
  mkdirSync(path.dirname(relayFile), { recursive: true });
  writeFileSync(relayFile, entries.find((e) => e.name === MCPB_RELAY)!.data);
  // The shipped relay only ever talks to port 47821. This test-only starter (not in the .mcpb) loads that same file
  // and points it at the test server's port, so the test never touches a real Updraft.
  const starter = path.join(dir, 'test-start.js');
  writeFileSync(starter, `const r = require(${JSON.stringify(relayFile)});\nvoid r.runRelay({ ...r.optionsFromEnv(process.env), port: ${port} }).then(() => process.exit(0));\n`);
  const child = spawn(process.execPath, [starter], { env: { ...process.env, [RELAY_KEY_ENV]: KEY, UPDRAFT_RELAY_VERSION: '9.9.9' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (c: Buffer) => (out += c.toString()));
  child.stderr.on('data', (c: Buffer) => (err += c.toString()));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  child.stdin.write(`${req(2)}\n`);
  child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_recent_meetings', arguments: {} } })}\n`);
  const code = await new Promise<number | null>((r) => child.on('close', r));
  assert.equal(code, 0);
  const replies = out.trim().split('\n').map((l) => JSON.parse(l) as { id: number; result?: Record<string, unknown> });
  const byId = Object.fromEntries(replies.map((r) => [r.id, r]));
  assert.deepEqual(Object.keys(byId).sort(), ['1', '2', '3']);
  assert.equal((byId[1].result?.serverInfo as { name: string }).name, 'updraft');
  assert.deepEqual((byId[2].result?.tools as { name: string }[]).map((x) => x.name), TOOLS.map((x) => x.name));
  assert.match(JSON.stringify(byId[3].result), /Budget review/);
  assert.ok(!out.includes(KEY) && !err.includes(KEY));
  // The read log names it, and the page calls it Claude Desktop.
  await new Promise((r) => setTimeout(r, 100));
  const logged = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { client: string });
  assert.equal(logged[0].client, `${RELAY_NAME}/9.9.9`);
  assert.deepEqual(friendlyClient(logged[0].client), { app: 'claude-desktop', name: 'Claude Desktop' });
});

test('relay starts when Claude Desktop\'s built-in Node loads the .mcpb entry with import() (0.7.4 sat on "starting")', async (t) => {
  const dir = tempDir(t);
  for (const e of readZip(buildMcpb('9.9.9', readFileSync(relayJs, 'utf8')))) {
    const file = path.join(dir, 'ext', e.name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, e.data);
  }
  // Like Claude Desktop's nodeHost.js: an ES module that import()s the entry, so require.main is never the entry.
  const host = path.join(dir, 'host.mjs');
  writeFileSync(host, "import { pathToFileURL } from 'node:url';\nawait import(pathToFileURL(process.argv[2]).href);\n");
  // No key, so the relay answers by itself and never calls the real port.
  const child = spawn(process.execPath, [host, path.join(dir, 'ext', MCPB_ENTRY)], { env: { ...process.env, [RELAY_KEY_ENV]: '' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (c: Buffer) => (out += c.toString()));
  child.stderr.on('data', (c: Buffer) => (err += c.toString()));
  // stdin stays open, like Claude Desktop's: the answer must come before it ends.
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } } })}\n`);
  const deadline = Date.now() + 5_000;
  while (!out.includes('\n') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  child.stdin.end();
  const code = await new Promise<number | null>((r) => child.on('close', r));
  assert.equal(code, 0, err);
  assert.deepEqual(JSON.parse(out.trim()), { jsonrpc: '2.0', id: 0, error: { code: -32603, message: RELAY_ERRORS.noKey } });
  assert.match(err, /started without a key/);
});

// ---- updraft.mcpb ----

/** The rules of manifest_version 0.3 (https://github.com/modelcontextprotocol/mcpb/blob/main/src/schemas/0.3.ts). */
function checkManifest03(m: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const allowed = ['$schema', 'dxt_version', 'manifest_version', 'name', 'display_name', 'version', 'description', 'long_description', 'author', 'repository', 'homepage', 'documentation', 'support', 'icon', 'icons', 'screenshots', 'localization', 'server', 'tools', 'tools_generated', 'prompts', 'prompts_generated', 'keywords', 'license', 'privacy_policies', 'compatibility', 'user_config', '_meta'];
  for (const k of Object.keys(m)) if (!allowed.includes(k)) problems.push(`unknown field ${k}`);
  if (m.manifest_version !== '0.3') problems.push('manifest_version');
  for (const k of ['name', 'version', 'description']) if (typeof m[k] !== 'string' || !m[k]) problems.push(k);
  const author = m.author as Record<string, unknown>;
  if (!author || typeof author.name !== 'string' || Object.keys(author).some((k) => !['name', 'email', 'url'].includes(k))) problems.push('author');
  const server = m.server as Record<string, unknown>;
  if (!server || Object.keys(server).some((k) => !['type', 'entry_point', 'mcp_config'].includes(k))) problems.push('server fields');
  if (!['python', 'node', 'binary'].includes(server?.type as string)) problems.push('server.type');
  if (typeof server?.entry_point !== 'string') problems.push('entry_point');
  const cfg = server?.mcp_config as Record<string, unknown>;
  if (!cfg || typeof cfg.command !== 'string' || !Array.isArray(cfg.args) || Object.keys(cfg).some((k) => !['command', 'args', 'env', 'platform_overrides'].includes(k))) problems.push('mcp_config');
  if (cfg?.env && Object.values(cfg.env as object).some((v) => typeof v !== 'string')) problems.push('env');
  const compat = m.compatibility as Record<string, unknown>;
  if (compat && Object.keys(compat).some((k) => !['claude_desktop', 'platforms', 'runtimes'].includes(k))) problems.push('compatibility fields');
  if (compat?.platforms && !(compat.platforms as string[]).every((p) => ['darwin', 'win32', 'linux'].includes(p))) problems.push('platforms');
  for (const [k, o] of Object.entries((m.user_config ?? {}) as Record<string, Record<string, unknown>>)) {
    if (!['string', 'number', 'boolean', 'directory', 'file'].includes(o.type as string) || typeof o.title !== 'string' || typeof o.description !== 'string') problems.push(`user_config.${k}`);
    if (Object.keys(o).some((f) => !['type', 'title', 'description', 'required', 'default', 'multiple', 'sensitive', 'min', 'max'].includes(f))) problems.push(`user_config.${k} fields`);
  }
  for (const tool of (m.tools ?? []) as Record<string, unknown>[]) if (typeof tool.name !== 'string' || Object.keys(tool).some((f) => !['name', 'description'].includes(f))) problems.push('tools');
  return problems;
}

test('updraft.mcpb: a valid 0.3 manifest (node, Windows and Mac, a required sensitive key passed by env var) and no key inside', () => {
  const zip = buildMcpb('0.6.1', readFileSync(relayJs, 'utf8'));
  const entries = readZip(zip);
  assert.deepEqual(entries.map((e) => e.name), ['manifest.json', MCPB_ENTRY, MCPB_RELAY]);
  assert.equal(entries[1].data.toString('utf8'), MCPB_STARTER);
  const m = JSON.parse(entries[0].data.toString('utf8')) as Record<string, any>;
  assert.deepEqual(checkManifest03(m), []);
  assert.deepEqual(JSON.parse(entries[0].data.toString('utf8')), mcpbManifest('0.6.1'));
  assert.equal(m.server.type, 'node');
  assert.equal(m.server.entry_point, MCPB_ENTRY);
  assert.deepEqual(m.server.mcp_config.args, ['${__dirname}/server/index.js']);
  assert.equal(m.server.mcp_config.env[RELAY_KEY_ENV], `\${user_config.${MCPB_KEY_FIELD}}`);
  assert.deepEqual(m.compatibility.platforms, ['win32', 'darwin']);
  assert.equal(m.platforms, undefined);
  assert.deepEqual([m.user_config[MCPB_KEY_FIELD].sensitive, m.user_config[MCPB_KEY_FIELD].required, m.user_config[MCPB_KEY_FIELD].type], [true, true, 'string']);
  // The same four read-only tools as the server.
  assert.deepEqual(m.tools.map((x: { name: string }) => x.name), TOOLS.map((x) => x.name));
  assert.deepEqual(MCPB_TOOLS.map((x) => x.name), TOOLS.map((x) => x.name));
  // No key, no Bearer, no source map.
  const all = zip.toString('latin1') + entries.map((e) => e.data.toString('utf8')).join('');
  assert.ok(!all.includes(KEY) && !/Bearer [A-Za-z0-9]/.test(all));
  assert.ok(!entries[2].data.toString('utf8').includes('sourceMappingURL'));
  // The same every build (fixed times).
  assert.ok(buildMcpb('0.6.1', readFileSync(relayJs, 'utf8')).equals(zip));
});

test('zip: what writeZip writes reads back byte for byte (stored and deflated)', () => {
  const entries = [
    { name: 'a.txt', data: Buffer.from('x') },
    { name: 'dir/b.json', data: Buffer.from('{"k":"' + 'z'.repeat(5000) + '"}') },
  ];
  const back = readZip(writeZip(entries));
  assert.deepEqual(back.map((e) => [e.name, e.data.toString()]), entries.map((e) => [e.name, e.data.toString()]));
  assert.equal(relayForMcpb('code();\n//# sourceMappingURL=desktop-relay.js.map\n'), 'code();\n');
});

test('package scripts: both make updraft.mcpb into the stage folder, which goes outside app.asar', async (t) => {
  for (const name of ['package.mjs', 'package-mac.mjs']) {
    const script = readFileSync(path.join(repo, 'scripts', name), 'utf8');
    assert.match(script, /import \{ writeMcpb \} from '\.\/build-mcpb\.mjs';/, name);
    assert.match(script, /writeMcpb\(path\.join\(stage, 'connectors', 'updraft\.mcpb'\), version\)/, name);
    // The stage folder is an extra resource (outside app.asar); app.asar only gets dist, static, the shared theme and package.json.
    assert.match(script, /extraResources: \[\{ from: 'build\/(mac\/)?stage', to: '\.', filter: \['\*\*\/\*'\] \}\]/, name);
    assert.match(script, /files: \['dist\/\*\*\/\*', '!dist\/test\/\*\*', '!\*\*\/\*\.map', 'static\/\*\*\/\*', 'theme\/\*\*\/\*', 'package\.json'\]/, name);
    // Made after the stage folder is emptied, before electron-builder runs.
    const made = script.indexOf('writeMcpb(path.join(stage');
    assert.ok(made > script.indexOf('rmSync(stage') && made < script.indexOf('await builder('), name);
  }
  const dir = tempDir(t);
  const { writeMcpb } = (await import(path.join(repo, 'scripts', 'build-mcpb.mjs'))) as { writeMcpb(out: string, version: string): number };
  const out = path.join(dir, 'stage', 'connectors', MCPB_FILE);
  assert.ok(writeMcpb(out, '1.2.3') > 500);
  assert.equal(JSON.parse(readZip(readFileSync(out))[0].data.toString()).version, '1.2.3');
});

// ---- Finding Claude Desktop and opening the file ----

test('Claude Desktop finder: Store package, older installer, Mac apps; nothing found means not installed', async () => {
  const win = { platform: 'win32' as const, env: { LOCALAPPDATA: 'C:\\Users\\jamie\\AppData\\Local' }, home: 'C:\\Users\\jamie' };
  const at = (places: string[]) => ({ exists: async (p: string) => places.includes(p) });
  assert.equal(await findClaudeDesktop({ ...win, ...at(['C:\\Users\\jamie\\AppData\\Local\\Microsoft\\WindowsApps\\claude-desktop.exe']) }), true);
  assert.equal(await findClaudeDesktop({ ...win, ...at(['C:\\Users\\jamie\\AppData\\Local\\Packages\\Claude_pzs8sxrjxfjjc']) }), true);
  assert.equal(await findClaudeDesktop({ ...win, ...at(['C:\\Users\\jamie\\AppData\\Local\\AnthropicClaude']) }), true);
  assert.equal(await findClaudeDesktop({ ...win, ...at([]) }), false);
  const mac = { platform: 'darwin' as const, env: {}, home: '/Users/jamie' };
  assert.equal(await findClaudeDesktop({ ...mac, ...at(['/Applications/Claude.app']) }), true);
  assert.equal(await findClaudeDesktop({ ...mac, ...at(['/Users/jamie/Applications/Claude.app']) }), true);
  assert.equal(await findClaudeDesktop({ ...mac, ...at([]) }), false);
  assert.deepEqual(desktopPlaces({ platform: 'linux', env: {}, home: '/home/w' }), []);
});

test('.mcpb association (Windows): only a real app link counts, never a bare key', async () => {
  assert.equal(regSaysAssociated(''), false);
  assert.equal(regSaysAssociated('\r\nHKEY_CURRENT_USER\\Software\\Classes\\.mcpb\r\n    (Default)    REG_SZ    \r\n'), false);
  assert.equal(regSaysAssociated('HKEY_CLASSES_ROOT\\.mcpb\r\n    (Default)    REG_SZ    Claude.mcpb\r\n'), true);
  assert.equal(regSaysAssociated('HKEY_CLASSES_ROOT\\.mcpb\r\n\r\nHKEY_CLASSES_ROOT\\.mcpb\\OpenWithProgids\r\n    AppX1234abcd    REG_NONE    \r\n'), true);
  assert.equal(regSaysAssociated('HKEY_CLASSES_ROOT\\.mcpb\\OpenWithProgids\r\n    (Default)    REG_SZ    \r\n'), false);
  assert.equal(regSaysAssociated('HKEY_CURRENT_USER\\...\\FileExts\\.mcpb\\UserChoice\r\n    Hash    REG_SZ    abc=\r\n    ProgId    REG_SZ    AppXabc\r\n'), true);
  // reg.exe says "unable to find" (exit 1) for every key: not associated.
  const asked: string[] = [];
  assert.equal(await mcpbAssociatedWindows(async (k) => (asked.push(k), { code: 1, output: '' })), false);
  assert.equal(asked.length, 4);
  assert.ok(asked.some((k) => k.endsWith('\\.mcpb\\UserChoiceLatest')));
  assert.equal(await mcpbAssociatedWindows(async (k) => (k === 'HKCR\\.mcpb' ? { code: 0, output: 'HKEY_CLASSES_ROOT\\.mcpb\r\n    (Default)    REG_SZ    Claude.mcpb\r\n' } : { code: 1, output: '' })), true);
});

function openRig(platform: NodeJS.Platform, o: Partial<OpenDeps> = {}) {
  const calls: string[] = [];
  const deps: OpenDeps = {
    platform,
    resourceFile: '/res/connectors/updraft.mcpb',
    buildFile: async (d) => void calls.push(`build ${path.basename(d)}`),
    userData: '/data',
    copy: async (_f, to) => void calls.push(`copy ${path.basename(to)}`),
    associated: async () => false,
    openPath: async (p) => (calls.push(`open ${path.basename(p)}`), ''),
    showItemInFolder: (p) => void calls.push(`show ${path.basename(p)}`),
    openExternal: async (u) => void calls.push(`url ${u}`),
    schemeRegistered: async () => true,
    ...o,
  };
  return { deps, calls };
}

test('opening updraft.mcpb: Windows opens it only when .mcpb has an app; otherwise shows it and opens Claude Desktop', async () => {
  const linked = openRig('win32', { associated: async () => true });
  assert.equal((await openInstaller(linked.deps)).how, 'opened');
  assert.deepEqual(linked.calls, ['copy updraft.mcpb', 'open updraft.mcpb']);
  // No app for .mcpb (the Store Claude Desktop): never opened, so Windows' "pick an app" box can't appear.
  const store = openRig('win32');
  assert.equal((await openInstaller(store.deps)).how, 'manual');
  assert.deepEqual(store.calls, ['copy updraft.mcpb', 'show updraft.mcpb', `url ${OPEN_CLAUDE_URL}`]);
  assert.equal(OPEN_CLAUDE_URL, 'claude://claude.ai/new');
  // Mac: opened; if macOS says nothing opens it, the same fallback.
  const mac = openRig('darwin');
  assert.equal((await openInstaller(mac.deps)).how, 'opened');
  const macNo = openRig('darwin', { openPath: async () => 'No application knows how to open it' });
  assert.equal((await openInstaller(macNo.deps)).how, 'manual');
  assert.ok(macNo.calls.includes(`url ${OPEN_CLAUDE_URL}`));
  // Running from source (no packaged copy), or the copy is missing: made fresh. If that fails too: failed.
  const dev = openRig('win32', { resourceFile: null });
  await openInstaller(dev.deps);
  assert.equal(dev.calls[0], 'build updraft.mcpb');
  const missing = openRig('win32', { copy: async () => Promise.reject(new Error('ENOENT')) });
  await openInstaller(missing.deps);
  assert.equal(missing.calls[0], 'build updraft.mcpb');
  const broken = openRig('win32', { resourceFile: null, buildFile: async () => Promise.reject(new Error('disk full')) });
  assert.deepEqual(await openInstaller(broken.deps), { how: 'failed', file: null });
});

// ---- The page's Connect for Claude Desktop ----

class Host implements ConnectorsHost {
  readonly port = 47998;
  on = true;
  currentKey: string | null = KEY;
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
    return { status: 'on', port: this.port };
  }
  key() {
    return this.currentKey;
  }
  salt() {
    return SALT;
  }
  newKey() {
    this.currentKey = `${KEY}-new`;
    return true;
  }
  async copySetup() {
    return 'copied' as const;
  }
  onChanged() {}
}

function rig(t: { after(fn: () => void): void }, d: Partial<DesktopRunner> = {}) {
  const dir = tempDir(t);
  const host = new Host();
  const copied: string[] = [];
  let opens = 0;
  const desktop: DesktopRunner = { find: async () => true, copyKey: async (k) => (copied.push(k), true), open: async () => (opens++, 'manual'), ...d };
  let now = Date.parse('2026-11-07T12:00:00Z');
  const notes: string[] = [];
  const service = new ConnectorsService({
    host,
    clients: new ClientStore(dir),
    log: new LogView({ logFile: path.join(dir, READ_LOG_FILE), meetingsFolder: () => path.join(dir, 'Meetings'), salt: () => SALT }),
    claude: { find: async () => null, run: async () => ({ ok: true, code: 0, timedOut: false, missing: false, output: '' }) },
    desktop,
    now: () => now,
    note: (l) => notes.push(l),
  });
  return { dir, host, service, copied, opens: () => opens, notes, setNow: (n: number) => (now = n) };
}

test('Claude Desktop connect: not installed says so, copies nothing and opens nothing', async (t) => {
  const r = rig(t, { find: async () => false });
  const res = await r.service.connect('claude-desktop');
  assert.deepEqual(res, { ok: false, reason: 'not-found', message: DESKTOP_MESSAGES.notFound });
  assert.ok(!/https?:/.test(res.message));
  assert.deepEqual([r.copied.length, r.opens()], [0, 0]);
});

test('Claude Desktop connect: key copied privately, file handed over, nothing saved until "Done, I clicked Install"', async (t) => {
  const r = rig(t);
  // Not before a Connect.
  assert.equal((await r.service.confirmInstall('claude-desktop')).ok, false);
  const res = await r.service.connect('claude-desktop');
  assert.equal(res.ok, true);
  assert.ok(res.ok && res.next === 'confirm-install');
  assert.equal(res.message, DESKTOP_MESSAGES.manual);
  assert.match(res.message, /Settings › Desktop app › Extensions › Manage \(or Settings › Extensions\) › Advanced settings › Install Extension…, pick updraft\.mcpb, paste the key Updraft copied, click Install\./);
  assert.ok(res.ok && /isn't verified/.test(res.help ?? ''));
  assert.deepEqual(r.copied, [KEY]);
  assert.deepEqual((await r.service.view()).clients['claude-desktop'], { kind: 'not-connected' });
  // The installer opened: the other wording.
  const opened = rig(t, { open: async () => 'opened' });
  assert.equal((await opened.service.connect('claude-desktop')).message, 'Claude Desktop is open. Paste the key Updraft copied, then click Install.');
  // Off, or the copy failed: stops there.
  r.host.on = false;
  assert.equal(reason(await r.service.connect('claude-desktop')), 'off');
  r.host.on = true;
  const noCopy = rig(t, { copyKey: async () => false });
  assert.equal(reason(await noCopy.service.connect('claude-desktop')), 'failed');
  assert.equal(noCopy.opens(), 0);
  // No message or note ever holds the key.
  for (const line of [res.message, res.ok ? (res.help ?? '') : '', ...r.notes]) assert.ok(!line.includes(KEY));
});

const reason = (r: { ok: boolean; reason?: string }) => r.reason;

test('Claude Desktop: Waiting for first use until a read comes from the relay, then Connected', async (t) => {
  const r = rig(t);
  // The read log only shows the last LOG_DAYS before the real clock, so this test's times follow today's date.
  const base = Date.now();
  r.setNow(base);
  await r.service.connect('claude-desktop');
  const done = await r.service.confirmInstall('claude-desktop');
  assert.deepEqual(done, { ok: true, message: DESKTOP_MESSAGES.done });
  // Only once per Connect.
  assert.equal((await r.service.confirmInstall('claude-desktop')).ok, false);
  const waiting = (await r.service.view()).clients['claude-desktop'];
  assert.deepEqual(waiting, { kind: 'waiting' });
  const row = appRow(AI_APPS.find((a) => a.id === 'claude-desktop')!, waiting, { enabled: true, busy: false, now: Date.now() });
  assert.deepEqual([row.status, row.dot, row.button?.label], ['Waiting for first use.', 'off', 'Disconnect']);
  // A read from Claude Code doesn't count; one from the relay does.
  const log = new ReadLog(path.join(r.dir, READ_LOG_FILE), SALT);
  await log.record('claude-code/2.1', 'search_meetings', [], new Date(base + 60_000));
  assert.deepEqual((await r.service.view()).clients['claude-desktop'], { kind: 'waiting' });
  const relayRead = new Date(base + 120_000);
  await log.record(`${RELAY_NAME}/0.6.1`, 'list_recent_meetings', [], relayRead);
  const connected = (await r.service.view()).clients['claude-desktop'];
  assert.deepEqual(connected, { kind: 'connected', lastRead: relayRead.toISOString() });
  assert.equal(appRow(AI_APPS.find((a) => a.id === 'claude-desktop')!, connected, { enabled: true, busy: false, now: Date.now() }).dot, 'on');
  // A read from before the record (an older install) doesn't count.
  const rec = { app: 'claude-desktop', time: '2026-11-07T12:05:00.000Z', fingerprint: keyFingerprint(KEY, SALT) };
  assert.deepEqual(clientStatus(rec, KEY, SALT, '2026-11-07T12:02:00.000Z', { firstUse: true }), { kind: 'waiting' });
  assert.equal(statusLine({ kind: 'waiting' }, Date.now()), 'Waiting for first use.');
});

test('Claude Desktop disconnect: removes the record and says where to remove the extension', async (t) => {
  const r = rig(t);
  await r.service.connect('claude-desktop');
  await r.service.confirmInstall('claude-desktop');
  const res = await r.service.disconnect('claude-desktop');
  assert.deepEqual(res, { ok: true, message: 'Claude Desktop is disconnected. In Claude Desktop: Settings › Extensions (or Settings › Desktop app › Extensions) › Updraft › Remove.' });
  assert.deepEqual((await r.service.view()).clients['claude-desktop'], { kind: 'not-connected' });
  assert.deepEqual(await new ClientStore(r.dir).read(), {});
});

test('Claude Desktop: Disconnect all makes a new key, so the extension stops working, and clears the record', async (t) => {
  const r = rig(t);
  await r.service.connect('claude-desktop');
  await r.service.confirmInstall('claude-desktop');
  const all = await r.service.disconnectAll();
  assert.equal(all.newKey, true);
  assert.deepEqual(await new ClientStore(r.dir).read(), {});
  assert.equal((await r.service.confirmInstall('claude-desktop')).ok, false);
});

test('client names: the relay shows as Claude Desktop', () => {
  assert.deepEqual(friendlyClient('updraft-desktop-relay/0.6.1'), { app: 'claude-desktop', name: 'Claude Desktop' });
  assert.deepEqual(friendlyClient('updraft-desktop-relay'), { app: 'claude-desktop', name: 'Claude Desktop' });
  assert.equal(friendlyClient('updraft-desktop-relayX/1').app, null);
});

test('the relay is standalone (Node modules only) and the page has the install step', () => {
  const relay = readFileSync(relayJs, 'utf8');
  const required = [...relay.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(required)], ['node:http']);
  assert.ok(!/Origin/i.test(relay.replace(/\/\/.*$/gm, '')));
  const html = readFileSync(path.join(repo, 'static', 'app.html'), 'utf8');
  for (const id of ['cx-approve-intro', 'cx-approve-install', 'cx-install-message', 'cx-install-help', 'cx-install-done', 'cx-install-cancel']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(html.includes(`>${DESKTOP_MESSAGES.confirm}<`));
});

test('.mcpb association (Windows): a default value in any language, and the newer UserChoiceLatest', () => {
  // German Windows: "(Standard)"; French: "(par défaut)".
  assert.equal(regSaysAssociated('HKEY_CLASSES_ROOT\\.mcpb\r\n    (Standard)    REG_SZ    Claude.mcpb\r\n'), true);
  assert.equal(regSaysAssociated('HKEY_CLASSES_ROOT\\.mcpb\r\n    (par défaut)    REG_SZ    \r\n'), false);
  assert.equal(regSaysAssociated('HKEY_CLASSES_ROOT\\.mcpb\\OpenWithProgids\r\n    (Standard)    REG_SZ    \r\n'), false);
  const exts = 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.mcpb';
  const latest = `${exts}\\UserChoiceLatest\r\n    Hash    REG_SZ    abc=\r\n\r\n${exts}\\UserChoiceLatest\\ProgId\r\n    ProgId    REG_SZ    AppXabc\r\n`;
  assert.equal(regSaysAssociated(latest), true);
  assert.equal(regSaysAssociated(latest.replace('AppXabc', '')), false);
});

test('claude:// (Windows): opened only when the link is registered, so leftovers never bring up "get an app"', async () => {
  // What reg.exe shows on the gaming PC with the Store Claude Desktop installed.
  const real = 'HKEY_CURRENT_USER\\Software\\Classes\\claude\r\n    URL Protocol    REG_SZ    \r\n    (Default)    REG_SZ    URL:claude\r\n';
  assert.equal(regSaysScheme(real), true);
  assert.equal(regSaysScheme('HKEY_CLASSES_ROOT\\claude\r\n    (Default)    REG_SZ    URL:claude\r\n'), false);
  assert.equal(regSaysScheme(''), false);
  const asked: string[] = [];
  assert.equal(await claudeSchemeWindows(async (k) => (asked.push(k), { code: 1, output: '' })), false);
  assert.deepEqual(asked, CLAUDE_SCHEME_KEYS);
  const hkcr = real.replace('HKEY_CURRENT_USER\\Software\\Classes', 'HKEY_CLASSES_ROOT');
  assert.equal(await claudeSchemeWindows(async (k) => (k === 'HKCR\\claude' ? { code: 0, output: hkcr } : { code: 1, output: '' })), true);
  // Not registered (uninstalled, folders left behind): the file is still shown, but no claude:// link is opened.
  const gone = openRig('win32', { schemeRegistered: async () => false });
  assert.equal((await openInstaller(gone.deps)).how, 'manual');
  assert.deepEqual(gone.calls, ['copy updraft.mcpb', 'show updraft.mcpb']);
  // The Mac isn't asked (an unknown link just fails there, with no box).
  let askedMac = false;
  const mac = openRig('darwin', { openPath: async () => 'no app', schemeRegistered: async () => ((askedMac = true), false) });
  await openInstaller(mac.deps);
  assert.equal(askedMac, false);
  assert.ok(mac.calls.includes(`url ${OPEN_CLAUDE_URL}`));
});
