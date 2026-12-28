// Client ID Metadata Documents (CIMD): a web app says who it is with a client_id that is an https URL, and the
// worker fetches that URL to read the app's name and redirect addresses. There's no open registration.
//
// Fetching a URL a stranger chose is risky (SSRF), so:
// - https only, and only on exactly the hosts in CIMD_HOSTS (claude.ai, claude.com, chatgpt.com), port 443;
// - the host's addresses are looked up first and any private, loopback, link-local, CGNAT (100.64/10, which is
//   also Tailscale's), multicast or reserved address is refused; the connection then goes to that checked address;
// - no redirects, at most 16 KB, 5 seconds;
// - the document's own client_id must be exactly the URL; good documents are kept for 5 minutes.
// A private_key_jwt app's keys (jwks_uri) are fetched the same way: an allowed host (CIMD_HOSTS, plus the exact
// JWKS_EXTRA_HOSTS, empty for now), public address only, pinned, no redirects, at most 64 KB, kept 10 minutes.
// The lookup and the request are injectable, so tests use a local fake host.
import { lookup as dnsLookup } from 'node:dns/promises';
import type http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { CIMD_HOSTS, REDIRECT_URIS } from './protocol';

/**
 * The token_endpoint_auth_method values an app document may have. "none" is what claude.ai uses (and must stay: Claude
 * needs it for CIMD). A client secret is accepted but can't be and isn't checked (Updraft never gave one out).
 * private_key_jwt (ChatGPT) is checked for real against the app's own published keys (client-assertion.ts).
 */
export const TOKEN_AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic', 'private_key_jwt'] as const;
type TokenAuthMethod = (typeof TOKEN_AUTH_METHODS)[number];

/**
 * Hosts besides CIMD_HOSTS that an app's jwks_uri may be on. Empty: a jwks_uri must be on the same allowed hosts as
 * documents. Only ever add an exact host seen in a real app's document, with a note of where it was seen.
 */
const JWKS_EXTRA_HOSTS: readonly string[] = [];

const CIMD_MAX_BYTES = 16 * 1024;
const JWKS_MAX_BYTES = 64 * 1024;
const CIMD_TIMEOUT_MS = 5_000;
const CIMD_CACHE_MS = 5 * 60_000;
const JWKS_CACHE_MS = 10 * 60_000;
/** An unknown kid fetches the keys again, at most this often per address (a key change, not a flood). */
const JWKS_REFETCH_MS = 30_000;
const MAX_KEYS = 20;
const CACHE_MAX = 16;

export interface CimdClient {
  clientId: string;
  /** The app's own name from its document (a label only), cleaned. */
  name: string;
  /** The host the document is on (one of CIMD_HOSTS). */
  host: string;
  redirectUris: string[];
  /** How the app says who it is at the token endpoint ("none" when the document doesn't say). */
  authMethod: TokenAuthMethod;
  /** private_key_jwt: the app's public keys, inline in its document... */
  jwks?: unknown[];
  /** ...or where they are (checked like a document address). */
  jwksUri?: string;
}

/** A refusal with a plain message (shown on the sign-in page) and a short code (for the diagnostics line). */
export class CimdError extends Error {
  constructor(
    message: string,
    readonly code = 'cimd_refused',
  ) {
    super(message);
  }
}

/** What the diagnostics line may say about a fetched document (all from the document; URLs and hosts only). */
export interface CimdFetched {
  clientId: string;
  /** The document's own token_endpoint_auth_method: a known value, "absent", or "other". */
  declaredMethod: string;
  keys: 'jwks' | 'jwks_uri' | 'none';
  jwksHost: string | null;
  redirectHosts: string[];
}

export interface CimdDeps {
  /** Every address the host has. */
  resolve(host: string): Promise<string[]>;
  /** A GET to `url`, connecting to `address` (already checked). Resolves with the response, body unread. */
  get(url: URL, address: string, signal: AbortSignal): Promise<http.IncomingMessage>;
  now?(): number;
  timeoutMs?: number;
}

