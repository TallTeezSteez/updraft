// Updraft's free, self-signed Mac signature. Every build signed with the same certificate looks like the same app to
// macOS, which is what should let Microphone, Accessibility and Keychain permissions survive an update. It doesn't replace
// Apple's signature: Gatekeeper still warns on a first install from the internet.
//
//   node scripts/mac-signing.mjs setup                 makes the certificate, once. Never replaces an existing one.
//   node scripts/mac-signing.mjs status                says what's there, without showing any secret
//   node scripts/mac-signing.mjs backup <folder>       writes an encrypted backup. Refuses synced folders.
//   node scripts/mac-signing.mjs restore <backup.dmg>  puts a backup back on this or a new Mac
//
// The private key lives only in ~/.updraft-signing, inside a keychain file locked with a random password. That password is
// kept in your login keychain. Nothing here is ever written to the repo.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = process.env.UPDRAFT_SIGNING_DIR ?? path.join(os.homedir(), '.updraft-signing');
const KEYCHAIN = path.join(DIR, 'signing.keychain-db');
const CERT = path.join(DIR, 'certificate.pem');
const PASSWORD_ITEM = process.env.UPDRAFT_SIGNING_ITEM ?? 'Updraft signing keychain';
const COMMON_NAME = 'Updraft Self-Signed';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function security(args, opts = {}) {
  return execFileSync('/usr/bin/security', args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...opts });
}

function savedPassword() {
  return security(['find-generic-password', '-s', PASSWORD_ITEM, '-a', 'updraft', '-w']).trim();
}

/** The only password setup ever makes. `security -i` runs each line as a command, so nothing else may reach it. */
export function isKeychainPassword(text) {
  return /^[0-9a-f]{64}$/.test(text);
}

