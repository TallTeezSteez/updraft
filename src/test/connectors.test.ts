import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings';
import { normalizeSettings } from '../main/settings';
import { FakeClipboard } from '../main/clipboard/fake';
import { ClipboardService } from '../main/clipboard/service';
import { ClipStore } from '../main/clipboard/store';
import { ATTRIBUTE_RETRY_MS, FileProbe, WINDOWS_CLOUD_ATTRIBUTES, realProbeDeps, type ProbeDeps } from '../main/connectors/cloud';
import { PRIVATE_COPY_FAILED, copyPrivately, privateMarkers, rawFormat } from '../main/connectors/copy';
import { MeetingIndex, UNKNOWN_MEETING, readPlainFile } from '../main/connectors/index-cache';
import { KeyStore } from '../main/connectors/key-store';
import { ConnectorsManager, WORKER_FORK, type ManagerDeps, type WorkerHandle } from '../main/connectors/manager';
import { CONNECTORS_PORT, KEY_FILE, claudeSetupCommand, type FromWorker, type ToWorker } from '../main/connectors/protocol';
import { ReadLog, shortHash } from '../main/connectors/read-log';
import { ConnectorServer } from '../main/connectors/server';
import { MAX_DOC_CHARS, TOOLS } from '../main/connectors/tools';
import { connectorWorker } from '../main/connectors/worker';
import { connectorItems } from '../main/tray';
import { FakeCipher, settings as makeSettings, sleep, tempDir } from './helpers';

const KEY = 'test-key-0123456789abcdefghijklmnopqrstuvwxyz';

// ---- A meetings folder like Updraft's ----

function meeting(root: string, id: string, opts: { title: string; startedAt: string; transcript?: string; notes?: string; myNotes?: string }): string {
  const folder = path.join(root, id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'meeting.json'), JSON.stringify({ version: 1, title: opts.title, startedAt: opts.startedAt, durationMs: 1_800_000, status: 'done' }));
  if (opts.transcript !== undefined) writeFileSync(path.join(folder, 'transcript.md'), opts.transcript);
  if (opts.notes !== undefined) writeFileSync(path.join(folder, 'notes.md'), opts.notes);
  if (opts.myNotes !== undefined) writeFileSync(path.join(folder, 'my-notes.md'), opts.myNotes);
  return folder;
}

function fixture(root: string) {
  meeting(root, '2026-11-01 10-00 Budget review', {
    title: 'Budget review',
    startedAt: '2026-11-01T10:00:00.000Z',
    transcript: '# Budget review\n\n**You:** We agreed the pineapple budget is fine.\n',
    notes: '# Budget review\n\n## Action items\n- Order kumquats by Friday.\n',
    myNotes: 'private zebra thought, never for Claude',
  });
  meeting(root, '2026-11-02 09-00 Standup', { title: 'Standup', startedAt: '2026-11-02T09:00:00.000Z', transcript: 'Nothing much happened.' });
  // A secret right next to the meetings folder, which ../ must never reach.
  writeFileSync(path.join(path.dirname(root), 'outside-secret.md'), 'outside');
}