// Every range a public web app's document can't be on.
const blocked = new net.BlockList();
for (const [net4, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net4, bits, 'ipv4');
for (const [net6, bits] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) blocked.addSubnet(net6, bits, 'ipv6');

/** True for any address a fetched document must never come from (private, loopback, link-local, CGNAT, ...). */
export function isPrivateAddress(address: string): boolean {
  const kind = net.isIP(address);
  if (kind === 4) return blocked.check(address, 'ipv4');
  if (kind !== 6) return true;
  const a = address.toLowerCase();
  // IPv4 inside IPv6 (::ffff:10.0.0.1, ::10.0.0.1): judged as IPv4.
  const mapped = /^(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) return blocked.check(mapped[1], 'ipv4');
  if (/^::ffff:/.test(a)) return true;
  return blocked.check(a, 'ipv6');
}

/** The client_id as a URL Updraft may fetch, or a CimdError saying why not. Nothing is fetched here. */
export function checkClientId(clientId: unknown): URL {
  if (typeof clientId !== 'string' || !clientId || clientId.length > 512) throw new CimdError('Missing or too long client_id.');
  let u: URL;
  try {
    u = new URL(clientId);
  } catch {
    throw new CimdError('client_id must be an https URL.');
  }
  if (u.protocol !== 'https:') throw new CimdError('client_id must be an https URL.');
  if (u.username || u.password || u.hash || u.port) throw new CimdError('client_id has parts Updraft does not accept.');
  if (!CIMD_HOSTS.includes(u.hostname)) throw new CimdError('Updraft does not know this app.');
  if (u.pathname === '/' || u.pathname === '') throw new CimdError('client_id needs a path.');
  if (u.href !== clientId) throw new CimdError('client_id is not in its plain form.');
  return u;
}

/** Strips control and direction characters; at most 50 characters; the host if nothing is left. */
function cleanClientName(raw: unknown, host: string): string {
  const s = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩<>"'`&]/g, '').replace(/\s+/g, ' ').trim().slice(0, 50) : '';
  return s || host;
}

/** Checks a fetched document against its URL. */
export function parseDocument(text: string, url: URL): CimdClient {
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new CimdError('The app document is not JSON.');
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new CimdError('The app document is not an object.');
  if (doc.client_id !== url.href) throw new CimdError("The app document's client_id doesn't match its address.");
  const uris = doc.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 20 || !uris.every((x) => typeof x === 'string' && x.length <= 512)) throw new CimdError('The app document has no usable redirect_uris.');
  // A client secret is accepted but never checked (Updraft never gave one out; see remote-server.ts clientAuth).
  // private_key_jwt needs the app's public keys in the document (jwks) or at a checked address (jwks_uri). Anything
  // else (tls_client_auth, client_secret_jwt, ...) is refused.
  const method = doc.token_endpoint_auth_method;
  if (method !== undefined && !(TOKEN_AUTH_METHODS as readonly unknown[]).includes(method)) {
    const named = typeof method === 'string' && /^[a-z_]{1,40}$/.test(method) ? ` (${method})` : '';
    throw new CimdError(`Updraft can't use this app's sign-in method${named}. It accepts none, client_secret_post, client_secret_basic or private_key_jwt.`, 'method_not_supported');
  }
  if (doc.grant_types !== undefined && !(Array.isArray(doc.grant_types) && doc.grant_types.includes('authorization_code'))) throw new CimdError('The app document does not use authorization codes.');
  const client: CimdClient = { clientId: url.href, name: cleanClientName(doc.client_name, url.hostname), host: url.hostname, redirectUris: uris as string[], authMethod: (method as TokenAuthMethod | undefined) ?? 'none' };
  if (client.authMethod === 'private_key_jwt') {
    // RFC 7591: one or the other, never both.
    if ((doc.jwks === undefined) === (doc.jwks_uri === undefined)) throw new CimdError('The app document must have either jwks or jwks_uri for private_key_jwt.', 'jwks_missing');
    if (doc.jwks !== undefined) client.jwks = jwksKeys(doc.jwks);
    else client.jwksUri = checkKeysUrl(doc.jwks_uri).href;
  }
  return client;
}

/** The "keys" of a JWK Set: an array of at most 20 objects, or a CimdError. */
function jwksKeys(raw: unknown): unknown[] {
  const keys = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { keys?: unknown }).keys : undefined;
  if (!Array.isArray(keys) || !keys.length || keys.length > MAX_KEYS || !keys.every((k) => k && typeof k === 'object' && !Array.isArray(k))) throw new CimdError("The app's keys (jwks) are not usable.", 'jwks_unusable');
  return keys;
}

