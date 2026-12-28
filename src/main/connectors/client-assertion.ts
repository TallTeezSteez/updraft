// private_key_jwt (RFC 7523 2.2 and 3, OIDC Core 9): an app proves who it is at the token endpoint with a short-lived
// JWT it signed with its own private key. Updraft checks it against the public keys the app publishes in its own
// metadata document (inline `jwks`, or `jwks_uri` fetched by cimd.ts with the same SSRF rules). ChatGPT signs in
// this way. Node's crypto only, no library.
//
// What is checked, all of it, every time:
// - a compact JWS: three base64url parts, at most 8 KB;
// - alg only RS256, PS256, ES256 or EdDSA (Ed25519). Never "none", never HS* (an HMAC "signed" with the public key);
// - no crit, jku, x5u, jwk or x5c header: keys only ever come from the app's own document;
// - kid picks the key (with no kid, only if exactly one key fits); RSA keys at least 2048 bits, with an odd public
//   exponent of at least 65537;
// - the signature;
// - iss and sub are both the client_id; aud is exactly one of the server's own addresses (the issuer, the issuer
//   with "/", the token endpoint; for revocation also the revocation endpoint), as a string or in a list;
// - exp is required, not more than 30 seconds in the past (clock skew), and at most 10 minutes away (no long-lived
//   assertions); iat and nbf, if there, aren't more than 60 seconds in the future;
// - jti is required (at most 256 characters) and works once: kept until its exp.
// Every refusal says only "client authentication failed" to the app. The reason code goes to the diagnostics line
// (remote-server.ts), which never has the assertion, its signature or the keys. Only client_id + jti are kept, in
// memory, until exp.
import { createPublicKey, verify, constants, type KeyObject } from 'node:crypto';

export const JWT_BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
export const SIGNING_ALGS = ['RS256', 'PS256', 'ES256', 'EdDSA'] as const;
type SigningAlg = (typeof SIGNING_ALGS)[number];
const MAX_ASSERTION_CHARS = 8 * 1024;
/** An assertion may be valid for at most this long from now. */
const MAX_ASSERTION_LIFE_S = 10 * 60;
/** iat and nbf may be this far in the future. */
const CLOCK_SKEW_S = 60;
/** exp may be this far in the past (the app's clock a little ahead of the PC's). */
const EXP_SKEW_S = 30;
const MAX_JTI_CHARS = 256;
/** The most one-time ids kept at once. Only valid, signed assertions get in, so this is never reached by junk. */
const MAX_REPLAY_ENTRIES = 10_000;
const MIN_RSA_BITS = 2048;
const MIN_RSA_EXPONENT = 65537n;
const FORBIDDEN_HEADERS = ['crit', 'jku', 'x5u', 'jwk', 'x5c'];

/** Why an assertion was refused: a short code for the diagnostics line. */
export type AssertionReason =
  | 'too_long'
  | 'not_jws'
  | 'header_bad'
  | 'claims_bad'
  | 'alg_not_allowed'
  | 'header_not_allowed'
  | 'kid_bad'
  | 'kid_unknown'
  | 'kid_ambiguous'
  | 'no_key'
  | 'key_ambiguous'
  | 'key_unusable'
  | 'rsa_too_small'
  | 'rsa_exponent'
  | 'sig_invalid'
  | 'iss_sub_mismatch'
  | 'aud_mismatch'
  | 'exp_missing'
  | 'expired'
  | 'exp_too_far'
  | 'iat_future'
  | 'nbf_future'
  | 'jti_missing'
  | 'jti_replayed';

/** Why an assertion was refused. The app only ever hears CLIENT_AUTH_FAILED. */
export class AssertionError extends Error {
  constructor(
    readonly code: AssertionReason,
    /** No key with this kid: worth fetching the app's keys again once. */
    readonly unknownKid = false,
  ) {
    super(code);
  }
}

export const CLIENT_AUTH_FAILED = 'Client authentication failed.';

/** One-time jti values, per client, until their exp. */
export class ReplayCache {
  private seen = new Map<string, number>();

  get size(): number {
    return this.seen.size;
  }

  /** True the first time (and remembers it until expMs); false for a replay or when full. */
  use(clientId: string, jti: string, expMs: number, nowMs: number): boolean {
    const key = `${clientId}\n${jti}`;
    const known = this.seen.get(key);
    if (known !== undefined && known > nowMs) return false;
    if (this.seen.size >= MAX_REPLAY_ENTRIES) for (const [k, exp] of this.seen) if (exp <= nowMs) this.seen.delete(k);
    // Still full of live ones: refuse rather than forget one (fail closed).
    if (this.seen.size >= MAX_REPLAY_ENTRIES) return false;
    // Kept a little past exp, so the skew allowance can't let it in again.
    this.seen.set(key, expMs + EXP_SKEW_S * 1000);
    return true;
  }
}