/** Every file under `dir` with its bytes' hash, to prove nothing changed. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = `${createHash('sha256').update(readFileSync(p)).digest('hex')}:${statSync(p).mtimeMs}`;
    }
  };
  walk(dir);
  return out;
}

// ---- Talking to the server ----

interface Reply {
  status: number;
  body: string;
  json: any;
}

function post(port: number, body: unknown, headers: Record<string, string> = {}, method = 'POST'): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method,
        headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'User-Agent': 'claude-code/2.1.319 (test)', ...headers },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json: unknown = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode ?? 0, body: text, json });
        });
      },
    );
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : data);
  });
}

let nextId = 1;
const call = (port: number, name: string, args: unknown = {}) => post(port, { jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } });
const resultOf = (r: Reply) => JSON.parse(r.json.result.content[0].text);

async function serverRig(t: { after(fn: () => void | Promise<void>): void }) {
  const dir = tempDir(t);
  const root = path.join(dir, 'Meetings');
  mkdirSync(root);
  fixture(root);
  const logFile = path.join(dir, 'connectors-reads.jsonl');
  const index = new MeetingIndex({ root });
  const server = new ConnectorServer({ port: 0, key: KEY, index, log: new ReadLog(logFile), version: 'test' });
  const port = await server.start();
  t.after(() => server.stop());
  return { dir, root, logFile, index, server, port };
}

// ---- Server: who may connect ----

test('connectors server: refuses no key and a wrong key', async (t) => {
  const { port } = await serverRig(t);
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  assert.equal((await post(port, ping, { Authorization: '' })).status, 401);
  assert.equal((await post(port, ping, { Authorization: 'Bearer wrong-key' })).status, 401);
  assert.equal((await post(port, ping, { Authorization: `Basic ${KEY}` })).status, 401);
  assert.equal((await post(port, ping, { Authorization: `Bearer ${KEY}x` })).status, 401);
  const ok = await post(port, ping);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { jsonrpc: '2.0', id: 1, result: {} });
});

test('connectors server: refuses a wrong Host (DNS rebinding) and any browser Origin', async (t) => {
  const { port } = await serverRig(t);
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  assert.equal((await post(port, ping, { Host: `evil.example:${port}` })).status, 403);
  assert.equal((await post(port, ping, { Host: '127.0.0.1:1' })).status, 403);
  assert.equal((await post(port, ping, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(port, ping, { Origin: 'null' })).status, 403);
  assert.equal((await post(port, ping, { Origin: `http://127.0.0.1:${port}` })).status, 403);
  // Host checks come before the key, so a browser never learns whether a key is right.
  assert.equal((await post(port, ping, { Host: `evil.example:${port}`, Authorization: '' })).status, 403);
  assert.equal((await post(port, ping, { Host: `localhost:${port}` })).status, 200);
});

test('connectors server: listens only on 127.0.0.1', async (t) => {
  const { server, port } = await serverRig(t);
  assert.equal(server.address()?.address, '127.0.0.1');
  // Not on the PC's other addresses.
  const os = await import('node:os');
  const other = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal);
  if (other) {
    await assert.rejects(
      new Promise<void>((resolve, reject) => {
        const s = net.connect({ host: other.address, port }, () => {
          s.destroy();
          resolve();
        });
        s.on('error', reject);
        s.setTimeout(2000, () => s.destroy(new Error('timeout')));
      }),
    );
  }
});

test('connectors server: only POST with JSON; notifications get 202; GET is refused', async (t) => {
  const { port } = await serverRig(t);
  assert.equal((await post(port, '', {}, 'GET')).status, 405);
  assert.equal((await post(port, { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post(port, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.equal((await post(port, '{not json')).json.error.code, -32700);
  assert.equal((await post(port, { jsonrpc: '2.0', id: 1, method: 'resources/list' })).json.error.code, -32601);
  assert.equal((await post(port, 'x'.repeat(70_000))).status, 413);
  assert.equal((await post(port, { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'MCP-Protocol-Version': '1999-01-01' })).status, 400);
});

test('connectors server: initialize, then exactly 4 tools, all read-only', async (t) => {
  const { port } = await serverRig(t);
  const init = await post(port, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2' } } });
  assert.equal(init.json.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.json.result.capabilities, { tools: { listChanged: false } });
  assert.equal(init.json.result.serverInfo.name, 'updraft');
  const list = await post(port, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const tools = list.json.result.tools as typeof TOOLS;
  assert.deepEqual(tools.map((x) => x.name).sort(), ['get_meeting_notes', 'get_transcript', 'list_recent_meetings', 'search_meetings']);
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true, tool.name);
    assert.equal(tool.annotations.destructiveHint, false, tool.name);
    assert.doesNotMatch(tool.name, /edit|delete|write|rename|update/);
  }
  const unknown = await call(port, 'delete_meeting', { id: 'x' });
  assert.equal(unknown.json.error.code, -32602);
});

// ---- Tools ----

test('connectors tools: search finds words in transcripts and AI notes, never in my-notes.md', async (t) => {
  const { port, index } = await serverRig(t);
  const inTranscript = resultOf(await call(port, 'search_meetings', { query: 'Pineapple' }));
  assert.equal(inTranscript.results.length, 1);
  assert.equal(inTranscript.results[0].title, 'Budget review');
  assert.deepEqual(inTranscript.results[0].matchedIn, ['transcript']);
  assert.match(inTranscript.results[0].snippets[0].text, /pineapple budget/);
  const inNotes = resultOf(await call(port, 'search_meetings', { query: 'kumquats' }));
  assert.deepEqual(inNotes.results.map((r: { id: string }) => r.id), ['2026-11-01 10-00 Budget review']);
  assert.deepEqual(inNotes.results[0].matchedIn, ['notes']);
  // Both words must appear somewhere in the meeting.
  assert.equal(resultOf(await call(port, 'search_meetings', { query: 'pineapple kumquats' })).results.length, 1);
  assert.equal(resultOf(await call(port, 'search_meetings', { query: 'pineapple standup' })).results.length, 0);
  // my-notes.md: never searched, never read.
  assert.equal(resultOf(await call(port, 'search_meetings', { query: 'zebra' })).results.length, 0);
  assert.equal(resultOf(await call(port, 'search_meetings', { query: 'private thought' })).results.length, 0);
  assert.ok(index.readLog.length > 0);
  assert.ok(index.readLog.every((f) => !/my-notes/.test(f)), 'my-notes.md was read');
  const notes = await call(port, 'get_meeting_notes', { id: '2026-11-01 10-00 Budget review' });
  assert.doesNotMatch(notes.body, /zebra/);
});

test('connectors tools: search never repeats the same snippet for one meeting', async (t) => {
  const { port } = await serverRig(t);
  // "pineapple" and "budget" sit in the same short transcript line: one snippet, not two copies of it.
  const both = resultOf(await call(port, 'search_meetings', { query: 'pineapple budget' }));
  assert.equal(both.results.length, 1);
  const texts = both.results[0].snippets.map((s: { from: string; text: string }) => `${s.from}:${s.text}`);
  assert.equal(new Set(texts).size, texts.length, `duplicate snippets: ${JSON.stringify(texts)}`);
  assert.equal(both.results[0].snippets.filter((s: { from: string }) => s.from === 'transcript').length, 1);
  // Words in different documents still get one snippet each.
  const split = resultOf(await call(port, 'search_meetings', { query: 'pineapple kumquats' }));
  assert.deepEqual(split.results[0].snippets.map((s: { from: string }) => s.from).sort(), ['notes', 'transcript']);
});

test('connectors tools: list, transcript and notes', async (t) => {
  const { port } = await serverRig(t);
  const list = resultOf(await call(port, 'list_recent_meetings', {}));
  assert.deepEqual(list.meetings.map((m: { title: string }) => m.title), ['Standup', 'Budget review']);
  assert.equal(list.meetings[0].notes, 'no');
  assert.equal(list.meetings[1].transcript, 'yes');
  const tr = resultOf(await call(port, 'get_transcript', { id: '2026-11-02 09-00 Standup' }));
  assert.equal(tr.text, 'Nothing much happened.');
  assert.equal(tr.truncated, false);
  const missing = await call(port, 'get_meeting_notes', { id: '2026-11-02 09-00 Standup' });
  assert.equal(missing.json.result.isError, true);
  assert.match(missing.json.result.content[0].text, /no AI notes yet/);
});

test('connectors tools: IDs that reach outside the meetings folder are refused; unknown IDs get a clear error', async (t) => {
  const { port, dir } = await serverRig(t);
  const bad = ['..', '../outside-secret.md', '..\\outside-secret.md', '2026-11-02 09-00 Standup/../../outside-secret.md', path.join(dir, 'outside-secret.md'), 'C:outside', '.', ' 2026-11-02 09-00 Standup', 'a\u0000b', ''];
  for (const id of bad) {
    const r = await call(port, 'get_transcript', { id });
    assert.equal(r.json.result.isError, true, JSON.stringify(id));
    assert.doesNotMatch(r.body, /outside/);
  }
  const notAString = await call(port, 'get_transcript', { id: 42 });
  assert.equal(notAString.json.result.isError, true);
  const unknown = await call(port, 'get_transcript', { id: '2020-01-01 00-00 Nope' });
  assert.equal(unknown.json.result.isError, true);
  assert.equal(unknown.json.result.content[0].text, UNKNOWN_MEETING);
});

test('connectors tools: results are size-capped', async (t) => {
  const { port, root } = await serverRig(t);
  meeting(root, '2026-11-03 08-00 Long one', { title: 'Long one', startedAt: '2026-11-03T08:00:00.000Z', transcript: 'word '.repeat(50_000) });
  for (let i = 0; i < 60; i++) meeting(root, `2025-01-01 00-${String(i).padStart(2, '0')} M${i}`, { title: `Filler ${i}`, startedAt: `2025-01-01T00:${String(i).padStart(2, '0')}:00.000Z`, transcript: 'filler talk' });
  const first = resultOf(await call(port, 'get_transcript', { id: '2026-11-03 08-00 Long one' }));
  assert.equal(first.text.length, MAX_DOC_CHARS);
  assert.equal(first.truncated, true);
  assert.equal(first.totalChars, 250_000);
  const second = resultOf(await call(port, 'get_transcript', { id: '2026-11-03 08-00 Long one', offset: first.nextOffset }));
  assert.equal(second.offset, MAX_DOC_CHARS);
  assert.equal(second.text.length, MAX_DOC_CHARS);
  // A fresh index that reads everything at once (the 20-per-refresh limit has its own test).
  const fresh = new ConnectorServer({ port: 0, key: KEY, index: new MeetingIndex({ root, maxRereads: 1000 }), log: new ReadLog(null) });
  const p2 = await fresh.start();
  t.after(() => fresh.stop());
  assert.equal(resultOf(await call(p2, 'list_recent_meetings', { limit: 1000 })).meetings.length, 50);
  assert.equal(resultOf(await call(p2, 'search_meetings', { query: 'filler', limit: 99 })).results.length, 20);
  const longQuery = await call(p2, 'search_meetings', { query: 'x'.repeat(201) });
  assert.equal(longQuery.json.result.isError, true);
  const snip = resultOf(await call(p2, 'search_meetings', { query: 'word' })).results[0].snippets[0].text;
  assert.ok(snip.length <= 250, `snippet ${snip.length} chars`);
});

test('connectors: the meetings folder is byte-for-byte unchanged after every kind of call', async (t) => {
  const { port, root } = await serverRig(t);
  const before = snapshot(path.dirname(root));
  await call(port, 'list_recent_meetings', { limit: 50 });
  await call(port, 'search_meetings', { query: 'pineapple' });
  await call(port, 'get_transcript', { id: '2026-11-01 10-00 Budget review' });
  await call(port, 'get_meeting_notes', { id: '2026-11-01 10-00 Budget review' });
  await call(port, 'get_transcript', { id: '../outside-secret.md' });
  await call(port, 'get_transcript', { id: 'nope' });
  await call(port, 'delete_meeting', { id: '2026-11-01 10-00 Budget review' });
  const after = snapshot(path.dirname(root));
  // The read log lives in the test's own folder, beside the meetings folder: leave it out.
  delete (after as Record<string, string>)['connectors-reads.jsonl'];
  assert.deepEqual(after, before);
});

test('connectors read log: only time, client, tool and short hashes; no titles, query words or text', async (t) => {
  const { port, logFile } = await serverRig(t);
  await call(port, 'search_meetings', { query: 'pineapple' });
  await call(port, 'get_transcript', { id: '2026-11-01 10-00 Budget review' });
  await call(port, 'list_recent_meetings', {});
  await call(port, 'get_transcript', { id: 'nope' });
  await sleep(50);
  const text = readFileSync(logFile, 'utf8');
  for (const word of ['pineapple', 'Budget', 'review', 'Standup', 'kumquats', 'Nothing', 'nope', KEY]) assert.ok(!text.includes(word), `log contains "${word}"`);
  const lines = text.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 4);
  for (const l of lines) {
    assert.deepEqual(Object.keys(l).sort(), ['client', 'ids', 't', 'tool']);
    assert.equal(l.client, 'claude-code/2.1.319');
    for (const h of l.ids) assert.match(h, /^[0-9a-f]{12}$/);
  }
  assert.deepEqual(lines.map((l) => l.tool), ['search_meetings', 'get_transcript', 'list_recent_meetings', 'get_transcript']);
  assert.deepEqual(lines[1].ids, [shortHash('2026-11-01 10-00 Budget review')]);
  assert.deepEqual(lines[3].ids, []);
});

// ---- Index ----

test('connectors index: refreshes at most every 30 s and re-reads only changed files, 20 at a time', async (t) => {
  const root = path.join(tempDir(t), 'Meetings');
  for (let i = 0; i < 25; i++) meeting(root, `2026-10-${String(i + 1).padStart(2, '0')} 10-00 M${i}`, { title: `M${i}`, startedAt: `2026-10-${String(i + 1).padStart(2, '0')}T10:00:00.000Z`, transcript: `talk ${i}` });
  let now = 1_000_000;
  const index = new MeetingIndex({ root, now: () => now });
  await index.refresh();
  assert.equal(index.stats.reread, 20);
  assert.equal(index.stats.pending, 5);
  // Within 30 s: nothing happens.
  const reads = index.readLog.length;
  now += 10_000;
  await index.refresh();
  assert.equal(index.readLog.length, reads);
  now += 20_000;
  await index.refresh();
  assert.equal(index.stats.reread, 5);
  assert.equal(index.stats.pending, 0);
  // Nothing changed: nothing is read.
  now += 30_000;
  await index.refresh();
  assert.equal(index.stats.reread, 0);
  // One file changed: only that one is read.
  const changed = path.join(root, '2026-10-03 10-00 M2', 'transcript.md');
  writeFileSync(changed, 'new talk about apricots');
  utimesSync(changed, new Date(), new Date(Date.now() + 5000));
  now += 30_000;
  const before = index.readLog.length;
  await index.refresh();
  assert.equal(index.stats.reread, 1);
  assert.deepEqual(index.readLog.slice(before), [path.join('2026-10-03 10-00 M2', 'transcript.md')]);
  const m = index.list().find((x) => x.title === 'M2')!;
  assert.equal(m.docs.transcript.kind === 'text' && m.docs.transcript.text, 'new talk about apricots');
});

test('connectors index: past the memory cap the oldest meetings are left out, not re-read', async (t) => {
  const root = path.join(tempDir(t), 'Meetings');
  for (let i = 0; i < 5; i++) meeting(root, `2026-10-0${i + 1} 10-00 M${i}`, { title: `M${i}`, startedAt: `2026-10-0${i + 1}T10:00:00.000Z`, transcript: 'x'.repeat(1000) });
  let now = 0;
  const index = new MeetingIndex({ root, now: () => now, maxBytes: 3000 });
  await index.refresh();
  assert.equal(index.stats.overCap, 2);
  const kinds = Object.fromEntries(index.list().map((m) => [m.title, m.docs.transcript.kind]));
  assert.deepEqual(kinds, { M4: 'text', M3: 'text', M2: 'text', M1: 'over-cap', M0: 'over-cap' });
  assert.ok(!index.readLog.some((f) => f.includes('M0') && f.endsWith('transcript.md')));
  now += 30_000;
  const before = index.readLog.length;
  await index.refresh();
  assert.equal(index.readLog.length, before);
});

/** A probe over real files, where the files listed in `cloud` look like OneDrive placeholders (size, but 0 blocks). */
function cloudProbe(cloud: Set<string>, platform: NodeJS.Platform = 'win32', attrs: (f: string) => number = () => WINDOWS_CLOUD_ATTRIBUTES): { probe: FileProbe; asked: string[][] } {
  const asked: string[][] = [];
  const deps: ProbeDeps = {
    platform,
    stat: async (f) => {
      const s = await realProbeDeps.stat(f);
      if (!s) return null;
      return cloud.has(path.basename(path.dirname(f)) + '/' + path.basename(f)) ? { size: s.size, blocks: 0, mtimeMs: s.mtimeMs, isFile: () => true } : { size: s.size, blocks: Math.max(8, s.blocks), mtimeMs: s.mtimeMs, isFile: () => s.isFile() };
    },
    attributes: async (files) => {
      asked.push(files);
      return files.map(attrs);
    },
  };
  return { probe: new FileProbe(deps), asked };
}

