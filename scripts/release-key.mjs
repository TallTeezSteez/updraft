// The release signing key. The private key never goes in the repo: it lives in your home folder
// (~/.updraft/release-keys/daily.pem, or the file UPDRAFT_RELEASE_KEY names). See docs/releasing.md.
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function releaseKeyPath(env = process.env, home = os.homedir()) {
  return env.UPDRAFT_RELEASE_KEY || path.join(home, '.updraft', 'release-keys', 'daily.pem');
}

/** The public keys built into the app, read from src/main/updates/verify.ts so there's only one list. */
export function builtInPublicKeys(verifySource) {
  const list = /UPDATE_PUBLIC_KEYS[^=]*=\s*\[([\s\S]*?)\]/.exec(verifySource)?.[1] ?? '';
  return [...list.matchAll(/'([A-Za-z0-9+/=]+)'/g)].map((m) => m[1]);
}

/**
 * Loads the signing key, or returns { error } in plain words. The key must be an Ed25519 key whose public half is
 * built into the app, or nobody's copy would accept what it signs.
 */
export function loadReleaseKey(file, verifySource) {
  if (!existsSync(file)) {
    return { error: `the release signing key isn't on this computer (looked for ${file}). Copy daily.pem from the other computer by hand (see docs/releasing.md), then run this again.` };
  }
  let key;
  try {
    key = createPrivateKey(readFileSync(file));
  } catch {
    return { error: `the release signing key at ${file} couldn't be read. Copy daily.pem again from the other computer (see docs/releasing.md).` };
  }
  if (key.asymmetricKeyType !== 'ed25519') return { error: `the file at ${file} isn't an Ed25519 signing key.` };
  const pub = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64');
  if (!builtInPublicKeys(verifySource).includes(pub)) {
    return { error: `the signing key at ${file} isn't one Updraft trusts (it doesn't match the keys in src/main/updates/verify.ts).` };
  }
  return { key };
}

/** Same bytes as signedPayload in src/shared/updates.ts (a test keeps them equal). */
export function signedPayload(m) {
  return JSON.stringify(['updraft-update-v2', m.version, m.url, m.file, m.size, m.sha256.toLowerCase(), m.notes, m.releasedAt]);
}

/** Adds releasedAt and signature to a version file. autoPaused is left out of the signed part on purpose. */
export function signManifest(manifest, key, releasedAt = new Date().toISOString()) {
  // The app keeps the first 5000 characters of the notes, so longer notes could never match the signature.
  if (typeof manifest.notes !== 'string' || manifest.notes.length > 5000) throw new Error('the release notes must be text of at most 5000 characters.');
  const signature = sign(null, Buffer.from(signedPayload({ ...manifest, releasedAt }), 'utf8'), key).toString('base64');
  return { ...manifest, releasedAt, signature };
}
