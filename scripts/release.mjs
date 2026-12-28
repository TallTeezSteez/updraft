// Release a new version. Windows goes out from GitHub (Actions > Release, .github/workflows/release.yml), which runs
// this same script. A Mac runs it by hand afterwards:
//   npm run release -- 1.0.1                 build what this computer can and post it
//   npm run release                          the same, for the newest version already on GitHub (the Mac, after Windows)
//   npm run release -- 1.0.1 --dry-run       build only, post nothing. Leaves the files in release-test/<version>
// The version isn't written into package.json: the newest release on GitHub is what counts.
//
// Each system is released separately: the app only ever looks at its own version file, so one can go out before the other.
// The installer goes up first and the version file last, so a failure part way leaves people on the current version.
// A failed upload can't remove what's already posted (see release-upload.mjs), and a version that's already offered isn't rebuilt.
// Release notes come from release-notes/<version>.md, or UPDRAFT_RELEASE_NOTES, or just the version.
// The version file is signed with the release key (scripts/release-key.mjs, docs/releasing.md), checked first of all.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { loadReleaseKey, releaseKeyPath, signManifest } from './release-key.mjs';
import { alreadyOffered, githubApi, postInstaller } from './release-upload.mjs';

const REPO = 'TallTeezSteez/updraft';
/** The branch the app reads its version files from (DEFAULT_FEED in src/main/updates/service.ts). */
const UPDATES_BRANCH = 'updates';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isMac = process.platform === 'darwin';
const manifestName = isMac ? 'latest-mac.json' : 'latest-windows.json';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const inActions = process.env.GITHUB_ACTIONS === 'true';
const requested = args.find((a) => !a.startsWith('--'));