test('connectors index: cloud-only files are never read and show as "not on this PC"', async (t) => {
  const root = path.join(tempDir(t), 'Meetings');
  fixture(root);
  const { probe } = cloudProbe(new Set(['2026-11-01 10-00 Budget review/transcript.md']));
  const index = new MeetingIndex({ root, probe });
  const server = new ConnectorServer({ port: 0, key: KEY, index, log: new ReadLog(null) });
  const port = await server.start();
  t.after(() => server.stop());
  const list = resultOf(await call(port, 'list_recent_meetings', {}));
  assert.equal(list.meetings.find((m: { title: string }) => m.title === 'Budget review').transcript, 'not on this PC');
  const search = resultOf(await call(port, 'search_meetings', { query: 'pineapple' }));
  assert.equal(search.results.length, 0);
  assert.match(search.notOnThisPc, /not on this PC/);
  // The notes beside it are on this PC and still searchable.
  assert.equal(resultOf(await call(port, 'search_meetings', { query: 'kumquats' })).results.length, 1);
  const get = await call(port, 'get_transcript', { id: '2026-11-01 10-00 Budget review' });
  assert.equal(get.json.result.isError, true);
  assert.match(get.json.result.content[0].text, /not on this PC/);
  assert.ok(!index.readLog.includes(path.join('2026-11-01 10-00 Budget review', 'transcript.md')));
});

