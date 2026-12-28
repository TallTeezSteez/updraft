// Automatic updates (step 2): busy check, timer, quiet download, saved "Update ready", install at quit.
// Keys are throwaways made here; downloads come from a real local web server.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { migrateStored, normalizeSettings } from '../main/settings';
import { updateItems } from '../main/tray';
import { AutoUpdater, CHECK_EVERY_MS, FIRST_CHECK_MS, RETRY_MS, updateTestMode, type AutoRecord, type Timers } from '../main/updates/auto';
import { busyMessage, busyReason, type BusySources } from '../main/updates/busy';
import { UpdateService, WINDOWS_INSTALLER_ARGS, WINDOWS_QUIT_INSTALLER_ARGS, type UpdateDeps } from '../main/updates/service';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { signedPayload, type UpdateState } from '../shared/updates';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const HOUR = 3_600_000;

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'updraft-auto-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------- busy check ----------

const idle: BusySources = {
  dictation: () => false,
  liveStarting: () => false,
  meeting: () => ({ recording: false, paused: false }),
  voiceTest: () => false,
};

test('busy: every recorder counts, a paused meeting counts, and nothing busy is null', () => {
  assert.equal(busyReason(idle), null);
  assert.equal(busyReason({ ...idle, meeting: () => null }), null, 'not set up yet = not busy');
  assert.equal(busyReason({ ...idle, dictation: () => true }), 'dictation');
  assert.equal(busyReason({ ...idle, liveStarting: () => true }), 'live dictation starting');
  assert.equal(busyReason({ ...idle, meeting: () => ({ recording: true, paused: false }) }), 'meeting recording');
  assert.equal(busyReason({ ...idle, meeting: () => ({ recording: false, paused: true }) }), 'meeting recording', 'paused meetings can resume');
  assert.equal(busyReason({ ...idle, voiceTest: () => true }), 'Voice Test recording');
});

test('busy: a recorder that cannot be read counts as busy', () => {
  assert.equal(busyReason({ ...idle, meeting: () => { throw new ReferenceError('not made yet'); } }), "meeting recording (couldn't tell)");
});

// ---------- a local update feed ----------

