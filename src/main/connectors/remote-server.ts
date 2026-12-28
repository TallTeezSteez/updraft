// Web access (step 6): a built-in OAuth 2.1 authorization server and a protected MCP endpoint, so claude.ai, the
// Claude phone app and ChatGPT can search your meetings through a web address (MCP authorization spec 2025-11-25).
// It runs in the Connectors worker on its own port (47822), 127.0.0.1 only; Tailscale Funnel (step 6b) brings the
// web address here. Nothing here runs unless both switches are on and a web address is set.
//
// How it stays safe:
// - only OAuth access tokens are accepted (never the local key), 1 hour each, only for <web address>/mcp;
// - no open registration: apps say who they are with a metadata document on claude.ai, claude.com or chatgpt.com
//   (cimd.ts), and may only be sent back to a redirect listed there AND in Updraft's own list. An app that sends a
//   client secret (ChatGPT) is accepted, but the secret is never checked or kept: Updraft never gave one out
//   (clientAuth below says why that's safe);
// - nobody can even ask without the one-time pairing word the PC shows after you click "Connect a web app" (40
//   bits, 5 minutes). The sign-in link always shows the same word form, open or not, so nobody can tell from
//   outside; wrong words take no place and use up no limit. Then each request's browser page shows a 4-digit code
//   that the PC never shows: you type it into Updraft, and only the request with that code is approved. So a
//   stranger's request that arrives at the same time can't be approved by mistake. Up to 3 wait at once (2 minutes
//   each); 3 wrong codes close pairing. The waiting page answers only the browser that typed the word (a cookie);
// - PKCE S256 is required; codes work once, for 60 seconds; refresh tokens (only with offline_access) change on
//   every use, and an old one used again signs that sign-in out;
// - only hashes of tokens and codes are kept; limits on every endpoint that a stranger can't use up for you; short
//   timeouts; the same four read-only tools as on the PC plus ChatGPT's read-only search and fetch over the same
//   meetings, and never dictation history.
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { APPROVAL_MS, REMOTE_MESSAGES } from '../../shared/connectors';
import { AssertionError, CLIENT_AUTH_FAILED, JWT_BEARER, ReplayCache, SIGNING_ALGS, describeAssertion, diagValue, verifyAssertion } from './client-assertion';
import { CimdError, TOKEN_AUTH_METHODS, checkClientId, redirectAllowed, type CimdClient, type CimdFetcher } from './cimd';
import type { MeetingIndex } from './index-cache';
import { json, plain, readBody, serveMcp } from './mcp-endpoint';
import { tokenHash, type Issued, type OAuthStore } from './oauth-store';
import { CONNECTORS_PATH, MAX_PENDING, MAX_WRONG_CODES, REMOTE_SCOPE, normalizePairingWord, REMOTE_SCOPES, REMOTE_TOOL_NAMES, type ApproveResult, type PendingApproval } from './protocol';
import { BadTokenGuard, RateLimit } from './rate-limit';
import type { ReadLog } from './read-log';
import { randomPairingWord } from './pairing-word';
import { approvePage, messagePage, pairingWordPage } from './remote-pages';
import { REMOTE_ONLY_TOOLS, TOOLS, type ToolDef } from './tools';

export const LOOPBACK = '127.0.0.1';
const CODE_TTL_MS = 60_000;
/** Where ChatGPT's search results point (<web address>/meetings/<id>). Always 404: never any content. */
const MEETINGS_PATH = '/meetings';
/** Diagnostics lines per minute, all together; more are counted and the count goes on the next line. */
const DIAG_PER_MINUTE = 30;
/** Diagnostics stay on this long after an Allow (the app's token calls come right after it). */
const DIAG_AFTER_ALLOW_MS = 30 * 60_000;
const DIAG_PREFIX = '[connectors] web access: token';

/** One diagnostics record: names to short values (cleaned by diagValue when the line is made). */
type Diag = Record<string, string | number | boolean | null | undefined>;

/**
 * How an app may prove who it is at /token and /revoke:
 * - assertion_or_none: at sign-in, for an app whose document says private_key_jwt. A valid assertion, or nothing
 *   (a public client with PKCE): ChatGPT declares private_key_jwt but sends no assertion (seen live 2026-11-08).
 *   A secret (Basic or client_secret) is refused for such an app.
 * - assertion: a sign-in made with an assertion; every refresh and revocation needs one too.
 * - none: a sign-in made with nothing; refresh and revocation with nothing as well.
 * - any_but_assertion: every other app (none, or a secret that is never checked); an assertion is refused.
 */
type AuthPolicy = 'assertion_or_none' | 'assertion' | 'none' | 'any_but_assertion';

/** What a sign-in's refresh and revocation must use. */
function signInPolicy(method: 'private_key_jwt' | 'none' | undefined): AuthPolicy {
  return method === 'private_key_jwt' ? 'assertion' : method === 'none' ? 'none' : 'any_but_assertion';
}

function prefixed(prefix: string, o: Record<string, string | number>): Diag {
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [`${prefix}${k}`, v]));
}
/** An answered request keeps its place this long, so its browser can collect the answer. */
const COLLECT_MS = 60_000;
/** Wrong pairing words are reported to the PC at most this often. */
const WRONG_WORDS_REPORT_MS = 1_000;

export interface RemoteLimits {
  /** Sign-in requests per minute while pairing is open (all apps together). Closed: answered without counting. */
  authorize: number;
  /** Metadata documents fetched per minute (cached ones don't count). */
  cimd: number;
  /** Token and revocation calls per minute that don't carry a live code or token (failures), all together. */
  tokenFailures: number;
  /** Token and revocation calls per minute with a live code or token, per sign-in. */
  perSignIn: number;
  /** Tool calls per minute, per sign-in. */
  toolCalls: number;
  /** MCP requests per minute, per sign-in (pings, lists, calls). */
  mcp: number;
  /** Reloads per minute of one waiting page (it reloads every 2 s). */
  waitPerRequest: number;
  /** Reloads per minute with an unknown request (all together). */
  badWait: number;
}

export const DEFAULT_LIMITS: RemoteLimits = { authorize: 10, cimd: 10, tokenFailures: 10, perSignIn: 10, toolCalls: 60, mcp: 120, waitPerRequest: 60, badWait: 120 };

export interface RemoteTimeouts {
  headersMs: number;
  requestMs: number;
  keepAliveMs: number;
  /** How often Node checks for clients that ran out of time. */
  checkMs: number;
}

/** Shorter than the local server's: the web address is open to the internet. */
export const DEFAULT_TIMEOUTS: RemoteTimeouts = { headersMs: 5_000, requestMs: 10_000, keepAliveMs: 2_000, checkMs: 1_000 };
const MAX_CONNECTIONS = 32;