test('connectors cloud check: Windows asks attributes only for small 0-block files, once per version', async (t) => {
  const root = path.join(tempDir(t), 'Meetings');
  meeting(root, 'a', { title: 'A', startedAt: '2026-11-01T00:00:00Z', transcript: 'small', notes: 'y'.repeat(10_000) });
  const files = [path.join(root, 'a', 'transcript.md'), path.join(root, 'a', 'notes.md')];
  // Small and 0 blocks: could be kept inside the file table, so attributes decide. Big and 0 blocks: cloud-only.
  const local = cloudProbe(new Set(['a/transcript.md', 'a/notes.md']), 'win32', () => 0x20);
  assert.deepEqual((await local.probe.probe(files)).map((s) => s?.cloudOnly), [false, true]);
  assert.deepEqual(local.asked, [[files[0]]]);
  await local.probe.probe(files);
  assert.equal(local.asked.length, 1, 'the answer is kept until the file changes');
  const offline = cloudProbe(new Set(['a/transcript.md']), 'win32', () => 0x1000 | 0x20);
  assert.equal((await offline.probe.probe([files[0]]))[0]?.cloudOnly, true);
  // If the attributes can't be had, the file is never read.
  const unknown = cloudProbe(new Set(['a/transcript.md']), 'win32', () => NaN);
  assert.equal((await unknown.probe.probe([files[0]]))[0]?.cloudOnly, true);
  // Mac: 0 blocks means dataless; older macOS leaves ".name.icloud".
  const mac = cloudProbe(new Set(['a/transcript.md']), 'darwin');
  assert.equal((await mac.probe.probe([files[0]]))[0]?.cloudOnly, true);
  assert.equal(mac.asked.length, 0);
  writeFileSync(path.join(root, 'a', '.my-notes.md.icloud'), 'stub');
  assert.equal((await mac.probe.probe([path.join(root, 'a', 'my-notes.md')]))[0]?.cloudOnly, true);
  assert.equal((await mac.probe.probe([path.join(root, 'a', 'gone.md')]))[0], null);
});

