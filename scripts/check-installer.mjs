// Checks a finished app before it goes to anyone: nothing personal inside it.
//   node scripts/check-installer.mjs <folder>     the unpacked app: Updraft.app, or win-unpacked
//
// Looks through every file, including inside app.asar, for your keys, settings, history, recordings and personal paths.
// Exits 1 and lists what it found. Paths are reported only by file and kind, and matched secrets are never printed.
import { createRequire } from 'node:module';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

/** File names that should never ship, whatever is in them. */
const BAD_NAMES = [
  [/^settings\.json$/i, 'settings'],
  [/^(corrections|voice-data|insights|scratchpad)\.json$/i, 'personal data'],
  [/^(meeting\.json|transcript\.md|notes\.md)$/i, 'a meeting'],
  [/^(signing\.keychain-db|certificate\.pem|keychain-password\.txt|updraft-signing-backup\.dmg)$/i, 'the signing key'],
  [/\.(pem|p12|key|keychain|keychain-db|env)$/i, 'a key file'],
  [/\.(m4a|mp3|caf|aac|mov|mp4)$/i, 'a recording'],
  [/^\.env(\..*)?$/i, 'an environment file'],
  [/^\.DS_Store$/, 'Finder data'],
];
/** .wav is fine only where the app has its own sound. There are none today. */
const isRecordingName = (name) => /\.wav$/i.test(name);

/** What a file's bytes must not contain. `home` is this computer's own name and folder. */
export function badContents(data, { user = os.userInfo().username, extraNames = [] } = {}) {
  const found = [];
  const text = data.toString('latin1');
  if (/sk-ant-[A-Za-z0-9_-]{16,}/.test(text)) found.push('a Claude key');
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) found.push('a private key');
  if (/ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}/.test(text)) found.push('a GitHub token');
  // Any home folder, not only this computer's: a CI runner's would still be someone's path, but those are named below.
  for (const name of [user, ...extraNames].filter((n) => n && n.length >= 3)) {
    const quoted = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`/Users/${quoted}\\b|/home/${quoted}\\b|[A-Za-z]:\\\\+Users\\\\+${quoted}\\b`, 'i').test(text)) found.push(`the home folder of ${name}`);
  }
  return found;
}

function* filesUnder(dir) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const info = lstatSync(full);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) yield* filesUnder(full);
    else if (info.isFile()) yield full;
  }
}

export function checkFolder(folder, options = {}) {
  const problems = [];
  const asar = require('@electron/asar');
  const look = (where, name, read) => {
    for (const [pattern, what] of BAD_NAMES) if (pattern.test(name)) problems.push({ where, what });
    if (isRecordingName(name)) problems.push({ where, what: 'a recording' });
    for (const what of badContents(read(), options)) problems.push({ where, what });
  };
  let files = 0;
  for (const file of filesUnder(folder)) {
    const where = path.relative(folder, file);
    files++;
    look(where, path.basename(file), () => readFileSync(file));
    if (!file.endsWith('.asar')) continue;
    for (const inner of asar.listPackage(file)) {
      if (!asar.statFile(file, inner.slice(1)).size) continue;
      files++;
      look(`${where}:${inner}`, path.basename(inner), () => asar.extractFile(file, inner.slice(1)));
    }
  }
  return { files, problems };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [folder, ...names] = process.argv.slice(2);
  if (!folder) {
    console.log('Say which folder: node scripts/check-installer.mjs release/mac-arm64/Updraft.app');
    process.exit(2);
  }
  const { files, problems } = checkFolder(folder, { extraNames: names });
  console.log(`Checked ${files} files.`);
  for (const p of problems) console.log(`FOUND  ${p.what}: ${p.where}`);
  console.log(problems.length ? `${problems.length} problem(s).` : 'Nothing personal found.');
  process.exit(problems.length ? 1 : 0);
}