/** A jwks_uri Updraft may fetch: the same rules as a client_id (https, an allowed host, no port), or a CimdError. */
function checkKeysUrl(raw: unknown): URL {
  if (typeof raw !== 'string' || !raw || raw.length > 512) throw new CimdError("The app's jwks_uri is missing or too long.", 'jwks_uri_bad');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new CimdError("The app's jwks_uri must be an https URL.", 'jwks_uri_bad');
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.hash || u.port || u.href !== raw) throw new CimdError("The app's jwks_uri has parts Updraft does not accept.", 'jwks_uri_bad');
  if (!CIMD_HOSTS.includes(u.hostname) && !JWKS_EXTRA_HOSTS.includes(u.hostname)) throw new CimdError(`The app's keys are on a host Updraft doesn't allow (${u.hostname.replace(/[^a-z0-9.-]/g, '').slice(0, 80)}).`, 'jwks_host_not_allowed');
  return u;
}

/** The redirect is listed in the app's document AND in Updraft's own list for that app's host. */
export function redirectAllowed(client: CimdClient, redirectUri: unknown): { ok: true; verified: boolean } | { ok: false } {
  if (typeof redirectUri !== 'string' || !client.redirectUris.includes(redirectUri)) return { ok: false };
  const known = REDIRECT_URIS.find((r) => r.uri === redirectUri && r.hosts.includes(client.host));
  return known ? { ok: true, verified: known.verified } : { ok: false };
}

/** The real lookup and request: Node's DNS and https, pinned to the checked address. */
export const realCimdDeps: CimdDeps = {
  resolve: async (host) => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address),
  get: (url, address, signal) =>
    new Promise((resolve, reject) => {
      const family = net.isIP(address);
      const req = https.get(url, {
        signal,
        headers: { Accept: 'application/json', 'User-Agent': 'Updraft-Connectors' },
        // The connection goes to the address checked above, never a second lookup (no DNS-rebinding window).
        lookup: ((_h: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) => (opts?.all ? cb(null, [{ address, family }]) : cb(null, address, family))) as unknown as typeof import('node:dns').lookup,
        agent: false,
      });
      req.once('response', resolve);
      req.once('error', reject);
    }),
};

/**
 * A fetched document, for the diagnostics line: its client_id, declared method, where its keys are (host only) and
 * the hosts of its redirect addresses. Nothing else from it. Works on a document that was refused, too.
 */
function summarizeDocument(text: string, clientId: string): CimdFetched {
  let doc: Record<string, unknown> = {};
  try {
    const v = JSON.parse(text) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v)) doc = v as Record<string, unknown>;
  } catch {
    /* not JSON: only the client_id is known */
  }
  const m = doc.token_endpoint_auth_method;
  const declaredMethod = m === undefined ? 'absent' : typeof m === 'string' && /^[a-z_]{1,40}$/.test(m) ? m : 'other';
  const host = (u: unknown) => {
    try {
      return typeof u === 'string' ? new URL(u).hostname.replace(/[^a-z0-9.-]/g, '').slice(0, 80) : null;
    } catch {
      return null;
    }
  };
  const uris = Array.isArray(doc.redirect_uris) ? doc.redirect_uris.slice(0, 20) : [];
  return {
    clientId,
    declaredMethod,
    keys: doc.jwks !== undefined ? 'jwks' : doc.jwks_uri !== undefined ? 'jwks_uri' : 'none',
    jwksHost: host(doc.jwks_uri),
    redirectHosts: [...new Set(uris.map(host).filter((h): h is string => Boolean(h)))],
  };
}

export class CimdFetcher {
  private cache = new Map<string, { client: CimdClient; until: number }>();
  /** Diagnostics: told about every document fetched (refused ones too, with the refusal's code). */
  onFetched?: (doc: CimdFetched, refused: string | null) => void;
  /** Real fetches made (for tests). */
  fetches = 0;