const keys = generateKeyPairSync('ed25519');
const PUBLIC = [keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')];

interface Feed {
  base: string;
  hits: string[];
  setManifest(m: object | null): void;
}

async function feed(t: TestContext, payload: Buffer): Promise<Feed> {
  let manifest: object | null = null;
  const hits: string[] = [];
  const s = http.createServer((req, res) => {
    hits.push(req.url ?? '');
    if (req.url?.endsWith('.json')) return void (manifest ? res.writeHead(200).end(JSON.stringify(manifest)) : res.writeHead(404).end());
    if (req.url === '/Updraft-Setup-9.0.0.exe') return void res.writeHead(200).end(payload);
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  t.after(() => s.close());
  const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  return { base, hits, setManifest: (m) => void (manifest = m) };
}

function signedManifest(base: string, payload: Buffer, over: { version?: string; releasedAt?: string; autoPaused?: boolean; unsigned?: boolean } = {}) {
  const m = {
    version: over.version ?? '9.0.0',
    notes: 'New things',
    file: 'Updraft-Setup-9.0.0.exe',
    url: `${base}/Updraft-Setup-9.0.0.exe`,
    sha256: sha(payload),
    size: payload.length,
    releasedAt: over.releasedAt ?? new Date(Date.now() - 48 * HOUR).toISOString(),
  };
  if (over.unsigned) return m;
  const signature = sign(null, Buffer.from(signedPayload(m)), keys.privateKey).toString('base64');
  return { ...m, signature, ...(over.autoPaused ? { autoPaused: true } : {}) };
}

class FakeTimers implements Timers {
  waiting: Array<{ fn: () => void; ms: number }> = [];
  set(fn: () => void, ms: number) {
    const h = { fn, ms };
    this.waiting.push(h);
    return h;
  }
  clear(h: unknown) {
    this.waiting = this.waiting.filter((w) => w !== h);
  }
  get next(): number | null {
    return this.waiting[0]?.ms ?? null;
  }
}

interface Rig {
  service: UpdateService;
  auto: AutoUpdater;
  timers: FakeTimers;
  log: string[];
  states: UpdateState[];
  ready: string[];
  record(): AutoRecord;
}

function rig(t: TestContext, o: { base: string; dir: string; platform?: NodeJS.Platform; enabled?: () => boolean; busy?: () => string | null; currentVersion?: string; over?: Partial<UpdateDeps> }): Rig {
  const log: string[] = [];
  const states: UpdateState[] = [];
  const ready: string[] = [];
  const timers = new FakeTimers();
  const file = path.join(o.dir, 'update-auto.json');
  let auto: AutoUpdater | null = null;
  const service = new UpdateService({
    currentVersion: o.currentVersion ?? '0.7.3',
    platform: o.platform ?? 'win32',
    feed: o.base,
    folder: path.join(o.dir, 'updates'),
    installed: true,
    notify: (s) => states.push(s),
    runInstaller: (f, reopen) => log.push(`install ${path.basename(f)} reopen=${reopen}`),
    openDisk: async (f) => {
      log.push(`open ${path.basename(f)}`);
      return '';
    },
    quit: () => log.push('quit'),
    onInstallStart: (v, via) => auto?.installStarted(v, via),
    publicKeys: PUBLIC,
    ...o.over,
  });
  auto = new AutoUpdater({
    service,
    currentVersion: o.currentVersion ?? '0.7.3',
    enabled: o.enabled ?? (() => true),
    busy: o.busy ?? (() => null),
    file,
    onReady: (v) => ready.push(v),
    log: (line) => log.push(line),
    timers,
  });
  void t;
  return { service, auto, timers, log, states, ready, record: () => (existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as AutoRecord) : {}) };
}

// ---------- the timer ----------

test('setting off: no timer, nothing checked; turning it off clears the timer', async (t) => {
  const f = await feed(t, Buffer.alloc(10));
  let on = false;
  const r = rig(t, { base: f.base, dir: tempDir(t), enabled: () => on });
  r.auto.start();
  assert.equal(r.timers.waiting.length, 0);
  await r.auto.tick();
  assert.equal(f.hits.length, 0, 'nothing asked of the feed');
  on = true;
  r.auto.settingChanged();
  assert.equal(r.timers.next, FIRST_CHECK_MS, 'first check about a minute later');
  on = false;
  r.auto.settingChanged();
  assert.equal(r.timers.waiting.length, 0);
});

test('a newer, signed, unpaused, day-old update downloads quietly and says ready (Windows)', async (t) => {
  const payload = Buffer.alloc(5000, 7);
  const f = await feed(t, payload);
  f.setManifest(signedManifest(f.base, payload));
  const r = rig(t, { base: f.base, dir: tempDir(t) });
  await r.auto.tick();
  assert.deepEqual(r.service.current, { stage: 'ready-to-install', version: '9.0.0', notes: 'New things', automatic: true });
  assert.deepEqual(r.ready, ['9.0.0']);
  assert.equal(r.record().pending?.version, '9.0.0');
  assert.equal(r.timers.next, CHECK_EVERY_MS, 'next check in a week');
  assert.ok(!r.log.some((l) => l.startsWith('install') || l === 'quit'), 'nothing installed, nothing quit');
});

test('the Mac automatic path stops at downloaded: no Finder window until you click', async (t) => {
  const payload = Buffer.alloc(3000, 1);
  const f = await feed(t, payload);
  f.setManifest(signedManifest(f.base, payload));
  const r = rig(t, { base: f.base, dir: tempDir(t), platform: 'darwin' });
  await r.auto.tick();
  assert.equal(r.service.current.stage, 'ready-to-install');
  assert.ok(!r.log.some((l) => l.startsWith('open')), 'the disk was not opened');
  r.service.install();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(r.log.includes('open Updraft-Setup-9.0.0.exe'), 'your click opens it (today\'s steps)');
  assert.equal(r.service.current.stage, 'disk-open');
});

test('unsigned, paused, too new or older: nothing downloads automatically (the button still offers it)', async (t) => {
  const payload = Buffer.alloc(100, 2);
  const cases: Array<[string, object]> = [];
  const f = await feed(t, payload);
  cases.push(['unsigned', signedManifest(f.base, payload, { unsigned: true })]);
  cases.push(['paused', signedManifest(f.base, payload, { autoPaused: true })]);
  cases.push(['too-new', signedManifest(f.base, payload, { releasedAt: new Date(Date.now() - 2 * HOUR).toISOString() })]);
  for (const [reason, m] of cases) {
    f.setManifest(m);
    const r = rig(t, { base: f.base, dir: tempDir(t) });
    await r.auto.tick();
    assert.equal(r.service.current.stage, 'available', reason);
    assert.ok(r.log.some((l) => l.endsWith(`not downloaded automatically: ${reason}`)), reason);
    assert.ok(!f.hits.includes('/Updraft-Setup-9.0.0.exe'), `${reason}: no download`);
  }
  // An old signed file can't roll anyone back.
  f.setManifest(signedManifest(f.base, payload, { version: '0.7.2' }));
  const old = rig(t, { base: f.base, dir: tempDir(t) });
  await old.auto.tick();
  assert.equal(old.service.current.stage, 'up-to-date');
  assert.ok(!f.hits.includes('/Updraft-Setup-9.0.0.exe'));
});

test('busy: the check and the download wait, and try again in a while', async (t) => {
  const payload = Buffer.alloc(100, 3);
  const f = await feed(t, payload);
  f.setManifest(signedManifest(f.base, payload));
  let busy: string | null = 'dictation';
  const r = rig(t, { base: f.base, dir: tempDir(t), busy: () => busy });
  await r.auto.tick();
  assert.equal(f.hits.length, 0, 'not even checked while busy');
  assert.equal(r.timers.next, RETRY_MS);
  // Busy starts between the check and the download: no download starts.
  let calls = 0;
  busy = null;
  const r2 = rig(t, { base: f.base, dir: tempDir(t), busy: () => (++calls > 1 ? 'meeting recording' : null) });
  await r2.auto.tick();
  assert.equal(r2.service.current.stage, 'available');
  assert.ok(!f.hits.includes('/Updraft-Setup-9.0.0.exe'));
  assert.ok(r2.log.includes('[updates] download waits: meeting recording'));
});

test('the timer never checks while downloading or while an update is ready', async (t) => {
  const payload = Buffer.alloc(100, 4);
  const f = await feed(t, payload);
  f.setManifest(signedManifest(f.base, payload));
  const dir = tempDir(t);
  const r = rig(t, { base: f.base, dir });
  await r.auto.tick();
  assert.equal(r.service.current.stage, 'ready-to-install');
  const before = f.hits.length;
  await r.auto.tick();
  assert.equal(f.hits.length, before, 'no new check');
  assert.equal(r.service.current.stage, 'ready-to-install', 'the ready update was not wiped');
  assert.ok(existsSync(path.join(dir, 'updates', 'Updraft-Setup-9.0.0.exe')));
});

test('a ready update survives a restart: checked again, no new download', async (t) => {
  const payload = Buffer.alloc(4000, 5);
  const f = await feed(t, payload);
  f.setManifest(signedManifest(f.base, payload));
  const dir = tempDir(t);
  await rig(t, { base: f.base, dir }).auto.tick();
  const hits = f.hits.length;
  const again = rig(t, { base: f.base, dir });
  await again.auto.tick();
  assert.deepEqual(again.service.current, { stage: 'ready-to-install', version: '9.0.0', notes: 'New things', automatic: true });
  assert.equal(f.hits.length, hits, 'nothing fetched');
  assert.deepEqual(again.ready, ['9.0.0']);
});

test('a saved update whose file changed is dropped (and fetched fresh)', async (t) => {
  const payload = Buffer.alloc(4000, 6);
  const f = await feed(t, payload);
  f.setManifest(signedManifest(f.base, payload));
  const dir = tempDir(t);
  await rig(t, { base: f.base, dir }).auto.tick();
  writeFileSync(path.join(dir, 'updates', 'Updraft-Setup-9.0.0.exe'), 'tampered');
  f.setManifest(null);
  const again = rig(t, { base: f.base, dir });
  await again.auto.tick();
  assert.notEqual(again.service.current.stage, 'ready-to-install');
  assert.equal(again.record().pending, undefined);
  assert.ok(again.log.some((l) => l.includes('gone or changed')));
  assert.equal(existsSync(path.join(dir, 'updates', 'Updraft-Setup-9.0.0.exe')), false, 'the changed file is removed');
});

// ---------- quitting ----------

async function readyRig(t: TestContext, busy: () => string | null) {
  const payload = Buffer.alloc(100, 8);
  const f = await feed(t, payload);
  f.setManifest(signedManifest(f.base, payload));
  const dir = tempDir(t);
  const r = rig(t, { base: f.base, dir, busy });
  await r.auto.tick();
  assert.equal(r.service.current.stage, 'ready-to-install');
  return { ...r, dir };
}

test('quit while idle (Windows): installs quietly and stays closed; the attempt is remembered', async (t) => {
  const r = await readyRig(t, () => null);
  r.auto.quitStarted();
  r.auto.willQuit();
  assert.ok(r.log.includes('install Updraft-Setup-9.0.0.exe reopen=false'));
  assert.equal(r.record().installAttempt?.version, '9.0.0');
  assert.equal(r.record().quits, 1);
  assert.equal(r.record().running, false);
});

test('quit while busy: no install; busy is read before the quit handler stops meetings', async (t) => {
  let busy: string | null = null;
  const r = await readyRig(t, () => busy);
  busy = 'meeting recording';
  r.auto.quitStarted();
  busy = null; // the app's quit handler has stopped the meeting by will-quit
  r.auto.willQuit();
  assert.ok(!r.log.some((l) => l.startsWith('install')));
  assert.ok(r.log.includes('[updates] not installing 9.0.0 at quit: meeting recording'));
});

test('quit with the setting off, or on a Mac: no install', async (t) => {
  let on = true;
  const payload = Buffer.alloc(100, 9);
  const f = await feed(t, payload);
  f.setManifest(signedManifest(f.base, payload));
  const r = rig(t, { base: f.base, dir: tempDir(t), enabled: () => on });
  await r.auto.tick();
  on = false;
  r.auto.willQuit();
  assert.ok(!r.log.some((l) => l.startsWith('install')));
  const mac = rig(t, { base: f.base, dir: tempDir(t), platform: 'darwin' });
  await mac.auto.tick();
  mac.auto.willQuit();
  assert.ok(!mac.log.some((l) => l.startsWith('install')));
});

test('Restart to update reopens Updraft; next start says if it did not install, and counts shutdowns', async (t) => {
  const r = await readyRig(t, () => null);
  r.service.install();
  assert.ok(r.log.includes('install Updraft-Setup-9.0.0.exe reopen=true'));
  assert.ok(r.log.includes('quit'));
  assert.equal(r.record().installAttempt?.via, 'restart');
  // The next start is still the old version, and the last run never reached will-quit (like a Windows shutdown).
  const next = rig(t, { base: 'http://127.0.0.1:1', dir: r.dir });
  await next.auto.tick();
  assert.ok(next.log.some((l) => l.includes("update to 9.0.0 didn't install")));
  assert.equal(next.record().installAttempt, undefined);
  assert.equal(next.record().shutdowns, 1);
  assert.equal(next.record().running, true);
});

test('the next start on the new version says it installed', async (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, 'update-auto.json'), JSON.stringify({ installAttempt: { version: '9.0.0', at: 'x', via: 'quit' }, running: false, quits: 3 }));
  const r = rig(t, { base: 'http://127.0.0.1:1', dir, currentVersion: '9.0.0' });
  await r.auto.tick();
  assert.ok(r.log.includes('[updates] update to 9.0.0 installed (started at quit)'));
  assert.ok(r.log.includes('[updates] ended by quitting 3 times, without quitting (shutdown or crash) 0 times'));
});

