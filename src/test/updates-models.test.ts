import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { downloadVerified, DownloadError, plainDownloadError } from '../main/download';
import { CATALOG, catalogFor, itemSizeMb } from '../main/models/catalog';
import { ModelService, type ModelDeps } from '../main/models/service';
import { judgeNvidia, nvidiaMessage, parseNvidiaSmi } from '../main/platform/win/nvidia';
import { allowedInstallerUrl, DEFAULT_FEED, feedFrom, isLoopback, manifestName, UpdateService, WINDOWS_INSTALLER_ARGS, type UpdateDeps } from '../main/updates/service';
import { WhisperServerProvider } from '../main/stt/whisper-server';
import { modelLabel, recommendModel } from '../shared/models';
import { compareVersions, parseManifest, type UpdateState } from '../shared/updates';

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'updraft-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A real local web server, so downloads run for real without the internet. */
async function server(t: TestContext, routes: Record<string, { status?: number; body?: Buffer | string; cutOff?: boolean }>): Promise<string> {
  const s = http.createServer((req, res) => {
    const r = routes[req.url ?? ''];
    if (!r) return void res.writeHead(404).end();
    if (r.cutOff) {
      res.writeHead(200, { 'Content-Length': '1000000' });
      res.write('partial');
      setTimeout(() => res.destroy(), 20);
      return;
    }
    res.writeHead(r.status ?? 200).end(r.body ?? '');
  });
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  t.after(() => void s.close());
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

test('a good download arrives whole, and progress adds up', async (t) => {
  const dir = tempDir(t);
  const body = Buffer.alloc(300_000, 7);
  const base = await server(t, { '/f': { body } });
  let seen = 0;
  await downloadVerified({ url: `${base}/f`, dest: path.join(dir, 'a', 'f'), sha256: sha(body), onBytes: (n) => (seen += n) });
  assert.deepEqual(readFileSync(path.join(dir, 'a', 'f')), body);
  assert.equal(seen, body.length);
  assert.equal(existsSync(path.join(dir, 'a', 'f.partial')), false);
});

test('a damaged download never appears, and anything already there stays', async (t) => {
  const dir = tempDir(t);
  const base = await server(t, { '/f': { body: 'tampered' } });
  const dest = path.join(dir, 'f');
  writeFileSync(dest, 'the good old one');
  await assert.rejects(downloadVerified({ url: `${base}/f`, dest, sha256: sha('expected') }), (e: DownloadError) => e.kind === 'damaged');
  assert.equal(readFileSync(dest, 'utf8'), 'the good old one');
  assert.equal(existsSync(`${dest}.partial`), false);
  assert.match(plainDownloadError(new DownloadError('damaged', 'x')), /damaged.*Nothing changed/);
});

test('a dropped connection, a missing file and a cancel each fail cleanly', async (t) => {
  const dir = tempDir(t);
  const base = await server(t, { '/cut': { cutOff: true }, '/slow': { cutOff: true } });
  const dest = path.join(dir, 'f');
  await assert.rejects(downloadVerified({ url: `${base}/cut`, dest, sha256: sha('x') }), (e: DownloadError) => e.kind === 'network');
  await assert.rejects(downloadVerified({ url: `${base}/nope`, dest, sha256: sha('x') }), (e: DownloadError) => e.kind === 'server');
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(downloadVerified({ url: `${base}/slow`, dest, sha256: sha('x'), signal: abort.signal }), (e: DownloadError) => e.kind === 'cancelled');
  assert.equal(existsSync(dest), false);
  assert.equal(existsSync(`${dest}.partial`), false);
});

test('versions compare as numbers, and nothing odd is ever offered', () => {
  assert.ok(compareVersions('0.10.0', '0.9.9') > 0);
  assert.ok(compareVersions('1.0.0', '0.99.99') > 0);
  assert.equal(compareVersions('0.6.0', '0.6.0'), 0);
  assert.ok(compareVersions('0.5.0', '0.6.0') < 0);
  assert.ok(compareVersions('nonsense', '0.5.0') < 0);
  assert.ok(compareVersions('0.6.0-beta', '0.5.0') < 0);
});

const goodManifest = { version: '9.0.0', notes: 'New things', file: 'Updraft-9.0.0-arm64.dmg', sha256: 'a'.repeat(64), size: 1000 };

test('a version file is only trusted when everything in it looks right', () => {
  const allowed = (u: string) => u.startsWith('https://ok/');
  const parse = (m: object) => parseManifest(JSON.stringify(m), allowed);
  const url = 'https://ok/x.dmg';
  assert.equal(parse({ ...goodManifest, url })?.version, '9.0.0');
  assert.equal(parseManifest('not json', allowed), null);
  assert.equal(parse({ ...goodManifest, url: 'https://evil/x.dmg' }), null, 'wrong host');
  assert.equal(parse({ ...goodManifest, url, sha256: 'short' }), null, 'bad hash');
  assert.equal(parse({ ...goodManifest, url, file: '../../evil' }), null, 'path in the file name');
  assert.equal(parse({ ...goodManifest, url, file: '.hidden' }), null);
  assert.equal(parse({ ...goodManifest, url, version: 'latest' }), null);
  assert.equal(parse({ ...goodManifest, url, size: 0 }), null);
  assert.equal(parse({ ...goodManifest, url, notes: 'x'.repeat(9000) })?.notes.length, 5000);
});

test('updates only come from the releases repo, and a test address must be this computer', () => {
  assert.equal(feedFrom({}), DEFAULT_FEED);
  assert.equal(feedFrom({ UPDRAFT_UPDATE_FEED: 'https://evil.example/feed' }), DEFAULT_FEED);
  assert.equal(feedFrom({ UPDRAFT_UPDATE_FEED: 'http://10.0.0.5:8977' }), DEFAULT_FEED);
  assert.equal(feedFrom({ UPDRAFT_UPDATE_FEED: 'http://127.0.0.1:8977/' }), 'http://127.0.0.1:8977');
  assert.equal(isLoopback('https://127.0.0.1/x'), false);
  const releases = 'https://github.com/TallTeezSteez/updraft/releases/download/v9.0.0/x.dmg';
  assert.equal(allowedInstallerUrl(releases, DEFAULT_FEED), true);
  assert.equal(allowedInstallerUrl('https://github.com/someone-else/repo/releases/download/v1/x.dmg', DEFAULT_FEED), false);
  assert.equal(allowedInstallerUrl('http://127.0.0.1:1/x.dmg', DEFAULT_FEED), false);
  assert.equal(allowedInstallerUrl(releases, 'http://127.0.0.1:8977'), false);
  assert.equal(manifestName('darwin'), 'latest-mac.json');
  assert.equal(manifestName('win32'), 'latest-windows.json');
});

function updateRig(t: TestContext, feed: string, over: Partial<UpdateDeps> = {}) {
  const log: string[] = [];
  const states: UpdateState[] = [];
  const service = new UpdateService({
    currentVersion: '0.5.0',
    platform: 'darwin',
    feed,
    folder: path.join(tempDir(t), 'updates'),
    installed: true,
    notify: (s) => states.push(s),
    runInstaller: (f) => log.push(`install ${path.basename(f)}`),
    openDisk: async (f) => {
      log.push(`open ${path.basename(f)}`);
      return '';
    },
    quit: () => log.push('quit'),
    ...over,
  });
  return { service, log, states };
}

const withUrl = (base: string, m: object = goodManifest) => JSON.stringify({ ...m, url: `${base}/x` });

test('Check says up to date when nothing newer exists, or nothing is posted yet', async (t) => {
  const none = updateRig(t, await server(t, {}));
  assert.deepEqual(await none.service.check(), { stage: 'up-to-date', version: '0.5.0' });
  const base = await server(t, {});
  const same = await server(t, { '/latest-mac.json': { body: JSON.stringify({ ...goodManifest, version: '0.5.0', url: `${base}/x` }) } });
  assert.equal((await updateRig(t, same).service.check()).stage, 'up-to-date');
});

test('nothing happens until asked: Check only checks, and shows what is new', async (t) => {
  const payload = Buffer.alloc(5000, 1);
  const base = await server(t, {});
  const feed = await server(t, { '/latest-mac.json': { body: withUrl(base, { ...goodManifest, sha256: sha(payload), size: payload.length }) } });
  const r = updateRig(t, feed);
  assert.deepEqual(await r.service.check(), { stage: 'available', version: '9.0.0', notes: 'New things', sizeMb: 0 });
  assert.deepEqual(r.log, [], 'nothing was downloaded, opened or installed');
});

test('on a Mac: downloads, verifies, opens the disk, and quits only when asked', async (t) => {
  const payload = Buffer.alloc(5000, 1);
  const feed = await server(t, { '/x': { body: payload }, '/latest-mac.json': { body: 'later' } });
  const r = updateRig(t, feed, { fetch: (url, init) => (url.endsWith('.json') ? Promise.resolve(new Response(withUrl(feed, { ...goodManifest, sha256: sha(payload), size: payload.length }))) : fetch(url, init)) });
  await r.service.check();
  const done = await r.service.download();
  assert.equal(done.stage, 'disk-open');
  assert.deepEqual(r.log, ['open Updraft-9.0.0-arm64.dmg']);
  assert.ok(r.states.some((s) => s.stage === 'downloading' && s.percent === 100));
  r.service.quitForUpdate();
  assert.deepEqual(r.log.at(-1), 'quit');
});

test('on Windows: installs only after you confirm, then quits, with the quiet options', async (t) => {
  const payload = Buffer.alloc(100, 2);
  const m = { ...goodManifest, file: 'Updraft-Setup-9.0.0.exe', sha256: sha(payload), size: payload.length };
  const feed = await server(t, { '/x': { body: payload } });
  const r = updateRig(t, feed, { platform: 'win32', fetch: (url, init) => (url.endsWith('latest-windows.json') ? Promise.resolve(new Response(withUrl(feed, m))) : fetch(url, init)) });
  await r.service.check();
  assert.equal((await r.service.download()).stage, 'ready-to-install');
  assert.deepEqual(r.log, [], 'waits for you');
  r.service.install();
  assert.deepEqual(r.log, ['install Updraft-Setup-9.0.0.exe', 'quit']);
  assert.deepEqual(WINDOWS_INSTALLER_ARGS, ['/S', '--updated', '--force-run']);
});

test('if the installer cannot start, Updraft keeps running and says so', async (t) => {
  const payload = Buffer.alloc(100, 2);
  const m = { ...goodManifest, file: 'U.exe', sha256: sha(payload), size: payload.length };
  const feed = await server(t, { '/x': { body: payload } });
  const quit: string[] = [];
  const r = updateRig(t, feed, {
    platform: 'win32',
    fetch: (url, init) => (url.endsWith('.json') ? Promise.resolve(new Response(withUrl(feed, m))) : fetch(url, init)),
    runInstaller: () => {
      throw new Error('blocked');
    },
    quit: () => quit.push('quit'),
  });
  await r.service.check();
  await r.service.download();
  const s = r.service.install();
  assert.equal(s.stage, 'error');
  assert.match((s as { message: string }).message, /nothing changed/);
  assert.deepEqual(quit, []);
});

test('failures leave you on the current version and explain it plainly', async (t) => {
  const r = updateRig(t, 'http://127.0.0.1:9');
  const offline = await r.service.check();
  assert.equal(offline.stage, 'error');
  assert.match((offline as { message: string }).message, /internet connection.*current version/);
  const garbled = updateRig(t, await server(t, { '/latest-mac.json': { body: 'not a version file' } }));
  assert.match(((await garbled.service.check()) as { message: string }).message, /didn't look right/);
  const payload = Buffer.alloc(100, 3);
  const feed = await server(t, { '/x': { body: 'damaged' } });
  const bad = updateRig(t, feed, { fetch: (url, init) => (url.endsWith('.json') ? Promise.resolve(new Response(withUrl(feed, { ...goodManifest, sha256: sha(payload), size: 100 }))) : fetch(url, init)) });
  await bad.service.check();
  const failed = await bad.service.download();
  assert.equal(failed.stage, 'error');
  assert.match((failed as { message: string }).message, /damaged.*current version/);
  assert.deepEqual(bad.log, [], 'nothing was opened');
});

test('a development copy can check, but never installs', async (t) => {
  const feed = await server(t, {});
  const r = updateRig(t, feed, { installed: false, fetch: (url) => Promise.resolve(new Response(url.endsWith('.json') ? withUrl(feed) : '')) });
  await r.service.check();
  assert.match(((await r.service.download()) as { message: string }).message, /Only the installed app/);
});

test('every download is pinned, on the expected sites, and the hashes match the setup scripts', () => {
  const scripts = ['setup-whisper.mjs', 'setup-live.mjs'].map((f) => readFileSync(path.join(__dirname, '..', '..', 'scripts', f), 'utf8')).join('\n');
  for (const item of CATALOG) {
    for (const f of item.files) {
      assert.match(f.sha256, /^[a-f0-9]{64}$/, f.to);
      assert.ok(scripts.includes(f.sha256), `${f.to} differs from the setup scripts`);
      assert.match(f.url, /^https:\/\/(huggingface\.co|files\.pythonhosted\.org|github\.com)\//, f.url);
      assert.doesNotMatch(f.url, /\/resolve\/main\//, `${f.url} should name a fixed commit`);
    }
  }
});

test('the names you asked for, with Nemotron on the page and NVIDIA only on Windows', () => {
  const names = (p: NodeJS.Platform) => Object.fromEntries(catalogFor(p).map((i) => [i.name, i.technical]));
  assert.deepEqual(names('darwin'), {
    Fast: 'base.en',
    Balanced: 'small.en',
    Accurate: 'large-v3-turbo-q5_0',
    'Fast, any language': 'base',
    'Balanced, any language': 'small',
    'Live Preview': 'NVIDIA Nemotron Speech Streaming',
    'Speaker Labels': 'NVIDIA Nemotron-3 Diarization',
    'Live Preview, other languages': 'NVIDIA Nemotron 3.5 ASR Streaming (multilingual)',
    'Fluid Speech Pro (fast)': 'Fluid Speech Pro by FluidVoice (Parakeet TDT, int8)',
  });
  assert.ok(catalogFor('win32').some((i) => i.id === 'nvidia-speed'));
  assert.ok(itemSizeMb(catalogFor('win32').find((i) => i.id === 'nvidia-speed')!) > 1500);
});

test('the best model fits the computer', () => {
  const mac = { platform: 'darwin', arch: 'arm64', ramGb: 32, cores: 10, nvidiaMemoryMb: null };
  assert.equal(recommendModel(mac).id, 'large-v3-turbo-q5_0');
  assert.equal(recommendModel({ ...mac, ramGb: 4 }).id, 'small.en');
  const pc = { platform: 'win32', arch: 'x64', ramGb: 32, cores: 24, nvidiaMemoryMb: null };
  assert.equal(recommendModel({ ...pc, nvidiaMemoryMb: 12000 }).id, 'large-v3-turbo-q5_0');
  assert.equal(recommendModel({ ...pc, nvidiaMemoryMb: 2000 }).id, 'small.en');
  assert.equal(recommendModel(pc).id, 'small.en');
  assert.equal(recommendModel({ ...pc, ramGb: 8, cores: 4 }).id, 'base.en');
});

test('NVIDIA drivers are judged plainly, and every problem falls back to the processor', () => {
  const smi = parseNvidiaSmi('NVIDIA GeForce RTX 4090, 581.15, 24564\r\n');
  assert.deepEqual(smi, { card: 'NVIDIA GeForce RTX 4090', driver: '581.15', memoryMb: 24564 });
  assert.equal(parseNvidiaSmi(''), null);
  assert.equal(judgeNvidia(smi, null).state, 'ready');
  assert.equal(judgeNvidia({ card: 'C', driver: '560.10', memoryMb: 8000 }, null).state, 'engine-only');
  assert.equal(judgeNvidia({ card: 'C', driver: '531.00', memoryMb: 8000 }, null).state, 'too-old');
  assert.equal(judgeNvidia(null, 'NVIDIA GTX 1080').state, 'no-driver');
  assert.equal(judgeNvidia(null, null).state, 'none');
  assert.equal(nvidiaMessage({ state: 'none' }), null);
  assert.match(nvidiaMessage(judgeNvidia(null, 'NVIDIA GTX 1080')) ?? '', /needs NVIDIA's driver.*use the processor/);
  assert.match(nvidiaMessage(judgeNvidia({ card: 'C', driver: '531.00', memoryMb: 1 }, null)) ?? '', /too old.*use the processor/);
  assert.match(nvidiaMessage(judgeNvidia({ card: 'C', driver: '560.10', memoryMb: 1 }, null)) ?? '', /Live Preview needs driver 580.*processor/);
});

function modelRig(t: TestContext, over: Partial<ModelDeps> = {}) {
  const root = tempDir(t);
  const roots = { whisper: path.join(root, 'whisper'), live: path.join(root, 'live') };
  const calls: string[] = [];
  let saved: string | null = null;
  let done = (): void => {};
  const finished = new Promise<void>((r) => (done = r));
  const service = new ModelService({
    platform: 'darwin',
    roots,
    bundledWhisperDir: () => null,
    system: () => ({ platform: 'darwin', arch: 'arm64', ramGb: 32, cores: 10, nvidiaMemoryMb: null }),
    loadedModel: () => 'base.en',
    savedModel: () => saved,
    setSavedModel: (id) => {
      saved = id;
    },
    liveEngineSupported: true,
    nvidiaBlocked: () => null,
    gpuNote: () => null,
    firstRun: false,
    markFirstRunDone: () => calls.push('marked'),
    unpack: async (kind, _a, into) => {
      calls.push(`unpack ${kind}`);
      mkdirSync(into, { recursive: true });
    },
    beforeChange: async (id) => void calls.push(`before ${id}`),
    afterChange: async (id) => void calls.push(`after ${id}`),
    notify: (v) => {
      if (!v.downloading && calls.includes('started')) done();
    },
    ...over,
  });
  return { service, roots, calls, finished, setSaved: (id: string | null) => (saved = id) };
}

test('a download that fails its check installs nothing, and says so', async (t) => {
  const base = await server(t, {});
  const r = modelRig(t, { fetch: () => Promise.resolve(new Response('not the real model')) });
  r.calls.push('started');
  r.service.download('small.en');
  await r.finished;
  const item = r.service.view().items.find((m) => m.id === 'small.en')!;
  assert.equal(item.status, 'available');
  assert.match(item.error ?? '', /damaged/);
  assert.ok(base);
  assert.equal(existsSync(path.join(r.roots.whisper, 'models', 'ggml-small.en.bin')), false);
});

test('installed, included, in use and removable are all told apart', (t) => {
  const bundled = tempDir(t);
  mkdirSync(path.join(bundled, 'models'));
  writeFileSync(path.join(bundled, 'models', 'ggml-base.en.bin'), 'x');
  const r = modelRig(t, { bundledWhisperDir: () => bundled });
  mkdirSync(path.join(r.roots.whisper, 'models'), { recursive: true });
  writeFileSync(path.join(r.roots.whisper, 'models', 'ggml-small.en.bin'), 'x');
  const items = Object.fromEntries(r.service.view().items.map((m) => [m.id, m]));
  assert.equal(items['base.en'].status, 'included');
  assert.equal(items['base.en'].inUse, true);
  assert.equal(items['base.en'].removable, false, 'what comes with the app stays');
  assert.equal(items['small.en'].status, 'installed');
  assert.equal(items['small.en'].removable, true);
  assert.equal(items['large-v3-turbo-q5_0'].status, 'available');
  assert.equal(items['large-v3-turbo-q5_0'].recommended, true);
});

test('Remove only deletes what you downloaded, and never the model in use', async (t) => {
  const r = modelRig(t);
  const models = path.join(r.roots.whisper, 'models');
  mkdirSync(models, { recursive: true });
  writeFileSync(path.join(models, 'ggml-small.en.bin'), 'x');
  writeFileSync(path.join(models, 'ggml-base.en.bin'), 'x');
  writeFileSync(path.join(models, 'keep-me.txt'), 'x');
  await assert.rejects(r.service.remove('base.en'), /model in use/);
  await assert.rejects(r.service.remove('large-v3-turbo-q5_0'), /Only what you downloaded/);
  r.setSaved('small.en');
  await assert.rejects(r.service.remove('small.en'), /model in use/);
  r.setSaved(null);
  await r.service.remove('small.en');
  assert.equal(existsSync(path.join(models, 'ggml-small.en.bin')), false);
  assert.equal(existsSync(path.join(models, 'keep-me.txt')), true);
  assert.deepEqual(r.calls, ['before small.en', 'after small.en']);
});

test('Live Preview and NVIDIA files say why they can not be downloaded', (t) => {
  const older = modelRig(t, { liveEngineSupported: false });
  const live = older.service.view().items.find((m) => m.id === 'live-preview')!;
  assert.match(live.unavailable ?? '', /macOS 13\.4/);
  older.service.download('live-preview');
  assert.equal(older.service.view().downloading, false);
  const pc = modelRig(t, { platform: 'win32', nvidiaBlocked: () => 'Your driver is too old.' });
  assert.equal(pc.service.view().items.find((m) => m.id === 'nvidia-speed')?.unavailable, 'Your driver is too old.');
});

test('first-run shows on a new install and goes away once answered', (t) => {
  const fresh = modelRig(t, { firstRun: true });
  assert.equal(fresh.service.view().firstRun, true);
  assert.equal(fresh.service.finishFirstRun().firstRun, false);
  assert.deepEqual(fresh.calls, ['marked']);
  assert.equal(modelRig(t).service.view().firstRun, false);
});

test('the installer check finds keys, personal paths and personal files, and passes clean ones', async (t) => {
  const check = (await import(path.join(__dirname, '..', '..', 'scripts', 'check-installer.mjs'))) as {
    badContents(d: Buffer, o: { user: string }): string[];
    checkFolder(f: string, o: { user: string }): { files: number; problems: { where: string; what: string }[] };
  };
  const o = { user: 'someone' };
  assert.deepEqual(check.badContents(Buffer.from('nothing here /Users/shared/x C:\\\\Users\\\\Public'), o), []);
  assert.match(check.badContents(Buffer.from(`x sk-ant-${'a'.repeat(40)} y`), o).join(), /Claude key/);
  assert.match(check.badContents(Buffer.from('panic at /Users/someone/.cargo/registry/x.rs'), o).join(), /home folder/);
  assert.match(check.badContents(Buffer.from('C:\\Users\\someone\\.cargo\\x'), o).join(), /home folder/);
  assert.match(check.badContents(Buffer.from('-----BEGIN PRIVATE KEY-----'), o).join(), /private key/);
  const dir = tempDir(t);
  mkdirSync(path.join(dir, 'a'));
  writeFileSync(path.join(dir, 'a', 'fine.js'), 'ok');
  assert.deepEqual(check.checkFolder(dir, o).problems, []);
  writeFileSync(path.join(dir, 'a', 'settings.json'), '{}');
  writeFileSync(path.join(dir, 'a', 'chunk-0001.wav'), 'x');
  writeFileSync(path.join(dir, 'a', 'certificate.pem'), 'x');
  const kinds = check.checkFolder(dir, o).problems.map((p) => p.what).sort();
  assert.deepEqual(kinds, ['a key file', 'a recording', 'settings', 'the signing key']);
});

test('signing restore: only a password this tool made reaches the keychain command', async () => {
  const signing = (await import(path.join(__dirname, '..', '..', 'scripts', 'mac-signing.mjs'))) as { isKeychainPassword(t: string): boolean; isSafeItemName(t: string): boolean };
  assert.ok(signing.isKeychainPassword('a1'.repeat(32)));
  for (const bad of ['', 'junk', `${'a1'.repeat(32)}\ndelete-keychain /x`, `junk\ndelete-keychain /x`, 'A1'.repeat(32), `${'a1'.repeat(32)} x`]) assert.equal(signing.isKeychainPassword(bad), false, bad);
  assert.ok(signing.isSafeItemName('Updraft signing keychain'));
  for (const bad of ['a"b', 'a\\b', 'a\nb', 'a\rb']) assert.equal(signing.isSafeItemName(bad), false, bad);
});

test('the signing key can never be backed up to a synced folder', { skip: process.platform !== 'darwin' }, async () => {
  const { syncedReason } = (await import(path.join(__dirname, '..', '..', 'scripts', 'mac-signing.mjs'))) as { syncedReason(f: string, h?: string): string | null };
  const home = os.homedir();
  assert.match(syncedReason(path.join(home, 'Library', 'CloudStorage', 'GoogleDrive-x', 'My Drive')) ?? '', /cloud storage/);
  assert.match(syncedReason(path.join(home, 'Library', 'CloudStorage', 'OneDrive-Personal')) ?? '', /cloud storage/);
  assert.match(syncedReason(path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs')) ?? '', /iCloud/);
  assert.match(syncedReason('/Volumes/USB/Dropbox/keys') ?? '', /cloud service/);
  assert.equal(syncedReason('/Volumes/USB'), null);
  assert.equal(syncedReason(path.join(home, '.updraft-signing')), null);
});

test('stopping an engine that ignores the request still stops it', { skip: process.platform === 'win32' ? 'Windows always force-stops it' : false, timeout: 20_000 }, async (t) => {
  const dir = tempDir(t);
  mkdirSync(path.join(dir, 'metal', 'Release'), { recursive: true });
  mkdirSync(path.join(dir, 'models'));
  writeFileSync(path.join(dir, 'models', 'ggml-base.en.bin'), 'x');
  const pidFile = path.join(dir, 'pid');
  // Stands in for an engine still loading a model: it ignores the polite stop, and never starts answering.
  const fake = path.join(dir, 'metal', 'Release', 'whisper-server');
  writeFileSync(fake, `#!/bin/sh\ntrap '' TERM\necho $$ > "${pidFile}"\nwhile true; do sleep 0.1; done\n`);
  chmodSync(fake, 0o755);
  const engine = new WhisperServerProvider({ dir, model: 'base.en', language: 'en', threads: 1 });
  void engine.start().catch(() => {});
  for (let i = 0; i < 50 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
  const pid = readFileSync(pidFile, 'utf8').trim();
  await new Promise((r) => setTimeout(r, 200));
  await engine.stop();
  await new Promise((r) => setTimeout(r, 300));
  assert.notEqual(spawnSync('kill', ['-0', pid]).status, 0, 'the engine is gone');
});

/** A stand-in engine that records each copy that starts, and answers like a ready server. Node is what's always here. */
function fakeEngine(t: TestContext): { dir: string; pids(): string[] } {
  const dir = tempDir(t);
  mkdirSync(path.join(dir, 'metal', 'Release'), { recursive: true });
  mkdirSync(path.join(dir, 'models'));
  writeFileSync(path.join(dir, 'models', 'ggml-base.en.bin'), 'x');
  const log = path.join(dir, 'started');
  const fake = path.join(dir, 'metal', 'Release', 'whisper-server');
  writeFileSync(fake, `#!/bin/sh\necho $$ >> "${log}"\nexec sleep 30\n`);
  chmodSync(fake, 0o755);
  return { dir, pids: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []) };
}
const alive = (pid: string) => spawnSync('kill', ['-0', pid]).status === 0;

test('a stop right after a start leaves no engine running', { skip: process.platform === 'win32' ? 'uses a shell script' : false, timeout: 20_000 }, async (t) => {
  const e = fakeEngine(t);
  const engine = new WhisperServerProvider({ dir: e.dir, model: 'base.en', language: 'en', threads: 1 });
  void engine.start().catch(() => {});
  await engine.stop();
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(e.pids().filter(alive), [], 'nothing left running');
});

test('starting again while a start is on its way never leaves two engines', { skip: process.platform === 'win32' ? 'uses a shell script' : false, timeout: 20_000 }, async (t) => {
  const e = fakeEngine(t);
  const engine = new WhisperServerProvider({ dir: e.dir, model: 'base.en', language: 'en', threads: 1 });
  void engine.start().catch(() => {});
  await engine.stop();
  void engine.start().catch(() => {});
  for (let i = 0; i < 40 && e.pids().length === 0; i++) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(e.pids().filter(alive).length, 1, 'exactly one engine');
  await engine.stop();
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(e.pids().filter(alive), [], 'and stopping stops it');
});

test('Most Accurate is gone from the page, but a copy someone already has still shows and can still be chosen in Settings', () => {
  assert.equal(CATALOG.some((i) => i.technical.includes('q8_0') || i.name === 'Most Accurate'), false);
  assert.equal(modelLabel('large-v3-turbo-q8_0'), 'large-v3-turbo-q8_0');
  assert.equal(modelLabel('large-v3-turbo-q5_0'), 'Accurate (large-v3-turbo-q5_0)');
});