  constructor(private readonly deps: CimdDeps = realCimdDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** A good document from the last 5 minutes, without fetching. */
  cached(clientId: string): CimdClient | null {
    const hit = this.cache.get(clientId);
    if (hit && hit.until > this.now()) return hit.client;
    if (hit) this.cache.delete(clientId);
    return null;
  }

  /** The app behind a client_id. Throws CimdError on anything not allowed. */
  async fetch(clientId: string): Promise<CimdClient> {
    const url = checkClientId(clientId);
    const hit = this.cached(url.href);
    if (hit) return hit;
    this.fetches++;
    let text = '';
    let client: CimdClient;
    try {
      text = await this.timed((signal) => this.load(url, signal, CIMD_MAX_BYTES));
      client = parseDocument(text, url);
    } catch (err) {
      this.onFetched?.(summarizeDocument(text, url.href), err instanceof CimdError ? err.code : 'fetch_failed');
      throw err;
    }
    this.onFetched?.(summarizeDocument(text, url.href), null);
    if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(url.href, { client, until: this.now() + CIMD_CACHE_MS });
    return client;
  }

  private jwksCache = new Map<string, { keys: unknown[]; until: number; at: number }>();
  /** Real key fetches made (for tests). */
  jwksFetches = 0;

  /**
   * A private_key_jwt app's public keys: inline from its document, or from its jwks_uri (the same safe fetch as a
   * document: checked host, public address only, pinned, no redirects, 64 KB, 5 s), kept 10 minutes. `fresh` (an
   * unknown kid) fetches again, at most once every 30 seconds per address.
   */
  async jwks(client: CimdClient, fresh = false): Promise<unknown[]> {
    if (client.jwks) return client.jwks;
    if (!client.jwksUri) throw new CimdError('The app has no keys.');
    const url = checkKeysUrl(client.jwksUri);
    const now = this.now();
    const hit = this.jwksCache.get(url.href);
    if (hit && hit.until > now && (!fresh || now - hit.at < JWKS_REFETCH_MS)) return hit.keys;
    this.jwksFetches++;
    const keys = await this.timed((signal) =>
      this.load(url, signal, JWKS_MAX_BYTES).then((text) => {
        try {
          return jwksKeys(JSON.parse(text));
        } catch (err) {
          throw err instanceof CimdError ? err : new CimdError("The app's keys are not JSON.");
        }
      }),
    );
    if (this.jwksCache.size >= CACHE_MAX) this.jwksCache.delete(this.jwksCache.keys().next().value!);
    this.jwksCache.set(url.href, { keys, until: this.now() + JWKS_CACHE_MS, at: this.now() });
    return keys;
  }

  /** Runs one fetch with the time limit; anything that isn't a CimdError becomes "couldn't be fetched". */
  private async timed<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timeoutMs = this.deps.timeoutMs ?? CIMD_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new CimdError('The app document took too long.', 'fetch_timeout'));
      }, timeoutMs);
    });
    try {
      return await Promise.race([run(controller.signal), timeout]);
    } catch (err) {
      controller.abort();
      if (err instanceof CimdError) throw err;
      throw new CimdError("The app document couldn't be fetched.", 'fetch_failed');
    } finally {
      clearTimeout(timer);
    }
  }

  /** The body of one safe GET (see the top of this file), at most `max` bytes. */
  private async load(url: URL, signal: AbortSignal, max: number): Promise<string> {
    let addresses: string[];
    try {
      addresses = await this.deps.resolve(url.hostname);
    } catch {
      throw new CimdError("The app's address couldn't be found.", 'dns_failed');
    }
    if (!addresses.length || addresses.some(isPrivateAddress)) throw new CimdError("The app's address is not a public one.", 'address_private');
    const res = await this.deps.get(url, addresses[0], signal);
    try {
      if (res.statusCode !== 200) throw res.statusCode && res.statusCode >= 300 && res.statusCode < 400 ? new CimdError('The app document redirects, which Updraft does not follow.', 'fetch_redirect') : new CimdError('The app document could not be read.', 'fetch_status');
      const type = String(res.headers['content-type'] ?? '');
      if (!/^application\/(?:[\w.+-]+\+)?json\b/i.test(type)) throw new CimdError('The app document is not JSON.', 'not_json');
      const length = Number(res.headers['content-length']);
      if (Number.isFinite(length) && length > max) throw new CimdError('The app document is too large.', 'too_large');
      return await new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > max) {
            // Said first: stopping the download below can report an error of its own.
            reject(new CimdError('The app document is too large.', 'too_large'));
            res.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', () => reject(new CimdError("The app document couldn't be fetched.")));
        res.on('aborted', () => reject(new CimdError("The app document couldn't be fetched.")));
      });
    } finally {
      if (!res.complete) res.destroy();
    }
  }
}
