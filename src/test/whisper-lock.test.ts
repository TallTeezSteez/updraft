import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { WhisperServerProvider } from '../main/stt/whisper-server';
import { encodeWav } from '../main/wav';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'updraft-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A stand-in engine: answers every request on its port and counts them. */
function fakeEngine(t: TestContext) {
  const dir = tempDir(t);
  const hits = path.join(dir, 'hits.txt');
  const args = path.join(dir, 'args.json');
  writeFileSync(hits, '');
  const program = path.join(dir, 'engine.js');
  writeFileSync(program, `
const fs = require('fs'), http = require('http');
const argv = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(args)}, JSON.stringify(argv));
const port = Number(argv[argv.indexOf('--port') + 1]);
http.createServer((req, res) => { fs.appendFileSync(${JSON.stringify(hits)}, req.method + ' ' + req.url + '\\n'); res.setHeader('Content-Type', 'application/json'); res.end('{"text":"from the engine"}'); })
  .listen(port, '127.0.0.1');
`);
  const exe = path.join(dir, 'metal', 'Release', 'whisper-server');
  mkdirSync(path.dirname(exe), { recursive: true });
  writeFileSync(exe, `#!/bin/sh\nexec "${process.execPath}" "${program}" "$@"\n`);
  chmodSync(exe, 0o755);
  mkdirSync(path.join(dir, 'models'));
  writeFileSync(path.join(dir, 'models', 'ggml-base.en.bin'), 'not a real model');
  return { dir, hits: () => readFileSync(hits, 'utf8').split('\n').filter(Boolean), args: () => JSON.parse(readFileSync(args, 'utf8')) as string[] };
}
const skip = process.platform === 'win32' ? 'uses a shell script' : false;

test('each launch gets its own secret path, and every request uses it', { skip, timeout: 20_000 }, async (t) => {
  const e = fakeEngine(t);
  const engine = new WhisperServerProvider({ dir: e.dir, model: 'base.en', language: 'en', threads: 1 });
  t.after(() => engine.stop());
  const result = await engine.transcribe(encodeWav(Buffer.alloc(32_000), 16_000));
  assert.equal(result.text, 'from the engine');
  const args = e.args();
  const secret = args[args.indexOf('--request-path') + 1];
  assert.match(secret, /^\/[0-9a-f]{32}$/);
  assert.ok(e.hits().length >= 2);
  for (const hit of e.hits()) assert.ok(hit.split(' ')[1].startsWith(`${secret}/`), hit);
});

test('real Whisper: routes answer only behind the secret path, and it still transcribes', { skip: process.env.UPDRAFT_WHISPER_TEST !== '1', timeout: 3 * 60_000 }, async (t) => {
  const engine = new WhisperServerProvider({ model: 'base.en', language: 'en', threads: 2 });
  t.after(() => engine.stop());
  const { text } = await engine.transcribe(encodeWav(Buffer.alloc(32_000), 16_000));
  assert.equal(typeof text, 'string');
  const base = (engine as unknown as { baseUrl: string }).baseUrl;
  const { origin } = new URL(base);
  assert.equal((await fetch(`${base}/health`)).status, 200);
  for (const route of ['/', '/health']) assert.equal((await fetch(origin + route)).status, 404, route);
  const form = new FormData();
  form.append('model', '/nonexistent');
  for (const route of ['/load', '/inference']) assert.equal((await fetch(origin + route, { method: 'POST', body: form })).status, 404, route);
  assert.equal((await fetch(`${base}/health`)).status, 200, 'the engine is still up afterwards');
});