test('Restart to update while busy: nothing installs or quits, and the panel says what to finish first', async (t) => {
  let busy: string | null = null;
  const r = await readyRig(t, () => busy);
  busy = 'meeting recording';
  const held = r.auto.clickInstall();
  assert.deepEqual(held, { stage: 'ready-to-install', version: '9.0.0', notes: 'New things', automatic: true, message: 'Finish your meeting first, then restart to update.' });
  assert.ok(!r.log.some((l) => l.startsWith('install') || l === 'quit'));
  assert.equal(r.record().installAttempt, undefined);
  busy = null;
  assert.equal(r.auto.clickInstall().stage, 'installing');
  assert.ok(r.log.includes('install Updraft-Setup-9.0.0.exe reopen=true'));
});

test('busy lines are plain and fit the system', () => {
  assert.equal(busyMessage('meeting recording', false), 'Finish your meeting first, then restart to update.');
  assert.equal(busyMessage('Voice Test recording', false), 'Finish the Voice Test first, then restart to update.');
  assert.equal(busyMessage('dictation', false), 'Finish your dictation first, then restart to update.');
  assert.equal(busyMessage('live dictation starting', false), 'Finish your dictation first, then restart to update.');
});

test('an installer that fails to start is not remembered as an install attempt', async (t) => {
  const payload = Buffer.alloc(100, 10);
  const f = await feed(t, payload);
  f.setManifest(signedManifest(f.base, payload));
  const r = rig(t, { base: f.base, dir: tempDir(t), over: { runInstaller: () => { throw new Error('blocked'); } } });
  await r.auto.tick();
  assert.equal(r.auto.clickInstall().stage, 'error');
  assert.equal(r.record().installAttempt, undefined);
  assert.ok(!r.log.includes('quit'));
});

