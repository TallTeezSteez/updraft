import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { isConnectionError, WhisperServerProvider } from '../main/stt/whisper-server';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { normalizeSettings } from '../main/settings';
import { tempDir } from './helpers';

// R1-R2: with retryOnCrash on, a dictation survives the speech engine dying mid-request (one resend).

type Mode = 'crash-once' | 'crash-always' | 'http-500' | 'reset-once';

/**
 * A stand-in whisper-server (a Node script) that answers like the real one. Each real /inference call (not the
 * warm-up) is counted in a file, so the count survives restarts. "crash" modes drop the connection and exit, like
 * a real engine crash; "reset-once" drops the connection but keeps running.
 */
function fakeEngine(t: TestContext, mode: Mode): { dir: string; calls(): number; starts(): number } {
  const dir = tempDir(t);
  mkdirSync(path.join(dir, 'metal', 'Release'), { recursive: true });
  mkdirSync(path.join(dir, 'models'));
  writeFileSync(path.join(dir, 'models', 'ggml-base.en.bin'), 'x');
  const callsFile = path.join(dir, 'calls');
  const startsFile = path.join(dir, 'starts');
  const script = `#!${process.execPath}
const fs = require('node:fs');
const http = require('node:http');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
fs.appendFileSync(${JSON.stringify(startsFile)}, 'x');
http.createServer((req, res) => {
  if (req.method === 'GET') return res.end('ok');
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (Buffer.concat(chunks).includes('warmup.wav')) return res.end('{"text":""}');
    fs.appendFileSync(${JSON.stringify(callsFile)}, 'x');
    const n = fs.readFileSync(${JSON.stringify(callsFile)}, 'utf8').length;
    const mode = ${JSON.stringify(mode)};
    if (mode === 'http-500') { res.statusCode = 500; return res.end('boom'); }
    if (mode === 'crash-always' || (mode === 'crash-once' && n === 1)) { req.socket.destroy(); process.exit(1); }
    if (mode === 'reset-once' && n === 1) return req.socket.destroy();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ text: ' hello there' }));
  });
}).listen(port, '127.0.0.1');
`;
  const exe = path.join(dir, 'metal', 'Release', 'whisper-server');
  writeFileSync(exe, script);
  chmodSync(exe, 0o755);
  const count = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8').length : 0);
  return { dir, calls: () => count(callsFile), starts: () => count(startsFile) };
}

const skip = process.platform === 'win32' ? 'uses a script as the engine' : false;

/** Runs fn with console.warn/error captured (the engine's exit is logged as an error). */
async function quietly<T>(fn: () => Promise<T>): Promise<{ result: T | undefined; error: unknown; warns: string[] }> {
  const warn = console.warn;
  const error = console.error;
  const warns: string[] = [];
  console.warn = (...a: unknown[]) => warns.push(a.join(' '));
  console.error = () => {};
  try {
    return { result: await fn(), error: undefined, warns };
  } catch (err) {
    return { result: undefined, error: err, warns };
  } finally {
    console.warn = warn;
    console.error = error;
  }
}

function engine(t: TestContext, dir: string, retryOnCrash?: boolean): WhisperServerProvider {
  const e = new WhisperServerProvider({ dir, model: 'base.en', language: 'en', threads: 1, retryOnCrash });
  t.after(() => e.stop());
  return e;
}

const wav = Buffer.from('RIFF fake audio');

test('retry on: the engine dies mid-request, restarts, and the same audio is sent once more', { skip, timeout: 30_000 }, async (t) => {
  const fake = fakeEngine(t, 'crash-once');
  const stt = engine(t, fake.dir, true);
  const { result, error, warns } = await quietly(() => stt.transcribe(wav));
  assert.equal(error, undefined);
  assert.equal(result?.text, 'hello there');
  assert.equal(fake.calls(), 2, 'exactly two requests');
  assert.equal(fake.starts(), 2, 'the engine was restarted');
  const retryLines = warns.filter((w) => w.includes('restarted and resent once'));
  assert.equal(retryLines.length, 1);
  assert.doesNotMatch(retryLines[0], /hello/, 'no transcript text in the log');
});

test('retry on: a dropped connection with the engine still running is resent once', { skip, timeout: 30_000 }, async (t) => {
  const fake = fakeEngine(t, 'reset-once');
  const stt = engine(t, fake.dir, true);
  const { result, error } = await quietly(() => stt.transcribe(wav));
  assert.equal(error, undefined);
  assert.equal(result?.text, 'hello there');
  assert.equal(fake.calls(), 2);
});

test('retry on: failing twice throws, with no third try', { skip, timeout: 30_000 }, async (t) => {
  const fake = fakeEngine(t, 'crash-always');
  const stt = engine(t, fake.dir, true);
  const { error } = await quietly(() => stt.transcribe(wav));
  assert.ok(error instanceof Error);
  assert.equal(fake.calls(), 2);
});

test('retry on: an HTTP 500 answer is not resent', { skip, timeout: 30_000 }, async (t) => {
  const fake = fakeEngine(t, 'http-500');
  const stt = engine(t, fake.dir, true);
  const { error } = await quietly(() => stt.transcribe(wav));
  assert.match(String(error), /HTTP 500/);
  assert.equal(fake.calls(), 1);
});

test('retry off: a crash mid-request fails the dictation as before', { skip, timeout: 30_000 }, async (t) => {
  const fake = fakeEngine(t, 'crash-once');
  const stt = engine(t, fake.dir);
  const { error, warns } = await quietly(() => stt.transcribe(wav));
  assert.ok(error instanceof Error);
  assert.equal(fake.calls(), 1);
  assert.equal(warns.filter((w) => w.includes('resent')).length, 0);
});

test('connection errors are told apart from timeouts and HTTP answers', () => {
  const fetchFailed = new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
  assert.equal(isConnectionError(fetchFailed), true);
  assert.equal(isConnectionError(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' })), true);
  assert.equal(isConnectionError(new Error('socket hang up')), true);
  assert.equal(isConnectionError(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), false);
  assert.equal(isConnectionError(new TypeError('fetch failed', { cause: new DOMException('timeout', 'TimeoutError') })), false);
  assert.equal(isConnectionError(new Error('whisper-server HTTP 500: boom')), false);
  assert.equal(isConnectionError('fetch failed'), false);
});

test('whisperRetryOnCrash is on by default, a bad saved value falls back to on, and false stays off', () => {
  assert.equal(DEFAULT_SETTINGS.whisperRetryOnCrash, true);
  const bad = { ...DEFAULT_SETTINGS, whisperRetryOnCrash: 'yes' as unknown as boolean };
  assert.equal(normalizeSettings(bad).whisperRetryOnCrash, true);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, whisperRetryOnCrash: false }).whisperRetryOnCrash, false);
});