export interface RemoteServerOptions {
  port: number;
  /** The web address from Settings (e.g. https://pc.tailnet.ts.net). Never taken from a request. */
  baseUrl: string;
  store: OAuthStore;
  index: MeetingIndex;
  log: ReadLog;
  cimd: CimdFetcher;
  version?: string;
  /** The requests waiting on the PC changed. Never with their codes. */
  onPendings?(list: PendingApproval[]): void;
  /** Pairing closed by itself (Allow, or 3 wrong codes). */
  onPairingClosed?(): void;
  /** How many wrong pairing words were tried during the current pairing (for the PC's warning). */
  onWrongWords?(count: number): void;
  /**
   * The first request refused for its Host (once per start), for the log: only the Host and X-Forwarded-Host and
   * -Proto values, and whether X-Forwarded-For was there (never its address). Nothing else from the request.
   */
  onWrongHost?(headers: WrongHostHeaders): void;
  /**
   * Diagnostics for the sign-in steps a web app takes without the browser (the final redirect, /token, /revoke, app
   * documents fetched): one line each, at most DIAG_PER_MINUTE a minute. Never an assertion, signature, secret,
   * code, token, PKCE value or key; see diag().
   */
  onDiag?(line: string): void;
  now?(): number;
  limits?: Partial<RemoteLimits>;
  timeouts?: Partial<RemoteTimeouts>;
}

/** What the log gets about a refused Host (see onWrongHost). */
export interface WrongHostHeaders {
  host: string;
  forwardedHost: string;
  forwardedProto: string;
  forwardedFor: boolean;
}

/** A header value safe for one log line: printable ASCII, 120 characters at most. */
function logValue(v: string | string[] | undefined): string {
  const s = Array.isArray(v) ? v.join(',') : (v ?? '');
  return s.replace(/[^\x20-\x7e]/g, '?').slice(0, 120);
}

export function wrongHostHeaders(req: http.IncomingMessage): WrongHostHeaders {
  return {
    host: logValue(req.headers.host),
    forwardedHost: logValue(req.headers['x-forwarded-host']),
    forwardedProto: logValue(req.headers['x-forwarded-proto']),
    forwardedFor: req.headers['x-forwarded-for'] !== undefined,
  };
}

/**
 * The tools web apps get: only the six in REMOTE_TOOL_NAMES (the four meeting tools, then ChatGPT's search and
 * fetch), whatever else the local server offers.
 */
export function remoteTools(all: readonly ToolDef[] = [...TOOLS, ...REMOTE_ONLY_TOOLS]): ToolDef[] {
  return all.filter((t) => REMOTE_TOOL_NAMES.includes(t.name));
}

interface Pending {
  view: PendingApproval;
  /** Only ever on the browser page. */
  code: string;
  waitId: string;
  /** The cookie set on the browser that typed the pairing word. */
  cookieName: string;
  cookieValue: string;
  /** Which "Connect a web app" it came in during. */
  session: number;
  client: CimdClient;
  redirectUri: string;
  state: string | null;
  challenge: string;
  resource: string;
  scope: string;
  outcome: null | { kind: 'code'; code: string } | { kind: 'denied' };
  decidedAt: number | null;
  timer: NodeJS.Timeout | null;
}

interface CodeRecord {
  clientId: string;
  clientName: string;
  clientHost: string;
  redirectUri: string;
  challenge: string;
  resource: string;
  scope: string;
  exp: number;
  used: boolean;
  familyId: string | null;
  /** The app as its document said at sign-in: how it must prove who it is at the token endpoint, and its keys. */
  client: CimdClient;
}

const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

function s256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** One value per name, or null if any name is given twice (RFC 6749: parameters must not repeat). */
function single(params: URLSearchParams): Map<string, string> | null {
  const out = new Map<string, string>();
  for (const [k, v] of params) {
    if (out.has(k)) return null;
    out.set(k, v);
  }
  return out;
}

type ClientAuthOk = Extract<ClientAuth, { ok: true }>;

export type ClientAuth =
  | { ok: true; clientId: string | null; method: 'none' | 'client_secret_post' | 'client_secret_basic' }
  /** RFC 7523: checked later against the keys of the app the code or sign-in belongs to. */
  | { ok: true; clientId: string | null; method: 'private_key_jwt'; assertion: string }
  | { ok: false; error: 'invalid_request' | 'invalid_client'; description: string; basic: boolean; reason: string };

/** RFC 6749 2.3.1: Basic credentials are form-urlencoded before base64 ('+' is a space). null if badly encoded. */
function formDecode(s: string): string | null {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return null;
  }
}

/**
 * Who a token or revocation call says it is: Authorization: Basic (client_id:secret), client_id and client_secret in
 * the form, or just a client_id (public client). Only the client_id is used.
 *
 * The secret is accepted and NEVER checked, kept, logged or sent back. Updraft has no open registration and never
 * gave any app a secret, so there is nothing to compare it with. ChatGPT's app document still says it sends one, so
 * refusing it would lock ChatGPT out. Safety comes from the rest, unchanged: the pairing word, the code typed on the
 * PC, the exact redirect from the app's own document, PKCE S256, and codes that work once for 60 seconds, bound to
 * the app, redirect and resource. Refresh tokens stay bound to the client_id.
 *
 * Refused: two ways at once (RFC 6749 2.3), a Basic client_id that differs from the form's, a broken Basic header,
 * any other Authorization scheme. No message ever includes the secret.
 */
export function clientAuth(header: string | undefined, q: Map<string, string>): ClientAuth {
  const bodyId = q.get('client_id');
  const bodySecret = q.get('client_secret');
  // private_key_jwt (RFC 7523 2.2): a signed assertion, and nothing else with it.
  if (q.has('client_assertion') || q.has('client_assertion_type')) {
    if (header !== undefined || bodySecret !== undefined) return { ok: false, error: 'invalid_request', description: 'Use one way to say who the app is, not two.', basic: false, reason: 'two_auth_methods' };
    if (q.get('client_assertion_type') !== JWT_BEARER) return { ok: false, error: 'invalid_client', description: CLIENT_AUTH_FAILED, basic: false, reason: 'assertion_type_wrong' };
    const assertion = q.get('client_assertion') ?? '';
    if (!assertion) return { ok: false, error: 'invalid_client', description: CLIENT_AUTH_FAILED, basic: false, reason: 'assertion_missing' };
    return { ok: true, clientId: bodyId ?? null, method: 'private_key_jwt', assertion };
  }
  if (header === undefined) {
    if (bodySecret !== undefined) {
      if (!bodyId) return { ok: false, error: 'invalid_request', description: 'client_secret needs a client_id.', basic: false, reason: 'secret_without_client_id' };
      return { ok: true, clientId: bodyId, method: 'client_secret_post' };
    }
    return { ok: true, clientId: bodyId ?? null, method: 'none' };
  }
  const m = /^Basic +([A-Za-z0-9+/]+=*) *$/i.exec(header);
  if (!m) return { ok: false, error: 'invalid_client', description: 'Only Basic client authentication is accepted here.', basic: true, reason: 'auth_header_not_basic' };
  if (bodySecret !== undefined) return { ok: false, error: 'invalid_request', description: 'Use one way to say who the app is, not two.', basic: true, reason: 'two_auth_methods' };
  const decoded = Buffer.from(m[1], 'base64').toString('utf8');
  // client_ids here are https URLs, which have a ':' of their own. The RFC says to encode it (https%3A...), but if an
  // app sends it raw, the split is at the first ':' after "https://" (a client_id never has a port).
  const at = /^https:\/\//i.test(decoded) ? decoded.indexOf(':', 'https://'.length) : decoded.indexOf(':');
  const id = at > 0 ? formDecode(decoded.slice(0, at)) : null;
  // The secret part is only checked to be decodable, then dropped.
  if (!id || formDecode(decoded.slice(at + 1)) === null) return { ok: false, error: 'invalid_client', description: 'The Basic client credentials are malformed.', basic: true, reason: 'basic_malformed' };
  if (bodyId !== undefined && bodyId !== id) return { ok: false, error: 'invalid_client', description: "The client_id in the form doesn't match the one in the Authorization header.", basic: true, reason: 'basic_id_mismatch' };
  return { ok: true, clientId: id, method: 'client_secret_basic' };
}