function fail(message) {
  console.error(`\nStopped: ${message}\nNothing was posted.`);
  process.exit(1);
}
function sh(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { cwd: root, encoding: 'utf8', ...opts });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}
function must(cmd, cmdArgs, what, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { cwd: root, stdio: 'inherit', ...opts });
  if (r.status !== 0) fail(`${what} failed.`);
}
async function sha256Of(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

// The signing key comes first, before anything is built, changed or posted: a posted file can't be taken back.
// A dry run can go without it (its test version file is then unsigned, which only the button accepts).
const releaseKey = loadReleaseKey(releaseKeyPath(), readFileSync(path.join(root, 'src', 'main', 'updates', 'verify.ts'), 'utf8'));
if (releaseKey.error && !dryRun) fail(releaseKey.error);
if (releaseKey.error) console.log(`Note: ${releaseKey.error} This dry run's version file won't be signed.`);

const gh = (ghArgs) => sh('gh', ghArgs);
const isNotFound = (result) => /not found|HTTP 404/i.test(result.err);
const version = requested ?? gh(['release', 'view', '--repo', REPO, '--json', 'tagName', '-q', '.tagName']).out.replace(/^v/, '');
if (process.env.UPDRAFT_TEST_BUILD) fail('UPDRAFT_TEST_BUILD is set. That build has debugging on and must never be released.');
if (!/^\d+\.\d+\.\d+$/.test(version)) fail('say which version, like: npm run release -- 1.0.1');

const file = isMac ? `Updraft-${version}-arm64.dmg` : `Updraft-Setup-${version}.exe`;
const tag = `v${version}`;
const notesFile = path.join(root, 'release-notes', `${version}.md`);
const typedNotes = (process.env.UPDRAFT_RELEASE_NOTES ?? '').trim();
const notes = typedNotes || (existsSync(notesFile) ? readFileSync(notesFile, 'utf8').trim() : `Updraft ${version}`);
// The notes are signed, and the app keeps only the first 5000 characters, so longer ones could never be checked.
if (notes.length > 5000) fail(`the release notes are ${notes.length} characters; keep them under 5000.`);

if (!dryRun) {
  if (!inActions) {
    if (sh('git', ['branch', '--show-current']).out !== 'main') fail('switch to main first.');
    if (sh('git', ['status', '--porcelain']).out) fail('there are uncommitted changes.');
    sh('git', ['fetch', 'origin']);
    if (sh('git', ['rev-parse', 'HEAD']).out !== sh('git', ['rev-parse', 'origin/main']).out) fail('main is not the same as GitHub. Pull or push first.');
  }
  if (!gh(['api', `repos/${REPO}`, '-q', '.name']).ok) fail('the GitHub command-line tool is not signed in. Run: gh auth login');
}
/** What's on GitHub now. Stops if GitHub can't be read: guessing here is how a good file gets replaced. */
function postedNow() {
  const manifestRead = gh(['api', `repos/${REPO}/contents/${manifestName}?ref=${UPDATES_BRANCH}`, '-H', 'Accept: application/vnd.github.raw']);
  if (!manifestRead.ok && !isNotFound(manifestRead)) fail(`GitHub couldn't be reached: ${manifestRead.err}`);
  const release = gh(['release', 'view', tag, '--repo', REPO, '--json', 'databaseId', '-q', '.databaseId']);
  if (!release.ok && !isNotFound(release)) fail(`GitHub couldn't be reached: ${release.err}`);
  const releaseId = release.ok ? release.out : null;
  let assets = [];
  if (releaseId) {
    const list = gh(['api', `repos/${REPO}/releases/${releaseId}/assets?per_page=100`]);
    if (!list.ok) fail(`GitHub couldn't be reached: ${list.err}`);
    assets = JSON.parse(list.out);
  }
  return { manifest: manifestRead.ok ? JSON.parse(manifestRead.out) : null, assets, releaseId };
}
/** The updates branch starts as a copy of main the first time. Only the version files on it matter. */
function ensureUpdatesBranch() {
  const there = gh(['api', `repos/${REPO}/branches/${UPDATES_BRANCH}`, '-q', '.name']);
  if (there.ok) return;
  if (!isNotFound(there)) fail(`GitHub couldn't be reached: ${there.err}`);
  const main = gh(['api', `repos/${REPO}/git/ref/heads/main`, '-q', '.object.sha']);
  const made = main.ok && gh(['api', '-X', 'POST', `repos/${REPO}/git/refs`, '-f', `ref=refs/heads/${UPDATES_BRANCH}`, '-f', `sha=${main.out}`]);
  if (!made || !made.ok) fail(`the ${UPDATES_BRANCH} branch couldn't be made: ${(made || main).err}`);
}
if (!dryRun) {
  const { manifest, assets } = postedNow();
  if (alreadyOffered(manifest, assets, version, file)) {
    console.log(`\nUpdraft ${version} is already posted and offered on ${isMac ? 'Mac' : 'Windows'}. Nothing to do: nothing was built, changed or posted.`);
    process.exit(0);
  }
}
if (isMac) {
  const { signingIdentity } = await import('./mac-signing.mjs');
  if (!signingIdentity() && !dryRun) fail('the signing certificate is missing. Restore your backup with: node scripts/mac-signing.mjs restore <backup.dmg>');
}

console.log(`\n== Build for ${isMac ? 'Mac' : 'Windows'}`);
must(process.execPath, [path.join(root, 'scripts', isMac ? 'package-mac.mjs' : 'package.mjs')], 'The build', { env: { ...process.env, UPDRAFT_BUILD_VERSION: version } });

const built = path.join(root, 'release', file);
if (!existsSync(built)) fail(`${file} wasn't built.`);
const manifest = {
  version,
  notes,
  file,
  url: `https://github.com/${REPO}/releases/download/v${version}/${file}`,
  sha256: await sha256Of(built),
  size: statSync(built).size,
};

if (dryRun) {
  const out = path.join(root, 'release-test', version);
  mkdirSync(out, { recursive: true });
  copyFileSync(built, path.join(out, file));
  const testManifest = releaseKey.key ? signManifest(manifest, releaseKey.key) : manifest;
  writeFileSync(path.join(out, manifestName), `${JSON.stringify(testManifest, null, 2)}\n`);
  console.log(`\nDry run: nothing was changed or posted.\n  ${path.join(out, file)}\n  sha256 ${manifest.sha256}`);
  process.exit(0);
}

console.log(`\n== Post to ${REPO}`);
if (!sh('gh', ['release', 'view', tag, '--repo', REPO]).ok) must('gh', ['release', 'create', tag, '--repo', REPO, '--title', `Updraft ${version}`, '--notes', notes], 'Creating the release');
const posted = postedNow();
if (!posted.releaseId) fail("the release couldn't be read after creating it.");
// GitHub names the file after what's on disk, so a copy with the temporary name goes up, from outside the build.
const stageDir = mkdtempSync(path.join(os.tmpdir(), 'updraft-upload-'));
const copyAs = (name) => {
  const copy = path.join(stageDir, name);
  if (!existsSync(copy)) copyFileSync(built, copy);
  return copy;
};
try {
  await postInstaller({
    file,
    sha256: manifest.sha256,
    size: manifest.size,
    offeredSha256: posted.manifest?.file === file ? posted.manifest.sha256 : null,
    api: githubApi({ repo: REPO, releaseId: posted.releaseId, tag, copyAs, run: gh }),
    log: (line) => console.log(line),
  });
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
} finally {
  rmSync(stageDir, { recursive: true, force: true });
}

console.log('\n== Check what was posted');
const res = await fetch(manifest.url);
if (!res.ok || !res.body) fail(`the posted installer can't be downloaded (HTTP ${res.status}). The version file wasn't changed, so nobody is offered it.`);
const download = createHash('sha256');
for await (const chunk of res.body) download.update(chunk);
if (download.digest('hex') !== manifest.sha256) fail("the posted installer doesn't match the one built here. The version file wasn't changed, so nobody is offered it.");

ensureUpdatesBranch();
const signed = signManifest(manifest, releaseKey.key); // the release date is now, as it's offered
const current = sh('gh', ['api', `repos/${REPO}/contents/${manifestName}?ref=${UPDATES_BRANCH}`, '-q', '.sha']);
const body = JSON.stringify({ branch: UPDATES_BRANCH, message: `${isMac ? 'Mac' : 'Windows'} ${version}`, content: Buffer.from(`${JSON.stringify(signed, null, 2)}\n`).toString('base64'), ...(current.ok ? { sha: current.out } : {}) });
const put = sh('gh', ['api', '-X', 'PUT', `repos/${REPO}/contents/${manifestName}`, '--input', '-'], { input: body });
if (!put.ok) fail(`the installer is up, but the version file couldn't be changed, so nobody is offered it yet: ${put.err}`);

// Same-name copy for the website (the download link never changes):
//   https://github.com/TallTeezSteez/updraft/releases/latest/download/Updraft-Setup.exe (or Updraft-Mac.dmg)
// It goes up last and through the same safe upload, so a failure here can't touch the real installer or the update.
const permanentName = isMac ? 'Updraft-Mac.dmg' : 'Updraft-Setup.exe';
console.log(`\n== Website copy: ${permanentName}`);
const permanentDir = mkdtempSync(path.join(os.tmpdir(), 'updraft-permanent-'));
try {
  await postInstaller({
    file: permanentName,
    sha256: manifest.sha256,
    size: manifest.size,
    api: githubApi({
      repo: REPO,
      releaseId: posted.releaseId,
      tag,
      copyAs: (name) => {
        const copy = path.join(permanentDir, name);
        if (!existsSync(copy)) copyFileSync(built, copy);
        return copy;
      },
      run: gh,
    }),
    log: (line) => console.log(line),
  });
} catch (err) {
  console.log(`Note: the website copy didn't go up (${err instanceof Error ? err.message : String(err)}). The update itself is fine; run the release again to retry.`);
} finally {
  rmSync(permanentDir, { recursive: true, force: true });
}

console.log(`\nDone: Updraft ${version} is offered on ${isMac ? 'Mac' : 'Windows'}.`);
if (!isMac) console.log('Next, on the Mac: git pull, then npm run release');