const B64URL = /^[A-Za-z0-9_-]+$/;

function jsonPart(part: string, code: 'header_bad' | 'claims_bad'): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    throw new AssertionError(code);
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new AssertionError(code);
  return v as Record<string, unknown>;
}

/** The key types each alg may use. */
function fits(alg: SigningAlg, jwk: Record<string, unknown>): boolean {
  if (jwk.use !== undefined && jwk.use !== 'sig') return false;
  if (jwk.alg !== undefined && jwk.alg !== alg) return false;
  if (jwk.key_ops !== undefined && !(Array.isArray(jwk.key_ops) && jwk.key_ops.includes('verify'))) return false;
  if (alg === 'RS256' || alg === 'PS256') return jwk.kty === 'RSA' && typeof jwk.n === 'string' && typeof jwk.e === 'string';
  if (alg === 'ES256') return jwk.kty === 'EC' && jwk.crv === 'P-256' && typeof jwk.x === 'string' && typeof jwk.y === 'string';
  return jwk.kty === 'OKP' && jwk.crv === 'Ed25519' && typeof jwk.x === 'string';
}

/** An RSA public exponent that is odd and at least 65537 (small ones are a known weakness). */
export function rsaExponentOk(e: unknown): boolean {
  if (typeof e !== 'string' || !e || e.length > 12 || !B64URL.test(e)) return false;
  const bytes = Buffer.from(e, 'base64url');
  if (!bytes.length) return false;
  const n = BigInt(`0x${bytes.toString('hex')}`);
  return n >= MIN_RSA_EXPONENT && n % 2n === 1n;
}

/** Only the public members, so a JWKS that (wrongly) has a private part can't be used as one. */
function publicKey(jwk: Record<string, unknown>): KeyObject {
  if (jwk.kty === 'RSA' && !rsaExponentOk(jwk.e)) throw new AssertionError('rsa_exponent');
  const pub: Record<string, unknown> =
    jwk.kty === 'RSA' ? { kty: 'RSA', n: jwk.n, e: jwk.e } : jwk.kty === 'EC' ? { kty: 'EC', crv: jwk.crv, x: jwk.x, y: jwk.y } : { kty: 'OKP', crv: jwk.crv, x: jwk.x };
  let key: KeyObject;
  try {
    // (Node's JWK type isn't exported under one name across versions; the members were picked above.)
    key = createPublicKey({ key: pub as never, format: 'jwk' });
  } catch {
    throw new AssertionError('key_unusable');
  }
  if (jwk.kty === 'RSA' && (key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS) throw new AssertionError('rsa_too_small');
  return key;
}

function usableKeys(alg: SigningAlg, keys: readonly unknown[]): Record<string, unknown>[] {
  return keys.filter((k): k is Record<string, unknown> => Boolean(k) && typeof k === 'object' && !Array.isArray(k)).filter((k) => fits(alg, k));
}

/** The key the header asks for, from the app's own keys only. */
function pickKey(alg: SigningAlg, kid: string | undefined, keys: readonly unknown[]): KeyObject {
  const usable = usableKeys(alg, keys);
  if (kid !== undefined) {
    const match = usable.filter((k) => k.kid === kid);
    if (match.length !== 1) throw match.length ? new AssertionError('kid_ambiguous') : new AssertionError('kid_unknown', true);
    return publicKey(match[0]);
  }
  if (usable.length !== 1) throw usable.length ? new AssertionError('key_ambiguous') : new AssertionError('no_key', true);
  return publicKey(usable[0]);
}

function checkSignature(alg: SigningAlg, key: KeyObject, data: Buffer, sig: Buffer): boolean {
  try {
    switch (alg) {
      case 'RS256':
        return verify('sha256', data, { key, padding: constants.RSA_PKCS1_PADDING }, sig);
      case 'PS256':
        return verify('sha256', data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, sig);
      case 'ES256':
        return sig.length === 64 && verify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, sig);
      case 'EdDSA':
        return verify(null, data, key, sig);
    }
  } catch {
    return false;
  }
}

export interface AssertionCheck {
  clientId: string;
  /** The exact strings `aud` may be (see the top of this file). */
  audiences: readonly string[];
  nowMs: number;
  replay: ReplayCache;
}

/** The header of a compact JWS, checked (alg allow-list, no key-carrying headers), and its kid. */
function readHeader(assertion: string): { alg: SigningAlg; kid: string | undefined; parts: string[] } {
  if (typeof assertion !== 'string' || !assertion || assertion.length > MAX_ASSERTION_CHARS) throw new AssertionError('too_long');
  const parts = assertion.split('.');
  if (parts.length !== 3 || !parts.every((p) => B64URL.test(p))) throw new AssertionError('not_jws');
  const header = jsonPart(parts[0], 'header_bad');
  if (typeof header.alg !== 'string' || !(SIGNING_ALGS as readonly string[]).includes(header.alg)) throw new AssertionError('alg_not_allowed');
  for (const h of FORBIDDEN_HEADERS) if (h in header) throw new AssertionError('header_not_allowed');
  if (header.kid !== undefined && (typeof header.kid !== 'string' || !header.kid || header.kid.length > 256)) throw new AssertionError('kid_bad');
  return { alg: header.alg as SigningAlg, kid: header.kid as string | undefined, parts };
}