test('connectors cloud check: real Windows files (an Offline-marked file is cloud-only, a normal one is not)', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = tempDir(t);
  const small = path.join(dir, 'small.md');
  const marked = path.join(dir, 'marked.md');
  const big = path.join(dir, 'big.md');
  writeFileSync(small, 'tiny');
  writeFileSync(marked, 'tiny too');
  writeFileSync(big, 'z'.repeat(20_000));
  execFileSync('attrib', ['+O', marked]);
  t.after(() => execFileSync('attrib', ['-O', marked]));
  const probe = new FileProbe();
  const states = await probe.probe([small, marked, big]);
  assert.deepEqual(states.map((s) => s?.cloudOnly), [false, true, false]);
});

// ---- Manager ----

class FakeWorker extends EventEmitter implements WorkerHandle {
  pid: number | undefined = undefined;
  sent: ToWorker[] = [];
  killed = false;
  postMessage(msg: ToWorker): void {
    this.sent.push(msg);
  }
  kill(): boolean {
    this.killed = true;
    return true;
  }
  spawn(pid = 4242): void {
    this.pid = pid;
    this.emit('spawn');
  }
  reply(msg: FromWorker): void {
    this.emit('message', msg);
  }
}

function managerRig(dir: string, enabled = true) {
  const s = { enabled, folder: path.join(dir, 'Meetings') };
  const workers: FakeWorker[] = [];
  const priorities: number[] = [];
  const keys = new KeyStore(dir, new FakeCipher());
  const keyCalls = { load: 0, create: 0 };
  const deps: ManagerDeps = {
    fork: () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    setPriority: (pid) => void priorities.push(pid),
    keys: {
      load: () => (keyCalls.load++, keys.load()),
      create: () => (keyCalls.create++, keys.create()),
      loadOrCreate: () => keys.load() ?? (keyCalls.create++, keys.create()),
      salt: () => keys.salt(),
    },
    enabled: () => s.enabled,
    meetingsFolder: () => s.folder,
    logFile: path.join(dir, 'connectors-reads.jsonl'),
    version: 'test',
  };
  const manager = new ConnectorsManager(deps);
  return { s, manager, workers, priorities, keys, keyCalls };
}

