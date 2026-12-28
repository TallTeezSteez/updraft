// Brakes for automatic updates (step 1): signed version file, two built-in keys, pause switch, one-day wait.
// Every key here is a throwaway made in the test; the real private keys never come near the repo.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { DEFAULT_FEED, UpdateService, allowedInstallerUrl } from '../main/updates/service';
import { UPDATE_PUBLIC_KEYS, judgeForAutomatic, signatureMatches } from '../main/updates/verify';
import { AUTO_UPDATE_WAIT_MS, parseBrakes, parseManifest, signedPayload, waitedLongEnough } from '../shared/updates';

const repo = path.join(__dirname, '..', '..');
type ReleaseKey = {
  releaseKeyPath(env?: NodeJS.ProcessEnv, home?: string): string;
  builtInPublicKeys(source: string): string[];
  loadReleaseKey(file: string, source: string): { key?: KeyObject; error?: string };
  signedPayload(m: object): string;
  signManifest(m: object, key: KeyObject, releasedAt?: string): Record<string, unknown>;
};
const loadScript = async () => (await import(path.join(repo, 'scripts', 'release-key.mjs'))) as ReleaseKey;

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2026-11-08T12:00:00.000Z');
const TWO_DAYS_AGO = new Date(NOW - 48 * HOUR).toISOString();

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey, publicB64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}
const daily = keyPair();
const backup = keyPair();
const stranger = keyPair();
const KEYS = [daily.publicB64, backup.publicB64];

const base = {
  version: '9.0.0',
  notes: 'New things',
  file: 'Updraft-Setup-9.0.0.exe',
  url: 'https://github.com/TallTeezSteez/updraft/releases/download/v9.0.0/Updraft-Setup-9.0.0.exe',
  sha256: 'a'.repeat(64),
  size: 1234,
};
const allowed = (url: string) => allowedInstallerUrl(url, DEFAULT_FEED);

function signed(key: KeyObject, over: Record<string, unknown> = {}, releasedAt = TWO_DAYS_AGO) {
  const signature = sign(null, Buffer.from(signedPayload({ ...base, releasedAt })), key).toString('base64');
  return { ...base, releasedAt, signature, ...over };
}
const judge = (file: object, now = NOW) => judgeForAutomatic(JSON.stringify(file), allowed, now, KEYS);

test('a version file signed with the daily key passes every brake', () => {
  const verdict = judge(signed(daily.privateKey));
  assert.equal(verdict.ok, true);
  if (verdict.ok) {
    assert.equal(verdict.manifest.version, '9.0.0');
    assert.equal(verdict.releasedAt, TWO_DAYS_AGO);
  }
});

test('changing the version, link, file name, size, fingerprint, notes or date after signing breaks the signature', () => {
  const later = new Date(NOW - 30 * HOUR).toISOString();
  for (const change of [
    { version: '9.0.1' },
    { url: 'https://github.com/TallTeezSteez/updraft/releases/download/v9.0.0/Other.exe' },
    { file: 'Other.exe' },
    { size: 999 },
    { sha256: 'b'.repeat(64) },
    { notes: 'Different things' },
    { releasedAt: later },
  ]) {
    assert.deepEqual(judge(signed(daily.privateKey, change)), { ok: false, reason: 'bad-signature' }, JSON.stringify(change));
  }
});

test('the backup key works; a key the app does not know does not', () => {
  assert.equal(judge(signed(backup.privateKey)).ok, true);
  assert.deepEqual(judge(signed(stranger.privateKey)), { ok: false, reason: 'bad-signature' });
  assert.equal(signatureMatches({ ...base, releasedAt: TWO_DAYS_AGO }, signed(daily.privateKey).signature, [backup.publicB64]), false);
});

test('no signature, the pause switch, or under a day old: no automatic download', () => {
  const { signature: _s, releasedAt: _r, ...unsigned } = signed(daily.privateKey);
  assert.deepEqual(judge(unsigned), { ok: false, reason: 'unsigned' });
  assert.deepEqual(judge({ ...unsigned, releasedAt: TWO_DAYS_AGO }), { ok: false, reason: 'unsigned' });
  assert.deepEqual(judge(signed(daily.privateKey, { signature: 'not base64!' })), { ok: false, reason: 'unsigned' });
  // The pause switch sits outside the signature: flipping it keeps the signature good, and stops automatic updates.
  assert.deepEqual(judge(signed(daily.privateKey, { autoPaused: true })), { ok: false, reason: 'paused' });
  assert.equal(judge(signed(daily.privateKey, { autoPaused: false })).ok, true);
  assert.equal(judge(signed(daily.privateKey, { autoPaused: 'yes' })).ok, true, 'only true pauses');
  const fresh = new Date(NOW - 23 * HOUR).toISOString();
  assert.deepEqual(judge(signed(daily.privateKey, {}, fresh)), { ok: false, reason: 'too-new' });
  const future = new Date(NOW + 72 * HOUR).toISOString();
  assert.deepEqual(judge(signed(daily.privateKey, {}, future)), { ok: false, reason: 'too-new' });
  assert.deepEqual(judgeForAutomatic('not json', allowed, NOW, KEYS), { ok: false, reason: 'bad-file' });
  assert.deepEqual(judge(signed(daily.privateKey, { url: 'https://example.com/x.exe' })), { ok: false, reason: 'bad-file' });
});

