// Brakes for automatic updates: is this version file signed by us, not paused, and at least a day old?
// Step 1 only adds the checks; nothing downloads or installs by itself yet. The Check for updates button doesn't use
// them, so version files from before signing (and copies of Updraft from before this) keep working as they did.
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { parseBrakes, parseManifest, signedPayload, waitedLongEnough, type SignedFields, type UpdateManifest } from '../../shared/updates';

/**
 * The public halves of the two release keys (Ed25519, SPKI DER, base64). The private halves never go in the repo:
 * see docs/releasing.md. Daily signs every release; backup lives offline and is only for when daily is lost.
 * scripts/release.mjs reads this file to make sure the key it signs with is one of these.
 */
export const UPDATE_PUBLIC_KEYS: readonly string[] = [
  'MCowBQYDK2VwAyEAckRir+aA6xrC4hfHX44vBc4pijfJlh72sL48aBEpU2A=', // daily
  'MCowBQYDK2VwAyEAeaxUFL8W7o2QNB8v4lpdEYtYGOz/HK9CsCbedN3zzGQ=', // backup
];

function toKey(base64: string): KeyObject | null {
  try {
    const key = createPublicKey({ key: Buffer.from(base64, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch {
    return null;
  }
}

/** True if one of `keys` signed this version, link, file name, size, fingerprint, notes and release date. */
export function signatureMatches(
  m: SignedFields,
  signature: string,
  keys: readonly string[] = UPDATE_PUBLIC_KEYS,
): boolean {
  const payload = Buffer.from(signedPayload(m), 'utf8');
  const sig = Buffer.from(signature, 'base64');
  if (sig.length !== 64) return false;
  return keys.some((k) => {
    const key = toKey(k);
    if (!key) return false;
    try {
      return verify(null, payload, key, sig);
    } catch {
      return false;
    }
  });
}

export type AutoVerdict =
  | { ok: true; manifest: UpdateManifest; releasedAt: string }
  | { ok: false; reason: 'bad-file' | 'unsigned' | 'bad-signature' | 'paused' | 'too-new' };

/**
 * May this version file be downloaded and installed without a click? Every brake must hold: the file reads right,
 * it's signed by a built-in key, the pause switch is off, and a day has passed since the release date.
 * It doesn't compare versions; the caller still does that, as the button does.
 */
export function judgeForAutomatic(
  text: string,
  isAllowedUrl: (url: string) => boolean,
  now: number,
  keys: readonly string[] = UPDATE_PUBLIC_KEYS,
): AutoVerdict {
  const manifest = parseManifest(text, isAllowedUrl);
  if (!manifest) return { ok: false, reason: 'bad-file' };
  const { releasedAt, signature, autoPaused } = parseBrakes(text);
  if (!releasedAt || !signature) return { ok: false, reason: 'unsigned' };
  if (!signatureMatches({ ...manifest, releasedAt }, signature, keys)) return { ok: false, reason: 'bad-signature' };
  if (autoPaused) return { ok: false, reason: 'paused' };
  if (!waitedLongEnough(releasedAt, now)) return { ok: false, reason: 'too-new' };
  return { ok: true, manifest, releasedAt };
}