/**
 * Checks one client assertion against the app's keys. Throws AssertionError (unknownKid set when no key has the
 * header's kid, so the caller can fetch the keys again once). The jti is only used up once everything else passed.
 */
export function verifyAssertion(assertion: string, keys: readonly unknown[], check: AssertionCheck): void {
  const { alg, kid, parts } = readHeader(assertion);
  const key = pickKey(alg, kid, keys);
  if (!checkSignature(alg, key, Buffer.from(`${parts[0]}.${parts[1]}`), Buffer.from(parts[2], 'base64url'))) throw new AssertionError('sig_invalid');
  const c = jsonPart(parts[1], 'claims_bad');
  if (c.iss !== check.clientId || c.sub !== check.clientId) throw new AssertionError('iss_sub_mismatch');
  const aud = typeof c.aud === 'string' ? [c.aud] : Array.isArray(c.aud) ? c.aud : [];
  if (!aud.some((a) => typeof a === 'string' && check.audiences.includes(a))) throw new AssertionError('aud_mismatch');
  const now = check.nowMs / 1000;
  if (typeof c.exp !== 'number' || !Number.isFinite(c.exp)) throw new AssertionError('exp_missing');
  if (c.exp <= now - EXP_SKEW_S) throw new AssertionError('expired');
  if (c.exp > now + MAX_ASSERTION_LIFE_S) throw new AssertionError('exp_too_far');
  for (const k of ['iat', 'nbf'] as const) {
    if (c[k] === undefined) continue;
    if (typeof c[k] !== 'number' || !Number.isFinite(c[k]) || (c[k] as number) > now + CLOCK_SKEW_S) throw new AssertionError(k === 'iat' ? 'iat_future' : 'nbf_future');
  }
  if (typeof c.jti !== 'string' || !c.jti || c.jti.length > MAX_JTI_CHARS) throw new AssertionError('jti_missing');
  if (!check.replay.use(check.clientId, c.jti, c.exp * 1000, check.nowMs)) throw new AssertionError('jti_replayed');
}

/** A value for a diagnostics line: URL-safe characters only (anything else becomes "?"), at most 200. */
export function diagValue(v: unknown): string {
  return String(v).replace(/[^A-Za-z0-9._~:/?#[\]@!$&'()*+,;%-]/g, '?').slice(0, 200);
}

/**
 * What the diagnostics line may say about an assertion, read WITHOUT trusting it: alg, typ, whether there's a kid
 * and whether it is one of the app's keys, iss, sub and aud (URLs, cleaned and cut), exp and iat relative to now in
 * seconds, and the jti's length. Never the assertion, its signature, the jti itself or any key.
 */
export function describeAssertion(assertion: string, nowMs: number, keys?: readonly unknown[]): Record<string, string | number> {
  const parts = typeof assertion === 'string' && assertion.length <= MAX_ASSERTION_CHARS ? assertion.split('.') : [];
  if (parts.length !== 3 || !parts.every((p) => B64URL.test(p))) return { jws: 'no' };
  let h: Record<string, unknown>;
  let c: Record<string, unknown>;
  try {
    h = jsonPart(parts[0], 'header_bad');
    c = jsonPart(parts[1], 'claims_bad');
  } catch {
    return { jws: 'unreadable' };
  }
  const now = nowMs / 1000;
  const rel = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v - now) : 'none');
  const aud = typeof c.aud === 'string' ? [c.aud] : Array.isArray(c.aud) ? c.aud.filter((a) => typeof a === 'string').slice(0, 5) : [];
  const out: Record<string, string | number> = {
    alg: typeof h.alg === 'string' ? diagValue(h.alg).slice(0, 20) : 'none',
    typ: typeof h.typ === 'string' ? diagValue(h.typ).slice(0, 40) : 'none',
    kid: typeof h.kid === 'string' ? 'yes' : 'no',
    iss: typeof c.iss === 'string' ? diagValue(c.iss) : 'none',
    sub: typeof c.sub === 'string' ? diagValue(c.sub) : 'none',
    aud: aud.length ? diagValue(aud.join(',')) : 'none',
    exp_in_s: rel(c.exp),
    iat_in_s: rel(c.iat),
    jti_len: typeof c.jti === 'string' ? c.jti.length : 0,
  };
  if (keys && typeof h.kid === 'string') out.kid_match = keys.some((k) => k && typeof k === 'object' && (k as { kid?: unknown }).kid === h.kid) ? 'yes' : 'no';
  return out;
}