test('a manual Check while an automatic update is ready keeps it', async (t) => {
  const r = await readyRig(t, () => null);
  const before = r.states.length;
  assert.deepEqual(await r.service.check(), { stage: 'ready-to-install', version: '9.0.0', notes: 'New things', automatic: true });
  assert.ok(r.service.pending(), 'still ready');
  assert.ok(!r.states.slice(before).some((s) => s.stage === 'checking'), 'not checked again');
});

test('quitting after the setting was turned off still counts the quit', async (t) => {
  let on = true;
  const dir = tempDir(t);
  const r = rig(t, { base: 'http://127.0.0.1:1', dir, enabled: () => on });
  await r.auto.tick();
  on = false;
  r.auto.willQuit();
  assert.equal(r.record().running, false);
  assert.equal(r.record().quits, 1);
  // Never launched (setting off all along): nothing is written.
  const quiet = rig(t, { base: 'http://127.0.0.1:1', dir: tempDir(t), enabled: () => false });
  quiet.auto.willQuit();
  assert.deepEqual(quiet.record(), {});
});

// ---------- small pieces ----------

test('test mode needs both the local feed and UPDRAFT_UPDATE_TEST=1', () => {
  const local = 'http://127.0.0.1:8977';
  assert.deepEqual(updateTestMode({}), { on: false, firstCheckMs: FIRST_CHECK_MS });
  assert.deepEqual(updateTestMode({ UPDRAFT_UPDATE_TEST: '1' }), { on: false, firstCheckMs: FIRST_CHECK_MS }, 'never against GitHub');
  assert.deepEqual(updateTestMode({ UPDRAFT_UPDATE_FEED: local }), { on: false, firstCheckMs: FIRST_CHECK_MS });
  assert.deepEqual(updateTestMode({ UPDRAFT_UPDATE_FEED: local, UPDRAFT_UPDATE_TEST: '1' }), { on: true, firstCheckMs: 5000 });
  assert.deepEqual(updateTestMode({ UPDRAFT_UPDATE_FEED: local, UPDRAFT_UPDATE_TEST: '1', UPDRAFT_UPDATE_FIRST_CHECK_MS: '0' }), { on: true, firstCheckMs: 0 });
  assert.deepEqual(updateTestMode({ UPDRAFT_UPDATE_FEED: 'https://evil.example', UPDRAFT_UPDATE_TEST: '1', UPDRAFT_UPDATE_FIRST_CHECK_MS: '0' }), { on: false, firstCheckMs: FIRST_CHECK_MS });
});