test('connectors manager: off starts nothing and makes no key', (t) => {
  const dir = tempDir(t);
  const r = managerRig(dir, false);
  r.manager.apply();
  assert.equal(r.workers.length, 0);
  assert.deepEqual(r.keyCalls, { load: 0, create: 0 });
  assert.equal(existsSync(path.join(dir, KEY_FILE)), false);
  assert.deepEqual(r.manager.state, { status: 'off' });
});

test('connectors manager: on lowers the worker priority and sends the key over the message port only', (t) => {
  const dir = tempDir(t);
  const r = managerRig(dir);
  r.manager.apply();
  assert.equal(r.workers.length, 1);
  const w = r.workers[0];
  assert.equal(w.sent.length, 0, 'nothing is sent before the process exists');
  w.spawn(4242);
  assert.deepEqual(r.priorities, [4242]);
  const key = r.keys.load()!;
  assert.ok(key && key.length >= 32);
  assert.deepEqual(w.sent, [{ type: 'start', root: r.s.folder, key, salt: r.keys.salt()!, port: CONNECTORS_PORT, logFile: path.join(dir, 'connectors-reads.jsonl'), version: 'test' }]);
  // How the process is forked: no arguments, no environment of our own, nothing with the key.
  assert.deepEqual(WORKER_FORK.args, []);
  assert.ok(!('env' in WORKER_FORK.options));
  assert.ok(!JSON.stringify(WORKER_FORK).includes(key));
  w.reply({ type: 'listening', port: CONNECTORS_PORT });
  assert.deepEqual(r.manager.state, { status: 'on', port: CONNECTORS_PORT });
  // A new meetings folder is sent; turning it off stops the worker.
  r.s.folder = path.join(dir, 'Elsewhere');
  r.manager.apply();
  assert.deepEqual(w.sent.at(-1), { type: 'root', root: path.join(dir, 'Elsewhere') });
  assert.equal(r.manager.newKey(), true);
  assert.deepEqual(w.sent.at(-1), { type: 'key', key: r.keys.load() });
  assert.notEqual(r.keys.load(), key);
  r.s.enabled = false;
  r.manager.apply();
  assert.deepEqual(w.sent.at(-1), { type: 'stop' });
  assert.deepEqual(r.manager.state, { status: 'off' });
});

test('connectors manager: port taken means no other port, a new key and an error in the tray', (t) => {
  const dir = tempDir(t);
  const r = managerRig(dir);
  r.manager.apply();
  r.workers[0].spawn();
  const oldKey = r.keys.load();
  r.workers[0].reply({ type: 'error', code: 'port-taken', message: 'in use' });
  assert.equal(r.manager.state.status, 'error');
  assert.match((r.manager.state as { message: string }).message, /47821 is in use/);
  assert.notEqual(r.keys.load(), oldKey, 'a new key was made');
  assert.deepEqual(r.workers[0].sent.at(-1), { type: 'stop' });
  // Still on in Settings, but it doesn't keep retrying (or try another port) until turned off and on.
  r.manager.apply();
  assert.equal(r.workers.length, 1);
  assert.ok(r.workers[0].sent.filter((m) => m.type === 'start').every((m) => m.type === 'start' && m.port === CONNECTORS_PORT));
  const items = connectorItems({ enabled: () => true, state: () => r.manager.state, notice: () => null, toggle() {}, copySetup() {}, newKey() {} });
  assert.ok(items.some((i) => i.enabled === false && /47821/.test(String(i.label))));
  r.s.enabled = false;
  r.manager.apply();
  r.s.enabled = true;
  r.manager.apply();
  assert.equal(r.workers.length, 2);
});

test('connectors worker: a taken port is reported, not hopped', async (t) => {
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen({ host: '127.0.0.1', port: 0 }, resolve));
  t.after(() => blocker.close());
  const port = (blocker.address() as net.AddressInfo).port;
  const dir = tempDir(t);
  const posted: FromWorker[] = [];
  const worker = connectorWorker((m) => posted.push(m));
  await worker.handle({ type: 'start', root: dir, key: KEY, salt: 's', port, logFile: path.join(dir, 'log.jsonl'), version: 'test' });
  assert.deepEqual(posted, [{ type: 'error', code: 'port-taken', message: `Port ${port} is in use by another program.` }]);
  // And when free, it listens on exactly that port.
  const free = connectorWorker((m) => posted.push(m));
  await free.handle({ type: 'start', root: dir, key: KEY, salt: 's', port: 0, logFile: path.join(dir, 'log.jsonl'), version: 'test' });
  assert.equal(posted.at(-1)?.type, 'listening');
  await free.handle({ type: 'stop' });
  assert.equal(posted.at(-1)?.type, 'stopped');
});