test('the one-day wait and the brake fields read safely', () => {
  assert.equal(AUTO_UPDATE_WAIT_MS, 24 * HOUR);
  assert.equal(waitedLongEnough(new Date(NOW - 24 * HOUR).toISOString(), NOW), true);
  assert.equal(waitedLongEnough(new Date(NOW - 24 * HOUR + 1).toISOString(), NOW), false);
  assert.equal(waitedLongEnough('garbage', NOW), false);
  assert.deepEqual(parseBrakes('nope'), { releasedAt: null, signature: null, autoPaused: false });
  assert.deepEqual(parseBrakes('null'), { releasedAt: null, signature: null, autoPaused: false });
  assert.deepEqual(parseBrakes(JSON.stringify({ releasedAt: 'not a date', signature: 5, autoPaused: 1 })), { releasedAt: null, signature: null, autoPaused: false });
});

test('the Check for updates button still takes old-style and signed files, paused or not', async () => {
  const unsignedFile = JSON.stringify(base);
  const pausedFile = JSON.stringify(signed(daily.privateKey, { autoPaused: true }, new Date().toISOString()));
  for (const text of [unsignedFile, pausedFile]) {
    assert.ok(parseManifest(text, allowed));
    const service = new UpdateService({
      currentVersion: '0.7.3',
      platform: 'win32',
      feed: DEFAULT_FEED,
      folder: path.join(os.tmpdir(), 'updraft-never-used'),
      installed: true,
      fetch: async () => new Response(text),
      notify: () => {},
      runInstaller: () => {},
      openDisk: async () => '',
      quit: () => {},
    });
    assert.deepEqual(await service.check(), { stage: 'available', version: '9.0.0', notes: 'New things', sizeMb: 0 });
  }
});

test('the built-in keys are two real Ed25519 public keys, and the release script reads the same list', async () => {
  assert.equal(UPDATE_PUBLIC_KEYS.length, 2);
  assert.notEqual(UPDATE_PUBLIC_KEYS[0], UPDATE_PUBLIC_KEYS[1]);
  for (const k of UPDATE_PUBLIC_KEYS) assert.equal(createPublicKey({ key: Buffer.from(k, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType, 'ed25519');
  const script = await loadScript();
  const source = readFileSync(path.join(repo, 'src', 'main', 'updates', 'verify.ts'), 'utf8');
  assert.deepEqual(script.builtInPublicKeys(source), [...UPDATE_PUBLIC_KEYS]);
});

test('the release script signs exactly what the app checks', async () => {
  const script = await loadScript();
  const m = { ...base, sha256: 'A'.repeat(64), releasedAt: TWO_DAYS_AGO };
  assert.equal(script.signedPayload(m), signedPayload(m));
  const out = script.signManifest(base, daily.privateKey, TWO_DAYS_AGO);
  assert.equal(out.releasedAt, TWO_DAYS_AGO);
  assert.equal('autoPaused' in out, false);
  assert.equal(judge(out).ok, true);
  assert.throws(() => script.signManifest({ ...base, notes: 'x'.repeat(5001) }, daily.privateKey), /5000 characters/);
  assert.equal(script.releaseKeyPath({}, '/home/w'), path.join('/home/w', '.updraft', 'release-keys', 'daily.pem'));
  assert.equal(script.releaseKeyPath({ UPDRAFT_RELEASE_KEY: '/k.pem' }, '/home/w'), '/k.pem');
});

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'updraft-key-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the release script only accepts a key the app trusts', async (t) => {
  const script = await loadScript();
  const dir = tempDir(t);
  const source = `export const UPDATE_PUBLIC_KEYS: readonly string[] = [\n  '${daily.publicB64}', // daily\n];`;
  const good = path.join(dir, 'good.pem');
  const wrong = path.join(dir, 'wrong.pem');
  const junk = path.join(dir, 'junk.pem');
  writeFileSync(good, daily.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  writeFileSync(wrong, stranger.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  writeFileSync(junk, 'not a key');
  assert.ok(script.loadReleaseKey(good, source).key);
  assert.match(script.loadReleaseKey(wrong, source).error ?? '', /isn't one Updraft trusts/);
  assert.match(script.loadReleaseKey(junk, source).error ?? '', /couldn't be read/);
  assert.match(script.loadReleaseKey(path.join(dir, 'missing.pem'), source).error ?? '', /isn't on this computer/);
});

test('the release script without the key stops before building or posting anything', (t) => {
  const dir = tempDir(t);
  // UPDRAFT_TEST_BUILD is a second stop, in case the key check ever moved later: then this test fails on the message.
  const r = spawnSync(process.execPath, [path.join(repo, 'scripts', 'release.mjs'), '99.0.0'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, UPDRAFT_RELEASE_KEY: path.join(dir, 'missing.pem'), UPDRAFT_TEST_BUILD: '1' },
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /release signing key isn't on this computer/);
  assert.match(r.stderr, /Nothing was posted/);
  assert.doesNotMatch(r.stdout, /== (Version|Build|Post)/);
});