test('installer options: the button reopens Updraft, the quiet install at quit does not', () => {
  assert.deepEqual(WINDOWS_INSTALLER_ARGS, ['/S', '--updated', '--force-run']);
  assert.deepEqual(WINDOWS_QUIT_INSTALLER_ARGS, ['/S', '--updated']);
});

test('the tray item shows only while an automatic update is ready', () => {
  let label: string | null = null;
  const handlers = { updates: { label: () => label, click: () => {} } };
  assert.deepEqual(updateItems(handlers), []);
  assert.deepEqual(updateItems({}), []);
  label = 'Restart to update (Updraft 9.0.0)';
  assert.equal(updateItems(handlers)[0].label, label);
});

test('Update automatically is on by default, and only a real false turns it off', () => {
  assert.equal(DEFAULT_SETTINGS.autoUpdate, true);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, autoUpdate: 'no' as unknown as boolean }).autoUpdate, true);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, autoUpdate: false }).autoUpdate, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, autoUpdate: true }).autoUpdate, true);
});

test('an install that never touched the switch gets automatic updates; one that switched it off stays off', () => {
  // The settings file only holds what someone changed, so a missing key means "never touched".
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, ...migrateStored({}) }).autoUpdate, true);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, ...migrateStored({ autoUpdate: false }) }).autoUpdate, false);
});