// ---- Key, copy, tray, setting ----

test('connectors key: a fresh install has no key file; the first one is encrypted on disk', (t) => {
  const dir = tempDir(t);
  const keys = new KeyStore(dir, new FakeCipher());
  assert.equal(keys.load(), null);
  assert.equal(existsSync(path.join(dir, KEY_FILE)), false);
  const key = keys.loadOrCreate();
  assert.ok(existsSync(path.join(dir, KEY_FILE)));
  assert.ok(!readFileSync(path.join(dir, KEY_FILE), 'utf8').includes(key), 'the key is not saved in plain text');
  assert.equal(keys.loadOrCreate(), key);
  const noSecureStorage = new FakeCipher();
  noSecureStorage.ok = false;
  assert.throws(() => new KeyStore(tempDir(t), noSecureStorage).create(), /Secure storage/);
});

test('connectors copy: the setup command is marked private and as Updraft\'s own (clipboard history skips it)', async (t) => {
  assert.equal(claudeSetupCommand('abc'), 'claude mcp add --scope user --transport http updraft http://127.0.0.1:47821/mcp --header "Authorization: Bearer abc"');
  assert.deepEqual(Object.keys(privateMarkers('win32')).sort(), ['CanIncludeInClipboardHistory', 'CanUploadToCloudClipboard', 'ExcludeClipboardContentFromMonitorProcessing']);
  assert.deepEqual([...privateMarkers('win32').CanIncludeInClipboardHistory], [0, 0, 0, 0]);
  assert.deepEqual(Object.keys(privateMarkers('darwin')), ['org.nspasteboard.ConcealedType']);
  // Through Updraft's clipboard history, with the in-memory test clipboard.
  let s: Settings = makeSettings();
  const clip = new FakeClipboard();
  const service = new ClipboardService({
    platform: clip,
    store: new ClipStore({ dir: tempDir(t), cipher: new FakeCipher() }),
    settings: { get: () => s, update: (p) => (s = { ...s, ...p }) },
    otherShortcuts: () => [],
    hideWindows: () => {},
    notify: () => {},
  });
  service.start();
  t.after(() => service.stop());
  const text = claudeSetupCommand(KEY);
  const written: Record<string, string | Blob>[] = [];
  const ok = await copyPrivately(text, {
    platform: 'win32',
    markOwn: (x) => service.ignoreText(x),
    write: async (entries) => {
      written.push(entries);
      clip.copy({ text: String(entries['text/plain']) });
    },
  });
  assert.equal(ok, true);
  assert.equal(written.length, 1, 'text and markers go in one write');
  assert.ok(rawFormat('ExcludeClipboardContentFromMonitorProcessing') in written[0]);
  assert.ok(rawFormat('CanIncludeInClipboardHistory') in written[0]);
  assert.ok(rawFormat('CanUploadToCloudClipboard') in written[0]);
  await sleep(200);
  assert.equal(service.view().items.length, 0);
  assert.equal(service.skipped.own, 1);
});

test('connectors tray: a check mark; copy and new key only while on', () => {
  const labels = (enabled: boolean, status: 'off' | 'on') =>
    connectorItems({ enabled: () => enabled, state: () => (status === 'on' ? { status, port: 1 } : { status }), notice: () => null, toggle() {}, copySetup() {}, newKey() {} })
      .filter((i) => i.type !== 'separator')
      .map((i) => `${i.label}${i.type === 'checkbox' ? (i.checked ? ' [x]' : ' [ ]') : ''}`);
  assert.deepEqual(labels(false, 'off'), ['Connectors (Claude Code) [ ]']);
  assert.deepEqual(labels(true, 'on'), ['Connectors (Claude Code) [x]', 'Copy Claude Code setup', 'Make a new key']);
});

test('connectors setting: off by default, and only a real true turns it on', () => {
  assert.equal(DEFAULT_SETTINGS.connectorsEnabled, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, connectorsEnabled: 'yes' as unknown as boolean }).connectorsEnabled, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, connectorsEnabled: true }).connectorsEnabled, true);
});

// ---- Review fixes ----

test('connectors cloud check: real Windows file with an accented name is asked about correctly', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = path.join(tempDir(t), 'réunión ñandú');
  mkdirSync(dir);
  const file = path.join(dir, 'réunión.md');
  writeFileSync(file, 'tiny');
  const probe = new FileProbe();
  const [state] = await probe.probe([file]);
  assert.equal(state?.cloudOnly, false, 'a local accented file must not look cloud-only');
  assert.equal(probe.attributeCalls, 1, 'the small file was asked about');
});