/** The "4th request" page (and the PC's warning when more than one waits). */
const OTHERS_WAITING = REMOTE_MESSAGES.othersWaiting;

const CLOSED_TITLE = 'Not accepting new connections';
const CLOSED_TEXT = 'To connect a web app, open Updraft on your PC, go to Settings › Connectors and click Connect a web app. Then try again within 5 minutes.';

export class RemoteServer {
  private readonly server: http.Server;
  private readonly base: string;
  private readonly host: string;
  private wrongHostLogged = false;
  readonly resource: string;
  /** The current "Connect a web app": its pairing word, end, and wrong codes typed on the PC. */
  private session: { id: number; until: number; word: string; closed: boolean; wrong: number; wrongWords: number } | null = null;
  private wordsTimer: NodeJS.Timeout | null = null;
  private sessionSeq = 0;
  /** Compared against when pairing is closed, so a wrong word takes the same time either way. */
  private readonly dummyWord = randomPairingWord();
  private pendings: Pending[] = [];
  private codes = new Map<string, CodeRecord>();
  readonly limits: RemoteLimits;
  readonly timeouts: RemoteTimeouts;
  private readonly authorizeLimit: RateLimit;
  private readonly cimdLimit: RateLimit;
  private readonly failLimit: RateLimit;
  private readonly signInLimit: RateLimit;
  private readonly toolLimit: RateLimit;
  private readonly mcpLimit: RateLimit;
  private readonly waitLimit: RateLimit;
  private readonly badWaitLimit: RateLimit;
  private readonly bad = new BadTokenGuard();
  /** private_key_jwt: each assertion's jti works once (until its exp). */
  private readonly replay = new ReplayCache();
  private readonly diagLimit = new RateLimit(DIAG_PER_MINUTE);
  private diagDropped = 0;
  /** Requests that got no diagnostics line (junk, or outside the window): the count goes on the next line. */
  private diagJunk = 0;
  /** When a sign-in was last allowed on the PC (diagnostics stay on for 30 minutes after). */
  private lastAllowAt = Number.NEGATIVE_INFINITY;
  readonly tools: ToolDef[] = remoteTools();

