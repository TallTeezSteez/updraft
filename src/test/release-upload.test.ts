import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

type Asset = { id: number; name: string; state: string; size: number; digest: string | null };
type Api = { list(): Promise<Asset[]>; remove(id: number): Promise<void>; upload(name: string): Promise<boolean>; rename(id: number, name: string): Promise<void> };
type Module = {
  temporaryName(file: string): string;
  alreadyOffered(manifest: unknown, assets: Asset[], version: string, file: string): boolean;
  postInstaller(o: { file: string; sha256: string; size: number; offeredSha256?: string | null; attempts?: number; retryWaitMs?: number; api: Api }): Promise<void>;
};
const load = async () => (await import(path.join(__dirname, '..', '..', 'scripts', 'release-upload.mjs'))) as Module;

const FILE = 'Updraft-1.0.0-arm64.dmg';
const GOOD = { sha256: 'aaa', size: 100 };
const NEW = { sha256: 'bbb', size: 200 };
const finished = (id: number, name: string, f: { sha256: string; size: number }): Asset => ({ id, name, state: 'uploaded', size: f.size, digest: `sha256:${f.sha256}` });
const WINDOWS = finished(9, 'Updraft-Setup-1.0.0.exe', { sha256: 'win', size: 300 });

/** A pretend GitHub. Each upload does what `uploads` says: drop the connection, leave a partial file, send bad bytes or work. */
function fakeGitHub(start: Asset[], uploads: Array<'ok' | 'drop' | 'partial' | 'bad'>, sent = NEW) {
  const assets = [...start];
  let nextId = 100;
  const api: Api = {
    list: async () => assets.map((a) => ({ ...a })),
    remove: async (id) => void assets.splice(assets.findIndex((a) => a.id === id), 1),
    rename: async (id, name) => void (assets.find((a) => a.id === id)!.name = name),
    upload: async (name) => {
      const what = uploads.shift() ?? 'drop';
      if (what === 'drop') throw new Error('HTTP 408: Upload body timed out');
      if (what === 'partial') {
        assets.push({ id: nextId++, name, state: 'starter', size: sent.size, digest: null });
        throw new Error('HTTP 408: Upload body timed out');
      }
      assets.push(finished(nextId++, name, what === 'bad' ? { sha256: 'wrong', size: sent.size } : sent));
      return true;
    },
  };
  return { api, assets };
}
const options = (api: Api, extra = {}) => ({ file: FILE, ...NEW, attempts: 3, retryWaitMs: 0, api, ...extra });

test('every upload failing leaves the good installer and everything else exactly as it was', async () => {
  const { postInstaller } = await load();
  const start = [finished(1, FILE, GOOD), WINDOWS];
  const { api, assets } = fakeGitHub(start, ['partial', 'drop', 'partial']);
  await assert.rejects(postInstaller(options(api)), /failed 3 times/);
  assert.deepEqual(assets, start);
});

test('a bad copy on GitHub never gets the real name', async () => {
  const { postInstaller, temporaryName } = await load();
  const start = [finished(1, FILE, GOOD)];
  const { api, assets } = fakeGitHub(start, ['bad', 'bad', 'bad']);
  await assert.rejects(postInstaller(options(api)));
  assert.deepEqual(assets, start);
  assert.ok(!assets.some((a) => a.name === temporaryName(FILE)));
});

test('it retries after a dropped upload, clears only its own leftovers, and finishes', async () => {
  const { postInstaller } = await load();
  const { api, assets } = fakeGitHub([WINDOWS], ['partial', 'drop', 'ok']);
  await postInstaller(options(api));
  assert.deepEqual(assets.map((a) => [a.name, a.digest]).sort(), [[FILE, 'sha256:bbb'], [WINDOWS.name, WINDOWS.digest]].sort());
});

test('a stale file nobody is offered is replaced only once the new one is safely up', async () => {
  const { postInstaller } = await load();
  const { api, assets } = fakeGitHub([finished(1, FILE, GOOD)], ['ok']);
  await postInstaller(options(api, { offeredSha256: 'something-else' }));
  assert.deepEqual(assets.map((a) => [a.name, a.digest]), [[FILE, 'sha256:bbb']]);
});

test('the file being offered is never replaced', async () => {
  const { postInstaller } = await load();
  const start = [finished(1, FILE, GOOD)];
  let uploads = 0;
  const { api, assets } = fakeGitHub(start, ['ok']);
  await assert.rejects(postInstaller(options({ ...api, upload: (n: string) => (uploads++, api.upload(n)) }, { offeredSha256: GOOD.sha256 })), /Refusing/);
  assert.equal(uploads, 0);
  assert.deepEqual(assets, start);
});

test('an unfinished file under the real name is cleared, and a missing one repaired', async () => {
  const { postInstaller } = await load();
  const { api, assets } = fakeGitHub([{ id: 1, name: FILE, state: 'starter', size: 5, digest: null }], ['ok']);
  await postInstaller(options(api, { offeredSha256: NEW.sha256 }));
  assert.deepEqual(assets.map((a) => [a.name, a.state]), [[FILE, 'uploaded']]);
});

test('already offered means the version matches and the matching installer is really there', async () => {
  const { alreadyOffered } = await load();
  const manifest = { version: '1.0.0', file: FILE, ...GOOD };
  assert.equal(alreadyOffered(manifest, [finished(1, FILE, GOOD)], '1.0.0', FILE), true);
  assert.equal(alreadyOffered(manifest, [], '1.0.0', FILE), false, 'offered but the file is missing: needs repair');
  assert.equal(alreadyOffered(manifest, [{ id: 1, name: FILE, state: 'starter', size: 100, digest: null }], '1.0.0', FILE), false);
  assert.equal(alreadyOffered(manifest, [finished(1, FILE, NEW)], '1.0.0', FILE), false);
  assert.equal(alreadyOffered({ ...manifest, version: '0.9.0' }, [finished(1, FILE, GOOD)], '1.0.0', FILE), false);
  assert.equal(alreadyOffered(null, [finished(1, FILE, GOOD)], '1.0.0', FILE), false);
});