/** Goes inside quotes on that same command line. */
export function isSafeItemName(text) {
  return !/["\\\r\n]/.test(text);
}

function savePassword(password) {
  if (!isKeychainPassword(password)) throw new Error("That isn't a password this tool made, so it wasn't used.");
  if (!isSafeItemName(PASSWORD_ITEM)) throw new Error('UPDRAFT_SIGNING_ITEM has characters that are not allowed.');
  // Through stdin, so the password never appears in a command line. `-i` reads commands one per line.
  execFileSync('/usr/bin/security', ['-i'], {
    input: `add-generic-password -U -s "${PASSWORD_ITEM}" -a updraft -T /usr/bin/security -w ${password}\n`,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
}

/** Unlocks the signing keychain for this run. Returns the certificate's fingerprint, which is what codesign is given. */
export function signingIdentity() {
  if (!existsSync(KEYCHAIN)) return null;
  execFileSync('/usr/bin/security', ['unlock-keychain', '-p', savedPassword(), KEYCHAIN], { stdio: 'ignore' });
  const listed = security(['find-identity', '-p', 'codesigning', KEYCHAIN]);
  const hash = /([0-9A-F]{40}) "Updraft Self-Signed"/.exec(listed)?.[1];
  return hash ? { hash, keychain: KEYCHAIN } : null;
}

function setup() {
  if (existsSync(KEYCHAIN)) {
    console.log(`The certificate already exists in ${DIR}. Nothing changed.`);
    return;
  }
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  chmodSync(DIR, 0o700);
  const work = mkdtempSync(path.join(os.tmpdir(), 'updraft-signing-'));
  try {
    const key = path.join(work, 'key.pem');
    const config = path.join(work, 'config.cnf');
    const p12 = path.join(work, 'identity.p12');
    writeFileSync(config, `[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = ${COMMON_NAME}
[ext]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
`);
    execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', CERT, '-days', '7300', '-config', config], { stdio: 'ignore' });
    const password = randomBytes(32).toString('hex');
    const transfer = randomBytes(16).toString('hex');
    execFileSync('/usr/bin/openssl', ['pkcs12', '-export', '-inkey', key, '-in', CERT, '-out', p12, '-passout', `pass:${transfer}`], { stdio: 'ignore' });
    security(['create-keychain', '-p', password, KEYCHAIN]);
    // No auto-lock timer changes the rest of the system: this keychain isn't added to your search list.
    security(['set-keychain-settings', KEYCHAIN]);
    security(['import', p12, '-k', KEYCHAIN, '-P', transfer, '-T', '/usr/bin/codesign', '-T', '/usr/bin/security', '-x']);
    security(['set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', password, KEYCHAIN]);
    savePassword(password);
    chmodSync(KEYCHAIN, 0o600);
  } finally {
    // The only unencrypted copy of the key. The key is now only in the locked keychain.
    rmSync(work, { recursive: true, force: true });
  }
  console.log(`Made the certificate in ${DIR}.`);
  status();
}

function status() {
  if (!existsSync(KEYCHAIN)) return console.log(`No certificate in ${DIR}. Run: node scripts/mac-signing.mjs setup`);
  const identity = signingIdentity();
  console.log(identity ? `Certificate ready: ${COMMON_NAME}, fingerprint ${identity.hash}` : 'The keychain is there, but no usable certificate was found in it.');
  const insideRepo = path.relative(repo, DIR);
  if (!insideRepo.startsWith('..')) console.log('WARNING: this folder is inside the repo. Move it.');
  const reason = syncedReason(DIR);
  if (reason) console.log(`WARNING: this folder is ${reason}. Move it.`);
}

/** Why a folder can't hold the key, or null. Follows links, and catches the app's sync folders. */
export function syncedReason(folder, home = os.homedir()) {
  let full = path.resolve(folder);
  try {
    full = realpathSync(full);
  } catch {
    // It doesn't exist yet: judge the path as given.
  }
  const inside = (parent) => {
    const rel = path.relative(parent, full);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  if (inside(path.join(home, 'Library', 'Mobile Documents'))) return 'in iCloud Drive';
  if (inside(path.join(home, 'Library', 'CloudStorage'))) return 'in a cloud storage folder (Google Drive, OneDrive, Dropbox...)';
  const icloud = existsSync(path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Documents'));
  if (icloud && (inside(path.join(home, 'Desktop')) || inside(path.join(home, 'Documents')))) return 'on your Desktop or in Documents, which sync to iCloud';
  if (/(^|\/)(Dropbox|Google Drive|My Drive|OneDrive[^/]*|Box|iCloud Drive)(\/|$)/i.test(full)) return 'in a folder named for a cloud service';
  return null;
}

function hdiutil(args, password) {
  // A person types the password at hdiutil's own prompt. Automated tests send it on stdin.
  const piped = !process.stdin.isTTY;
  const r = spawnSync('/usr/bin/hdiutil', [...args, ...(piped ? ['-stdinpass'] : [])], { stdio: piped ? ['pipe', 'pipe', 'inherit'] : 'inherit', input: piped ? password : undefined });
  if (r.status !== 0) throw new Error(`hdiutil ${args[0]} failed (exit ${r.status})`);
  return r.stdout?.toString() ?? '';
}

function backup(folder) {
  if (!folder) throw new Error('Say where: node scripts/mac-signing.mjs backup /Volumes/YourUSBDrive');
  if (!existsSync(KEYCHAIN)) throw new Error('There is no certificate to back up.');
  if (!existsSync(folder)) throw new Error(`${folder} doesn't exist. Is the drive plugged in?`);
  const reason = syncedReason(folder);
  if (reason) throw new Error(`Refusing to back up there: that folder is ${reason}, and the key must never reach a synced folder.`);
  const rel = path.relative(repo, path.resolve(folder));
  if (rel === '' || !rel.startsWith('..')) throw new Error('Refusing to back up inside the repo.');
  const out = path.join(folder, 'updraft-signing-backup.dmg');
  if (existsSync(out)) throw new Error(`${out} already exists. Move or rename it first; nothing was replaced.`);
  const piped = process.stdin.isTTY ? '' : readFileSync(0, 'utf8');
  const stage = mkdtempSync(path.join(os.tmpdir(), 'updraft-signing-backup-'));
  try {
    copyFileSync(KEYCHAIN, path.join(stage, 'signing.keychain-db'));
    copyFileSync(CERT, path.join(stage, 'certificate.pem'));
    // The keychain's password travels inside the encrypted image, so you only have one password to keep.
    writeFileSync(path.join(stage, 'keychain-password.txt'), savedPassword(), { mode: 0o600 });
    if (process.stdin.isTTY) console.log('Choose a strong password for this backup. Without it the backup can never be opened, and it is not stored anywhere.');
    hdiutil(['create', '-encryption', 'AES-256', '-srcfolder', stage, '-volname', 'Updraft signing backup', '-fs', 'APFS', out], piped);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  console.log(`Backed up to ${out}`);
}

function restore(file) {
  if (!file || !existsSync(file)) throw new Error('Say which backup: node scripts/mac-signing.mjs restore /Volumes/YourUSBDrive/updraft-signing-backup.dmg');
  if (existsSync(KEYCHAIN)) throw new Error(`${DIR} already has a certificate. Nothing was replaced.`);
  const piped = process.stdin.isTTY ? '' : readFileSync(0, 'utf8');
  const mount = mkdtempSync(path.join(os.tmpdir(), 'updraft-signing-restore-'));
  hdiutil(['attach', file, '-nobrowse', '-readonly', '-mountpoint', mount], piped);
  try {
    // Checked first, so a bad backup leaves nothing behind.
    const password = readFileSync(path.join(mount, 'keychain-password.txt'), 'utf8').trim();
    if (!isKeychainPassword(password)) throw new Error("This backup's password file isn't one Updraft made. Nothing was restored.");
    mkdirSync(DIR, { recursive: true, mode: 0o700 });
    copyFileSync(path.join(mount, 'signing.keychain-db'), KEYCHAIN);
    copyFileSync(path.join(mount, 'certificate.pem'), CERT);
    chmodSync(KEYCHAIN, 0o600);
    savePassword(password);
  } finally {
    spawnSync('/usr/bin/hdiutil', ['detach', mount], { stdio: 'ignore' });
    rmSync(mount, { recursive: true, force: true });
  }
  console.log(`Restored to ${DIR}.`);
  status();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, arg] = process.argv.slice(2);
  try {
    if (command === 'setup') setup();
    else if (command === 'status') status();
    else if (command === 'backup') backup(arg);
    else if (command === 'restore') restore(arg);
    else console.log('Use: setup, status, backup <folder>, or restore <backup.dmg>');
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