  constructor(private readonly opts: RemoteServerOptions) {
    const u = new URL(opts.baseUrl);
    this.base = u.origin;
    this.host = u.host.toLowerCase();
    this.resource = `${this.base}${CONNECTORS_PATH}`;
    const l = (this.limits = { ...DEFAULT_LIMITS, ...opts.limits });
    this.authorizeLimit = new RateLimit(l.authorize);
    this.cimdLimit = new RateLimit(l.cimd);
    this.failLimit = new RateLimit(l.tokenFailures);
    this.signInLimit = new RateLimit(l.perSignIn);
    this.toolLimit = new RateLimit(l.toolCalls);
    this.mcpLimit = new RateLimit(l.mcp);
    this.waitLimit = new RateLimit(l.waitPerRequest);
    this.badWaitLimit = new RateLimit(l.badWait);
    opts.cimd.onFetched = (doc, refused) =>
      this.diag('cimd', { client_id: doc.clientId, declared_method: doc.declaredMethod, keys: doc.keys, jwks_host: doc.jwksHost, redirect_hosts: doc.redirectHosts.join(',') || null, result: refused ? 'refused' : 'ok', reason: refused });
    const t = (this.timeouts = { ...DEFAULT_TIMEOUTS, ...opts.timeouts });
    // A slow client gets a few seconds, not the local server's 30: it can't keep all 32 places for long.
    this.server = http.createServer({ headersTimeout: t.headersMs, requestTimeout: t.requestMs, keepAliveTimeout: t.keepAliveMs, connectionsCheckingInterval: t.checkMs }, (req, res) => void this.handle(req, res));
    this.server.maxConnections = MAX_CONNECTIONS;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  get store(): OAuthStore {
    return this.opts.store;
  }

  get storeFile(): string {
    return this.opts.store.file;
  }

  start(): Promise<number> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      this.server.once('error', onError);
      this.server.listen({ host: LOOPBACK, port: this.opts.port, exclusive: true }, () => {
        this.server.off('error', onError);
        resolve((this.server.address() as AddressInfo).port);
      });
    });
  }

  address(): AddressInfo | null {
    return (this.server.address() as AddressInfo | null) ?? null;
  }

  stop(): Promise<void> {
    const had = this.waiting().length > 0;
    for (const p of this.pendings) if (p.timer) clearTimeout(p.timer);
    this.pendings = [];
    if (this.session) this.session.closed = true;
    this.codes.clear();
    if (had) this.opts.onPendings?.([]);
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }

  // ---- Pairing and approval (main drives these over the message port) ----

  /**
   * "Connect a web app" was clicked: sign-in requests with this pairing word are listened to until `until`. The
   * same word again only moves the end; a new word starts a new pairing (3 fresh tries at typing a code, and
   * requests from the old one can't be approved any more). null closes it.
   */
  setPairing(until: number | null, word: string | null = null): void {
    const s = this.session;
    if (until === null) {
      if (s && !s.closed) {
        s.closed = true;
        this.notify();
      }
      return;
    }
    const plainWord = normalizePairingWord(word ?? '') || randomPairingWord();
    if (s && !s.closed && s.word === plainWord) {
      s.until = until;
      return;
    }
    if (s) s.closed = true;
    this.session = { id: ++this.sessionSeq, until, word: plainWord, closed: false, wrong: 0, wrongWords: 0 };
  }

  /** Sign-in requests are listened to (a pairing word works). */
  pairingOpen(now = this.now()): boolean {
    const s = this.session;
    return Boolean(s && !s.closed && now < s.until);
  }

  /**
   * A request can be approved while it waits, if it came in during the current pairing and that pairing wasn't
   * ended (Allow, Deny all, 3 wrong codes, a new Connect a web app). The countdown running out doesn't end it.
   */
  private approvable(p: Pending, now: number): boolean {
    const s = this.session;
    return !p.outcome && now < p.view.expiresAt && Boolean(s && !s.closed && p.session === s.id);
  }

  /** Requests drop out once collected, or a minute after they were answered or ran out. */
  private prune(now: number): void {
    this.pendings = this.pendings.filter((p) => now < (p.outcome ? p.decidedAt! : p.view.expiresAt) + COLLECT_MS);
  }

  /** A request takes a place while it waits, and after an answer until its browser collects it (or a minute). */
  private holdsPlace(p: Pending, now: number): boolean {
    return p.outcome ? now < p.decidedAt! + COLLECT_MS : now < p.view.expiresAt;
  }

  /** The requests that can be approved on the PC (never with their codes). */
  waiting(now = this.now()): PendingApproval[] {
    return this.pendings.filter((p) => this.approvable(p, now)).map((p) => ({ ...p.view }));
  }

  private notify(): void {
    this.opts.onPendings?.(this.waiting());
  }

  private closePairing(): void {
    if (this.session) this.session.closed = true;
    this.opts.onPairingClosed?.();
  }

  private decide(p: Pending, allow: boolean, now: number): void {
    if (allow) {
      const code = randomBytes(32).toString('base64url');
      for (const [h, c] of this.codes) if (c.exp + CODE_TTL_MS < now) this.codes.delete(h);
      this.codes.set(tokenHash(code), { clientId: p.client.clientId, clientName: p.client.name, clientHost: p.client.host, redirectUri: p.redirectUri, challenge: p.challenge, resource: p.resource, scope: p.scope, exp: now + CODE_TTL_MS, used: false, familyId: null, client: p.client });
      p.outcome = { kind: 'code', code };
    } else {
      p.outcome = { kind: 'denied' };
    }
    p.decidedAt = now;
    if (p.timer) clearTimeout(p.timer);
    p.timer = null;
  }

  /**
   * Allow on the PC with the code you typed: only the waiting request with exactly that code goes ahead. A wrong code
   * says only how many tries are left; after 3, pairing closes and every waiting request is refused. Nothing to
   * approve (pairing ended, or its countdown ran out with nothing waiting): closed.
   */
  approveCode(typed: string): ApproveResult {
    const now = this.now();
    const s = this.session;
    const live = this.pendings.filter((p) => this.approvable(p, now));
    if (!s || s.closed || (!this.pairingOpen(now) && !live.length)) return { kind: 'closed' };
    const code = typed.trim();
    const match = /^\d{4}$/.test(code) ? live.find((p) => sameText(p.code, code)) : undefined;
    if (!match) {
      s.wrong++;
      if (s.wrong >= MAX_WRONG_CODES) {
        this.denyWaiting(now);
        this.closePairing();
        this.notify();
        return { kind: 'locked' };
      }
      return { kind: 'wrong', triesLeft: MAX_WRONG_CODES - s.wrong };
    }
    this.decide(match, true, now);
    this.lastAllowAt = now;
    // One web app per "Connect a web app". Other waiting requests can't be approved any more; they run out.
    this.closePairing();
    this.notify();
    return { kind: 'approved', clientName: match.client.name };
  }

  private denyWaiting(now: number): void {
    for (const p of this.pendings) if (!p.outcome && now < p.view.expiresAt) this.decide(p, false, now);
  }

  /** Deny all on the PC: every waiting request is refused and pairing closes. */
  denyAll(): void {
    this.denyWaiting(this.now());
    this.closePairing();
    this.notify();
  }

  // ---- HTTP ----

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.socket.remoteAddress !== LOOPBACK && req.socket.remoteAddress !== `::ffff:${LOOPBACK}`) return plain(res, 403, 'Forbidden');
      // The Host must be the web address from Settings (Funnel keeps it); anything else is a DNS-rebinding trick.
      if ((req.headers.host ?? '').toLowerCase() !== this.host) {
        // Once per start, so the log shows what Funnel actually sends if it ever stops keeping the Host.
        if (!this.wrongHostLogged) {
          this.wrongHostLogged = true;
          this.opts.onWrongHost?.(wrongHostHeaders(req));
        }
        return plain(res, 403, 'Forbidden: wrong Host');
      }
      const url = new URL(req.url ?? '/', this.base);
      const p = url.pathname;
      if (p === '/.well-known/oauth-protected-resource' || p === `/.well-known/oauth-protected-resource${CONNECTORS_PATH}`) return this.discovery(req, res, this.resourceMetadata());
      if (p === '/.well-known/oauth-authorization-server' || p === `/.well-known/oauth-authorization-server${CONNECTORS_PATH}`) return this.discovery(req, res, this.serverMetadata());
      if (p === '/authorize') return await this.authorize(req, res, url);
      if (p === '/authorize/wait') return this.wait(req, res, url);
      if (p === '/token') return await this.token(req, res);
      if (p === '/revoke') return await this.revoke(req, res);
      if (p === CONNECTORS_PATH) return await this.mcp(req, res);
      // ChatGPT's search results link here (OpenAI's spec wants a url). It never serves anything, with or without a
      // token, and never looks the meeting up: the same 404 as any unknown address, so it can't even say what exists.
      if (p === MEETINGS_PATH || p.startsWith(`${MEETINGS_PATH}/`)) return plain(res, 404, 'Not found');
      return plain(res, 404, 'Not found');
    } catch {
      if (!res.headersSent) plain(res, 500, 'Internal error');
      else res.end();
    }
  }

  /** RFC 9728: resource is exactly <web address>/mcp, with one authorization server (this one). */
  resourceMetadata(): Record<string, unknown> {
    return { resource: this.resource, authorization_servers: [this.base], scopes_supported: [REMOTE_SCOPE], bearer_methods_supported: ['header'], resource_name: 'Updraft meetings' };
  }

  /** RFC 8414. No registration_endpoint: there is no open registration, only metadata documents. */
  serverMetadata(): Record<string, unknown> {
    return {
      issuer: this.base,
      authorization_endpoint: `${this.base}/authorize`,
      token_endpoint: `${this.base}/token`,
      revocation_endpoint: `${this.base}/revoke`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      // "none" first and kept: Claude needs it for CIMD. The secret methods are for ChatGPT (see clientAuth).
      token_endpoint_auth_methods_supported: [...TOKEN_AUTH_METHODS],
      token_endpoint_auth_signing_alg_values_supported: [...SIGNING_ALGS],
      revocation_endpoint_auth_methods_supported: [...TOKEN_AUTH_METHODS],
      revocation_endpoint_auth_signing_alg_values_supported: [...SIGNING_ALGS],
      scopes_supported: [...REMOTE_SCOPES],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  }

  private discovery(req: http.IncomingMessage, res: http.ServerResponse, doc: Record<string, unknown>): void {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET');
      return plain(res, 405, 'Method not allowed');
    }
    // Static documents: no limit of their own (one couldn't be used to block anyone); the connection cap still holds.
    json(res, 200, doc);
  }

  // ---- Authorization endpoint ----

  private redirectTo(res: http.ServerResponse, redirectUri: string, params: Record<string, string | null>, clearCookie?: string): void {
    const u = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) if (v !== null) u.searchParams.set(k, v);
    u.searchParams.set('iss', this.base);
    res.writeHead(302, { Location: u.href, 'Referrer-Policy': 'no-referrer', ...(clearCookie ? { 'Set-Cookie': clearCookie } : {}) }).end();
  }

  /** https: a __Host- cookie (Secure, this host only). Plain http only happens with the test copy's local address. */
  private get secure(): boolean {
    return this.base.startsWith('https:');
  }

  private cookieFor(p: Pending, value: string, maxAge: number): string {
    return `${p.cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${this.secure ? '; Secure' : ''}`;
  }

  /** The browser that started this request (its cookie matches). */
  private sameBrowser(req: http.IncomingMessage, p: Pending): boolean {
    for (const part of (req.headers.cookie ?? '').split(';')) {
      const at = part.indexOf('=');
      if (at > 0 && part.slice(0, at).trim() === p.cookieName && sameText(part.slice(at + 1).trim(), p.cookieValue)) return true;
    }
    return false;
  }

  /** A 4-digit code, uniformly random, not the same as any request that still holds a place. */
  private newCode(now: number): string {
    const taken = new Set(this.pendings.filter((p) => this.holdsPlace(p, now)).map((p) => p.code));
    for (;;) {
      const c = String(randomInt(0, 10_000)).padStart(4, '0');
      if (!taken.has(c)) return c;
    }
  }

  /**
   * GET: the pairing-word form, the same page whether or not Updraft is waiting for a web app (so nobody can tell).
   * POST: the form sent back. Only the right pairing word goes any further; a wrong one takes no place, uses up no
   * limit and gets the same form again with a generic "didn't work".
   */
  private async authorize(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    if (req.method === 'GET') return pairingWordPage(res, single(url.searchParams) ?? new Map(), false);
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return plain(res, 405, 'Method not allowed');
    }
    // Only from Updraft's own form (a browser sends its Origin with a form; none is fine too).
    if (req.headers.origin !== undefined && req.headers.origin !== this.base) return plain(res, 403, 'Forbidden');
    if (!/^application\/x-www-form-urlencoded\b/i.test(req.headers['content-type'] ?? '')) return pairingWordPage(res, new Map(), true);
    const body = await readBody(req, 16 * 1024);
    const q = body === null ? null : single(new URLSearchParams(body));
    if (!q) return pairingWordPage(res, new Map(), true);
    const typed = normalizePairingWord(q.get('pairing_word'));
    // Always one constant-time compare of the same length, open or not, so the answer and its timing are the same.
    const s = this.session;
    const open = this.pairingOpen();
    const expected = open && s ? s.word : this.dummyWord;
    const right = typed !== '' && sameText(typed, expected) && open;
    if (!right) {
      // While pairing is open, wrong words are only counted for the PC's warning (never a limit, never a reply).
      if (open && s) this.wrongWord(s);
      return pairingWordPage(res, q, true);
    }
    return this.authorizeChecked(res, q);
  }

  /** Tells main how many wrong pairing words were tried this pairing, at most once a second. */
  private wrongWord(s: NonNullable<RemoteServer['session']>): void {
    s.wrongWords++;
    if (this.wordsTimer) return;
    this.wordsTimer = setTimeout(() => {
      this.wordsTimer = null;
      if (this.session === s) this.opts.onWrongWords?.(s.wrongWords);
    }, WRONG_WORDS_REPORT_MS);
    this.wordsTimer.unref();
  }

  /** After the right pairing word: the usual OAuth checks, then a request that waits for its code on the PC. */
  private async authorizeChecked(res: http.ServerResponse, q: Map<string, string>): Promise<void> {
    const now = this.now();
    if (!this.authorizeLimit.take(now)) return messagePage(res, 429, 'Too many tries', 'Wait a minute, then try again.');
    const session = this.session!.id;
    const clientId = q.get('client_id') ?? '';
    let client: CimdClient;
    try {
      // An unknown host is refused before anything is fetched (or counted).
      checkClientId(clientId);
      const cached = this.opts.cimd.cached(clientId);
      if (!cached && !this.cimdLimit.take(now)) return messagePage(res, 429, 'Too many tries', 'Wait a minute, then try again.');
      client = cached ?? (await this.opts.cimd.fetch(clientId));
    } catch (err) {
      return messagePage(res, 400, "Updraft can't connect this app", err instanceof CimdError ? err.message : "The app couldn't be checked.");
    }
    // Pairing may have closed while the document was fetched (Allow, Deny all, 3 wrong codes, or time).
    const after = this.now();
    if (!this.pairingOpen(after) || this.session?.id !== session) return messagePage(res, 403, CLOSED_TITLE, CLOSED_TEXT);
    const redirectUri = q.get('redirect_uri') ?? '';
    const allowed = redirectAllowed(client, redirectUri);
    // Never sent anywhere unchecked: a bad redirect gets a page, not a redirect.
    if (!allowed.ok) return messagePage(res, 400, "Updraft can't connect this app", "The app asked to be sent back to an address Updraft doesn't allow.");
    const state = q.get('state') ?? null;
    if (state !== null && state.length > 1024) return this.redirectTo(res, redirectUri, { error: 'invalid_request', error_description: 'state is too long', state: null });
    const fail = (error: string, description: string) => this.redirectTo(res, redirectUri, { error, error_description: description, state });
    if (q.get('response_type') !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported.');
    if (q.get('code_challenge_method') !== 'S256') return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
    const challenge = q.get('code_challenge') ?? '';
    if (!CHALLENGE.test(challenge)) return fail('invalid_request', 'code_challenge must be an S256 challenge.');
    const resource = q.get('resource');
    if (resource !== undefined && resource !== this.resource) return fail('invalid_target', 'resource must be this server.');
    // Only one scope can be granted; unknown ones are left out (they'd give nothing extra). A refresh token only
    // with offline_access.
    const asked = (q.get('scope') ?? '').split(' ').filter(Boolean);
    const scope = [REMOTE_SCOPE, ...(asked.includes('offline_access') ? ['offline_access'] : [])].join(' ');
    this.prune(after);
    if (this.pendings.filter((p) => this.holdsPlace(p, after)).length >= MAX_PENDING) return messagePage(res, 503, 'Other sign-ins are waiting', OTHERS_WAITING);
    const view: PendingApproval = {
      id: randomBytes(16).toString('hex'),
      clientName: client.name,
      clientHost: client.host,
      redirectHost: new URL(redirectUri).host,
      unverified: !allowed.verified,
      expiresAt: after + APPROVAL_MS,
    };
    const pending: Pending = {
      view,
      code: this.newCode(after),
      waitId: randomBytes(24).toString('base64url'),
      // The wait page only answers the browser that typed the pairing word.
      cookieName: `${this.secure ? '__Host-' : ''}updraft-${randomBytes(6).toString('hex')}`,
      cookieValue: randomBytes(32).toString('base64url'),
      session,
      client,
      redirectUri,
      state,
      challenge,
      resource: this.resource,
      scope,
      outcome: null,
      decidedAt: null,
      timer: null,
    };
    this.pendings.push(pending);
    pending.timer = setTimeout(() => {
      pending.timer = null;
      if (!pending.outcome) this.notify();
    }, APPROVAL_MS);
    pending.timer.unref();
    this.notify();
    // 303 to the waiting page (which shows the code), with the cookie: a reload then reloads that page instead of
    // sending the form again and making a second request.
    res.writeHead(303, { Location: this.waitUrl(pending), 'Set-Cookie': this.cookieFor(pending, pending.cookieValue, Math.ceil((APPROVAL_MS + COLLECT_MS) / 1000)), 'Referrer-Policy': 'no-referrer' }).end();
  }

  private waitUrl(p: Pending): string {
    return `${this.base}/authorize/wait?id=${encodeURIComponent(p.waitId)}`;
  }

  private approve(res: http.ServerResponse, p: Pending): void {
    approvePage(res, { clientName: p.client.name, clientHost: p.client.host, redirectHost: p.view.redirectHost, code: p.code, unverified: p.view.unverified, waitUrl: this.waitUrl(p) });
  }

  /** The browser page reloads here every 2 seconds until the PC answers (or the 2 minutes run out). */
  private wait(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
    if (req.method !== 'GET') return plain(res, 405, 'Method not allowed');
    const now = this.now();
    const id = url.searchParams.get('id') ?? '';
    const found = this.pendings.find((x) => sameText(id, x.waitId));
    // Only the browser that typed the pairing word (its cookie) sees the code or the answer; anyone else who got the
    // link sees the same page as for a request that doesn't exist.
    const p = found && this.sameBrowser(req, found) ? found : undefined;
    if (!p) {
      // Unknown requests share one limit; a real waiting page never counts against it.
      if (!this.badWaitLimit.take(now)) return plain(res, 429, 'Too many requests');
      return messagePage(res, 410, 'This sign-in is over', 'Start again from the app.');
    }
    // Each waiting page has its own limit (it reloads every 2 s); over it, it just tries again a bit later.
    if (!this.waitLimit.take(now, p.waitId)) return messagePage(res, 429, 'One moment', 'Still waiting for your PC.', this.waitUrl(p));
    const clear = this.cookieFor(p, '', 0);
    const sent = (result: string, code: boolean) => this.diag('wait', { client_id: p.client.clientId, redirect_host: p.view.redirectHost, code_issued: code, result });
    if (!p.outcome) {
      if (now < p.view.expiresAt) return this.approve(res, p);
      this.pendings = this.pendings.filter((x) => x !== p);
      sent('timed_out', false);
      return this.redirectTo(res, p.redirectUri, { error: 'access_denied', error_description: 'Nobody answered on the PC in time.', state: p.state }, clear);
    }
    this.pendings = this.pendings.filter((x) => x !== p);
    if (p.outcome.kind === 'denied') {
      sent('denied', false);
      return this.redirectTo(res, p.redirectUri, { error: 'access_denied', error_description: 'Denied on the PC.', state: p.state }, clear);
    }
    sent('approved', true);
    return this.redirectTo(res, p.redirectUri, { code: p.outcome.code, state: p.state }, clear);
  }

  // ---- Diagnostics ----

  /**
   * One line for main.log: "[connectors] web access: token event=<event> name=value ...". Values are cleaned to
   * URL-safe characters and cut to 200 (diagValue), so nothing can add lines or hide in them. Callers only ever put
   * in names, yes/no, numbers, reason codes, URLs and hosts: never an assertion, signature, secret, code, token,
   * PKCE value or key. At most DIAG_PER_MINUTE lines a minute; the rest are counted ("dropped=N" on the next line).
   *
   * Only requests past the anonymous junk gate get a line: an app document, a final redirect, or a token call that
   * names a real code (found, used or expired), a live or old refresh token, or a known sign-in (`real`). And only
   * while a web app is being connected: pairing open, or up to DIAG_AFTER_ALLOW_MS after an Allow. Anything else is
   * only counted ("junk=N" on the next line), so strangers can't write to the log.
   */
  private diag(event: string, d: Diag, real = true): void {
    if (!this.opts.onDiag) return;
    const now = this.now();
    if (!real || !this.diagWindowOpen(now)) {
      this.diagJunk++;
      return;
    }
    if (!this.diagLimit.take(now)) {
      this.diagDropped++;
      return;
    }
    const parts = [`event=${diagValue(event)}`];
    for (const [k, v] of Object.entries(d)) {
      // "_" names are notes for this server only (like _real), never written.
      if (v === undefined || k.startsWith('_')) continue;
      parts.push(`${k.replace(/[^a-z_]/g, '')}=${typeof v === 'boolean' ? (v ? 'yes' : 'no') : v === null ? 'none' : diagValue(v)}`);
    }
    if (this.diagJunk) parts.push(`junk=${this.diagJunk}`);
    if (this.diagDropped) parts.push(`dropped=${this.diagDropped}`);
    this.diagJunk = 0;
    this.diagDropped = 0;
    this.opts.onDiag(`${DIAG_PREFIX} ${parts.join(' ')}`);
  }

  /** Diagnostics are written while pairing is open, and for 30 minutes after an Allow. */
  private diagWindowOpen(now: number): boolean {
    return this.pairingOpen(now) || now < this.lastAllowAt + DIAG_AFTER_ALLOW_MS;
  }

  // ---- Token and revocation endpoints ----

  private tokenError(res: http.ServerResponse, error: string, description: string, status = 400): void {
    res.setHeader('Pragma', 'no-cache');
    json(res, status, { error, error_description: description });
  }

  private slowDown(res: http.ServerResponse): void {
    res.setHeader('Retry-After', '60');
    this.tokenError(res, 'slow_down', 'Too many requests. Wait a minute.', 429);
  }

  /**
   * A call without a live code or token: it counts against one shared limit (so guessing is slow), and is refused
   * outright once that's used up. Calls with a live code or token never count here, so they can't be crowded out.
   */
  private failure(res: http.ServerResponse, answer: () => void): void {
    if (!this.failLimit.take(this.now())) return this.slowDown(res);
    answer();
  }

  /** 401 invalid_client with one fixed text: never the assertion, its claims or why exactly. */
  private invalidClient(res: http.ServerResponse): void {
    this.failure(res, () => this.tokenError(res, 'invalid_client', CLIENT_AUTH_FAILED, 401));
  }

  /** The exact strings an assertion's aud may be: the issuer, the issuer with "/", the token endpoint (+ revoke). */
  private audiences(revoke = false): string[] {
    return [this.base, `${this.base}/`, `${this.base}/token`, ...(revoke ? [`${this.base}/revoke`] : [])];
  }

  /**
   * The app proves who it is the way it's allowed to (see AuthPolicy). An assertion, whenever one is allowed and
   * sent, must be valid: signed with one of the app's own published keys (fetched again once for an unknown kid), and
   * the document must still say private_key_jwt. A secret is never checked (see clientAuth). What was seen goes in
   * `d` (the assertion described, never itself) and, when it fails, `d.reason`.
   */
  private async proves(policy: AuthPolicy, clientId: string, auth: ClientAuthOk, client: () => Promise<CimdClient>, audiences: string[], d: Diag): Promise<boolean> {
    d.method_expected = policy;
    d.method_used = auth.method;
    const allowed =
      policy === 'assertion' ? auth.method === 'private_key_jwt'
      : policy === 'assertion_or_none' ? auth.method === 'private_key_jwt' || auth.method === 'none'
      : policy === 'none' ? auth.method === 'none'
      : auth.method !== 'private_key_jwt';
    if (!allowed) {
      d.reason = 'method_mismatch';
      return false;
    }
    if (auth.method !== 'private_key_jwt') return true;
    Object.assign(d, prefixed('jwt_', describeAssertion(auth.assertion, this.now())));
    try {
      const doc = await client();
      d.key_source = doc.jwks ? 'inline_jwks' : doc.jwksUri ? `jwks_uri:${new URL(doc.jwksUri).hostname}` : 'none';
      if (doc.authMethod !== 'private_key_jwt' || doc.clientId !== clientId) {
        d.reason = 'doc_method_changed';
        return false;
      }
      const check = { clientId, audiences, nowMs: this.now(), replay: this.replay };
      let keys = await this.opts.cimd.jwks(doc);
      try {
        verifyAssertion(auth.assertion, keys, check);
      } catch (err) {
        if (!(err instanceof AssertionError) || !err.unknownKid || doc.jwks) throw err;
        keys = await this.opts.cimd.jwks(doc, true);
        d.keys_refetched = true;
        verifyAssertion(auth.assertion, keys, check);
      } finally {
        const kid = describeAssertion(auth.assertion, this.now(), keys).kid_match;
        if (kid !== undefined) d.kid_match = kid;
      }
      return true;
    } catch (err) {
      d.reason = err instanceof AssertionError ? err.code : err instanceof CimdError ? (err.code.startsWith('jwks') ? err.code : `jwks_${err.code}`) : 'check_failed';
      return false;
    }
  }

  /** The app's document now (cached for 5 minutes), for a refresh or revocation by a private_key_jwt app. */
  private docOf(clientId: string): () => Promise<CimdClient> {
    return () => this.opts.cimd.fetch(clientId);
  }

  /**
   * The form and who the app says it is, or null after answering. Bad requests count as failures. Notes in `d` which
   * ways of saying who it is were there (names only; the client_id and client_assertion_type values, never any
   * secret or assertion).
   */
  private async form(req: http.IncomingMessage, res: http.ServerResponse, d: Diag): Promise<{ q: Map<string, string>; auth: ClientAuthOk } | null> {
    const stop = (reason: string, answer: () => void) => {
      d.reason = reason;
      answer();
      return null;
    };
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return stop('not_post', () => plain(res, 405, 'Method not allowed'));
    }
    // Called by the app's servers, never by a web page.
    if (req.headers.origin !== undefined) return stop('browser_origin', () => plain(res, 403, 'Forbidden: browsers are not allowed'));
    if (!/^application\/x-www-form-urlencoded\b/i.test(req.headers['content-type'] ?? '')) return stop('bad_content_type', () => this.failure(res, () => this.tokenError(res, 'invalid_request', 'Send application/x-www-form-urlencoded.')));
    const body = await readBody(req);
    if (body === null) return stop('too_large', () => this.failure(res, () => plain(res, 413, 'Request too large')));
    const q = single(new URLSearchParams(body));
    if (!q) return stop('param_repeated', () => this.failure(res, () => this.tokenError(res, 'invalid_request', 'A parameter is given twice.')));
    const header = req.headers.authorization;
    d.grant = q.get('grant_type') ?? null;
    d.auth_header = header === undefined ? 'none' : /^basic\s/i.test(header) ? 'basic' : 'other';
    d.client_secret = q.has('client_secret');
    d.client_assertion = q.has('client_assertion');
    d.client_assertion_type = q.has('client_assertion_type') ? (q.get('client_assertion_type') ?? '') : null;
    d.client_id = q.get('client_id') ?? null;
    const auth = clientAuth(header, q);
    if (!auth.ok) {
      return stop(auth.reason, () =>
        this.failure(res, () => {
          if (auth.basic) res.setHeader('WWW-Authenticate', 'Basic realm="updraft"');
          this.tokenError(res, auth.error, auth.description, auth.error === 'invalid_client' ? 401 : 400);
        }),
      );
    }
    // From here on only the client_id is known; the secret (if any) is gone and never looked at again. The
    // assertion lives only in `auth`, until it's checked.
    for (const k of ['client_secret', 'client_assertion', 'client_assertion_type']) q.delete(k);
    if (auth.clientId !== null) q.set('client_id', auth.clientId);
    if (auth.method === 'client_secret_basic') d.basic_client_id = auth.clientId;
    return { q, auth };
  }

  private async token(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const d: Diag = {};
    try {
      await this.tokenSteps(req, res, d);
    } finally {
      if (!d.reason && !d.result) d.result = 'refused';
      this.diag('token', d, d._real === true);
    }
  }

  private async tokenSteps(req: http.IncomingMessage, res: http.ServerResponse, d: Diag): Promise<void> {
    const f = await this.form(req, res, d);
    if (!f) return;
    const { q, auth } = f;
    const now = this.now();
    const grant = q.get('grant_type');
    const bodyClientId = q.get('client_id');
    // RFC 7523: with an assertion the client_id may be left out (its iss says it, and is checked).
    const claimed = (owner: string) => bodyClientId ?? (auth.method === 'private_key_jwt' ? owner : '');
    const clientId = bodyClientId ?? '';
    const resource = q.get('resource') ?? null;
    const no = (reason: string, answer: () => void) => {
      d.reason = reason;
      answer();
    };
    let issued: Issued;
    if (grant === 'authorization_code') {
      const code = q.get('code') ?? '';
      const verifier = q.get('code_verifier') ?? '';
      const hash = tokenHash(code);
      const c = this.codes.get(hash);
      // A code this server made (live, used or expired): past the junk gate.
      if (c) d._real = true;
      if (!c || c.used || c.exp <= now) {
        d.code = !c ? 'unknown' : c.used ? 'used' : 'expired';
        // A code used twice: it was copied. Whatever it gave out is signed out.
        if (c?.used && c.familyId) this.opts.store.revokeFamily(c.familyId, now);
        return no(`code_${d.code}`, () => this.failure(res, () => this.tokenError(res, 'invalid_grant', c?.used ? 'This code was already used.' : 'Unknown or expired code.')));
      }
      d.code = 'found';
      d.code_client_id = c.clientId;
      if (!this.signInLimit.take(now, `code:${hash}`)) return no('rate_limited', () => this.slowDown(res));
      c.used = true;
      d.resource_match = resource === null ? 'absent' : resource === c.resource;
      if (resource !== null && resource !== c.resource) return no('resource_mismatch', () => this.tokenError(res, 'invalid_target', 'resource does not match.'));
      d.client_match = claimed(c.clientId) === c.clientId;
      if (claimed(c.clientId) !== c.clientId) return no('client_mismatch', () => this.tokenError(res, 'invalid_grant', 'The code was given to another app.'));
      const jwtApp = c.client.authMethod === 'private_key_jwt';
      if (!(await this.proves(jwtApp ? 'assertion_or_none' : 'any_but_assertion', c.clientId, auth, async () => c.client, this.audiences(), d))) return this.invalidClient(res);
      // A private_key_jwt app's sign-in remembers how it actually signed in; refreshes must do the same.
      const used = jwtApp ? (auth.method === 'private_key_jwt' ? ('private_key_jwt' as const) : ('none' as const)) : undefined;
      d.redirect_match = q.get('redirect_uri') === c.redirectUri;
      if (q.get('redirect_uri') !== c.redirectUri) return no('redirect_mismatch', () => this.tokenError(res, 'invalid_grant', 'redirect_uri does not match.'));
      d.pkce = VERIFIER.test(verifier) && sameText(s256(verifier), c.challenge);
      if (!d.pkce) return no('pkce_failed', () => this.tokenError(res, 'invalid_grant', 'code_verifier does not match.'));
      issued = this.opts.store.create({ clientId: c.clientId, clientName: c.clientName, clientHost: c.clientHost, resource: c.resource, scope: c.scope, ...(used ? { authMethod: used } : {}) }, now);
      c.familyId = issued.family.id;
    } else if (grant === 'refresh_token') {
      const token = q.get('refresh_token') ?? '';
      // An old (already used) refresh token means someone has a copy: its sign-in is ended, always, before any
      // limit, so a flood of made-up tokens can never switch this off.
      if (this.opts.store.isOldRefresh(token)) {
        d._real = true;
        this.opts.store.refreshWith(token, clientId, resource, null, now);
        return no('refresh_reused', () => this.tokenError(res, 'invalid_grant', 'This refresh token was already used, so this sign-in was ended.'));
      }
      const family = this.opts.store.liveRefreshFamily(token, now);
      // Truly unknown (or expired): a failure.
      if (!family) return no('refresh_unknown', () => this.failure(res, () => this.tokenError(res, 'invalid_grant', 'Unknown or expired refresh token.')));
      d._real = true;
      if (!this.signInLimit.take(now, family)) return no('rate_limited', () => this.slowDown(res));
      d.resource_match = resource === null ? 'absent' : resource === this.resource;
      if (resource !== null && resource !== this.resource) return no('resource_mismatch', () => this.tokenError(res, 'invalid_target', 'resource must be this server.'));
      const fam = this.opts.store.get(family)!;
      const who = claimed(fam.clientId);
      d.client_match = who === fam.clientId;
      // A private_key_jwt sign-in needs a valid assertion on every refresh; nothing changes when it fails.
      if (who === fam.clientId && !(await this.proves(signInPolicy(fam.authMethod), fam.clientId, auth, this.docOf(fam.clientId), this.audiences(), d))) return this.invalidClient(res);
      const r = this.opts.store.refreshWith(token, who, resource, q.get('scope') ?? null, this.now());
      if (!r.ok) return no(r.error === 'invalid_scope' ? 'scope_too_wide' : 'refresh_refused', () => (r.error === 'invalid_scope' ? this.tokenError(res, 'invalid_scope', 'More than was granted.') : this.tokenError(res, 'invalid_grant', 'Unknown or expired refresh token.')));
      issued = r.issued;
    } else {
      return no('grant_unsupported', () => this.failure(res, () => this.tokenError(res, 'unsupported_grant_type', 'Use authorization_code or refresh_token.')));
    }
    d.result = 'ok';
    res.setHeader('Pragma', 'no-cache');
    json(res, 200, { access_token: issued.accessToken, token_type: 'Bearer', expires_in: issued.expiresIn, ...(issued.refreshToken ? { refresh_token: issued.refreshToken } : {}), scope: issued.scope });
  }

  private async revoke(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const d: Diag = {};
    try {
      await this.revokeSteps(req, res, d);
    } finally {
      if (!d.reason && !d.result) d.result = 'refused';
      this.diag('revoke', d, d._real === true);
    }
  }

  private async revokeSteps(req: http.IncomingMessage, res: http.ServerResponse, d: Diag): Promise<void> {
    const f = await this.form(req, res, d);
    if (!f) return;
    const { q, auth } = f;
    const token = q.get('token');
    if (!token) {
      d.reason = 'token_missing';
      return this.failure(res, () => this.tokenError(res, 'invalid_request', 'token is missing.'));
    }
    const now = this.now();
    const family = this.opts.store.familyOf(token);
    // Unknown tokens are fine (RFC 7009), but count as failures.
    if (!family) {
      d.result = 'unknown_token';
      return this.failure(res, () => void res.writeHead(200).end());
    }
    d._real = true;
    if (!this.signInLimit.take(now, family)) {
      d.reason = 'rate_limited';
      return this.slowDown(res);
    }
    const fam = this.opts.store.get(family);
    // A private_key_jwt sign-in is only signed out by its own app (a valid assertion), like a refresh.
    if (fam && !(await this.proves(signInPolicy(fam.authMethod), fam.clientId, auth, this.docOf(fam.clientId), this.audiences(true), d))) return this.invalidClient(res);
    this.opts.store.revokeToken(token, this.now());
    d.result = 'ok';
    res.writeHead(200).end();
  }

  // ---- The protected MCP endpoint ----

  private challenge(res: http.ServerResponse, status: number, error?: string): void {
    const parts = [error ? `error="${error}"` : null, `resource_metadata="${this.base}/.well-known/oauth-protected-resource${CONNECTORS_PATH}"`, `scope="${REMOTE_SCOPE}"`].filter(Boolean);
    res.setHeader('WWW-Authenticate', `Bearer ${parts.join(', ')}`);
    plain(res, status, status === 401 ? 'Unauthorized' : 'Too many wrong tokens. Wait a moment.');
  }

  private async mcp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.headers.origin !== undefined) return plain(res, 403, 'Forbidden: browsers are not allowed');
    const now = this.now();
    const header = req.headers.authorization;
    if (!header) return this.challenge(res, 401);
    const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
    const family = m ? this.opts.store.verifyAccess(m[1], this.resource, now) : null;
    if (!family) {
      const wait = this.bad.blockedFor(now);
      if (wait > 0) {
        res.setHeader('Retry-After', String(Math.ceil(wait / 1000)));
        return this.challenge(res, 429, 'invalid_token');
      }
      this.bad.fail(now);
      return this.challenge(res, 401, 'invalid_token');
    }
    if (!this.mcpLimit.take(now, family.id)) {
      res.setHeader('Retry-After', '60');
      return plain(res, 429, 'Too many requests. Wait a minute.');
    }
    this.opts.store.touch(family, now);
    await serveMcp(req, res, {
      index: this.opts.index,
      tools: this.tools,
      // ChatGPT's search and fetch link to <web address>/meetings/<id> (from Settings, never from the request).
      remote: { baseUrl: this.base },
      version: this.opts.version,
      allowCall: () => this.toolLimit.take(this.now(), family.id),
      record: (tool, ids) => void this.opts.log.recordRemote(family.clientName, family.clientHost, tool, ids),
    });
  }
}