test('connectors cloud check: a failing attribute call is made once, then cached as cloud-only until the retry time', async (t) => {
  const root = path.join(tempDir(t), 'Meetings');
  meeting(root, 'a', { title: 'A', startedAt: '2026-11-01T00:00:00Z', transcript: 'small' });
  const file = path.join(root, 'a', 'transcript.md');
  let now = 0;
  let calls = 0;
  const probe = new FileProbe({
    platform: 'win32',
    stat: async (f) => {
      const s = await realProbeDeps.stat(f);
      return s && { size: s.size, blocks: 0, mtimeMs: s.mtimeMs, isFile: () => s.isFile() };
    },
    attributes: async (files) => {
      calls++;
      await sleep(20);
      return files.map(() => NaN);
    },
    now: () => now,
  });
  // Many at once (like the hammer): one PowerShell call between them.
  const states = await Promise.all(Array.from({ length: 10 }, () => probe.probe([file])));
  assert.ok(states.every(([s]) => s?.cloudOnly === true));
  assert.equal(calls, 1);
  for (let i = 0; i < 5; i++) assert.equal((await probe.probe([file]))[0]?.cloudOnly, true);
  assert.equal(calls, 1, 'not asked again on every probe');
  now += ATTRIBUTE_RETRY_MS;
  await probe.probe([file]);
  assert.equal(calls, 2, 'asked again after the retry time');
});

test('connectors: links inside a meeting folder are never followed', async (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'Meetings');
  mkdirSync(root);
  writeFileSync(path.join(dir, 'outside-secret.md'), 'outside secret banana');
  const folder = meeting(root, '2026-11-01 10-00 Linked', { title: 'Linked', startedAt: '2026-11-01T10:00:00.000Z', notes: 'real notes' });
  try {
    symlinkSync(path.join(dir, 'outside-secret.md'), path.join(folder, 'transcript.md'), 'file');
  } catch {
    t.skip('this PC does not allow making file links (Windows needs Developer Mode)');
    return;
  }
  const index = new MeetingIndex({ root });
  const server = new ConnectorServer({ port: 0, key: KEY, index, log: new ReadLog(null) });
  const port = await server.start();
  t.after(() => server.stop());
  const search = resultOf(await call(port, 'search_meetings', { query: 'banana' }));
  assert.equal(search.results.length, 0);
  const get = await call(port, 'get_transcript', { id: '2026-11-01 10-00 Linked' });
  assert.equal(get.json.result.isError, true);
  assert.doesNotMatch(get.body, /banana/);
  assert.ok(!index.readLog.some((f) => f.endsWith('transcript.md')));
});

test('connectors: a transcript.md that is not a plain file is never read', async (t) => {
  const root = path.join(tempDir(t), 'Meetings');
  const folder = meeting(root, '2026-11-01 10-00 Odd', { title: 'Odd', startedAt: '2026-11-01T10:00:00.000Z' });
  mkdirSync(path.join(folder, 'transcript.md'));
  writeFileSync(path.join(folder, 'transcript.md', 'inside.txt'), 'hidden banana');
  await assert.rejects(readPlainFile(path.join(folder, 'transcript.md'), 1e6), /not a plain file/);
  const index = new MeetingIndex({ root });
  await index.refresh();
  assert.equal(index.list()[0].docs.transcript.kind, 'none');
  await assert.rejects(index.readDoc('2026-11-01 10-00 Odd', 'transcript'), /no transcript yet/);
});

test('connectors tools: a transcript over the file size limit is refused with a clear message', async (t) => {
  const root = path.join(tempDir(t), 'Meetings');
  meeting(root, '2026-11-01 10-00 Huge', { title: 'Huge', startedAt: '2026-11-01T10:00:00.000Z', transcript: 'x'.repeat(5000) });
  const index = new MeetingIndex({ root, maxFileBytes: 1000 });
  const server = new ConnectorServer({ port: 0, key: KEY, index, log: new ReadLog(null) });
  const port = await server.start();
  t.after(() => server.stop());
  const r = await call(port, 'get_transcript', { id: '2026-11-01 10-00 Huge' });
  assert.equal(r.json.result.isError, true);
  assert.match(r.json.result.content[0].text, /too big/);
});

test('connectors copy: if the private copy fails, nothing is copied and the tray says so', async () => {
  const written: unknown[] = [];
  const ok = await copyPrivately('secret', {
    platform: 'win32',
    markOwn: () => {},
    write: async (entries) => {
      written.push(entries);
      throw new Error('no raw formats');
    },
  });
  assert.equal(ok, false);
  assert.equal(written.length, 1, 'only the one marked attempt; no plain-text fallback');
  const items = connectorItems({ enabled: () => true, state: () => ({ status: 'on', port: 1 }), notice: () => PRIVATE_COPY_FAILED, toggle() {}, copySetup() {}, newKey() {} });
  assert.ok(items.some((i) => i.enabled === false && i.label === "Couldn't copy privately. Try again."));
});

test("connectors read log: meeting-ID hashes use this install's salt, which survives a new key", async (t) => {
  const dir = tempDir(t);
  const keys = new KeyStore(dir, new FakeCipher());
  assert.equal(keys.salt(), null);
  keys.loadOrCreate();
  const salt = keys.salt()!;
  assert.ok(salt.length >= 32);
  assert.ok(!readFileSync(keys.file, 'utf8').includes(salt), 'the salt is not saved in plain text');
  keys.create();
  assert.equal(keys.salt(), salt);
  const file = path.join(dir, 'reads.jsonl');
  await new ReadLog(file, salt).record('claude-code/2', 'get_transcript', ['m1']);
  const line = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(line.ids, [shortHash('m1', salt)]);
  assert.notEqual(line.ids[0], shortHash('m1'));
});
