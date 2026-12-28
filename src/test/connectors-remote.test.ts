// Connectors step 6a: web access (OAuth 2.1 authorization server + protected MCP endpoint), tested locally with
// real HTTP against the worker's servers on test ports. The app documents (CIMD) come from a local fake host through
// the injectable lookup and request, so nothing here touches the internet.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants as cryptoConstants, createHash, createHmac, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { APPROVAL_MS, EMPTY_LOG, PAIRING_MS, REMOTE_MESSAGES, appRow, approveMessage, AI_APPS, type ConnectorsView } from '../shared/connectors';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { normalizeSettings } from '../main/settings';
import { CimdFetcher, isPrivateAddress, parseDocument, type CimdDeps } from '../main/connectors/cimd';
import { AssertionError, JWT_BEARER, ReplayCache, rsaExponentOk, verifyAssertion } from '../main/connectors/client-assertion';
import { ClientStore } from '../main/connectors/clients';
import { ConnectorsService, type RemoteHost } from '../main/connectors/connectors-ipc';
import { MeetingIndex } from '../main/connectors/index-cache';
import { LogView } from '../main/connectors/log-view';
import { buildRows, parseEntries } from '../main/connectors/log-view-worker';
import { ConnectorsManager, type ManagerDeps, type WorkerHandle } from '../main/connectors/manager';
import { OAuthStore, readWebApps, tokenHash } from '../main/connectors/oauth-store';
import { CONNECTORS_PORT, OAUTH_FILE, READ_LOG_FILE, REMOTE_PORT, REMOTE_TOOL_NAMES, cleanRemoteBaseUrl, diagLine, normalizePairingWord, type FromWorker, type PendingApproval, type ToWorker } from '../main/connectors/protocol';
import { ReadLog } from '../main/connectors/read-log';
import { DEFAULT_LIMITS, DEFAULT_TIMEOUTS, RemoteServer, clientAuth, remoteTools, type RemoteLimits, type RemoteTimeouts } from '../main/connectors/remote-server';
import { ConnectorServer } from '../main/connectors/server';
import { HISTORY_TOOLS, LOCAL_ONLY_TOOL_NAMES, MAX_DOC_CHARS, REMOTE_ONLY_TOOL_NAMES, REMOTE_ONLY_TOOLS, SEARCH_MAX, TOOLS, UnknownToolError, callTool as runTool, localTools, type ToolDef } from '../main/connectors/tools';
import { connectorWorker } from '../main/connectors/worker';
import { tempDir } from './helpers';

const KEY = 'test-key-0123456789abcdefghijklmnopqrstuvwxyz';
const CLAUDE_ID = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const CLAUDE_REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const CHATGPT_ID = 'https://chatgpt.com/oauth/client-metadata';
const CHATGPT_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';

// ---- A meetings folder ----

function meeting(root: string, id: string, title: string, transcript: string, notes?: string): void {
  const folder = path.join(root, id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'meeting.json'), JSON.stringify({ version: 1, title, startedAt: '2026-11-01T10:00:00.000Z', durationMs: 1_800_000, status: 'done' }));
  writeFileSync(path.join(folder, 'transcript.md'), transcript);
  if (notes) writeFileSync(path.join(folder, 'notes.md'), notes);
  writeFileSync(path.join(folder, 'my-notes.md'), 'private zebra thought');
}

function meetings(dir: string): string {
  const root = path.join(dir, 'Meetings');
  meeting(root, '2026-11-01 10-00 Budget review', 'Budget review', 'We agreed the pineapple budget is fine.', '## Action items\n- Order kumquats.');
  meeting(root, '2026-11-02 09-00 Standup', 'Standup', 'Nothing much happened.');
  return root;
}

// ---- A fake host for app documents ----

interface FakeDoc {
  status?: number;
  type?: string;
  body?: unknown;
  headers?: Record<string, string>;
  delayMs?: number;
  /** Sent in two chunks without a length, so only the streaming cap can catch it. */
  chunked?: boolean;
}

async function fakeCimdHost(t: { after(fn: () => unknown): void }) {
  const docs = new Map<string, FakeDoc>();
  let gets = 0;
  const server = http.createServer((req, res) => {
    const doc = docs.get(String(req.headers['x-url']));
    if (!doc) return void res.writeHead(404).end();
    const send = () => {
      const text = typeof doc.body === 'string' ? doc.body : JSON.stringify(doc.body);
      res.writeHead(doc.status ?? 200, { 'Content-Type': doc.type ?? 'application/json', ...doc.headers });
      if (doc.chunked) {
        res.write(text.slice(0, text.length / 2));
        res.end(text.slice(text.length / 2));
      } else res.end(text);
    };
    if (doc.delayMs) setTimeout(send, doc.delayMs).unref();
    else send();
  });
  await new Promise<void>((resolve) => server.listen({ host: '127.0.0.1', port: 0 }, resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as net.AddressInfo).port;
  const addresses = new Map<string, string[]>();
  const deps: CimdDeps = {
    resolve: async (host) => addresses.get(host) ?? ['160.79.104.10'],
    get: (url, _address, signal) =>
      new Promise((resolve, reject) => {
        gets++;
        const r = http.get({ host: '127.0.0.1', port, path: '/', headers: { 'x-url': url.href }, signal }, resolve);
        r.on('error', reject);
      }),
  };
  docs.set(CLAUDE_ID, { body: { client_id: CLAUDE_ID, client_name: 'Claude', client_uri: 'https://claude.ai', redirect_uris: [CLAUDE_REDIRECT], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' } });
  docs.set(CHATGPT_ID, { body: { client_id: CHATGPT_ID, client_name: 'ChatGPT', redirect_uris: [CHATGPT_REDIRECT], token_endpoint_auth_method: 'none' } });
  return { docs, addresses, deps, gets: () => gets };
}

// ---- HTTP ----

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: any;
}

function request(port: number, method: string, pathname: string, opts: { headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { Host: `127.0.0.1:${port}`, ...opts.headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        let json: unknown = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text, json });
      });
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

const form = (port: number, pathname: string, params: Record<string, string>, headers: Record<string, string> = {}) =>
  request(port, 'POST', pathname, { headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(params).toString() });

let rpcId = 1;
const mcp = (port: number, token: string, body: unknown, headers: Record<string, string> = {}) =>
  request(port, 'POST', '/mcp', { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) });
const callTool = (port: number, token: string, name: string, args: unknown = {}) => mcp(port, token, { jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } });

/** A page's text with the HTML escapes undone. */
const unescape = (html: string) => html.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen({ host: '127.0.0.1', port: 0 }, () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

function refused(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port }, () => {
      s.destroy();
      resolve(false);
    });
    s.on('error', () => resolve(true));
  });
}

// ---- The rig: a RemoteServer on a test port, with a fake clock ----

async function rig(t: { after(fn: () => unknown): void }, opts: { limits?: Partial<RemoteLimits>; timeouts?: Partial<RemoteTimeouts>; pairing?: boolean; timeoutMs?: number; baseUrl?: (port: number) => string; dir?: string } = {}) {
  const dir = opts.dir ?? tempDir(t);
  const root = existsSync(path.join(dir, 'Meetings')) ? path.join(dir, 'Meetings') : meetings(dir);
  const logFile = path.join(dir, READ_LOG_FILE);
  const storeFile = path.join(dir, OAUTH_FILE);
  const clock = { t: Date.now() };
  const fake = await fakeCimdHost(t);
  const cimd = new CimdFetcher({ ...fake.deps, now: () => clock.t, timeoutMs: opts.timeoutMs ?? 2000 });
  const store = new OAuthStore(storeFile);
  const port = await freePort();
  const base = opts.baseUrl?.(port) ?? `http://127.0.0.1:${port}`;
  /** Every list of waiting requests main was sent. */
  const lists: PendingApproval[][] = [];
  let closedByItself = 0;
  /** Every diagnostics line the server made (main would log them). */
  const diags: string[] = [];
  const server: RemoteServer = new RemoteServer({
    onDiag: (line) => diags.push(line),
    port,
    baseUrl: base,
    store,
    index: new MeetingIndex({ root }),
    log: new ReadLog(logFile, 'salt'),
    cimd,
    version: 'test',
    now: () => clock.t,
    limits: opts.limits,
    timeouts: opts.timeouts,
    onPendings: (list) => lists.push(list),
    onPairingClosed: () => closedByItself++,
  });
  await server.start();
  t.after(() => server.stop());
  if (opts.pairing !== false) server.setPairing(clock.t + PAIRING_MS, PAIR_WORD);
  return {
    /** The browser's cookies (name -> value), as a real browser would keep them. */
    jar: new Map<string, string>(),
    dir,
    root,
    logFile,
    storeFile,
    clock,
    fake,
    cimd,
    store,
    port,
    base,
    server,
    lists,
    diags,
    /** The newest waiting request main knows of. */
    lastPending: () => lists.at(-1)?.at(-1),
    closedByItself: () => closedByItself,
    /** Pairing open again (after an Allow closed it): a new "Connect a web app", same word for the tests. */
    reopen: () => server.setPairing(clock.t + PAIRING_MS, PAIR_WORD),
  };
}

/** The pairing word the PC shows in these tests. */
const PAIR_WORD = 'K7QM4XR2';

/** Keeps a reply's Set-Cookie in the jar (or drops it when the server clears it). */
function keepCookies(jar: Map<string, string>, reply: Reply): void {
  const set = reply.headers['set-cookie'] ?? [];
  for (const c of set) {
    const [pair, ...attrs] = c.split(';').map((s) => s.trim());
    const at = pair.indexOf('=');
    const name = pair.slice(0, at);
    if (attrs.some((a) => /^max-age=0$/i.test(a))) jar.delete(name);
    else jar.set(name, pair.slice(at + 1));
  }
}

const cookieHeader = (jar: Map<string, string>) => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

/**
 * What the sign-in form sends: the authorize link's settings plus the pairing word typed (the PC's, unless `word`
 * says otherwise), from this rig's browser.
 */
async function ask(r: { port: number; jar: Map<string, string> }, link: string, word: string = PAIR_WORD, headers: Record<string, string> = {}): Promise<Reply & { first: Reply }> {
  const body = new URLSearchParams(new URL(link, 'http://x').search);
  body.set('pairing_word', word);
  // What a real browser sends from the form page (Referrer-Policy same-origin): its own Origin.
  const first = await request(r.port, 'POST', '/authorize', { headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: `http://127.0.0.1:${r.port}`, Cookie: cookieHeader(r.jar), ...headers }, body: body.toString() });
  keepCookies(r.jar, first);
  // The right word answers 303 to the waiting page; a browser follows it with a GET (and its new cookie).
  if (first.status === 303) {
    const loc = new URL(String(first.headers.location));
    return { ...(await follow(r, loc.pathname + loc.search)), first };
  }
  return { ...first, first };
}

/** A waiting page's reload, from this rig's browser (with its cookies). */
async function follow(r: { port: number; jar: Map<string, string> }, pathname: string, jar = r.jar): Promise<Reply> {
  const reply = await request(r.port, 'GET', pathname, { headers: { Cookie: cookieHeader(jar) } });
  keepCookies(jar, reply);
  return reply;
}

/** Is this the pairing-word form (with "didn't work" if `wrong`)? */
function isWordForm(reply: Reply, wrong: boolean): boolean {
  return reply.status === 200 && reply.body.includes('name="pairing_word"') && unescape(reply.body).includes("didn't work") === wrong;
}

/** The code the browser page shows (the PC never sees it). */
function codeOf(html: string): string {
  const m = /<div class="code"><span>Code<\/span><b>(\d{4})<\/b><\/div>/.exec(html);
  assert.ok(m, 'the page shows a 4-digit code');
  return m[1];
}

type Rig = Awaited<ReturnType<typeof rig>>;

function authorizeUrl(r: Rig, p: Record<string, string | null> = {}): string {
  const params: Record<string, string | null> = {
    response_type: 'code',
    client_id: CLAUDE_ID,
    redirect_uri: CLAUDE_REDIRECT,
    code_challenge: pkce().challenge,
    code_challenge_method: 'S256',
    state: 'st-123',
    scope: 'meetings.read offline_access',
    resource: `${r.base}/mcp`,
    ...p,
  };
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null) q.set(k, v);
  return `/authorize?${q}`;
}

function waitPath(html: string): string {
  const m = /http-equiv="refresh" content="\d+;url=([^"]+)"/.exec(html);
  assert.ok(m, 'the approval page reloads itself');
  return new URL(m[1].replace(/&amp;/g, '&')).pathname + new URL(m[1].replace(/&amp;/g, '&')).search;
}

/** authorize → approve on the "PC" → follow the page → the code from the redirect. */
async function getCode(r: Rig, p: Record<string, string | null> = {}) {
  const k = pkce();
  const page = await ask(r, authorizeUrl(r, { code_challenge: k.challenge, ...p }));
  assert.equal(page.status, 200, page.body);
  const pending = r.lastPending()!;
  // As if typed on the PC: the code the browser shows.
  assert.equal(r.server.approveCode(codeOf(page.body)).kind, 'approved');
  const done = await follow(r, waitPath(page.body));
  assert.equal(done.status, 302);
  const loc = new URL(String(done.headers.location));
  return { code: loc.searchParams.get('code')!, loc, verifier: k.verifier, pending };
}

async function signIn(r: Rig) {
  const { code, verifier } = await getCode(r);
  const tok = await form(r.port, '/token', { grant_type: 'authorization_code', code, redirect_uri: CLAUDE_REDIRECT, client_id: CLAUDE_ID, code_verifier: verifier, resource: `${r.base}/mcp` });
  assert.equal(tok.status, 200, tok.body);
  return tok.json as { access_token: string; refresh_token: string; expires_in: number; scope: string; token_type: string };
}

// ---- Discovery ----

test('remote: discovery documents have exactly the right fields, and no open registration', async (t) => {
  const r = await rig(t);
  const prm = { resource: `${r.base}/mcp`, authorization_servers: [r.base], scopes_supported: ['meetings.read'], bearer_methods_supported: ['header'], resource_name: 'Updraft meetings' };
  for (const p of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
    const res = await request(r.port, 'GET', p);
    assert.equal(res.status, 200, p);
    assert.deepEqual(res.json, prm, p);
    assert.equal(res.json.resource, `${r.base}/mcp`, 'resource is exactly <base>/mcp');
  }
  const as = {
    issuer: r.base,
    authorization_endpoint: `${r.base}/authorize`,
    token_endpoint: `${r.base}/token`,
    revocation_endpoint: `${r.base}/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic', 'private_key_jwt'],
    token_endpoint_auth_signing_alg_values_supported: ['RS256', 'PS256', 'ES256', 'EdDSA'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic', 'private_key_jwt'],
    revocation_endpoint_auth_signing_alg_values_supported: ['RS256', 'PS256', 'ES256', 'EdDSA'],
    scopes_supported: ['meetings.read', 'offline_access'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
  for (const p of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp']) {
    const res = await request(r.port, 'GET', p);
    assert.equal(res.status, 200, p);
    assert.deepEqual(res.json, as, p);
    assert.equal('registration_endpoint' in res.json, false);
  }
  assert.equal((await request(r.port, 'GET', '/register')).status, 404);
});

test('remote: an unauthenticated MCP call gets 401 with the resource_metadata pointer and scope', async (t) => {
  const r = await rig(t);
  const res = await request(r.port, 'POST', '/mcp', { headers: { 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
  assert.equal(res.status, 401);
  assert.equal(res.headers['www-authenticate'], `Bearer resource_metadata="${r.base}/.well-known/oauth-protected-resource/mcp", scope="meetings.read"`);
  const bad = await mcp(r.port, 'upa_nope', { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(bad.status, 401);
  assert.equal(bad.headers['www-authenticate'], `Bearer error="invalid_token", resource_metadata="${r.base}/.well-known/oauth-protected-resource/mcp", scope="meetings.read"`);
});

// ---- Who may talk to it ----

test('remote: the Host must be the web address; browsers (Origin) are refused on MCP and token calls', async (t) => {
  const r = await rig(t);
  assert.equal((await request(r.port, 'GET', '/.well-known/oauth-authorization-server', { headers: { Host: 'evil.tailnet.ts.net' } })).status, 403);
  assert.equal((await request(r.port, 'GET', '/.well-known/oauth-authorization-server', { headers: { Host: `localhost:${r.port}` } })).status, 403);
  const tokens = await signIn(r);
  assert.equal((await mcp(r.port, tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLAUDE_ID }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await mcp(r.port, tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);
});

test('remote: the web address comes from Settings only; a real one needs a matching Host', async (t) => {
  const r = await rig(t, { baseUrl: () => 'https://pc.tailnet.ts.net' });
  const res = await request(r.port, 'GET', '/.well-known/oauth-protected-resource/mcp', { headers: { Host: 'pc.tailnet.ts.net' } });
  assert.equal(res.status, 200);
  assert.equal(res.json.resource, 'https://pc.tailnet.ts.net/mcp');
  // Another Host never changes the address it reports; it's refused.
  assert.equal((await request(r.port, 'GET', '/.well-known/oauth-protected-resource/mcp', { headers: { Host: 'other.tailnet.ts.net' } })).status, 403);
  assert.equal((await request(r.port, 'GET', '/.well-known/oauth-protected-resource/mcp')).status, 403);
});

test('remote: the local key is refused on the web-access port', async (t) => {
  const r = await rig(t);
  const res = await mcp(r.port, KEY, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(res.status, 401);
  assert.match(String(res.headers['www-authenticate']), /invalid_token/);
});

test('local server: OAuth tokens and a *.ts.net Host are refused on the local port', async (t) => {
  const r = await rig(t);
  const tokens = await signIn(r);
  const local = new ConnectorServer({ port: 0, key: KEY, index: new MeetingIndex({ root: r.root }), log: new ReadLog(null) });
  const port = await local.start();
  t.after(() => local.stop());
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const json = { 'Content-Type': 'application/json' };
  assert.equal((await request(port, 'POST', '/mcp', { headers: { ...json, Authorization: `Bearer ${tokens.access_token}` }, body: ping })).status, 401);
  assert.equal((await request(port, 'POST', '/mcp', { headers: { ...json, Authorization: `Bearer ${tokens.refresh_token}` }, body: ping })).status, 401);
  assert.equal((await request(port, 'POST', '/mcp', { headers: { ...json, Authorization: `Bearer ${KEY}`, Host: 'pc.tailnet.ts.net' }, body: ping })).status, 403);
  assert.equal((await request(port, 'POST', '/mcp', { headers: { ...json, Authorization: `Bearer ${KEY}`, Host: `pc.tailnet.ts.net:${port}` }, body: ping })).status, 403);
  assert.equal((await request(port, 'POST', '/mcp', { headers: { ...json, Authorization: `Bearer ${KEY}` }, body: ping })).status, 200);
});

/// ---- Pairing and approval: the browser shows the code, you type it on the PC ----

/** A page with its per-response nonce taken out, to compare two pages. */
const sameExceptNonce = (html: string) => html.replace(/nonce="[^"]+"/g, 'nonce=""');

test('remote: the sign-in link shows the same pairing-word form whether or not Updraft is waiting', async (t) => {
  const closed = await rig(t, { pairing: false });
  const open = await rig(t);
  const same = { state: 's1', code_challenge: pkce().challenge, resource: null };
  const a = await request(closed.port, 'GET', authorizeUrl(closed, same));
  const b = await request(open.port, 'GET', authorizeUrl(open, same));
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(sameExceptNonce(a.body), sameExceptNonce(b.body), 'nobody can tell from outside');
  assert.deepEqual(Object.keys(a.headers).sort(), Object.keys(b.headers).sort());
  assert.ok(isWordForm(a, false));
  // The form only posts back here; the CSP stays strict otherwise.
  assert.match(String(a.headers['content-security-policy']), /^default-src 'none'; style-src 'nonce-[^']+'; img-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'$/);
  assert.match(a.body, /<form method="post" action="\/authorize">/);
  assert.match(a.body, /<input type="hidden" name="state" value="s1">/);
  assert.doesNotMatch(a.body, /<script/);
  // Every other page still can't send a form.
  const other = await ask(open, authorizeUrl(open));
  assert.match(String(other.headers['content-security-policy']), /form-action 'none'/);
  // Nothing was fetched or asked just for showing the form.
  assert.equal(closed.fake.gets() + open.fake.gets(), 1, 'only the right-word request fetched the app document');
  assert.deepEqual(closed.lists, []);
});

test('remote: with pairing closed, the right word and a wrong one get the same "didn\'t work" form; nothing is fetched or asked', async (t) => {
  const r = await rig(t, { pairing: false });
  const link = authorizeUrl(r);
  const right = await ask(r, link);
  const wrong = await ask(r, link, 'ZZZZ-ZZZZ');
  assert.ok(isWordForm(right, true));
  assert.ok(isWordForm(wrong, true));
  assert.equal(sameExceptNonce(right.body), sameExceptNonce(wrong.body));
  assert.deepEqual(r.lists, []);
  assert.equal(r.fake.gets(), 0);
  assert.equal(r.jar.size, 0, 'no cookie');
});

test('remote: only the right pairing word creates a request; wrong words take no place and use up no limit', async (t) => {
  const r = await rig(t, { limits: { authorize: 2 } });
  // A stranger tries 50 wrong words: same generic form, no request, no place taken, the limit untouched.
  for (let i = 0; i < 50; i++) assert.ok(isWordForm(await ask(r, authorizeUrl(r), randomBytes(5).toString('hex').slice(0, 8)), true));
  assert.ok(isWordForm(await ask(r, authorizeUrl(r), ''), true));
  assert.ok(isWordForm(await ask(r, authorizeUrl(r), 'not a word at all'), true));
  assert.deepEqual(r.server.waiting(), []);
  assert.equal(r.fake.gets(), 0);
  // The right word, typed loosely (lowercase, a dash, O for 0 and so on), gets a request and its code.
  const page = await ask(r, authorizeUrl(r), 'k7qm-4xr2');
  assert.equal(page.status, 200);
  assert.match(codeOf(page.body), /^\d{4}$/);
  assert.equal(r.server.waiting().length, 1);
  assert.equal(normalizePairingWord(' k7qm 4xr2 '), PAIR_WORD);
  assert.equal(normalizePairingWord('O0IL1111'), '00111111');
  assert.equal(normalizePairingWord('K7QM4XRU'), '', 'U is not in the alphabet');
  // A new "Connect a web app" with a new word: the old word stops working.
  r.server.denyAll();
  r.server.setPairing(r.clock.t + PAIRING_MS, 'ABCD1234');
  assert.ok(isWordForm(await ask(r, authorizeUrl(r)), true));
  assert.equal((await ask(r, authorizeUrl(r), 'abcd-1234')).status, 200);
});

test('remote: a form sent from another site is refused', async (t) => {
  const r = await rig(t);
  const res = await ask(r, authorizeUrl(r), PAIR_WORD, { Origin: 'https://evil.example' });
  assert.equal(res.status, 403);
  assert.deepEqual(r.server.waiting(), []);
  assert.equal((await ask(r, authorizeUrl(r), PAIR_WORD, { Origin: r.base })).status, 200, 'its own form is fine');
});

test('remote: pairing words work for 5 minutes; a request that came in can still be approved after the countdown', async (t) => {
  const r = await rig(t);
  r.clock.t += PAIRING_MS - 1000;
  const page = await ask(r, authorizeUrl(r));
  assert.equal(page.status, 200);
  r.clock.t += 1001;
  assert.equal(r.server.pairingOpen(), false);
  assert.ok(isWordForm(await ask(r, authorizeUrl(r)), true), 'the word stopped working');
  // The request from before the end waits its full 2 minutes, and its code still works.
  assert.equal(r.server.waiting().length, 1);
  assert.deepEqual(r.server.approveCode(codeOf(page.body)), { kind: 'approved', clientName: 'Claude' });
  assert.equal((await follow(r, waitPath(page.body))).status, 302);
  // Nothing waits any more, so nothing can be approved.
  assert.deepEqual(r.server.approveCode('0000'), { kind: 'closed' });
});

test('remote: the waiting page only answers the browser that typed the pairing word', async (t) => {
  const r = await rig(t);
  const page = await ask(r, authorizeUrl(r));
  const cookie = [...r.jar.keys()];
  assert.equal(cookie.length, 1);
  assert.match(cookie[0], /^updraft-[0-9a-f]{12}$/, 'plain name on the local http address');
  // The cookie comes with the 303 that answers the right word.
  assert.equal(page.first.status, 303);
  const set = String(page.first.headers['set-cookie']);
  assert.match(set, /; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
  assert.doesNotMatch(set, /Secure/);
  // Someone else with the link (no cookie, or a wrong one) gets the "over" page: no code, no answer.
  const stranger = await follow(r, waitPath(page.body), new Map());
  assert.equal(stranger.status, 410);
  assert.doesNotMatch(stranger.body, /<b>\d{4}<\/b>/);
  assert.equal((await follow(r, waitPath(page.body), new Map([[cookie[0], 'wrong']]))).status, 410);
  r.server.approveCode(codeOf(page.body));
  assert.equal((await follow(r, waitPath(page.body), new Map())).status, 410, 'not even after Allow');
  // The browser that started it gets the code, and its cookie is cleared.
  const mine = await follow(r, waitPath(page.body));
  assert.equal(mine.status, 302);
  assert.ok(new URL(String(mine.headers.location)).searchParams.get('code'));
  assert.equal(r.jar.size, 0);
});

test('remote: the form page is Referrer-Policy same-origin (header and meta); every other page keeps no-referrer', async (t) => {
  const r = await rig(t);
  const formPage = await request(r.port, 'GET', authorizeUrl(r));
  assert.equal(formPage.headers['referrer-policy'], 'same-origin');
  assert.match(formPage.body, /<meta name="referrer" content="same-origin">/);
  const wrong = await ask(r, authorizeUrl(r), 'ZZZZZZZZ');
  assert.equal(wrong.headers['referrer-policy'], 'same-origin', 'the form again, after a wrong word');
  const codePage = await ask(r, authorizeUrl(r));
  assert.equal(codePage.first.headers['referrer-policy'], 'no-referrer');
  for (const page of [codePage, await follow(r, '/authorize/wait?id=nope')]) {
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    assert.match(page.body, /<meta name="referrer" content="no-referrer">/);
  }
});

test('remote: what a real browser sends from the form (its own Origin) works; Origin null or another site is refused; none is fine', async (t) => {
  const r = await rig(t);
  const send = (headers: Record<string, string>) => {
    const body = new URLSearchParams(new URL(authorizeUrl(r), 'http://x').search);
    body.set('pairing_word', PAIR_WORD);
    return request(r.port, 'POST', '/authorize', { headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: body.toString() });
  };
  // Chrome and Edge under Referrer-Policy same-origin send the page's own origin.
  assert.equal((await send({ Origin: r.base, Referer: `${r.base}/authorize?x=1` })).status, 303);
  assert.equal((await send({})).status, 303, 'no Origin at all: fine');
  r.server.denyAll();
  r.reopen();
  assert.equal((await send({ Origin: 'null' })).status, 403, '"null" (what no-referrer made browsers send) is still refused');
  assert.equal((await send({ Origin: 'https://evil.example' })).status, 403);
});

test('remote: the right word answers 303 to the waiting page; reloading it never makes a second request', async (t) => {
  const r = await rig(t);
  const page = await ask(r, authorizeUrl(r));
  assert.equal(page.first.status, 303);
  const loc = new URL(String(page.first.headers.location));
  assert.equal(loc.origin + loc.pathname, `${r.base}/authorize/wait`);
  assert.equal(page.status, 200);
  const code = codeOf(page.body);
  // Reloading (the browser reloads the page it's on: the waiting page) shows the same request and code.
  for (let i = 0; i < 3; i++) assert.equal(codeOf((await follow(r, loc.pathname + loc.search)).body), code);
  assert.equal(r.server.waiting().length, 1, 'still one request');
});

test('remote: wrong pairing words are counted for the PC (a warning, never a limit)', async (t) => {
  const r = await rig(t);
  const counts: number[] = [];
  r.server['opts'].onWrongWords = (n: number) => counts.push(n);
  for (let i = 0; i < 5; i++) await ask(r, authorizeUrl(r), 'ZZZZZZZZ');
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.deepEqual(counts, [5], 'reported once a second at most');
  // The right word still works right away.
  assert.match(codeOf((await ask(r, authorizeUrl(r))).body), /^\d{4}$/);
  // Not counted while pairing is closed (nothing to warn about, and nobody can tell it's closed).
  const closed = await rig(t, { pairing: false });
  const none: number[] = [];
  closed.server['opts'].onWrongWords = (n: number) => none.push(n);
  await ask(closed, authorizeUrl(closed), 'ZZZZZZZZ');
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.deepEqual(none, []);
  assert.equal(REMOTE_MESSAGES.wrongWords(1), "1 wrong pairing word was tried. If that wasn't you, someone else knows your web address.");
  assert.match(REMOTE_MESSAGES.wrongWords(5), /^5 wrong pairing words were tried\./);
});

test('remote: on an https web address the cookie is __Host- and Secure', async (t) => {
  const r = await rig(t, { baseUrl: () => 'https://pc.tailnet.ts.net' });
  const body = new URLSearchParams(new URL(authorizeUrl(r), 'http://x').search);
  body.set('pairing_word', PAIR_WORD);
  const page = await request(r.port, 'POST', '/authorize', { headers: { Host: 'pc.tailnet.ts.net', Origin: 'https://pc.tailnet.ts.net', 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  assert.equal(page.status, 303);
  assert.match(String(page.headers.location), /^https:\/\/pc\.tailnet\.ts\.net\/authorize\/wait\?id=/);
  assert.match(String(page.headers['set-cookie']), /^__Host-updraft-[0-9a-f]{12}=[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
});
test('remote: the browser page shows the code to type on the PC; the PC never gets a code', async (t) => {
  const r = await rig(t);
  const page = await ask(r, authorizeUrl(r));
  assert.equal(page.status, 200);
  const code = codeOf(page.body);
  const p = r.lastPending()!;
  assert.deepEqual({ ...p, id: '' }, { id: '', clientName: 'Claude', clientHost: 'claude.ai', redirectHost: 'claude.ai', unverified: false, expiresAt: r.clock.t + APPROVAL_MS });
  assert.ok(!JSON.stringify(r.lists).includes(`"${code}"`), 'main is never sent the code');
  assert.deepEqual(Object.keys(p).sort(), ['clientHost', 'clientName', 'expiresAt', 'id', 'redirectHost', 'unverified']);
  assert.ok(page.body.includes('Allow Claude to read your meetings?'));
  assert.ok(page.body.includes(`Type this code into Updraft on your PC: ${code}`));
  assert.ok(page.body.includes('Sends you back to claude.ai'));
  for (const s of ['Read meeting transcripts', 'Change or delete anything']) assert.ok(page.body.includes(s), s);
  // No scripts, nothing from anywhere else.
  assert.match(String(page.headers['content-security-policy']), /^default-src 'none'; style-src 'nonce-/);
  assert.doesNotMatch(page.body, /<script|https?:\/\/(?!127\.0\.0\.1)[^"]*\.(css|js|png|woff)/);
  // Still waiting: the page reloads with the same code.
  const again = await follow(r, waitPath(page.body));
  assert.equal(again.status, 200);
  assert.equal(codeOf(again.body), code);
});

test('remote: a stranger asks first, Jamie second: typing his browser\'s code approves only his', async (t) => {
  const r = await rig(t);
  const attacker = await ask(r, authorizeUrl(r, { state: 'attacker' }));
  const jamie = await ask(r, authorizeUrl(r, { state: 'jamie' }));
  assert.equal(attacker.status, 200);
  assert.equal(jamie.status, 200, 'no "another app is waiting" page: up to 3 wait at once');
  assert.equal(r.server.waiting().length, 2);
  assert.notEqual(codeOf(attacker.body), codeOf(jamie.body));
  assert.deepEqual(r.server.approveCode(codeOf(jamie.body)), { kind: 'approved', clientName: 'Claude' });
  const mine = await follow(r, waitPath(jamie.body));
  assert.equal(mine.status, 302);
  const loc = new URL(String(mine.headers.location));
  assert.equal(loc.searchParams.get('state'), 'jamie');
  assert.ok(loc.searchParams.get('code'));
  // The stranger's request is not approved: it keeps waiting (pairing closed, so it can't be approved now) and runs out.
  const theirs = await follow(r, waitPath(attacker.body));
  assert.equal(theirs.status, 200);
  assert.deepEqual(r.server.approveCode(codeOf(attacker.body)), { kind: 'closed' });
  r.clock.t += APPROVAL_MS + 1;
  const late = await follow(r, waitPath(attacker.body));
  assert.equal(late.status, 302);
  assert.equal(new URL(String(late.headers.location)).searchParams.get('error'), 'access_denied');
  assert.equal(new URL(String(late.headers.location)).searchParams.get('code'), null);
});

test('remote: at most 3 wait at once, each with its own code; the 4th gets a plain "try later" page', async (t) => {
  const r = await rig(t);
  const pages = [];
  for (let i = 0; i < 3; i++) pages.push(await ask(r, authorizeUrl(r)));
  assert.ok(pages.every((p) => p.status === 200));
  assert.equal(new Set(pages.map((p) => codeOf(p.body))).size, 3, 'no two live requests share a code');
  const fourth = await ask(r, authorizeUrl(r));
  assert.equal(fourth.status, 503);
  assert.doesNotMatch(fourth.body, /Answer it there/);
  assert.equal(r.server.waiting().length, 3);
});

test('remote: a wrong code says only how many tries are left; 3 wrong codes close pairing and refuse every request', async (t) => {
  const r = await rig(t);
  const page = await ask(r, authorizeUrl(r));
  const right = codeOf(page.body);
  const wrong = (n: number) => String((Number(right) + n) % 10_000).padStart(4, '0');
  assert.deepEqual(r.server.approveCode(wrong(1)), { kind: 'wrong', triesLeft: 2 });
  assert.deepEqual(r.server.approveCode('abcd'), { kind: 'wrong', triesLeft: 1 }, 'not even 4 digits: the same answer');
  assert.deepEqual(r.server.approveCode(wrong(2)), { kind: 'locked' });
  assert.equal(r.server.pairingOpen(), false);
  assert.equal(r.closedByItself(), 1);
  assert.deepEqual(r.server.waiting(), []);
  assert.deepEqual(r.server.approveCode(right), { kind: 'closed' }, 'even the right code is too late now');
  const res = await follow(r, waitPath(page.body));
  assert.equal(new URL(String(res.headers.location)).searchParams.get('error'), 'access_denied');
  // A new "Connect a web app" gets 3 fresh tries.
  r.reopen();
  await ask(r, authorizeUrl(r));
  assert.deepEqual(r.server.approveCode(wrong(3)), { kind: 'wrong', triesLeft: 2 });
});

test('remote: ChatGPT is allowed, marked unverified', async (t) => {
  const r = await rig(t);
  const page = await ask(r, authorizeUrl(r, { client_id: CHATGPT_ID, redirect_uri: CHATGPT_REDIRECT }));
  assert.equal(page.status, 200);
  assert.equal(r.lastPending()!.unverified, true);
  assert.ok(page.body.includes("Updraft hasn't tried this app's sign-in yet."));
});

test('remote: Deny all sends the browser back with access_denied (and state, iss); pairing closes', async (t) => {
  const r = await rig(t);
  const page = await ask(r, authorizeUrl(r));
  r.server.denyAll();
  assert.deepEqual(r.lists.at(-1), [], 'main is told nothing waits');
  const res = await follow(r, waitPath(page.body));
  assert.equal(res.status, 302);
  const loc = new URL(String(res.headers.location));
  assert.equal(loc.origin + loc.pathname, CLAUDE_REDIRECT);
  assert.equal(loc.searchParams.get('error'), 'access_denied');
  assert.equal(loc.searchParams.get('state'), 'st-123');
  assert.equal(loc.searchParams.get('iss'), r.base);
  assert.equal(loc.searchParams.get('code'), null);
  assert.equal(r.server.pairingOpen(), false);
  // The request is over.
  assert.equal((await follow(r, waitPath(page.body))).status, 410);
});

test('remote: a request nobody answers runs out after 2 minutes', async (t) => {
  const r = await rig(t);
  const page = await ask(r, authorizeUrl(r));
  r.clock.t += APPROVAL_MS + 1;
  assert.deepEqual(r.server.approveCode(codeOf(page.body)), { kind: 'wrong', triesLeft: 2 }, 'too late to allow');
  assert.deepEqual(r.server.waiting(), []);
  const res = await follow(r, waitPath(page.body));
  assert.equal(res.status, 302);
  assert.equal(new URL(String(res.headers.location)).searchParams.get('error'), 'access_denied');
});

test('remote: pairing is checked again after the app document is fetched', async (t) => {
  const r = await rig(t);
  const slow = 'https://claude.ai/oauth/slow-doc';
  r.fake.docs.set(slow, { body: { client_id: slow, client_name: 'Slow', redirect_uris: [CLAUDE_REDIRECT] }, delayMs: 300 });
  const asking = ask(r, authorizeUrl(r, { client_id: slow }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  // Pairing closes while the document is on its way (Deny all here; Allow or time would do the same).
  r.server.denyAll();
  const res = await asking;
  assert.equal(res.status, 403);
  assert.match(res.body, /Not accepting new connections/);
  assert.deepEqual(r.server.waiting(), []);
});

test('remote: an approved request keeps its place until its browser collects it, or a minute', async (t) => {
  const r = await rig(t);
  const first = await ask(r, authorizeUrl(r));
  await ask(r, authorizeUrl(r));
  await ask(r, authorizeUrl(r));
  r.server.approveCode(codeOf(first.body));
  r.reopen();
  assert.equal((await ask(r, authorizeUrl(r))).status, 503, 'the approved one still holds its place');
  assert.equal((await follow(r, waitPath(first.body))).status, 302, 'collected');
  assert.equal((await ask(r, authorizeUrl(r))).status, 200, 'its place is free again');
});

// ---- The authorization request ----

test('remote: PKCE S256 is required: plain, missing or malformed challenges are refused', async (t) => {
  const r = await rig(t);
  const cases: Record<string, string | null>[] = [{ code_challenge_method: 'plain' }, { code_challenge_method: null }, { code_challenge: null }, { code_challenge: 'short' }];
  for (const p of cases) {
    const res = await ask(r, authorizeUrl(r, p));
    assert.equal(res.status, 302, JSON.stringify(p));
    const loc = new URL(String(res.headers.location));
    assert.equal(loc.searchParams.get('error'), 'invalid_request', JSON.stringify(p));
    assert.equal(loc.searchParams.get('state'), 'st-123');
  }
  assert.deepEqual(r.lists, [], 'no prompt on the PC');
});

test('remote: a wrong verifier at the token endpoint is refused', async (t) => {
  const r = await rig(t);
  const { code } = await getCode(r);
  const res = await form(r.port, '/token', { grant_type: 'authorization_code', code, redirect_uri: CLAUDE_REDIRECT, client_id: CLAUDE_ID, code_verifier: pkce().verifier });
  assert.equal(res.status, 400);
  assert.equal(res.json.error, 'invalid_grant');
  assert.equal(r.store.size, 0);
});

test('remote: redirects and apps that are not allowed get a page, never a redirect, and no prompt', async (t) => {
  const r = await rig(t);
  const evilDoc = 'https://claude.ai/oauth/evil';
  r.fake.docs.set(evilDoc, { body: { client_id: evilDoc, client_name: 'Evil', redirect_uris: ['https://evil.example/cb'] } });
  const cases: [string, Record<string, string | null>, RegExp][] = [
    ['redirect not in the document', { redirect_uri: 'https://claude.ai/other' }, /address Updraft doesn't allow/],
    ['redirect in the document but not in Updraft list', { client_id: evilDoc, redirect_uri: 'https://evil.example/cb' }, /address Updraft doesn't allow/],
    ["another app's redirect", { client_id: CHATGPT_ID, redirect_uri: CLAUDE_REDIRECT }, /address Updraft doesn't allow/],
    ['unknown app host', { client_id: 'https://evil.example/client.json' }, /does not know this app/],
    ['a subdomain', { client_id: 'https://x.claude.ai/client.json' }, /does not know this app/],
    ['http', { client_id: 'http://claude.ai/oauth/mcp-oauth-client-metadata' }, /https URL/],
    ['a port', { client_id: 'https://claude.ai:8443/oauth/x' }, /parts Updraft does not accept/],
    ['no client_id', { client_id: null }, /Missing/],
  ];
  for (const [name, p, re] of cases) {
    const res = await ask(r, authorizeUrl(r, p));
    assert.equal(res.status, 400, name);
    assert.match(unescape(res.body), re, name);
    assert.equal(res.headers.location, undefined, name);
  }
  assert.deepEqual(r.lists, []);
});

test('remote: app documents are fetched safely (client_id mismatch, private DNS, redirects, size, time, type)', async (t) => {
  const r = await rig(t, { timeoutMs: 300, limits: { authorize: 100, cimd: 100 } });
  const url = (n: string) => `https://claude.ai/oauth/${n}`;
  const good = (n: string) => ({ client_id: url(n), client_name: 'X', redirect_uris: [CLAUDE_REDIRECT] });
  r.fake.docs.set(url('mismatch'), { body: { ...good('mismatch'), client_id: url('other') } });
  r.fake.docs.set(url('moved'), { status: 302, headers: { Location: CLAUDE_ID }, body: '' });
  r.fake.docs.set(url('big'), { body: { ...good('big'), padding: 'x'.repeat(20_000) }, chunked: true });
  r.fake.docs.set(url('biglen'), { body: { ...good('biglen'), padding: 'x'.repeat(20_000) } });
  r.fake.docs.set(url('slow'), { body: good('slow'), delayMs: 1500 });
  r.fake.docs.set(url('html'), { body: good('html'), type: 'text/html' });
  r.fake.docs.set(url('jwt'), { body: { ...good('jwt'), token_endpoint_auth_method: 'private_key_jwt' } });
  r.fake.docs.set(url('tls'), { body: { ...good('tls'), token_endpoint_auth_method: 'tls_client_auth' } });
  r.fake.docs.set(url('odd'), { body: { ...good('odd'), token_endpoint_auth_method: 'NONE <b>' } });
  const cases: [string, RegExp][] = [
    ['mismatch', /client_id doesn't match/],
    ['moved', /redirects/],
    ['big', /too large/],
    ['biglen', /too large/],
    ['slow', /too long/],
    ['html', /not JSON/],
    ['jwt', /must have either jwks or jwks_uri for private_key_jwt/],
    ['tls', /sign-in method \(tls_client_auth\)/],
    ['odd', /sign-in method\. It accepts none/],
    ['missing', /could not be read/],
  ];
  for (const [n, re] of cases) {
    const res = await ask(r, authorizeUrl(r, { client_id: url(n) }));
    assert.equal(res.status, 400, n);
    assert.match(unescape(res.body), re, n);
  }
  // A host that resolves to a private (or CGNAT, loopback, link-local) address is never contacted.
  const before = r.fake.gets();
  for (const addr of ['10.0.0.5', '100.100.1.1', '127.0.0.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:192.168.1.1']) {
    r.fake.addresses.set('claude.ai', ['160.79.104.10', addr]);
    r.cimd['cache'].clear();
    const res = await ask(r, authorizeUrl(r));
    assert.equal(res.status, 400, addr);
    assert.match(res.body, /not a public one/, addr);
  }
  assert.equal(r.fake.gets(), before, 'nothing was fetched');
  assert.deepEqual(r.lists, []);
});

test('cimd: private address check', () => {
  for (const a of ['10.1.2.3', '172.16.0.1', '192.168.0.1', '127.0.0.1', '0.0.0.0', '169.254.1.1', '100.64.0.1', '100.127.255.255', '224.0.0.1', '::1', '::', 'fe80::1', 'fc00::1', '::ffff:10.0.0.1', '::ffff:127.0.0.1', 'not-an-ip']) assert.equal(isPrivateAddress(a), true, a);
  for (const a of ['160.79.104.10', '104.18.1.1', '2606:4700::6810:1', '100.128.0.1']) assert.equal(isPrivateAddress(a), false, a);
});

test('remote: good app documents are kept for 5 minutes', async (t) => {
  const r = await rig(t);
  await ask(r, authorizeUrl(r));
  r.server.denyAll();
  r.server.setPairing(r.clock.t + PAIRING_MS, PAIR_WORD);
  await ask(r, authorizeUrl(r));
  assert.equal(r.fake.gets(), 1);
  r.server.denyAll();
  r.server.setPairing(r.clock.t + 10 * 60_000, PAIR_WORD);
  r.clock.t += 5 * 60_000 + 1;
  await ask(r, authorizeUrl(r));
  assert.equal(r.fake.gets(), 2);
});

test('remote: resource must be this server, at authorize and at the token endpoint', async (t) => {
  const r = await rig(t);
  const res = await ask(r, authorizeUrl(r, { resource: 'https://other.example/mcp' }));
  assert.equal(res.status, 302);
  assert.equal(new URL(String(res.headers.location)).searchParams.get('error'), 'invalid_target');
  const { code, verifier } = await getCode(r);
  const tok = await form(r.port, '/token', { grant_type: 'authorization_code', code, redirect_uri: CLAUDE_REDIRECT, client_id: CLAUDE_ID, code_verifier: verifier, resource: `${r.base}/other` });
  assert.equal(tok.json.error, 'invalid_target');
});

// ---- Codes and tokens ----

test('remote: a code works once; using it again signs out what it gave', async (t) => {
  const r = await rig(t);
  const { code, verifier } = await getCode(r);
  const params = { grant_type: 'authorization_code', code, redirect_uri: CLAUDE_REDIRECT, client_id: CLAUDE_ID, code_verifier: verifier };
  const first = await form(r.port, '/token', params);
  assert.equal(first.status, 200);
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.deepEqual(Object.keys(first.json).sort(), ['access_token', 'expires_in', 'refresh_token', 'scope', 'token_type']);
  assert.equal(first.json.token_type, 'Bearer');
  assert.equal(first.json.expires_in, 3600);
  assert.equal(first.json.scope, 'meetings.read offline_access');
  const second = await form(r.port, '/token', params);
  assert.equal(second.json.error, 'invalid_grant');
  assert.equal((await mcp(r.port, first.json.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
});

test('remote: a code runs out after 60 seconds, and is bound to its app and redirect', async (t) => {
  const r = await rig(t);
  const a = await getCode(r);
  r.clock.t += 61_000;
  const late = await form(r.port, '/token', { grant_type: 'authorization_code', code: a.code, redirect_uri: CLAUDE_REDIRECT, client_id: CLAUDE_ID, code_verifier: a.verifier });
  assert.equal(late.json.error, 'invalid_grant');
  r.server.setPairing(r.clock.t + PAIRING_MS, PAIR_WORD);
  const b = await getCode(r);
  const other = await form(r.port, '/token', { grant_type: 'authorization_code', code: b.code, redirect_uri: CLAUDE_REDIRECT, client_id: CHATGPT_ID, code_verifier: b.verifier });
  assert.equal(other.json.error, 'invalid_grant');
  r.server.setPairing(r.clock.t + PAIRING_MS, PAIR_WORD);
  const c = await getCode(r);
  const wrongRedirect = await form(r.port, '/token', { grant_type: 'authorization_code', code: c.code, redirect_uri: 'https://claude.ai/other', client_id: CLAUDE_ID, code_verifier: c.verifier });
  assert.equal(wrongRedirect.json.error, 'invalid_grant');
  assert.equal(r.store.size, 0);
});

test('remote: the token endpoint wants form-urlencoded, one value per name, and a known grant', async (t) => {
  const r = await rig(t);
  const asJson = await request(r.port, 'POST', '/token', { headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(asJson.status, 400);
  const twice = await request(r.port, 'POST', '/token', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=refresh_token&grant_type=refresh_token' });
  assert.equal(twice.json.error, 'invalid_request');
  assert.equal((await form(r.port, '/token', { grant_type: 'client_credentials' })).json.error, 'unsupported_grant_type');
  assert.equal((await request(r.port, 'POST', '/token', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'x='.padEnd(70_000, 'y') })).status, 413);
});

test('remote: access tokens only work for the web address they were made for', async (t) => {
  const dir = tempDir(t);
  const r = await rig(t, { dir });
  const tokens = await signIn(r);
  await r.server.stop();
  // Same store, another web address: refused.
  const other = await rig(t, { dir, baseUrl: (p) => `http://localhost:${p}` });
  const res = await request(other.port, 'POST', '/mcp', { headers: { Host: `localhost:${other.port}`, Authorization: `Bearer ${tokens.access_token}`, 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
  assert.equal(res.status, 401);
  assert.equal(other.store.size, 1, 'the sign-in is still there, just not for this address');
});

test('remote: access tokens run out after an hour', async (t) => {
  const r = await rig(t);
  const tokens = await signIn(r);
  r.clock.t += 3600_000 + 1;
  assert.equal((await mcp(r.port, tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
});

test('remote: refresh tokens change on every use; using an old one again signs that sign-in out', async (t) => {
  const r = await rig(t);
  const first = await signIn(r);
  const refreshed = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: CLAUDE_ID });
  assert.equal(refreshed.status, 200);
  assert.notEqual(refreshed.json.refresh_token, first.refresh_token);
  assert.notEqual(refreshed.json.access_token, first.access_token);
  assert.equal((await mcp(r.port, refreshed.json.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);
  // Another app can't use it.
  assert.equal((await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: refreshed.json.refresh_token, client_id: CHATGPT_ID })).json.error, 'invalid_grant');
  // The old one again: the whole family is signed out.
  const reuse = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: CLAUDE_ID });
  assert.equal(reuse.status, 400);
  assert.equal(reuse.json.error, 'invalid_grant');
  assert.equal((await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: refreshed.json.refresh_token, client_id: CLAUDE_ID })).json.error, 'invalid_grant');
  assert.equal((await mcp(r.port, refreshed.json.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  assert.equal(r.store.size, 0);
  assert.equal(existsSync(r.storeFile), false, 'nothing left, so no file');
  assert.equal((await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: 'upr_unknown', client_id: CLAUDE_ID })).json.error, 'invalid_grant');
});

test('remote: refresh tokens run out after 30 days', async (t) => {
  const r = await rig(t);
  const tokens = await signIn(r);
  r.clock.t += 30 * 86_400_000 + 1;
  assert.equal((await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLAUDE_ID })).json.error, 'invalid_grant');
});

test('remote: revocation: an access token by itself, a refresh token signs the family out', async (t) => {
  const r = await rig(t);
  const a = await signIn(r);
  assert.equal((await form(r.port, '/revoke', { token: a.access_token })).status, 200);
  assert.equal((await mcp(r.port, a.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  const again = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: a.refresh_token, client_id: CLAUDE_ID });
  assert.equal(again.status, 200, 'refresh still works');
  assert.equal((await form(r.port, '/revoke', { token: again.json.refresh_token })).status, 200);
  r.clock.t += 1000; // past the wrong-token wait from the first check
  assert.equal((await mcp(r.port, again.json.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  assert.equal((await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: again.json.refresh_token, client_id: CLAUDE_ID })).json.error, 'invalid_grant');
  assert.equal((await form(r.port, '/revoke', { token: 'unknown' })).status, 200, 'unknown tokens are fine (RFC 7009)');
  assert.equal((await form(r.port, '/revoke', {})).status, 400);
});

test('remote: only hashes are stored; a fresh store writes nothing until someone connects', async (t) => {
  const r = await rig(t);
  await request(r.port, 'GET', '/.well-known/oauth-authorization-server');
  await request(r.port, 'POST', '/mcp', { headers: { 'Content-Type': 'application/json' }, body: '{}' });
  await ask(r, authorizeUrl(r));
  assert.equal(existsSync(r.storeFile), false);
  r.server.denyAll();
  r.server.setPairing(r.clock.t + PAIRING_MS, PAIR_WORD);
  const tokens = await signIn(r);
  const text = readFileSync(r.storeFile, 'utf8');
  assert.ok(!text.includes(tokens.access_token) && !text.includes(tokens.refresh_token));
  assert.ok(text.includes(tokenHash(tokens.access_token)));
  assert.deepEqual((await readWebApps(r.storeFile, r.clock.t)).map((a) => [a.name, a.host, a.clientId]), [['Claude', 'claude.ai', CLAUDE_ID]]);
});

// ---- MCP over web access ----

test('remote: the same four read-only tools (plus ChatGPT\'s search and fetch); reads are logged with the app name and "remote", never text', async (t) => {
  const r = await rig(t);
  const tokens = await signIn(r);
  const list = await mcp(r.port, tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(list.json.result.tools, [...TOOLS, ...REMOTE_ONLY_TOOLS]);
  for (const tool of list.json.result.tools as ToolDef[]) assert.equal(tool.annotations.readOnlyHint, true);
  const found = await callTool(r.port, tokens.access_token, 'search_meetings', { query: 'pineapple' });
  assert.match(found.json.result.content[0].text, /Budget review/);
  await callTool(r.port, tokens.access_token, 'get_transcript', { id: '2026-11-01 10-00 Budget review' });
  assert.equal((await callTool(r.port, tokens.access_token, 'delete_meeting', { id: 'x' })).json.error.code, -32602);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const text = readFileSync(r.logFile, 'utf8');
  for (const secret of ['pineapple', 'Budget', 'kumquat', 'zebra', '2026-11-01 10-00']) assert.ok(!text.includes(secret), secret);
  const entries = parseEntries(text);
  assert.deepEqual(entries.map((e) => [e.client, e.tool, e.via, e.host]), [
    ['Claude', 'search_meetings', 'remote', 'claude.ai'],
    ['Claude', 'get_transcript', 'remote', 'claude.ai'],
  ]);
  // The page shows them as the app's name, marked web, on the claude.ai row.
  const rows = buildRows(entries, ['2026-11-01 10-00 Budget review'], 'salt', Date.now());
  assert.equal(rows.rows[0].app, 'Claude (web)');
  assert.ok(rows.lastRead['claude-ai']);
});

test('remote: dictation history (or any other tool) can never appear on web access', () => {
  assert.deepEqual([...REMOTE_TOOL_NAMES], ['list_recent_meetings', 'search_meetings', 'get_transcript', 'get_meeting_notes', 'search', 'fetch']);
  assert.ok(Object.isFrozen(REMOTE_TOOL_NAMES));
  for (const n of REMOTE_TOOL_NAMES) assert.doesNotMatch(n, /histor|dictat|clip/i);
  const history: ToolDef = { ...TOOLS[0], name: 'search_dictation_history', title: 'History' };
  assert.deepEqual(remoteTools([...TOOLS, history]).map((x) => x.name), TOOLS.map((x) => x.name));
  assert.deepEqual(remoteTools().map((x) => x.name), [...REMOTE_TOOL_NAMES]);
  // The real history tools (step 4a) too: given everything the local server can offer, web access keeps none of them.
  assert.deepEqual(remoteTools([...TOOLS, ...HISTORY_TOOLS]).map((x) => x.name), TOOLS.map((x) => x.name));
  for (const name of LOCAL_ONLY_TOOL_NAMES) assert.ok(!REMOTE_TOOL_NAMES.includes(name), name);
});

test('remote: with a valid sign-in, search_dictations and list_recent_dictations are refused as unknown tools', async (t) => {
  const r = await rig(t);
  const tokens = await signIn(r);
  const list = await mcp(r.port, tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(list.status, 200);
  const names = (list.json.result.tools as { name: string }[]).map((x) => x.name);
  assert.deepEqual(names, [...REMOTE_TOOL_NAMES]);
  for (const name of ['search_dictations', 'list_recent_dictations']) {
    const args = name === 'search_dictations' ? { query: 'pineapple' } : {};
    const res = await callTool(r.port, tokens.access_token, name, args);
    assert.equal(res.status, 200, name);
    assert.equal(res.json.error?.code, -32602, `${name}: ${res.body}`);
    assert.match(res.json.error.message, /Unknown tool/);
    assert.equal(res.json.result, undefined, `${name} returned nothing`);
  }
  // A good call still works, so the refusal above wasn't a broken sign-in.
  const ok = await callTool(r.port, tokens.access_token, 'list_recent_meetings');
  assert.equal(ok.json.result?.isError, false);
  // Nothing about history in the read log.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const log = existsSync(r.logFile) ? readFileSync(r.logFile, 'utf8') : '';
  assert.doesNotMatch(log, /dictation/);
});

// ---- ChatGPT (step 6c): search and fetch, web access only ----

/** A ChatGPT sign-in: its document, its redirect, the code typed on the "PC", then tokens. */
async function chatgptSignIn(r: Rig) {
  const { code, verifier, pending } = await getCode(r, { client_id: CHATGPT_ID, redirect_uri: CHATGPT_REDIRECT });
  const tok = await form(r.port, '/token', { grant_type: 'authorization_code', code, redirect_uri: CHATGPT_REDIRECT, client_id: CHATGPT_ID, code_verifier: verifier, resource: `${r.base}/mcp` });
  assert.equal(tok.status, 200, tok.body);
  return { ...(tok.json as { access_token: string; refresh_token?: string }), pending };
}

/** A tool call's one text item, as JSON (OpenAI's shape: content [{ type: "text", text: JSON }]). */
function toolJson(reply: Reply): any {
  assert.equal(reply.status, 200, reply.body);
  assert.equal(reply.json.result?.isError, false, reply.body);
  const content = reply.json.result.content;
  assert.equal(content.length, 1);
  assert.equal(content[0].type, 'text');
  return JSON.parse(content[0].text);
}

test('chatgpt: search and fetch have OpenAI\'s input shapes and are read-only', () => {
  assert.deepEqual(REMOTE_ONLY_TOOLS.map((x) => x.name), ['search', 'fetch']);
  const [search, fetch] = REMOTE_ONLY_TOOLS;
  assert.deepEqual(search.inputSchema.required, ['query']);
  assert.deepEqual(Object.keys(search.inputSchema.properties as object), ['query']);
  assert.equal((search.inputSchema.properties as any).query.type, 'string');
  assert.deepEqual(fetch.inputSchema.required, ['id']);
  assert.deepEqual(Object.keys(fetch.inputSchema.properties as object), ['id']);
  assert.equal((fetch.inputSchema.properties as any).id.type, 'string');
  for (const tool of REMOTE_ONLY_TOOLS) {
    assert.equal(tool.annotations.readOnlyHint, true, tool.name);
    assert.equal(tool.annotations.destructiveHint, false, tool.name);
    assert.equal(tool.annotations.openWorldHint, false, tool.name);
  }
  // Web access only: never in the local server's lists, never history, never mixed up with the history tools.
  for (const on of [false, true]) for (const name of REMOTE_ONLY_TOOL_NAMES) assert.ok(!localTools(on).some((x) => x.name === name), name);
  for (const name of REMOTE_ONLY_TOOL_NAMES) assert.ok(!LOCAL_ONLY_TOOL_NAMES.has(name) && REMOTE_TOOL_NAMES.includes(name), name);
  assert.deepEqual(remoteTools().map((x) => x.name), [...REMOTE_TOOL_NAMES]);
});

test('chatgpt: search and fetch only run with the web address (the local server can\'t use them)', async (t) => {
  const dir = tempDir(t);
  const index = new MeetingIndex({ root: meetings(dir) });
  for (const [name, a] of [['search', { query: 'pineapple' }], ['fetch', { id: '2026-11-01 10-00 Budget review' }]] as const) {
    await assert.rejects(runTool(index, name, a), UnknownToolError, name);
  }
  // The real local server: not listed, and refused as unknown tools.
  const local = new ConnectorServer({ port: 0, key: KEY, index, log: new ReadLog(null) });
  const port = await local.start();
  t.after(() => local.stop());
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` };
  const list = await request(port, 'POST', '/mcp', { headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.deepEqual((list.json.result.tools as ToolDef[]).map((x) => x.name), TOOLS.map((x) => x.name));
  for (const name of ['search', 'fetch']) {
    const res = await request(port, 'POST', '/mcp', { headers, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: name === 'search' ? { query: 'pineapple' } : { id: '2026-11-01 10-00 Budget review' } } }) });
    assert.equal(res.json.error?.code, -32602, `${name}: ${res.body}`);
    assert.equal(res.json.result, undefined);
  }
});

test('chatgpt: a ChatGPT-shaped app document is accepted with the ChatGPT redirect; the page shows its name', async (t) => {
  const r = await rig(t);
  // What ChatGPT's document is expected to look like (unverified: from OpenAI's docs, not fetched live yet).
  r.fake.docs.set(CHATGPT_ID, {
    body: {
      client_id: CHATGPT_ID,
      client_name: 'ChatGPT',
      client_uri: 'https://chatgpt.com',
      logo_uri: 'https://chatgpt.com/favicon.ico',
      redirect_uris: [CHATGPT_REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'openid',
    },
  });
  const k = pkce();
  const page = await ask(r, authorizeUrl(r, { client_id: CHATGPT_ID, redirect_uri: CHATGPT_REDIRECT, code_challenge: k.challenge, scope: 'meetings.read' }));
  assert.equal(page.status, 200, page.body);
  assert.ok(unescape(page.body).includes('ChatGPT'), 'the browser page shows the name from the document');
  const pending = r.lastPending()!;
  assert.deepEqual([pending.clientName, pending.clientHost, pending.redirectHost, pending.unverified], ['ChatGPT', 'chatgpt.com', 'chatgpt.com', true]);
  assert.equal(r.server.approveCode(codeOf(page.body)).kind, 'approved');
  const back = await follow(r, waitPath(page.body));
  const loc = new URL(String(back.headers.location));
  assert.equal(loc.origin + loc.pathname, CHATGPT_REDIRECT);
  const tok = await form(r.port, '/token', { grant_type: 'authorization_code', code: loc.searchParams.get('code')!, redirect_uri: CHATGPT_REDIRECT, client_id: CHATGPT_ID, code_verifier: k.verifier });
  assert.equal(tok.status, 200, tok.body);
  // No offline_access asked: no refresh token.
  assert.equal(tok.json.refresh_token, undefined);
  // The Claude redirect is still refused for ChatGPT, and the ChatGPT one for Claude.
  r.reopen();
  assert.match(unescape((await ask(r, authorizeUrl(r, { client_id: CHATGPT_ID, redirect_uri: CLAUDE_REDIRECT }))).body), /address Updraft doesn't allow/);
  assert.match(unescape((await ask(r, authorizeUrl(r, { client_id: CLAUDE_ID, redirect_uri: CHATGPT_REDIRECT }))).body), /address Updraft doesn't allow/);
  // Other OpenAI-looking hosts are not on the list (only chatgpt.com).
  for (const id of ['https://openai.com/oauth/client-metadata', 'https://auth.chatgpt.com/oauth/client-metadata', 'https://chatgpt.com.evil.example/x']) {
    const other = await ask(r, authorizeUrl(r, { client_id: id, redirect_uri: CHATGPT_REDIRECT }));
    assert.match(unescape(other.body), /does not know this app/, id);
  }
});

test('chatgpt: search answers { results: [{ id, title, url }] }, at most 20, over titles, transcripts and AI notes', async (t) => {
  const dir = tempDir(t);
  const root = meetings(dir);
  for (let i = 0; i < SEARCH_MAX + 5; i++) meeting(root, `2026-10-${String(i + 1).padStart(2, '0')} 08-00 Quince ${i}`, `Quince ${i}`, 'Talked about quinces.');
  const r = await rig(t, { dir });
  const tokens = await chatgptSignIn(r);
  const all = toolJson(await callTool(r.port, tokens.access_token, 'search', { query: 'quince' }));
  assert.deepEqual(Object.keys(all), ['results']);
  assert.equal(all.results.length, SEARCH_MAX);
  for (const x of all.results) {
    assert.deepEqual(Object.keys(x), ['id', 'title', 'url']);
    assert.equal(x.url, `${r.base}/meetings/${encodeURIComponent(x.id)}`);
  }
  // From a transcript, from AI notes, from a title. A fresh rig with just the two meetings: with 27, the index reads
  // at most 20 files per refresh (every 30 s), so some transcripts would still be waiting to be read.
  const small = await rig(t);
  const smallTokens = await chatgptSignIn(small);
  await checkSearches(small, smallTokens.access_token);
});

async function checkSearches(r: Rig, token: string) {
  const tokens = { access_token: token };
  const fromTranscript = toolJson(await callTool(r.port, tokens.access_token, 'search', { query: 'pineapple' }));
  assert.deepEqual(fromTranscript.results, [{ id: '2026-11-01 10-00 Budget review', title: 'Budget review', url: `${r.base}/meetings/2026-11-01%2010-00%20Budget%20review` }]);
  assert.equal(toolJson(await callTool(r.port, tokens.access_token, 'search', { query: 'kumquats' })).results.length, 1);
  assert.equal(toolJson(await callTool(r.port, tokens.access_token, 'search', { query: 'standup' })).results[0].title, 'Standup');
  // My notes are never searched.
  assert.deepEqual(toolJson(await callTool(r.port, tokens.access_token, 'search', { query: 'zebra' })).results, []);
  // Bad queries are clear errors, not results.
  for (const query of ['', '   ', 'x'.repeat(201), 42]) {
    const bad = await callTool(r.port, tokens.access_token, 'search', { query });
    assert.equal(bad.json.result.isError, true, String(query));
  }
}

test('chatgpt: search takes whole questions: filler words are dropped, any word counts, best matches first', async (t) => {
  const dir = tempDir(t);
  const root = meetings(dir);
  /** A meeting with its own start time (the shared helper uses one time for all). */
  const at = (id: string, title: string, startedAt: string, transcript: string) => {
    meeting(root, id, title, transcript);
    writeFileSync(path.join(root, id, 'meeting.json'), JSON.stringify({ version: 1, title, startedAt, durationMs: 600_000, status: 'done' }));
  };
  // Query "mango lychee": C has both words, one in its title; A has both, none in its title; B and D have one each,
  // in their titles; D is newer than B. E has neither.
  at('2026-10-01 09-00 Ops sync', 'Ops sync', '2026-10-01T09:00:00.000Z', 'mango and lychee prices');
  at('2026-10-02 09-00 Mango plan', 'Mango plan', '2026-10-02T09:00:00.000Z', 'Plans for the season.');
  at('2026-10-03 09-00 Lychee review', 'Lychee review', '2026-10-03T09:00:00.000Z', 'Mango stock is low.');
  at('2026-10-04 09-00 Mango stand', 'Mango stand', '2026-10-04T09:00:00.000Z', 'Where the stand goes.');
  at('2026-10-05 09-00 Unrelated', 'Unrelated', '2026-10-05T09:00:00.000Z', 'Nothing about fruit.');
  const r = await rig(t, { dir });
  const tokens = await chatgptSignIn(r);
  const titles = async (query: string) => (toolJson(await callTool(r.port, tokens.access_token, 'search', { query })).results as { title: string }[]).map((x) => x.title);
  // A whole question finds the budget review first (search_meetings, which needs every word, finds nothing).
  const question = 'Using Updraft, what did we decide in the budget review?';
  assert.equal((await titles(question))[0], 'Budget review');
  assert.deepEqual(JSON.parse((await callTool(r.port, tokens.access_token, 'search_meetings', { query: question })).json.result.content[0].text).results, []);
  // Ranked: most different words, then most in the title, then newest.
  assert.deepEqual(await titles('What about mango and lychee?'), ['Lychee review', 'Ops sync', 'Mango stand', 'Mango plan']);
  // Only filler words: nothing (not every meeting).
  for (const query of ['what did we do?', 'Using Updraft, what was it about?', 'the a an']) assert.deepEqual(await titles(query), [], query);
  // My notes still never count, even as one of several words.
  assert.deepEqual(await titles('zebra'), []);
  assert.deepEqual(await titles('zebra pineapple'), ['Budget review']);
});

test('chatgpt: fetch answers { id, title, text, url, metadata } with AI notes and transcript, capped; never my notes', async (t) => {
  const dir = tempDir(t);
  const root = meetings(dir);
  meeting(root, '2026-11-03 12-00 Long one', 'Long one', `start ${'word '.repeat(40_000)}end-marker`, '## Summary\n- Long.');
  const r = await rig(t, { dir });
  const tokens = await chatgptSignIn(r);
  const doc = toolJson(await callTool(r.port, tokens.access_token, 'fetch', { id: '2026-11-01 10-00 Budget review' }));
  assert.deepEqual(Object.keys(doc), ['id', 'title', 'text', 'url', 'metadata']);
  assert.equal(doc.id, '2026-11-01 10-00 Budget review');
  assert.equal(doc.title, 'Budget review');
  assert.equal(doc.url, `${r.base}/meetings/2026-11-01%2010-00%20Budget%20review`);
  assert.match(doc.text, /## AI notes[\s\S]*Order kumquats[\s\S]*## Transcript[\s\S]*pineapple budget/);
  assert.doesNotMatch(doc.text, /zebra/);
  assert.deepEqual(doc.metadata, { notes: 'yes', transcript: 'yes', truncated: 'no', startedAt: '2026-11-01T10:00:00.000Z', minutes: '30' });
  // No AI notes: said so, and the transcript is still there.
  const standup = toolJson(await callTool(r.port, tokens.access_token, 'fetch', { id: '2026-11-02 09-00 Standup' }));
  assert.match(standup.text, /no AI notes yet[\s\S]*Nothing much happened/);
  assert.equal(standup.metadata.notes, 'no');
  // Over the cap: cut to MAX_DOC_CHARS, and said so.
  const long = toolJson(await callTool(r.port, tokens.access_token, 'fetch', { id: '2026-11-03 12-00 Long one' }));
  assert.equal(long.text.length, MAX_DOC_CHARS);
  assert.equal(long.metadata.truncated, 'yes');
  assert.match(long.text, /Long\.[\s\S]*start word/);
  assert.doesNotMatch(long.text, /end-marker/);
});

test('chatgpt: fetch refuses bad and unknown ids with a clear error and reads nothing', async (t) => {
  const r = await rig(t);
  const tokens = await chatgptSignIn(r);
  for (const id of ['nope', '..', '.', '../Meetings', '2026-11-01 10-00 Budget review/../x', 'C:\\Windows', ' 2026-11-01 10-00 Budget review', '', 'x'.repeat(201), 42, null]) {
    const res = await callTool(r.port, tokens.access_token, 'fetch', { id });
    assert.equal(res.json.result?.isError, true, `${String(id)}: ${res.body}`);
    assert.doesNotMatch(res.json.result.content[0].text, /pineapple|kumquat|zebra/);
  }
  assert.equal((await callTool(r.port, tokens.access_token, 'fetch', {})).json.result.isError, true);
});

test('chatgpt: <web address>/meetings/<id> never shows anything, with or without a token', async (t) => {
  const r = await rig(t);
  const tokens = await chatgptSignIn(r);
  const link = toolJson(await callTool(r.port, tokens.access_token, 'search', { query: 'pineapple' })).results[0].url as string;
  const pathname = new URL(link).pathname;
  const unknown = await request(r.port, 'GET', '/meetings/no-such-meeting');
  for (const headers of [{} as Record<string, string>, { Authorization: 'Bearer made-up' }, { Authorization: `Bearer ${tokens.access_token}` }, { Authorization: `Bearer ${KEY}` }]) {
    for (const [method, p] of [['GET', pathname], ['POST', pathname], ['HEAD', pathname], ['GET', '/meetings'], ['GET', '/meetings/'], ['GET', `${pathname}/transcript.md`], ['GET', '/meetings/..%2F..%2Fmy-notes.md']] as const) {
      const res = await request(r.port, method, p, { headers });
      assert.equal(res.status, 404, `${method} ${p}`);
      // The same answer as for a meeting that doesn't exist: nothing to tell them apart.
      if (method !== 'HEAD') assert.equal(res.body, unknown.body, `${method} ${p}`);
      assert.doesNotMatch(res.body, /Budget|pineapple|kumquat|zebra/);
    }
  }
});

test('chatgpt: search and fetch are logged with ChatGPT\'s name and hashed meeting ids only; history is still never remote', async (t) => {
  const r = await rig(t);
  const tokens = await chatgptSignIn(r);
  await callTool(r.port, tokens.access_token, 'search', { query: 'pineapple' });
  await callTool(r.port, tokens.access_token, 'fetch', { id: '2026-11-01 10-00 Budget review' });
  for (const name of ['search_dictations', 'list_recent_dictations']) assert.equal((await callTool(r.port, tokens.access_token, name, { query: 'pineapple' })).json.error?.code, -32602, name);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const text = readFileSync(r.logFile, 'utf8');
  for (const secret of ['pineapple', 'Budget', 'kumquat', 'zebra', '2026-11-01 10-00', 'meetings/', tokens.access_token]) assert.ok(!text.includes(secret), secret);
  assert.doesNotMatch(text, /dictation/);
  const entries = parseEntries(text);
  assert.deepEqual(entries.map((e) => [e.client, e.tool, e.via, e.host, e.ids.length]), [
    ['ChatGPT', 'search', 'remote', 'chatgpt.com', 1],
    ['ChatGPT', 'fetch', 'remote', 'chatgpt.com', 1],
  ]);
  for (const e of entries) assert.match(e.ids[0], /^[0-9a-f]{12}$/);
  // The page: "ChatGPT (web)" on the ChatGPT row, with friendly words and the meeting's title (looked up on the PC).
  const rows = buildRows(entries, ['2026-11-01 10-00 Budget review'], 'salt', Date.now());
  // (Both calls can have the same millisecond, so the order isn't checked.)
  assert.deepEqual(rows.rows.map((x) => [x.app, x.did, x.meeting].join(' | ')).sort(), ['ChatGPT (web) | Read a meeting | Budget review', 'ChatGPT (web) | Searched meetings | Budget review']);
  assert.ok(rows.lastRead.chatgpt);
});

// ---- Apps that send a client secret (ChatGPT): accepted, never checked, never kept ----

/** A secret no file, log line or answer may ever contain. */
const SECRET = 'S3cr3t-p@ss:w+rd%21/zz';

/** RFC 6749 2.3.1: form-urlencode each part, then base64 "id:secret". */
const formEncode = (s: string) => encodeURIComponent(s).replace(/%20/g, '+');
const basic = (id: string, secret: string, raw = false) => `Basic ${Buffer.from(raw ? `${id}:${secret}` : `${formEncode(id)}:${formEncode(secret)}`).toString('base64')}`;

/** ChatGPT's document, declaring a confidential client. */
function confidentialChatgpt(r: Rig, method: 'client_secret_basic' | 'client_secret_post'): void {
  r.fake.docs.set(CHATGPT_ID, {
    body: { client_id: CHATGPT_ID, client_name: 'ChatGPT', redirect_uris: [CHATGPT_REDIRECT], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: method },
  });
}

/** Every reply's headers and body, so a test can check the secret never comes back. */
function everything(replies: Reply[]): string {
  return replies.map((x) => JSON.stringify(x.headers) + x.body).join('\n');
}

test('client auth: Basic is parsed per RFC 6749 2.3.1 (URL-encoded parts); one way at a time; ids must agree', () => {
  const q = (o: Record<string, string>) => new Map(Object.entries(o));
  // Encoded (the RFC way), with ':', '+', '%', '/' and '@' in the secret.
  assert.deepEqual(clientAuth(basic(CHATGPT_ID, SECRET), q({})), { ok: true, clientId: CHATGPT_ID, method: 'client_secret_basic' });
  // A space sent as '+', and a raw (unencoded) URL client_id whose own ':' isn't the separator.
  assert.deepEqual(clientAuth(`Basic ${Buffer.from('my+app:x').toString('base64')}`, q({})), { ok: true, clientId: 'my app', method: 'client_secret_basic' });
  assert.deepEqual(clientAuth(basic(CHATGPT_ID, SECRET, true), q({})), { ok: true, clientId: CHATGPT_ID, method: 'client_secret_basic' });
  // The same client_id in the form too is fine; a different one isn't.
  assert.equal(clientAuth(basic(CHATGPT_ID, SECRET), q({ client_id: CHATGPT_ID })).ok, true);
  const mismatch = clientAuth(basic(CHATGPT_ID, SECRET), q({ client_id: CLAUDE_ID }));
  assert.deepEqual(mismatch.ok ? null : [mismatch.error, mismatch.basic], ['invalid_client', true]);
  // Two ways at once (RFC 6749 2.3): refused.
  const two = clientAuth(basic(CHATGPT_ID, SECRET), q({ client_id: CHATGPT_ID, client_secret: SECRET }));
  assert.equal(two.ok ? null : two.error, 'invalid_request');
  // In the form; or none at all.
  assert.deepEqual(clientAuth(undefined, q({ client_id: CHATGPT_ID, client_secret: SECRET })), { ok: true, clientId: CHATGPT_ID, method: 'client_secret_post' });
  assert.deepEqual(clientAuth(undefined, q({ client_id: CLAUDE_ID })), { ok: true, clientId: CLAUDE_ID, method: 'none' });
  assert.equal(clientAuth(undefined, q({ client_secret: SECRET })).ok, false);
  // Broken or other schemes.
  for (const h of ['Bearer abc', 'Basic', 'Basic !!!', `Basic ${Buffer.from('no-colon').toString('base64')}`, `Basic ${Buffer.from(':secret').toString('base64')}`, `Basic ${Buffer.from('%E0%A4%A:x').toString('base64')}`]) {
    const res = clientAuth(h, q({}));
    assert.equal(res.ok, false, h);
    assert.equal(res.ok ? '' : res.error, 'invalid_client', h);
  }
  // No answer ever has the secret in it.
  for (const res of [mismatch, two, clientAuth(basic(SECRET, SECRET), q({ client_id: CHATGPT_ID }))]) assert.ok(!JSON.stringify(res).includes(SECRET) && !JSON.stringify(res).includes('S3cr3t'));
});

test('confidential client end to end: ChatGPT (client_secret_basic): word → code → token (Basic) → tools/list → refresh (Basic) → revoke (Basic)', async (t) => {
  const r = await rig(t);
  confidentialChatgpt(r, 'client_secret_basic');
  const replies: Reply[] = [];
  const keep = (x: Reply) => (replies.push(x), x);
  // The discovery document says secrets are accepted, with "none" still first (Claude needs it).
  const as = keep(await request(r.port, 'GET', '/.well-known/oauth-authorization-server')).json;
  assert.deepEqual(as.token_endpoint_auth_methods_supported, ['none', 'client_secret_post', 'client_secret_basic', 'private_key_jwt']);
  // Pairing word, then the code typed on the PC, as for Claude.
  const { code, verifier, pending } = await getCode(r, { client_id: CHATGPT_ID, redirect_uri: CHATGPT_REDIRECT });
  assert.deepEqual([pending.clientName, pending.clientHost], ['ChatGPT', 'chatgpt.com']);
  const auth = { Authorization: basic(CHATGPT_ID, SECRET) };
  const tok = keep(await form(r.port, '/token', { grant_type: 'authorization_code', code, redirect_uri: CHATGPT_REDIRECT, code_verifier: verifier, resource: `${r.base}/mcp` }, auth));
  assert.equal(tok.status, 200, tok.body);
  const list = keep(await mcp(r.port, tok.json.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  assert.deepEqual((list.json.result.tools as ToolDef[]).map((x) => x.name), [...REMOTE_TOOL_NAMES]);
  keep(await callTool(r.port, tok.json.access_token, 'search', { query: 'budget' }));
  const ref = keep(await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: tok.json.refresh_token, resource: `${r.base}/mcp` }, auth));
  assert.equal(ref.status, 200, ref.body);
  // Refresh tokens stay bound to the client_id: another app's Basic id can't use it.
  const other = keep(await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: ref.json.refresh_token }, { Authorization: basic(CLAUDE_ID, SECRET) }));
  assert.equal(other.json.error, 'invalid_grant');
  // Revocation with Basic too.
  const fresh = keep(await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: ref.json.refresh_token }, auth));
  assert.equal(fresh.status, 200, fresh.body);
  assert.equal(keep(await form(r.port, '/revoke', { token: fresh.json.refresh_token }, auth)).status, 200);
  assert.equal(keep(await mcp(r.port, fresh.json.access_token, { jsonrpc: '2.0', id: 2, method: 'ping' })).status, 401);
  // The secret is nowhere: not in any answer, the token file or the read log.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const files = [r.storeFile, r.logFile].filter((f) => existsSync(f)).map((f) => readFileSync(f, 'utf8'));
  assert.ok(files.length >= 1);
  for (const text of [everything(replies), ...files]) {
    for (const s of [SECRET, formEncode(SECRET), 'S3cr3t']) assert.ok(!text.includes(s), s);
  }
});

test('confidential client: ChatGPT with client_secret_post signs in; the secret is dropped', async (t) => {
  const r = await rig(t);
  confidentialChatgpt(r, 'client_secret_post');
  const { code, verifier } = await getCode(r, { client_id: CHATGPT_ID, redirect_uri: CHATGPT_REDIRECT });
  const tok = await form(r.port, '/token', { grant_type: 'authorization_code', code, redirect_uri: CHATGPT_REDIRECT, client_id: CHATGPT_ID, client_secret: SECRET, code_verifier: verifier });
  assert.equal(tok.status, 200, tok.body);
  const ref = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: tok.json.refresh_token, client_id: CHATGPT_ID, client_secret: SECRET });
  assert.equal(ref.status, 200, ref.body);
  assert.ok(!(tok.body + ref.body + readFileSync(r.storeFile, 'utf8')).includes('S3cr3t'));
});

test('confidential client: PKCE is still required; a secret is no way around it', async (t) => {
  const r = await rig(t);
  confidentialChatgpt(r, 'client_secret_basic');
  const auth = { Authorization: basic(CHATGPT_ID, SECRET) };
  // No challenge at authorize: sent back with an error, no request on the PC.
  const noPkce = await ask(r, authorizeUrl(r, { client_id: CHATGPT_ID, redirect_uri: CHATGPT_REDIRECT, code_challenge: null, code_challenge_method: null }));
  assert.equal(noPkce.status, 302);
  assert.equal(new URL(String(noPkce.headers.location)).searchParams.get('error'), 'invalid_request');
  // A missing or wrong verifier at the token endpoint, with a secret: refused (and the code is used up).
  for (const verifier of [null, pkce().verifier]) {
    r.reopen();
    const { code } = await getCode(r, { client_id: CHATGPT_ID, redirect_uri: CHATGPT_REDIRECT });
    const params: Record<string, string> = { grant_type: 'authorization_code', code, redirect_uri: CHATGPT_REDIRECT };
    if (verifier) params.code_verifier = verifier;
    const res = await form(r.port, '/token', params, auth);
    assert.equal(res.status, 400, String(verifier));
    assert.equal(res.json.error, 'invalid_grant');
    assert.ok(!res.body.includes('S3cr3t'));
  }
});

test('confidential client: a Basic id that differs from the form, two ways at once, or a broken header are refused at /token and /revoke', async (t) => {
  const r = await rig(t, { limits: { tokenFailures: 100 } });
  confidentialChatgpt(r, 'client_secret_basic');
  const { code, verifier } = await getCode(r, { client_id: CHATGPT_ID, redirect_uri: CHATGPT_REDIRECT });
  const base = { grant_type: 'authorization_code', code, redirect_uri: CHATGPT_REDIRECT, code_verifier: verifier };
  const replies: Reply[] = [];
  const mismatch = await form(r.port, '/token', { ...base, client_id: CLAUDE_ID }, { Authorization: basic(CHATGPT_ID, SECRET) });
  replies.push(mismatch);
  assert.equal(mismatch.status, 401);
  assert.equal(mismatch.json.error, 'invalid_client');
  assert.match(String(mismatch.headers['www-authenticate']), /^Basic/);
  const two = await form(r.port, '/token', { ...base, client_secret: SECRET }, { Authorization: basic(CHATGPT_ID, SECRET) });
  replies.push(two);
  assert.deepEqual([two.status, two.json.error], [400, 'invalid_request']);
  const broken = await form(r.port, '/token', base, { Authorization: 'Basic !!!' });
  replies.push(broken);
  assert.deepEqual([broken.status, broken.json.error], [401, 'invalid_client']);
  const revoke = await form(r.port, '/revoke', { token: 'whatever', client_id: CLAUDE_ID }, { Authorization: basic(CHATGPT_ID, SECRET) });
  replies.push(revoke);
  assert.equal(revoke.json.error, 'invalid_client');
  // The code wasn't touched by any of those: it still works once, with the right Basic id.
  const ok = await form(r.port, '/token', base, { Authorization: basic(CHATGPT_ID, SECRET) });
  replies.push(ok);
  assert.equal(ok.status, 200, ok.body);
  // Another app's id (even with a secret) can't use a ChatGPT code.
  r.reopen();
  const second = await getCode(r, { client_id: CHATGPT_ID, redirect_uri: CHATGPT_REDIRECT });
  const stolen = await form(r.port, '/token', { grant_type: 'authorization_code', code: second.code, redirect_uri: CHATGPT_REDIRECT, code_verifier: second.verifier }, { Authorization: basic(CLAUDE_ID, SECRET) });
  replies.push(stolen);
  assert.equal(stolen.json.error, 'invalid_grant');
  const all = everything(replies);
  for (const s of [SECRET, formEncode(SECRET), 'S3cr3t']) assert.ok(!all.includes(s), s);
});

// ---- private_key_jwt (ChatGPT): signed client assertions, checked against the app's own keys ----

type Alg = 'RS256' | 'PS256' | 'ES256' | 'EdDSA';
interface TestKey {
  alg: Alg;
  priv: KeyObject;
  jwk: Record<string, unknown>;
}

function testKey(alg: Alg, kid = `k-${alg}`, opts: { rsaBits?: number } = {}): TestKey {
  const pair =
    alg === 'ES256' ? generateKeyPairSync('ec', { namedCurve: 'P-256' }) : alg === 'EdDSA' ? generateKeyPairSync('ed25519') : generateKeyPairSync('rsa', { modulusLength: opts.rsaBits ?? 2048 });
  return { alg, priv: pair.privateKey, jwk: { ...(pair.publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid, use: 'sig', alg } };
}

const b64json = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

/** A compact JWS signed by hand with Node's crypto (header extras can override or add anything). */
function signJwt(key: TestKey, claims: Record<string, unknown>, header: Record<string, unknown> = {}): string {
  const h = { alg: key.alg, typ: 'JWT', kid: key.jwk.kid, ...header };
  const data = Buffer.from(`${b64json(h)}.${b64json(claims)}`);
  const sig =
    key.alg === 'RS256'
      ? cryptoSign('sha256', data, key.priv)
      : key.alg === 'PS256'
        ? cryptoSign('sha256', data, { key: key.priv, padding: cryptoConstants.RSA_PKCS1_PSS_PADDING, saltLength: 32 })
        : key.alg === 'ES256'
          ? cryptoSign('sha256', data, { key: key.priv, dsaEncoding: 'ieee-p1363' })
          : cryptoSign(null, data, key.priv);
  return `${data}.${sig.toString('base64url')}`;
}

/** Good claims for ChatGPT at this rig's token endpoint, valid 5 minutes. */
function claimsFor(r: { base: string; clock: { t: number } }, over: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(r.clock.t / 1000);
  return { iss: CHATGPT_ID, sub: CHATGPT_ID, aud: `${r.base}/token`, exp: now + 300, iat: now, jti: randomUUID(), ...over };
}

const assertionFor = (r: Rig, key: TestKey, over: Record<string, unknown> = {}, header: Record<string, unknown> = {}) => ({ client_assertion_type: JWT_BEARER, client_assertion: signJwt(key, claimsFor(r, over), header) });

const JWKS_URL = 'https://chatgpt.com/oauth/jwks.json';

/** ChatGPT's document with private_key_jwt: keys inline (jwks) or at a jwks_uri on the fake host. */
function jwtChatgpt(r: Rig, keys: TestKey[], where: 'inline' | 'uri' = 'inline'): void {
  const set = { keys: keys.map((k) => k.jwk) };
  r.fake.docs.set(CHATGPT_ID, {
    body: {
      client_id: CHATGPT_ID,
      client_name: 'ChatGPT',
      redirect_uris: [CHATGPT_REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'private_key_jwt',
      ...(where === 'inline' ? { jwks: set } : { jwks_uri: JWKS_URL }),
    },
  });
  if (where === 'uri') r.fake.docs.set(JWKS_URL, { body: set });
}

/** authorize → pairing word → code typed on the PC → the code (for ChatGPT). */
const chatgptCode = (r: Rig) => getCode(r, { client_id: CHATGPT_ID, redirect_uri: CHATGPT_REDIRECT });

test('client assertion: RS256, PS256, ES256 and EdDSA are checked by signature, claims and a one-time jti', () => {
  const now = Date.UTC(2026, 10, 8, 12);
  const r = { base: 'https://pc.tailnet.ts.net', clock: { t: now } };
  const check = (replay = new ReplayCache()) => ({ clientId: CHATGPT_ID, audiences: [`${r.base}/token`, r.base], nowMs: now, replay });
  const keys = (['RS256', 'PS256', 'ES256', 'EdDSA'] as const).map((alg) => testKey(alg));
  const jwks = keys.map((k) => k.jwk);
  for (const k of keys) verifyAssertion(signJwt(k, claimsFor(r)), jwks, check());
  // aud may be the issuer, or a list holding one of them; no kid is fine when exactly one key fits.
  verifyAssertion(signJwt(keys[0], claimsFor(r, { aud: r.base })), jwks, check());
  verifyAssertion(signJwt(keys[0], claimsFor(r, { aud: ['https://elsewhere.example', `${r.base}/token`] })), jwks, check());
  verifyAssertion(signJwt(keys[2], claimsFor(r), { kid: undefined }), [keys[2].jwk], check());

  const refused = (jwt: string, re: RegExp, keySet: unknown[] = jwks, replay?: ReplayCache) =>
    assert.throws(() => verifyAssertion(jwt, keySet, check(replay)), (e: unknown) => e instanceof AssertionError && re.test(e.message), re.source);
  const [rs, , es] = keys;
  const other = testKey('RS256', rs.jwk.kid as string);
  const data = (h: unknown, c: unknown) => `${b64json(h)}.${b64json(c)}`;
  // Signatures and algorithms.
  refused(signJwt(other, claimsFor(r)), /^sig_invalid$/);
  refused(`${data({ alg: 'none' }, claimsFor(r))}.`, /^not_jws$/);
  refused(`${data({ alg: 'none' }, claimsFor(r))}.AAAA`, /^alg_not_allowed$/);
  // The classic confusion: HS256 "signed" with the public key as the HMAC secret.
  const pem = publicPem(rs.jwk);
  const hsData = data({ alg: 'HS256', kid: rs.jwk.kid }, claimsFor(r));
  refused(`${hsData}.${createHmac('sha256', pem).update(hsData).digest('base64url')}`, /^alg_not_allowed$/);
  refused(signJwt(rs, claimsFor(r), { alg: 'RS512' }), /^alg_not_allowed$/);
  // A signature from an RS256 key presented as PS256 doesn't pass.
  refused(signJwt({ ...rs, alg: 'RS256' }, claimsFor(r), { alg: 'PS256', kid: keys[1].jwk.kid }), /^sig_invalid$/);
  // Keys only from the app's own set: no key-carrying or critical headers.
  for (const h of [{ jku: 'https://evil.example/jwks' }, { jwk: other.jwk }, { x5u: 'https://evil.example/c' }, { x5c: ['AAAA'] }, { crit: ['exp'] }]) refused(signJwt(rs, claimsFor(r), h), /^header_not_allowed$/);
  // kid: unknown (worth one refetch), or none when several keys fit.
  assert.throws(() => verifyAssertion(signJwt(rs, claimsFor(r), { kid: 'nope' }), jwks, check()), (e: unknown) => e instanceof AssertionError && e.unknownKid);
  refused(signJwt(rs, claimsFor(r), { kid: undefined }), /^key_ambiguous$/, [rs.jwk, { ...other.jwk, kid: 'k2' }]);
  // A key from another client: not in this app's set.
  refused(signJwt(other, claimsFor(r), { kid: 'theirs' }), /^kid_unknown$/, jwks);
  // RSA keys under 2048 bits.
  const small = testKey('RS256', 'small', { rsaBits: 1024 });
  refused(signJwt(small, claimsFor(r)), /^rsa_too_small$/, [small.jwk]);
  // Claims.
  refused(signJwt(es, claimsFor(r, { iss: CLAUDE_ID })), /^iss_sub_mismatch$/);
  refused(signJwt(es, claimsFor(r, { sub: CLAUDE_ID })), /^iss_sub_mismatch$/);
  refused(signJwt(es, claimsFor(r, { aud: 'https://other.example/token' })), /^aud_mismatch$/);
  refused(signJwt(es, claimsFor(r, { aud: undefined })), /^aud_mismatch$/);
  refused(signJwt(es, claimsFor(r, { exp: undefined })), /^exp_missing$/);
  refused(signJwt(es, claimsFor(r, { exp: now / 1000 - 31 })), /^expired$/);
  refused(signJwt(es, claimsFor(r, { exp: now / 1000 + 11 * 60 })), /^exp_too_far$/);
  refused(signJwt(es, claimsFor(r, { iat: now / 1000 + 120 })), /^iat_future$/);
  refused(signJwt(es, claimsFor(r, { nbf: now / 1000 + 120 })), /^nbf_future$/);
  refused(signJwt(es, claimsFor(r, { jti: undefined })), /^jti_missing$/);
  refused(signJwt(es, claimsFor(r, { jti: 'x'.repeat(257) })), /^jti_missing$/);
  // A jti works once (per client), until its exp.
  const replay = new ReplayCache();
  const once = signJwt(es, claimsFor(r, { jti: 'same' }));
  verifyAssertion(once, jwks, check(replay));
  refused(once, /^jti_replayed$/, jwks, replay);
  refused(signJwt(rs, claimsFor(r, { jti: 'same' })), /^jti_replayed$/, jwks, replay);
  // Junk.
  for (const junk of ['', 'a.b', 'a.b.c.d', 'x'.repeat(9000), 'a b.c.d']) refused(junk, /^(too_long|not_jws)$/);
});

/** An RSA public key as PEM text: what a confused server would use as an HMAC secret. */
function publicPem(jwk: Record<string, unknown>): string {
  return createPublicKey({ key: { kty: jwk.kty, n: jwk.n, e: jwk.e } as never, format: 'jwk' }).export({ format: 'pem', type: 'spki' }).toString();
}

test('cimd: private_key_jwt needs jwks or jwks_uri (not both); a jwks_uri must be on an allowed host, https', () => {
  const url = new URL(CHATGPT_ID);
  const base = { client_id: CHATGPT_ID, redirect_uris: [CHATGPT_REDIRECT], token_endpoint_auth_method: 'private_key_jwt' };
  const key = testKey('ES256');
  const parsed = parseDocument(JSON.stringify({ ...base, jwks: { keys: [key.jwk] } }), url);
  assert.equal(parsed.authMethod, 'private_key_jwt');
  assert.deepEqual(parsed.jwks, [key.jwk]);
  assert.equal(parseDocument(JSON.stringify({ ...base, jwks_uri: JWKS_URL }), url).jwksUri, JWKS_URL);
  assert.equal(parseDocument(JSON.stringify({ ...base, token_endpoint_auth_method: undefined }), url).authMethod, 'none');
  const cases: [Record<string, unknown>, RegExp][] = [
    [{}, /either jwks or jwks_uri/],
    [{ jwks: { keys: [key.jwk] }, jwks_uri: JWKS_URL }, /either jwks or jwks_uri/],
    [{ jwks: { keys: [] } }, /keys \(jwks\) are not usable/],
    [{ jwks: [key.jwk] }, /keys \(jwks\) are not usable/],
    [{ jwks_uri: 'https://openai.com/jwks.json' }, /host Updraft doesn't allow \(openai\.com\)/],
    [{ jwks_uri: 'https://auth0.openai.com/.well-known/jwks.json' }, /host Updraft doesn't allow/],
    [{ jwks_uri: 'http://chatgpt.com/jwks.json' }, /parts Updraft does not accept/],
    [{ jwks_uri: 'https://chatgpt.com:8443/jwks.json' }, /parts Updraft does not accept/],
    [{ jwks_uri: 'https://user@chatgpt.com/jwks.json' }, /parts Updraft does not accept/],
    [{ token_endpoint_auth_method: 'client_secret_jwt' }, /sign-in method \(client_secret_jwt\)/],
  ];
  for (const [extra, re] of cases) assert.throws(() => parseDocument(JSON.stringify({ ...base, ...extra }), url), re, JSON.stringify(extra).slice(0, 80));
});

test('private_key_jwt end to end (RS256, PS256, ES256, EdDSA): word → code → token (assertion) → tools/list → refresh → revoke', async (t) => {
  for (const alg of ['RS256', 'PS256', 'ES256', 'EdDSA'] as const) {
    const r = await rig(t);
    const key = testKey(alg);
    jwtChatgpt(r, [key]);
    const { code, verifier, pending } = await chatgptCode(r);
    assert.deepEqual([pending.clientName, pending.clientHost], ['ChatGPT', 'chatgpt.com']);
    // No client_id in the form: the assertion's iss says it (RFC 7523).
    const tok = await form(r.port, '/token', { grant_type: 'authorization_code', code, redirect_uri: CHATGPT_REDIRECT, code_verifier: verifier, resource: `${r.base}/mcp`, ...assertionFor(r, key) });
    assert.equal(tok.status, 200, `${alg}: ${tok.body}`);
    const list = await mcp(r.port, tok.json.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.deepEqual((list.json.result.tools as ToolDef[]).map((x) => x.name), [...REMOTE_TOOL_NAMES]);
    // A refresh needs its own fresh assertion (aud = the issuer works too), with or without client_id.
    const ref = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: tok.json.refresh_token, client_id: CHATGPT_ID, ...assertionFor(r, key, { aud: r.base }) });
    assert.equal(ref.status, 200, `${alg}: ${ref.body}`);
    // Without an assertion, a private_key_jwt sign-in can't refresh (and nothing changes).
    const bare = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: ref.json.refresh_token, client_id: CHATGPT_ID });
    assert.deepEqual([bare.status, bare.json.error], [401, 'invalid_client'], alg);
    // ...or be signed out by someone else.
    assert.equal((await form(r.port, '/revoke', { token: ref.json.refresh_token, client_id: CHATGPT_ID })).status, 401, alg);
    assert.equal((await form(r.port, '/revoke', { token: ref.json.refresh_token, ...assertionFor(r, key, { aud: `${r.base}/revoke` }) })).status, 200, alg);
    assert.equal((await mcp(r.port, ref.json.access_token, { jsonrpc: '2.0', id: 2, method: 'ping' })).status, 401, 'revoking the refresh token signed the whole sign-in out');
    const after = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: ref.json.refresh_token, ...assertionFor(r, key) });
    assert.equal(after.json.error, 'invalid_grant', `${alg}: signed out`);
  }
  // A sign-in keeps its method (so every refresh needs an assertion), and nothing about the keys.
  const r = await rig(t);
  const key = testKey('ES256');
  jwtChatgpt(r, [key]);
  const c = await chatgptCode(r);
  assert.equal((await form(r.port, '/token', { grant_type: 'authorization_code', code: c.code, redirect_uri: CHATGPT_REDIRECT, code_verifier: c.verifier, ...assertionFor(r, key) })).status, 200);
  const stored = JSON.stringify(r.store.list());
  assert.deepEqual(r.store.list().map((f) => [f.clientId, f.authMethod]), [[CHATGPT_ID, 'private_key_jwt']]);
  assert.ok(!stored.includes(String(key.jwk.x)) && !stored.includes('jwks'));
});

test('private_key_jwt with jwks_uri: fetched safely, cached, fetched again once for a new key; private addresses never', async (t) => {
  const r = await rig(t);
  const key = testKey('ES256', 'k1');
  jwtChatgpt(r, [key], 'uri');
  const first = await chatgptCode(r);
  const tok = await form(r.port, '/token', { grant_type: 'authorization_code', code: first.code, redirect_uri: CHATGPT_REDIRECT, code_verifier: first.verifier, ...assertionFor(r, key) });
  assert.equal(tok.status, 200, tok.body);
  assert.equal(r.cimd.jwksFetches, 1);
  const ref = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: tok.json.refresh_token, ...assertionFor(r, key) });
  assert.equal(ref.status, 200, ref.body);
  assert.equal(r.cimd.jwksFetches, 1, 'kept 10 minutes');
  // The app changes its key: a new kid fetches the keys again (once; not more than every 30 s).
  const next = testKey('ES256', 'k2');
  r.fake.docs.set(JWKS_URL, { body: { keys: [next.jwk] } });
  r.clock.t += 31_000;
  const ref2 = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: ref.json.refresh_token, ...assertionFor(r, next) });
  assert.equal(ref2.status, 200, ref2.body);
  assert.equal(r.cimd.jwksFetches, 2);
  // Another unknown kid right away: no new fetch (30 s), refused.
  const stranger = testKey('ES256', 'k3');
  const no = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: ref2.json.refresh_token, ...assertionFor(r, stranger) });
  assert.deepEqual([no.status, no.json.error], [401, 'invalid_client']);
  assert.equal(r.cimd.jwksFetches, 2);
  // Keys that resolve to a private address are never fetched; oversized key sets are refused.
  r.cimd['jwksCache'].clear();
  r.fake.addresses.set('chatgpt.com', ['160.79.104.10', '10.0.0.7']);
  const gets = r.fake.gets();
  const priv = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: ref2.json.refresh_token, ...assertionFor(r, next) });
  assert.deepEqual([priv.status, priv.json.error], [401, 'invalid_client']);
  assert.equal(r.fake.gets(), gets, 'nothing was fetched');
  r.fake.addresses.delete('chatgpt.com');
  r.fake.docs.set(JWKS_URL, { body: { keys: [next.jwk], padding: 'x'.repeat(70_000) }, chunked: true });
  const big = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: ref2.json.refresh_token, ...assertionFor(r, next) });
  assert.deepEqual([big.status, big.json.error], [401, 'invalid_client']);
  // The refused refreshes changed nothing: the right key still works.
  r.fake.docs.set(JWKS_URL, { body: { keys: [next.jwk] } });
  const ok = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: ref2.json.refresh_token, ...assertionFor(r, next) });
  assert.equal(ok.status, 200, ok.body);
});

test('private_key_jwt at /token: every bad assertion is a 401 invalid_client with one fixed text; PKCE still required', async (t) => {
  const r = await rig(t, { limits: { tokenFailures: 200, authorize: 100, perSignIn: 100 } });
  const key = testKey('RS256');
  const otherClient = testKey('RS256', 'theirs');
  jwtChatgpt(r, [key]);
  const replies: Reply[] = [];
  const used = signJwt(key, claimsFor(r));
  const attempt = async (extra: Record<string, string>, headers: Record<string, string> = {}, verifier?: string) => {
    r.reopen();
    const c = await chatgptCode(r);
    const reply = await form(r.port, '/token', { grant_type: 'authorization_code', code: c.code, redirect_uri: CHATGPT_REDIRECT, code_verifier: verifier ?? c.verifier, ...extra }, headers);
    replies.push(reply);
    return reply;
  };
  // A first good one (it uses up `used`'s jti).
  assert.equal((await attempt({ client_assertion_type: JWT_BEARER, client_assertion: used })).status, 200);
  const data = (h: unknown, c: unknown) => `${b64json(h)}.${b64json(c)}`;
  const hs = data({ alg: 'HS256', kid: key.jwk.kid }, claimsFor(r));
  const bad: [string, Record<string, string>][] = [
    ['wrong signature', { client_assertion_type: JWT_BEARER, client_assertion: signJwt({ ...otherClient, jwk: { ...otherClient.jwk, kid: key.jwk.kid } }, claimsFor(r)) }],
    ['alg none', { client_assertion_type: JWT_BEARER, client_assertion: `${data({ alg: 'none' }, claimsFor(r))}.AA` }],
    ['HS256 with the public key', { client_assertion_type: JWT_BEARER, client_assertion: `${hs}.${createHmac('sha256', publicPem(key.jwk)).update(hs).digest('base64url')}` }],
    ['wrong iss', assertionFor(r, key, { iss: CLAUDE_ID })],
    ['wrong sub', assertionFor(r, key, { sub: CLAUDE_ID })],
    ['wrong aud', assertionFor(r, key, { aud: 'https://chatgpt.com/token' })],
    ['expired', assertionFor(r, key, { exp: Math.floor(r.clock.t / 1000) - 60 })],
    ['exp too far', assertionFor(r, key, { exp: Math.floor(r.clock.t / 1000) + 3600 })],
    ['no jti', assertionFor(r, key, { jti: undefined })],
    ['replayed jti', { client_assertion_type: JWT_BEARER, client_assertion: used }],
    ['wrong kid', assertionFor(r, key, {}, { kid: 'nope' })],
    ['jku header', assertionFor(r, key, {}, { jku: 'https://evil.example/jwks' })],
    ['jwk header', assertionFor(r, otherClient, {}, { jwk: otherClient.jwk })],
    ["another client's key", assertionFor(r, otherClient)],
    ['wrong assertion type', { client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:saml2-bearer', client_assertion: signJwt(key, claimsFor(r)) }],
    ['a secret instead', { client_id: CHATGPT_ID, client_secret: SECRET }],
    ['not a JWS', { client_assertion_type: JWT_BEARER, client_assertion: 'not-a-jwt' }],
    ['empty assertion', { client_assertion_type: JWT_BEARER, client_assertion: '' }],
  ];
  for (const [what, extra] of bad) {
    const res = await attempt(extra);
    assert.deepEqual([res.status, res.json.error, res.json.error_description], [401, 'invalid_client', 'Client authentication failed.'], what);
  }
  // With a Basic header or a client_secret too: two ways at once.
  assert.deepEqual([(await attempt(assertionFor(r, key), { Authorization: basic(CHATGPT_ID, SECRET) })).json.error], ['invalid_request']);
  assert.deepEqual([(await attempt({ ...assertionFor(r, key), client_secret: SECRET })).json.error], ['invalid_request']);
  // A client_id in the form that isn't the code's app.
  assert.equal((await attempt({ ...assertionFor(r, key), client_id: CLAUDE_ID })).json.error, 'invalid_grant');
  // PKCE: a valid assertion doesn't replace the verifier.
  const wrongVerifier = await attempt(assertionFor(r, key), {}, pkce().verifier);
  assert.deepEqual([wrongVerifier.status, wrongVerifier.json.error], [400, 'invalid_grant']);
  // An assertion from an app whose document doesn't say private_key_jwt (Claude): refused too.
  r.reopen();
  const claudeCode = await getCode(r);
  const claude = await form(r.port, '/token', { grant_type: 'authorization_code', code: claudeCode.code, redirect_uri: CLAUDE_REDIRECT, code_verifier: claudeCode.verifier, client_id: CLAUDE_ID, client_assertion_type: JWT_BEARER, client_assertion: signJwt(key, claimsFor(r, { iss: CLAUDE_ID, sub: CLAUDE_ID })) });
  assert.deepEqual([claude.status, claude.json.error], [401, 'invalid_client']);
  replies.push(claude);
  // Nothing sensitive comes back or is kept: no assertion, signature, key or secret in any answer, file or log.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const all = everything(replies) + [r.storeFile, r.logFile].filter((f) => existsSync(f)).map((f) => readFileSync(f, 'utf8')).join('\n');
  for (const s of [used, used.split('.')[1], used.split('.')[2], String(key.jwk.n).slice(0, 40), 'S3cr3t', 'jti']) assert.ok(!all.includes(s), s.slice(0, 30));
});

// ---- private_key_jwt: aud and clock tolerance, RSA exponent, diagnostics ----

test('client assertion: aud may be exactly <base>, <base>/ or <base>/token (and <base>/revoke for revocation); nothing else', () => {
  const now = Date.UTC(2026, 10, 8, 12);
  const base = 'https://desk-pc.tail0a1b2c.ts.net';
  const r = { base, clock: { t: now } };
  const key = testKey('ES256');
  const token = [base, `${base}/`, `${base}/token`];
  const revoke = [...token, `${base}/revoke`];
  const run = (aud: unknown, audiences: string[]) => verifyAssertion(signJwt(key, claimsFor(r, { aud })), [key.jwk], { clientId: CHATGPT_ID, audiences, nowMs: now, replay: new ReplayCache() });
  for (const aud of [base, `${base}/`, `${base}/token`, ['x', `${base}/`]]) run(aud, token);
  run(`${base}/revoke`, revoke);
  for (const aud of [`${base}/revoke`, `${base}/token/`, `${base}//`, `${base}/mcp`, base.toUpperCase(), `${base}:443`, `${base}/token?x=1`, 'desk-pc.tail0a1b2c.ts.net', `${base}/token `]) {
    assert.throws(() => run(aud, token), (e: unknown) => e instanceof AssertionError && e.code === 'aud_mismatch', String(aud));
  }
});

test('client assertion: exp may be up to 30 s in the past (clock skew), never more than 10 minutes ahead', () => {
  const now = Date.UTC(2026, 10, 8, 12);
  const r = { base: 'https://pc.tailnet.ts.net', clock: { t: now } };
  const key = testKey('RS256');
  const run = (exp: number) => verifyAssertion(signJwt(key, claimsFor(r, { exp })), [key.jwk], { clientId: CHATGPT_ID, audiences: [r.base, `${r.base}/token`], nowMs: now, replay: new ReplayCache() });
  const s = now / 1000;
  for (const exp of [s - 29, s - 1, s, s + 1, s + 600]) run(exp);
  for (const [exp, code] of [[s - 30, 'expired'], [s - 3600, 'expired'], [s + 601, 'exp_too_far']] as const) {
    assert.throws(() => run(exp), (e: unknown) => e instanceof AssertionError && e.code === code, String(exp - s));
  }
  // A jti that ran out within the skew still can't come back.
  const replay = new ReplayCache();
  const once = signJwt(key, claimsFor(r, { exp: s + 5, jti: 'j1' }));
  verifyAssertion(once, [key.jwk], { clientId: CHATGPT_ID, audiences: [r.base, `${r.base}/token`], nowMs: now, replay });
  assert.throws(() => verifyAssertion(once, [key.jwk], { clientId: CHATGPT_ID, audiences: [r.base, `${r.base}/token`], nowMs: now + 20_000, replay }), (e: unknown) => e instanceof AssertionError && e.code === 'jti_replayed');
});

test('client assertion: RSA keys need an odd public exponent of at least 65537', () => {
  const now = Date.UTC(2026, 10, 8, 12);
  const r = { base: 'https://pc.tailnet.ts.net', clock: { t: now } };
  const check = () => ({ clientId: CHATGPT_ID, audiences: [r.base, `${r.base}/token`], nowMs: now, replay: new ReplayCache() });
  assert.deepEqual(['AQAB', 'AQAD', 'Aw', 'AQAA', 'AAEAAQ', '', 'A', '!!', 'AQABAQABAQABAQAB'].map(rsaExponentOk), [true, true, false, false, true, false, false, false, false]);
  // A real key with e = 3: refused before any signature is checked.
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048, publicExponent: 3 });
  const weak: TestKey = { alg: 'RS256', priv: pair.privateKey, jwk: { ...(pair.publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'weak' } };
  assert.equal(weak.jwk.e, 'Aw');
  assert.throws(() => verifyAssertion(signJwt(weak, claimsFor(r)), [weak.jwk], check()), (e: unknown) => e instanceof AssertionError && e.code === 'rsa_exponent');
  // An even exponent on an otherwise good key.
  const good = testKey('RS256', 'even');
  assert.throws(() => verifyAssertion(signJwt(good, claimsFor(r)), [{ ...good.jwk, e: 'AQAA' }], check()), (e: unknown) => e instanceof AssertionError && e.code === 'rsa_exponent');
  verifyAssertion(signJwt(good, claimsFor(r)), [good.jwk], check());
});

test('private_key_jwt app signing in as a public client (ChatGPT, seen live): PKCE only works; the sign-in then stays public', async (t) => {
  const r = await rig(t, { limits: { tokenFailures: 100, authorize: 100 } });
  const key = testKey('RS256');
  jwtChatgpt(r, [key], 'uri');
  // What ChatGPT sent live: client_id, code, redirect_uri, code_verifier, resource; no assertion, no secret.
  const c = await chatgptCode(r);
  const tok = await form(r.port, '/token', { grant_type: 'authorization_code', code: c.code, redirect_uri: CHATGPT_REDIRECT, code_verifier: c.verifier, client_id: CHATGPT_ID, resource: `${r.base}/mcp` });
  assert.equal(tok.status, 200, tok.body);
  assert.deepEqual(r.store.list().map((f) => [f.clientId, f.authMethod]), [[CHATGPT_ID, 'none']]);
  assert.equal(r.cimd.jwksFetches, 0, 'no keys needed');
  const list = await mcp(r.port, tok.json.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual((list.json.result.tools as ToolDef[]).map((x) => x.name), [...REMOTE_TOOL_NAMES]);
  // Refresh the same way (nothing); an assertion or a secret on this sign-in is refused, and changes nothing.
  for (const [what, extra, headers] of [
    ['assertion', assertionFor(r, key), {}],
    ['secret in the form', { client_id: CHATGPT_ID, client_secret: SECRET }, {}],
    ['Basic', {}, { Authorization: basic(CHATGPT_ID, SECRET) }],
  ] as const) {
    const res = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: tok.json.refresh_token, ...extra }, headers);
    assert.deepEqual([res.status, res.json.error], [401, 'invalid_client'], what);
  }
  const ref = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: tok.json.refresh_token, client_id: CHATGPT_ID });
  assert.equal(ref.status, 200, ref.body);
  // Sign out the same way.
  assert.equal((await form(r.port, '/revoke', { token: ref.json.refresh_token, ...assertionFor(r, key, { aud: `${r.base}/revoke` }) })).status, 401);
  assert.equal((await form(r.port, '/revoke', { token: ref.json.refresh_token, client_id: CHATGPT_ID })).status, 200);
  assert.deepEqual(r.store.list(), []);

  // At sign-in, a secret is refused for a private_key_jwt app; an assertion, if sent, must be valid; PKCE always.
  const signIn = async (extra: Record<string, string>, headers: Record<string, string> = {}, verifier?: string) => {
    r.reopen();
    const x = await chatgptCode(r);
    return form(r.port, '/token', { grant_type: 'authorization_code', code: x.code, redirect_uri: CHATGPT_REDIRECT, code_verifier: verifier ?? x.verifier, ...extra }, headers);
  };
  assert.equal((await signIn({ client_id: CHATGPT_ID, client_secret: SECRET })).status, 401);
  assert.equal((await signIn({}, { Authorization: basic(CHATGPT_ID, SECRET) })).status, 401);
  assert.equal((await signIn(assertionFor(r, key, { aud: 'https://elsewhere.example/token' }))).status, 401);
  assert.equal((await signIn({ client_id: CHATGPT_ID }, {}, pkce().verifier)).json.error, 'invalid_grant');
  assert.equal((await signIn({})).json.error, 'invalid_grant', 'no client_id and no assertion: not this app');
  // With a valid assertion it's an assertion sign-in, and its refreshes need one.
  const signed = await signIn(assertionFor(r, key));
  assert.equal(signed.status, 200, signed.body);
  assert.deepEqual(r.store.list().map((f) => f.authMethod), ['private_key_jwt']);
  assert.equal((await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: signed.json.refresh_token, client_id: CHATGPT_ID })).status, 401);
  // The diagnostics line for the live case says what was used.
  const ok = diagsOf(r, 'token').find((d) => d.result === 'ok' && d.grant === 'authorization_code')!;
  assert.deepEqual([ok.method_expected, ok.method_used, ok.client_assertion], ['assertion_or_none', 'none', 'no']);
});

/** The diagnostics lines for one event, as name=value maps. */
function diagsOf(r: Rig, event: string): Record<string, string>[] {
  return r.diags
    .filter((l) => l.startsWith('[connectors] web access: token ') && l.includes(` event=${event} `))
    .map((l) => Object.fromEntries(l.replace('[connectors] web access: token ', '').split(' ').map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)])));
}

test('diagnostics: the app document, the final redirect and /token are described, without any secret value', async (t) => {
  const r = await rig(t);
  // A whole second, so exp and iat relative to now are exact.
  r.clock.t = Math.floor(r.clock.t / 1000) * 1000;
  const key = testKey('ES256', 'k1');
  jwtChatgpt(r, [key], 'uri');
  const { code, verifier } = await chatgptCode(r);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  // One with the wrong aud, then a good one with a new code.
  const badAssertion = assertionFor(r, key, { aud: 'https://chatgpt.com/token' });
  const bad = await form(r.port, '/token', { grant_type: 'authorization_code', code, redirect_uri: CHATGPT_REDIRECT, code_verifier: verifier, ...badAssertion });
  assert.equal(bad.status, 401);
  r.reopen();
  const second = await chatgptCode(r);
  const goodAssertion = assertionFor(r, key);
  const ok = await form(r.port, '/token', { grant_type: 'authorization_code', code: second.code, redirect_uri: CHATGPT_REDIRECT, code_verifier: second.verifier, resource: `${r.base}/mcp`, ...goodAssertion });
  assert.equal(ok.status, 200, ok.body);
  const basicTry = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: ok.json.refresh_token }, { Authorization: basic(CHATGPT_ID, SECRET) });
  assert.equal(basicTry.status, 401);
  await form(r.port, '/token', { grant_type: 'authorization_code', code: second.code, redirect_uri: CHATGPT_REDIRECT, code_verifier: second.verifier, ...assertionFor(r, key) });

  const [doc] = diagsOf(r, 'cimd');
  assert.deepEqual([doc.client_id, doc.declared_method, doc.keys, doc.jwks_host, doc.redirect_hosts, doc.result], [CHATGPT_ID, 'private_key_jwt', 'jwks_uri', 'chatgpt.com', 'chatgpt.com', 'ok']);
  const waits = diagsOf(r, 'wait');
  assert.deepEqual(waits.map((w) => [w.client_id, w.redirect_host, w.code_issued, w.result]), [[CHATGPT_ID, 'chatgpt.com', 'yes', 'approved'], [CHATGPT_ID, 'chatgpt.com', 'yes', 'approved']]);
  const [first, good, viaBasic, reused] = diagsOf(r, 'token');
  assert.equal(first.reason, 'aud_mismatch');
  assert.deepEqual(
    [first.grant, first.auth_header, first.client_secret, first.client_assertion, first.client_assertion_type, first.client_id, first.code, first.client_match, first.method_expected, first.method_used],
    ['authorization_code', 'none', 'no', 'yes', JWT_BEARER, 'none', 'found', 'yes', 'assertion_or_none', 'private_key_jwt'],
  );
  assert.deepEqual([first.jwt_alg, first.jwt_typ, first.jwt_kid, first.jwt_iss, first.jwt_sub, first.jwt_aud, first.jwt_exp_in_s, first.jwt_iat_in_s, first.jwt_jti_len], ['ES256', 'JWT', 'yes', CHATGPT_ID, CHATGPT_ID, 'https://chatgpt.com/token', '300', '0', '36']);
  assert.deepEqual([first.key_source, first.kid_match], ['jwks_uri:chatgpt.com', 'yes']);
  assert.deepEqual([good.result, good.reason, good.code, good.resource_match, good.redirect_match, good.pkce, good.kid_match], ['ok', undefined, 'found', 'yes', 'yes', 'yes', 'yes']);
  assert.deepEqual([viaBasic.grant, viaBasic.auth_header, viaBasic.basic_client_id, viaBasic.reason], ['refresh_token', 'basic', CHATGPT_ID, 'method_mismatch']);
  assert.equal(reused.reason, 'code_used');
  // Never any secret value: no assertion (or its parts), code, token, PKCE value, client secret, jti or key.
  const all = r.diags.join('\n');
  const secrets = [
    ...[badAssertion.client_assertion, goodAssertion.client_assertion].flatMap((a) => [a, ...a.split('.')]),
    code,
    second.code,
    verifier,
    second.verifier,
    challenge,
    ok.json.access_token,
    ok.json.refresh_token,
    SECRET,
    formEncode(SECRET),
    'S3cr3t',
    String(key.jwk.x),
    String(key.jwk.y),
  ];
  for (const s of secrets) assert.ok(s.length > 4 && !all.includes(s), `leaked: ${s.slice(0, 12)}...`);
  for (const l of r.diags) assert.match(l, /^\[connectors\] web access: token event=[a-z]+( [a-z_]+=[A-Za-z0-9._~:/?#[\]@!$&'()*+,;%-]*)*$/, l);
});

test('diagnostics: the PKCE, redirect, resource and refresh failures each have their own reason', async (t) => {
  const r = await rig(t, { limits: { tokenFailures: 100, authorize: 100 } });
  const key = testKey('RS256');
  jwtChatgpt(r, [key]);
  const tryCode = async (extra: Record<string, string>) => {
    r.reopen();
    const c = await chatgptCode(r);
    await form(r.port, '/token', { grant_type: 'authorization_code', code: c.code, redirect_uri: CHATGPT_REDIRECT, code_verifier: c.verifier, ...assertionFor(r, key), ...extra });
  };
  await tryCode({ code_verifier: pkce().verifier });
  await tryCode({ redirect_uri: CLAUDE_REDIRECT });
  await tryCode({ resource: 'https://elsewhere.example/mcp' });
  await tryCode({ client_id: CLAUDE_ID });
  assert.deepEqual(diagsOf(r, 'token').map((d) => d.reason), ['pkce_failed', 'redirect_mismatch', 'resource_mismatch', 'client_mismatch']);
  assert.deepEqual(diagsOf(r, 'token').map((d) => d.pkce ?? '-'), ['no', '-', '-', '-']);
  // Anonymous junk gets no line, only a count on the next real one.
  const before = r.diags.length;
  await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: 'upr_made-up', ...assertionFor(r, key) });
  await form(r.port, '/token', { grant_type: 'password' });
  await form(r.port, '/token', { grant_type: 'authorization_code', code: 'nope' });
  await request(r.port, 'POST', '/token', { headers: { 'Content-Type': 'text/plain' }, body: 'x' });
  await form(r.port, '/revoke', {});
  await form(r.port, '/revoke', { token: 'upa_made-up' });
  assert.equal(r.diags.length, before);
  r.reopen();
  const c = await chatgptCode(r);
  await form(r.port, '/token', { grant_type: 'authorization_code', code: c.code, redirect_uri: CHATGPT_REDIRECT, code_verifier: c.verifier, client_id: CHATGPT_ID });
  // The next real line (the final redirect) has the count; the token call after it doesn't.
  assert.equal(diagsOf(r, 'wait').at(-1)!.junk, '6');
  const last = diagsOf(r, 'token').at(-1)!;
  assert.deepEqual([last.result, last.method_used, last.junk], ['ok', 'none', undefined]);
});

test('diagnostics: at most 30 lines a minute; the rest are counted on the next line', async (t) => {
  const r = await rig(t, { limits: { tokenFailures: 1000 } });
  const { code, verifier } = await getCode(r);
  const params = { grant_type: 'authorization_code', code, redirect_uri: CLAUDE_REDIRECT, client_id: CLAUDE_ID, code_verifier: verifier };
  assert.equal((await form(r.port, '/token', params)).status, 200);
  // A real code used again and again (code_used): each one is past the junk gate.
  for (let i = 0; i < 45; i++) await form(r.port, '/token', params);
  // cimd + wait + the good one + 27 of the 45.
  assert.equal(r.diags.length, 30);
  r.clock.t += 61_000;
  await form(r.port, '/token', params);
  assert.equal(r.diags.length, 31);
  assert.match(r.diags[30], / reason=code_used dropped=18$/);
  assert.ok(!r.diags.join('\n').includes(code) && !r.diags.join('\n').includes(verifier));
});

test('diagnostics: only while connecting (pairing open, or 30 minutes after an Allow); otherwise only counted', async (t) => {
  const r = await rig(t, { limits: { tokenFailures: 1000 } });
  const { code, verifier } = await getCode(r);
  const params = { grant_type: 'authorization_code', code, redirect_uri: CLAUDE_REDIRECT, client_id: CLAUDE_ID, code_verifier: verifier };
  await form(r.port, '/token', params);
  const lines = r.diags.length;
  // 29 minutes after Allow: still written.
  r.clock.t += 29 * 60_000;
  await form(r.port, '/token', params);
  assert.equal(r.diags.length, lines + 1);
  // 31 minutes after, pairing closed: only counted, even for a real code.
  r.clock.t += 2 * 60_000;
  await form(r.port, '/token', params);
  await form(r.port, '/token', params);
  assert.equal(r.diags.length, lines + 1);
  // A new Connect a web app: written again, with the count.
  r.reopen();
  await form(r.port, '/token', params);
  assert.equal(r.diags.length, lines + 2);
  assert.match(r.diags.at(-1)!, / reason=code_used junk=2$/);
});

test('diagnostics: main logs a worker line as printable ASCII, cut, always with the prefix', () => {
  assert.equal(diagLine('[connectors] web access: token event=token result=ok'), '[connectors] web access: token event=token result=ok');
  assert.equal(diagLine('event=x\nFAKE LINE'), '[connectors] web access: token event=x?FAKE LINE');
  assert.equal(diagLine('[connectors] other prefix'), '[connectors] web access: token [connectors] other prefix');
  assert.equal(diagLine('x'.repeat(5000)).length, '[connectors] web access: token '.length + 2000);
  assert.ok(!/[^\x20-\x7e]/.test(diagLine('é\u0000‮')));
});

// ---- Limits ----

test('remote: sign-in requests while pairing is closed are answered without counting; while open, 10 a minute', async (t) => {
  const r = await rig(t, { pairing: false });
  // A stranger floods the closed door: every answer is the same page, and nothing is used up.
  for (let i = 0; i < 50; i++) assert.ok(isWordForm(await ask(r, authorizeUrl(r)), true));
  r.reopen();
  assert.match(codeOf((await ask(r, authorizeUrl(r))).body), /^\d{4}$/, "Jamie's request still gets through");
  r.server.denyAll();
  r.reopen();
  for (let i = 0; i < 9; i++) await ask(r, authorizeUrl(r, { code_challenge_method: 'plain' }));
  assert.equal((await ask(r, authorizeUrl(r))).status, 429, 'the 11th in a minute while open');
  r.clock.t += 60_001;
  r.reopen();
  assert.match(codeOf((await ask(r, authorizeUrl(r))).body), /^\d{4}$/);
});

test('remote: a stranger flooding /token and /revoke with made-up codes and tokens can\'t block a real sign-in or refresh', async (t) => {
  const r = await rig(t);
  const bogus = [
    () => form(r.port, '/token', { grant_type: 'authorization_code', code: randomBytes(8).toString('hex'), redirect_uri: CLAUDE_REDIRECT, client_id: CLAUDE_ID, code_verifier: pkce().verifier }),
    () => form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: `upr_${randomBytes(8).toString('hex')}`, client_id: CLAUDE_ID }),
    () => form(r.port, '/token', { grant_type: 'password' }),
    () => form(r.port, '/revoke', { token: randomBytes(8).toString('hex') }),
  ];
  const statuses: number[] = [];
  for (let i = 0; i < 40; i++) statuses.push((await bogus[i % bogus.length]()).status);
  assert.equal(statuses.filter((s) => s !== 429).length, 10, 'failures share one limit of 10 a minute');
  assert.ok(statuses.slice(10).every((s) => s === 429));
  // The owner's real sign-in and claude.ai's refresh carry a live code / token: never crowded out.
  const tokens = await signIn(r);
  assert.ok(tokens.refresh_token);
  const refreshed = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLAUDE_ID });
  assert.equal(refreshed.status, 200);
  assert.equal((await mcp(r.port, refreshed.json.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);
  assert.equal((await form(r.port, '/revoke', { token: refreshed.json.access_token })).status, 200);
  assert.equal((await mcp(r.port, refreshed.json.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401, 'and the revoke really happened');
  // The made-up ones are still refused.
  assert.equal((await bogus[1]()).status, 429);
});

test('remote: a flood of junk can\'t switch off reuse detection: an old refresh token still ends its sign-in', async (t) => {
  const r = await rig(t);
  const first = await signIn(r);
  const second = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: CLAUDE_ID });
  assert.equal(second.status, 200);
  // Junk uses up the shared failure limit.
  for (let i = 0; i < 15; i++) await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: `upr_${randomBytes(8).toString('hex')}`, client_id: CLAUDE_ID });
  assert.equal((await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: 'upr_junk', client_id: CLAUDE_ID })).status, 429, 'junk is refused now');
  // Someone uses the old (copied) refresh token: it still ends the sign-in, limit or not.
  const reuse = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: CLAUDE_ID });
  assert.equal(reuse.status, 400);
  assert.equal(reuse.json.error, 'invalid_grant');
  assert.equal(r.store.size, 0);
  assert.equal((await mcp(r.port, second.json.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
});

test('remote: discovery documents have no limit of their own', async (t) => {
  const r = await rig(t);
  for (let i = 0; i < 1500; i++) {
    const res = await request(r.port, 'GET', i % 2 ? '/.well-known/oauth-authorization-server' : '/.well-known/oauth-protected-resource/mcp');
    assert.equal(res.status, 200);
  }
  assert.equal('discovery' in DEFAULT_LIMITS, false);
});

test('remote: a 4th request says others are waiting and what that may mean; so does the PC with more than one', async (t) => {
  const r = await rig(t);
  for (let i = 0; i < 3; i++) await ask(r, authorizeUrl(r));
  const fourth = await ask(r, authorizeUrl(r));
  assert.equal(fourth.status, 503);
  assert.ok(unescape(fourth.body).includes("Other sign-ins are waiting. If you didn't start them, someone else knows your web address."));
  assert.equal(REMOTE_MESSAGES.othersWaiting, "Other sign-ins are waiting. If you didn't start them, someone else knows your web address.");
  const html = readFileSync(path.join(__dirname, '..', '..', 'static', 'app.html'), 'utf8');
  assert.ok(html.includes(`<span class="hint warn" id="cx-pending-warn" hidden>${REMOTE_MESSAGES.othersWaiting}</span>`));
});

test('remote: one sign-in\'s token calls have their own limit', async (t) => {
  const r = await rig(t, { limits: { perSignIn: 2 } });
  let tokens = await signIn(r);
  for (let i = 0; i < 2; i++) {
    const res = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLAUDE_ID });
    assert.equal(res.status, 200);
    tokens = res.json;
  }
  assert.equal((await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLAUDE_ID })).status, 429);
  r.clock.t += 60_001;
  assert.equal((await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLAUDE_ID })).status, 200, 'the 429 did not use up the token');
});

test('remote: waiting-page reloads count per request; made-up ones can\'t block a real one; discovery has its own limit', async (t) => {
  const r = await rig(t, { limits: { waitPerRequest: 3, badWait: 5 } });
  const page = await ask(r, authorizeUrl(r));
  for (let i = 0; i < 20; i++) await request(r.port, 'GET', `/authorize/wait?id=${randomBytes(24).toString('base64url')}`);
  assert.equal((await request(r.port, 'GET', `/authorize/wait?id=made-up`)).status, 429);
  // The real page still reloads, up to its own limit; past it, it waits and tries again by itself.
  // (The first of its 3 was the browser following the 303 to the waiting page.)
  for (let i = 0; i < 2; i++) assert.equal((await follow(r, waitPath(page.body))).status, 200);
  const over = await follow(r, waitPath(page.body));
  assert.equal(over.status, 429);
  assert.equal(waitPath(over.body), waitPath(page.body), 'the "one moment" page reloads the same request');
  r.clock.t += 60_001;
  r.server.approveCode(codeOf(page.body));
  assert.equal((await follow(r, waitPath(page.body))).status, 302);
  // Discovery isn't touched by any of that.
  for (let i = 0; i < 50; i++) assert.equal((await request(r.port, 'GET', '/.well-known/oauth-authorization-server')).status, 200);
});

test('remote: slow clients are cut off quickly, so they can\'t hold every connection for long', async (t) => {
  assert.deepEqual(DEFAULT_TIMEOUTS, { headersMs: 5_000, requestMs: 10_000, keepAliveMs: 2_000, checkMs: 1_000 });
  const r = await rig(t, { timeouts: { headersMs: 300, requestMs: 600, keepAliveMs: 200, checkMs: 50 } });
  const sockets: net.Socket[] = [];
  const closed: Promise<void>[] = [];
  for (let i = 0; i < 32; i++) {
    const s = net.connect({ host: '127.0.0.1', port: r.port });
    s.on('error', () => {});
    // Reading, so it notices when the server hangs up (the 408 and the close).
    s.resume();
    closed.push(new Promise((resolve) => s.on('close', () => resolve())));
    await new Promise<void>((resolve) => s.once('connect', () => resolve()));
    // Half a request, and then nothing.
    s.write(`GET /.well-known/oauth-authorization-server HTTP/1.1\r\nHost: 127.0.0.1:${r.port}\r\n`);
    sockets.push(s);
  }
  t.after(() => sockets.forEach((s) => s.destroy()));
  const started = Date.now();
  await Promise.all(closed);
  assert.ok(Date.now() - started < 3_000, 'the server closed every slow connection within a few seconds');
  assert.equal((await request(r.port, 'GET', '/.well-known/oauth-authorization-server')).status, 200);
});

test('remote: a refresh asking for more scope is refused before anything changes', async (t) => {
  const r = await rig(t);
  const tokens = await signIn(r);
  const more = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLAUDE_ID, scope: 'meetings.read admin' });
  assert.equal(more.json.error, 'invalid_scope');
  // The refresh token wasn't used up (and isn't now "old", which would end the sign-in).
  const ok = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLAUDE_ID, scope: 'meetings.read' });
  assert.equal(ok.status, 200);
});

test('remote: a refresh token only when the app asked for offline_access', async (t) => {
  const r = await rig(t);
  const { code, verifier } = await getCode(r, { scope: 'meetings.read' });
  const tok = await form(r.port, '/token', { grant_type: 'authorization_code', code, redirect_uri: CLAUDE_REDIRECT, client_id: CLAUDE_ID, code_verifier: verifier });
  assert.equal(tok.status, 200);
  assert.equal('refresh_token' in tok.json, false);
  assert.equal(tok.json.scope, 'meetings.read');
  assert.equal((await mcp(r.port, tok.json.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);
  assert.equal((await readWebApps(r.storeFile, r.clock.t)).length, 1);
  // Without a refresh token, the sign-in ends with its last access token.
  r.clock.t += 3600_000 + 1;
  assert.deepEqual(await readWebApps(r.storeFile, r.clock.t), []);
});

test('remote: app-document fetches are limited to 10 a minute', async (t) => {
  const r = await rig(t, { limits: { authorize: 100 } });
  for (let i = 0; i < 10; i++) assert.equal((await ask(r, authorizeUrl(r, { client_id: `https://claude.ai/oauth/none-${i}` }))).status, 400);
  const res = await ask(r, authorizeUrl(r, { client_id: 'https://claude.ai/oauth/none-x' }));
  assert.equal(res.status, 429);
  assert.equal(r.fake.gets(), 10);
});

test('remote: tool calls are limited per sign-in; wrong tokens are refused faster and faster', async (t) => {
  const r = await rig(t, { limits: { toolCalls: 3 } });
  const tokens = await signIn(r);
  for (let i = 0; i < 3; i++) assert.equal((await callTool(r.port, tokens.access_token, 'list_recent_meetings')).json.result.isError, false);
  const over = await callTool(r.port, tokens.access_token, 'list_recent_meetings');
  assert.equal(over.json.error.code, -32000);
  // pings and lists aren't tool calls
  assert.equal((await mcp(r.port, tokens.access_token, { jsonrpc: '2.0', id: 9, method: 'ping' })).status, 200);
  // Wrong tokens: after one, the next is refused outright for a while; a right token is never held up.
  assert.equal((await mcp(r.port, 'upa_wrong1', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  const blocked = await mcp(r.port, 'upa_wrong2', { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers['retry-after']) >= 1);
  assert.equal((await mcp(r.port, tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);
  r.clock.t += 300;
  assert.equal((await mcp(r.port, 'upa_wrong3', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  r.clock.t += 300;
  assert.equal((await mcp(r.port, 'upa_wrong4', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 429, 'the wait doubled');
});

// ---- End to end: a scripted OAuth client ----

test('remote end to end: discovery → CIMD → authorize (approved on the PC) → token → tools/list → tools/call → refresh', async (t) => {
  const r = await rig(t);
  // 1. The MCP call without a token says where to look.
  const first = await request(r.port, 'POST', '/mcp', { headers: { 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' });
  assert.equal(first.status, 401);
  const prmUrl = /resource_metadata="([^"]+)"/.exec(String(first.headers['www-authenticate']))![1];
  const prm = (await request(r.port, 'GET', new URL(prmUrl).pathname)).json;
  assert.equal(prm.resource, `${r.base}/mcp`);
  // 2. The authorization server's metadata (only the first entry is used, like Claude does).
  const issuer = prm.authorization_servers[0];
  const as = (await request(r.port, 'GET', new URL('/.well-known/oauth-authorization-server', issuer).pathname)).json;
  assert.equal(as.issuer, issuer);
  assert.ok(as.client_id_metadata_document_supported && as.token_endpoint_auth_methods_supported.includes('none'));
  // 3. Authorize with PKCE: the browser opens the link and gets the pairing-word form; Jamie types the word the PC
  //    shows; the form comes back with its hidden settings; the page shows the code; the PC approves (test hook).
  const k = pkce();
  const authUrl = new URL(as.authorization_endpoint);
  for (const [n, v] of Object.entries({ response_type: 'code', client_id: CLAUDE_ID, redirect_uri: CLAUDE_REDIRECT, code_challenge: k.challenge, code_challenge_method: 'S256', state: 'xyz', scope: 'meetings.read offline_access', resource: prm.resource })) authUrl.searchParams.set(n, v);
  const formPage = await request(r.port, 'GET', authUrl.pathname + authUrl.search);
  assert.ok(isWordForm(formPage, false));
  // What a browser sends back: every hidden field, plus the word.
  const sent = new URLSearchParams([...formPage.body.matchAll(/<input type="hidden" name="([a-z_]+)" value="([^"]*)">/g)].map((m) => [m[1], unescape(m[2])]));
  sent.set('pairing_word', 'k7qm-4xr2');
  const posted = await request(r.port, 'POST', '/authorize', { headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: r.base }, body: sent.toString() });
  keepCookies(r.jar, posted);
  assert.equal(posted.status, 303, 'answered with a redirect, so a reload never sends the form again');
  const page = await follow(r, new URL(String(posted.headers.location)).pathname + new URL(String(posted.headers.location)).search);
  assert.equal(page.status, 200);
  // The test hook for "Jamie types the code his browser shows into Updraft".
  assert.equal(r.server.approveCode(codeOf(page.body)).kind, 'approved');
  const back = await follow(r, waitPath(page.body));
  assert.equal(back.status, 302);
  const loc = new URL(String(back.headers.location));
  assert.equal(loc.origin + loc.pathname, CLAUDE_REDIRECT);
  assert.equal(loc.searchParams.get('state'), 'xyz');
  assert.equal(loc.searchParams.get('iss'), issuer);
  // 4. Code → tokens.
  const tok = await form(r.port, new URL(as.token_endpoint).pathname, { grant_type: 'authorization_code', code: loc.searchParams.get('code')!, redirect_uri: CLAUDE_REDIRECT, client_id: CLAUDE_ID, code_verifier: k.verifier, resource: prm.resource });
  assert.equal(tok.status, 200, tok.body);
  // 5. MCP with the token.
  const init = await mcp(r.port, tok.json.access_token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } } });
  assert.equal(init.json.result.protocolVersion, '2025-11-25');
  assert.equal((await mcp(r.port, tok.json.access_token, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const list = await mcp(r.port, tok.json.access_token, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(list.json.result.tools.length, 6);
  const notes = await callTool(r.port, tok.json.access_token, 'get_meeting_notes', { id: '2026-11-01 10-00 Budget review' });
  assert.match(notes.json.result.content[0].text, /kumquats/);
  assert.doesNotMatch(notes.json.result.content[0].text, /zebra/);
  // 6. Refresh, then keep going with the new token.
  const ref = await form(r.port, '/token', { grant_type: 'refresh_token', refresh_token: tok.json.refresh_token, client_id: CLAUDE_ID, resource: prm.resource });
  assert.equal(ref.status, 200);
  const after = await callTool(r.port, ref.json.access_token, 'list_recent_meetings', { limit: 5 });
  assert.equal(JSON.parse(after.json.result.content[0].text).meetings.length, 2);
});

// ---- The worker: both switches, files, sign-out ----

test('worker: web access starts only with the local server; nothing is written on a fresh install; Disconnect all signs out', async (t) => {
  const dir = tempDir(t);
  const root = meetings(dir);
  const fake = await fakeCimdHost(t);
  const posted: FromWorker[] = [];
  const worker = connectorWorker((m) => posted.push(m), { cimd: fake.deps });
  const remotePort = await freePort();
  const storeFile = path.join(dir, OAUTH_FILE);
  const base = `http://127.0.0.1:${remotePort}`;
  // Without the local server, a web-access config is ignored: nothing listens.
  await worker.handle({ type: 'remote', config: { baseUrl: base, port: remotePort, storeFile } });
  assert.equal(await refused(remotePort), true);
  await worker.handle({ type: 'start', root, key: KEY, salt: 's', port: 0, logFile: path.join(dir, READ_LOG_FILE), version: 'test' });
  // Local on, web access not asked for: still nothing on the web-access port.
  assert.equal(await refused(remotePort), true);
  await worker.handle({ type: 'remote', config: { baseUrl: base, port: remotePort, storeFile } });
  assert.deepEqual(posted.at(-1), { type: 'remote-listening', port: remotePort });
  assert.equal((await request(remotePort, 'GET', '/.well-known/oauth-protected-resource/mcp')).status, 200);
  assert.equal((await request(remotePort, 'POST', '/mcp', { headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal(existsSync(storeFile), false, 'fresh install: no token file');
  assert.deepEqual(readdirSync(dir).sort(), ['Meetings']);
  // Pairing comes from main; an approval goes back to main.
  await worker.handle({ type: 'pairing', until: Date.now() + PAIRING_MS, word: PAIR_WORD });
  const k = pkce();
  const q = new URLSearchParams({ response_type: 'code', client_id: CLAUDE_ID, redirect_uri: CLAUDE_REDIRECT, code_challenge: k.challenge, code_challenge_method: 'S256', state: 's' });
  const browser = { port: remotePort, jar: new Map<string, string>() };
  const page = await ask(browser, `/authorize?${q}`);
  const listed = posted.find((m) => m.type === 'pendings' && m.list.length) as { type: 'pendings'; list: PendingApproval[] };
  assert.equal(listed.list[0].clientName, 'Claude');
  assert.ok(!JSON.stringify(posted).includes(`"${codeOf(page.body)}"`), 'main is never sent the code');
  await worker.handle({ type: 'approve', req: 1, code: '0000' === codeOf(page.body) ? '0001' : '0000' });
  assert.deepEqual(posted.at(-1), { type: 'approve-result', req: 1, result: { kind: 'wrong', triesLeft: 2 } });
  await worker.handle({ type: 'approve', req: 2, code: codeOf(page.body) });
  assert.deepEqual(posted.at(-1), { type: 'approve-result', req: 2, result: { kind: 'approved', clientName: 'Claude' } });
  assert.ok(posted.some((m) => m.type === 'pairing-closed'));
  assert.ok(posted.some((m) => m.type === 'pendings' && m.list.length === 0));
  const back = new URL(String((await follow(browser, waitPath(page.body))).headers.location));
  const tok = await form(remotePort, '/token', { grant_type: 'authorization_code', code: back.searchParams.get('code')!, redirect_uri: CLAUDE_REDIRECT, client_id: CLAUDE_ID, code_verifier: k.verifier });
  assert.equal(tok.status, 200);
  assert.ok(posted.some((m) => m.type === 'tokens-changed'));
  assert.equal(existsSync(storeFile), true);
  // Web access off: the port closes, the sign-in is kept (so the phone reconnects later).
  await worker.handle({ type: 'remote', config: null });
  assert.equal(await refused(remotePort), true);
  assert.equal(existsSync(storeFile), true);
  await worker.handle({ type: 'remote', config: { baseUrl: base, port: remotePort, storeFile } });
  assert.equal((await mcp(remotePort, tok.json.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200, 'still signed in');
  // Disconnect all: every token stops working at once, and the file goes.
  await worker.handle({ type: 'revoke', req: 7, storeFile, clientId: null });
  assert.deepEqual(posted.at(-1), { type: 'revoked', req: 7, ok: true });
  assert.equal((await mcp(remotePort, tok.json.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  assert.equal(existsSync(storeFile), false);
  await worker.handle({ type: 'stop' });
  assert.equal(await refused(remotePort), true);
});

test('worker: a taken web-access port is reported, not hopped', async (t) => {
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen({ host: '127.0.0.1', port: 0 }, resolve));
  t.after(() => blocker.close());
  const port = (blocker.address() as net.AddressInfo).port;
  const dir = tempDir(t);
  const posted: FromWorker[] = [];
  const worker = connectorWorker((m) => posted.push(m));
  await worker.handle({ type: 'start', root: dir, key: KEY, salt: 's', port: 0, logFile: path.join(dir, 'log.jsonl'), version: 'test' });
  await worker.handle({ type: 'remote', config: { baseUrl: `http://127.0.0.1:${port}`, port, storeFile: path.join(dir, OAUTH_FILE) } });
  assert.deepEqual(posted.at(-1), { type: 'remote-error', code: 'port-taken', message: `Port ${port} is in use by another program.` });
  await worker.handle({ type: 'stop' });
});

// ---- Main: the manager and the page ----

class FakeWorker {
  pid: number | undefined = 1;
  sent: ToWorker[] = [];
  killed = false;
  private fns: Record<string, ((...a: any[]) => void)[]> = {};
  postMessage(msg: ToWorker) {
    this.sent.push(msg);
  }
  on(event: string, fn: (...a: any[]) => void) {
    (this.fns[event] ??= []).push(fn);
    return this;
  }
  kill() {
    this.killed = true;
    setImmediate(() => {
      for (const fn of this.fns.exit ?? []) fn(1);
    });
    return true;
  }
  reply(msg: FromWorker) {
    for (const fn of this.fns.message ?? []) fn(msg);
  }
}

/**
 * A fake clock for the manager's waits: nothing fires until the test says so, so the restart and sign-out paths run
 * the same way on every machine (no real timers that CI could outrun or drop).
 */
class FakeTimers {
  private now = 0;
  private seq = 0;
  private list: { id: number; at: number; fn: () => void }[] = [];
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.list.push({ id, at: this.now + ms, fn });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.list = this.list.filter((t) => t.id !== handle);
  }
  get pending(): number {
    return this.list.length;
  }
  /** Moves time on, running every timer that comes due (in order), letting promises settle after each. */
  async advance(ms: number): Promise<void> {
    const until = this.now + ms;
    for (;;) {
      await settle();
      const next = this.list.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.now = next.at;
      this.clearTimeout(next.id);
      next.fn();
    }
    this.now = until;
    await settle();
  }
}

/** Lets pending promises and setImmediate callbacks (the fake worker's exit) run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

function managerRig(dir: string, s: { enabled: boolean; remote: string | null }) {
  const timers = new FakeTimers();
  const workers: FakeWorker[] = [];
  const approvals: PendingApproval[] = [];
  const clock = { t: 1_000_000 };
  const deps: ManagerDeps = {
    fork: () => {
      const w = new FakeWorker();
      workers.push(w);
      return w as unknown as WorkerHandle;
    },
    setPriority: () => {},
    keys: { load: () => KEY, create: () => KEY, loadOrCreate: () => KEY, salt: () => 'salt' },
    enabled: () => s.enabled,
    meetingsFolder: () => dir,
    logFile: path.join(dir, READ_LOG_FILE),
    version: 'test',
    remoteBaseUrl: () => s.remote,
    oauthFile: path.join(dir, OAUTH_FILE),
    onApproval: (p) => approvals.push(p),
    now: () => clock.t,
    workerWaitMs: 100,
    timers,
  };
  return { manager: new ConnectorsManager(deps), workers, approvals, clock, s, timers };
}

test('manager: nothing listens unless both switches are on and a web address is set', (t) => {
  const dir = tempDir(t);
  // Connectors off, web access on: no worker at all.
  const off = managerRig(dir, { enabled: false, remote: 'https://pc.tailnet.ts.net' });
  off.manager.apply();
  assert.equal(off.workers.length, 0);
  // Connectors on, web access off: the worker never gets a web-access config.
  const r = managerRig(dir, { enabled: true, remote: null });
  r.manager.apply();
  r.manager.apply();
  assert.ok(!r.workers[0].sent.some((m) => m.type === 'remote'));
  assert.equal(REMOTE_PORT, 47822);
  assert.notEqual(REMOTE_PORT, CONNECTORS_PORT);
  // Now web access on: the config goes after the start message, on 47822.
  r.s.remote = 'https://pc.tailnet.ts.net';
  r.manager.apply();
  assert.deepEqual(r.workers[0].sent.map((m) => m.type), ['start', 'remote']);
  assert.deepEqual(r.workers[0].sent[1], { type: 'remote', config: { baseUrl: 'https://pc.tailnet.ts.net', port: REMOTE_PORT, storeFile: path.join(dir, OAUTH_FILE) } });
  assert.deepEqual(r.manager.remoteState, { status: 'starting' });
  r.manager.apply();
  assert.equal(r.workers[0].sent.length, 2, 'not sent twice');
  // Off again: the worker is told, and the sign-ins stay (no revoke).
  r.s.remote = null;
  r.manager.apply();
  assert.deepEqual(r.workers[0].sent.at(-1), { type: 'remote', config: null });
  assert.ok(!r.workers[0].sent.some((m) => m.type === 'revoke'));
  assert.deepEqual(r.manager.remoteState, { status: 'off' });
  // Fresh install: no files.
  assert.deepEqual(readdirSync(dir), []);
});

function onRig(t: { after(fn: () => void): void }) {
  const dir = tempDir(t);
  const r = managerRig(dir, { enabled: true, remote: 'https://pc.tailnet.ts.net' });
  r.manager.apply();
  const w = r.workers[0];
  w.reply({ type: 'listening', port: CONNECTORS_PORT });
  w.reply({ type: 'remote-listening', port: REMOTE_PORT });
  return { ...r, w, dir };
}

test('manager: pairing for 5 minutes only while web access is on; requests are passed on without codes; the typed code goes to the worker', async (t) => {
  const dir = tempDir(t);
  const early = managerRig(dir, { enabled: true, remote: 'https://pc.tailnet.ts.net' });
  early.manager.apply();
  assert.equal(early.manager.openPairing(), false, 'not before web access is on');
  const r = onRig(t);
  assert.equal(r.manager.openPairing(), true);
  // A fresh one-time pairing word (40 bits of Crockford base32) goes to the worker and is shown on the PC.
  const opened = r.w.sent.at(-1) as Extract<ToWorker, { type: 'pairing' }>;
  assert.deepEqual({ ...opened, word: '' }, { type: 'pairing', until: r.clock.t + PAIRING_MS, word: '' });
  assert.match(opened.word!, /^[0-9A-HJKMNP-TV-Z]{8}$/);
  assert.equal(r.manager.pairingWord, opened.word);
  r.manager.closePairing();
  r.manager.openPairing();
  assert.notEqual((r.w.sent.at(-1) as Extract<ToWorker, { type: 'pairing' }>).word, opened.word, 'a new word each time');
  const p: PendingApproval = { id: 'abc', clientName: 'Claude', clientHost: 'claude.ai', redirectHost: 'claude.ai', unverified: false, expiresAt: r.clock.t + APPROVAL_MS };
  r.w.reply({ type: 'pendings', list: [p] });
  r.w.reply({ type: 'pendings', list: [p] });
  assert.deepEqual(r.approvals, [p], 'told once per new request');
  assert.deepEqual(r.manager.pendings, [p]);
  const wrong = r.manager.approveCode('1111');
  assert.deepEqual(r.w.sent.at(-1), { type: 'approve', req: 1, code: '1111' });
  r.w.reply({ type: 'approve-result', req: 1, result: { kind: 'wrong', triesLeft: 2 } });
  assert.deepEqual(await wrong, { kind: 'wrong', triesLeft: 2 });
  assert.notEqual(r.manager.pairingUntil, null, 'a wrong code keeps pairing open');
  const right = r.manager.approveCode('4321');
  r.w.reply({ type: 'approve-result', req: 2, result: { kind: 'approved', clientName: 'Claude' } });
  assert.deepEqual(await right, { kind: 'approved', clientName: 'Claude' });
  assert.equal(r.manager.pairingUntil, null, 'Allow closes pairing');
  assert.equal(r.manager.pairingWord, null, 'and the word is gone');
  // A slow answer: "Still checking…" (never "try again"), then the real answer is kept for the page.
  let changes = 0;
  r.manager['deps'].onRemote = () => changes++;
  const slow = r.manager.approveCode('5555');
  await r.timers.advance(100);
  assert.deepEqual(await slow, { kind: 'checking' });
  const req = (r.w.sent.at(-1) as Extract<ToWorker, { type: 'approve' }>).req;
  r.w.reply({ type: 'approve-result', req, result: { kind: 'approved', clientName: 'Claude' } });
  assert.deepEqual(r.manager.lateResult, { kind: 'approved', clientName: 'Claude' });
  assert.ok(changes > 0, 'the page is told to refresh');
  assert.match(approveMessage({ kind: 'checking' }), /^Still checking/);
  assert.doesNotMatch(approveMessage({ kind: 'checking' }), /try again/i);
  assert.doesNotMatch(approveMessage({ kind: 'failed' }), /try again/i);
  r.manager.denyAll();
  assert.deepEqual(r.w.sent.at(-1), { type: 'deny-all' });
  assert.deepEqual(r.manager.pendings, []);
});

test('manager: a taken web-access port signs every web app out and says so', (t) => {
  const dir = tempDir(t);
  const r = managerRig(dir, { enabled: true, remote: 'https://pc.tailnet.ts.net' });
  r.manager.apply();
  r.workers[0].reply({ type: 'remote-error', code: 'port-taken', message: 'in use' });
  assert.equal(r.manager.remoteState.status, 'error');
  assert.match((r.manager.remoteState as { message: string }).message, /47822 is in use.*every web app was signed out/);
  assert.equal(r.workers[0].sent.at(-1)?.type, 'revoke');
});

test('manager: a sign-out is done by the running worker, and confirmed', async (t) => {
  const r = onRig(t);
  const done = r.manager.revoke(CLAUDE_ID);
  const msg = r.w.sent.at(-1) as Extract<ToWorker, { type: 'revoke' }>;
  assert.deepEqual(msg, { type: 'revoke', req: msg.req, storeFile: path.join(r.dir, OAUTH_FILE), clientId: CLAUDE_ID });
  r.w.reply({ type: 'revoked', req: msg.req, ok: true });
  assert.equal(await done, true);
});

test('manager: a worker that does not confirm a sign-out is restarted and asked again; main never edits the file under it', async (t) => {
  const r = onRig(t);
  const file = path.join(r.dir, OAUTH_FILE);
  const store = new OAuthStore(file);
  store.create({ clientId: CLAUDE_ID, clientName: 'Claude', clientHost: 'claude.ai', resource: 'https://pc.tailnet.ts.net/mcp', scope: 'meetings.read' });
  const before = readFileSync(file, 'utf8');
  const done = r.manager.revoke(null);
  // The first worker never answers: its 100 ms run out, it's killed (it exits), and a new one starts.
  await r.timers.advance(99);
  assert.equal(r.w.killed, false, 'not before the wait is over');
  await r.timers.advance(1);
  assert.equal(r.w.killed, true, 'restarted');
  assert.equal(readFileSync(file, 'utf8'), before, 'main did not touch the file');
  assert.equal(r.workers.length, 2);
  const fresh = r.workers[1];
  // The new worker gets the sign-out right after start, before web access starts.
  assert.deepEqual(fresh.sent.map((m) => m.type).slice(0, 3), ['start', 'revoke', 'remote']);
  const msg = fresh.sent[1] as Extract<ToWorker, { type: 'revoke' }>;
  fresh.reply({ type: 'revoked', req: msg.req, ok: true });
  assert.equal(await done, true, 'confirmed only now');
  assert.equal(r.timers.pending, 0, 'every wait was cleared');
});

test('manager: a sign-out the restarted worker also does not confirm is reported as failed', async (t) => {
  const r = onRig(t);
  let settled: boolean | null = null;
  const done = r.manager.revoke(null).then((ok) => (settled = ok));
  await r.timers.advance(100);
  assert.equal(r.workers.length, 2, 'restarted');
  assert.equal(settled, null, 'still waiting for the new worker');
  // The new worker gets 3 times as long, then it's a failure (never left hanging).
  await r.timers.advance(299);
  assert.equal(settled, null);
  await r.timers.advance(1);
  assert.equal(await done, false);
  assert.equal(r.timers.pending, 0, 'every wait was cleared');
});

test('manager: an old worker that never exits still lets the restart go on after 2 seconds', async (t) => {
  const r = onRig(t);
  // This worker ignores kill (no exit event).
  r.w.kill = () => {
    r.w.killed = true;
    return true;
  };
  const done = r.manager.revoke(null);
  await r.timers.advance(100);
  assert.equal(r.w.killed, true);
  assert.equal(r.workers.length, 1, 'waiting for it to exit');
  await r.timers.advance(2_000);
  assert.equal(r.workers.length, 2, 'started anyway');
  const msg = r.workers[1].sent[1] as Extract<ToWorker, { type: 'revoke' }>;
  r.workers[1].reply({ type: 'revoked', req: msg.req, ok: true });
  assert.equal(await done, true);
});

test('manager: with real timers, a sign-out nobody confirms still ends in plain Node (nothing else keeping it alive)', { timeout: 20_000 }, async () => {
  // What CI hit: an unref'd wait let Node end with the sign-out still pending. Run it alone in a child process with
  // nothing else alive, and check it finishes with "false" instead of exiting early.
  const script = `
    const { ConnectorsManager } = require(${JSON.stringify(path.join(__dirname, '..', 'main', 'connectors', 'manager.js'))});
    const workers = [];
    const fake = () => { const fns = {}; const w = { pid: 1, sent: [], postMessage: (m) => w.sent.push(m), on: (e, f) => ((fns[e] ??= []).push(f), w), kill: () => (setImmediate(() => (fns.exit ?? []).forEach((f) => f(1))), true), reply: (m) => (fns.message ?? []).forEach((f) => f(m)) }; workers.push(w); return w; };
    const m = new ConnectorsManager({ fork: fake, setPriority() {}, keys: { load: () => 'k', create: () => 'k', loadOrCreate: () => 'k', salt: () => 's' }, enabled: () => true, meetingsFolder: () => '.', logFile: 'x', version: 't', oauthFile: 'oauth.json', remoteBaseUrl: () => null, workerWaitMs: 50 });
    m.apply();
    workers[0].reply({ type: 'listening', port: 1 });
    m.revoke(null).then((ok) => { console.log('result', ok, workers.length); });
  `;
  const out = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 15_000 });
  assert.match(out, /result false 2/);
});

test('manager: signing out without a worker edits the token file itself, with async I/O', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, OAUTH_FILE);
  const store = new OAuthStore(file);
  store.create({ clientId: CLAUDE_ID, clientName: 'Claude', clientHost: 'claude.ai', resource: 'https://pc.tailnet.ts.net/mcp', scope: 'meetings.read' });
  store.create({ clientId: CHATGPT_ID, clientName: 'ChatGPT', clientHost: 'chatgpt.com', resource: 'https://pc.tailnet.ts.net/mcp', scope: 'meetings.read' });
  const r = managerRig(dir, { enabled: false, remote: null });
  assert.equal(await r.manager.revoke(CHATGPT_ID), true);
  assert.deepEqual((await readWebApps(file)).map((a) => a.clientId), [CLAUDE_ID]);
  assert.equal(await r.manager.revoke(null), true);
  assert.equal(existsSync(file), false);
  assert.equal(await r.manager.revoke(null), true, 'no file: nothing to do');
});

// ---- The page's side (ConnectorsService) ----

function fakeRemote(over: Partial<RemoteHost> = {}) {
  const calls: string[] = [];
  let enabled = false;
  let pendings: PendingApproval[] = [];
  const host: RemoteHost = {
    enabled: () => enabled,
    setEnabled: (on) => void (enabled = on, calls.push(`switch ${on}`)),
    baseUrl: () => 'https://pc.tailnet.ts.net',
    state: () => ({ status: 'on', port: REMOTE_PORT }),
    pairingUntil: () => null,
    pendings: () => pendings,
    pairingWord: () => null,
    lateResult: () => null,
    openPairing: () => (calls.push('pair'), true),
    closePairing: () => void calls.push('close'),
    approveCode: async (code) => (calls.push(`code ${code}`), code === '1234' ? { kind: 'approved', clientName: 'Claude' } : { kind: 'wrong', triesLeft: 2 }),
    denyAll: () => void calls.push('deny all'),
    apps: async () => [{ clientId: CLAUDE_ID, name: 'Claude', host: 'claude.ai', connectedAt: Date.now() - 60_000, lastUsed: Date.now() - 30_000 }],
    revoke: async (id) => (calls.push(`revoke ${id}`), true),
    ...over,
  };
  return { host, calls, setPendings: (p: PendingApproval[]) => (pendings = p) };
}

function service(t: { after(fn: () => void): void }, remote: RemoteHost, on = true) {
  const dir = tempDir(t);
  const host = {
    port: CONNECTORS_PORT,
    enabled: () => on,
    setEnabled: () => {},
    state: () => ({ status: 'on' as const, port: CONNECTORS_PORT }),
    key: () => KEY,
    salt: () => 'salt',
    newKey: () => true,
    copySetup: async () => 'copied' as const,
    onChanged: () => {},
    historyShared: () => false,
    setHistoryShared: () => {},
    homeHistory: () => true,
    remote,
  };
  return new ConnectorsService({
    host,
    clients: new ClientStore(dir),
    log: new LogView({ logFile: path.join(dir, READ_LOG_FILE), meetingsFolder: () => dir, salt: () => null, run: async () => EMPTY_LOG }),
    claude: { find: async () => null, run: async () => ({ ok: true, code: 0, output: '', timedOut: false, missing: false }) },
    note: () => {},
  });
}

test('page: web access view, Connect a web app, typed-code Allow, Deny all, Disconnect, and Disconnect all', async (t) => {
  const f = fakeRemote();
  const s = service(t, f.host);
  let v: ConnectorsView = await s.view();
  assert.equal(v.remote.state, 'off', 'the sub-switch is off');
  assert.equal((await s.openPairing()).ok, false);
  v = await s.setRemoteEnabled(true);
  assert.equal(v.remote.state, 'on');
  assert.equal(v.remote.baseUrl, 'https://pc.tailnet.ts.net');
  assert.deepEqual(v.remote.apps.map((a) => [a.name, a.app]), [['Claude', 'claude-ai']]);
  assert.equal(v.clients['claude-ai']?.kind, 'connected');
  assert.match(appRow(AI_APPS.find((a) => a.id === 'claude-ai')!, v.clients['claude-ai'], { enabled: true, busy: false, now: Date.now() }).status, /^Connected\. Last read .* Through web access\.$/);
  assert.equal((await s.openPairing()).ok, true);
  f.setPendings([{ id: 'p1', clientName: 'Claude', clientHost: 'claude.ai', redirectHost: 'claude.ai', unverified: false, expiresAt: Date.now() + APPROVAL_MS }]);
  v = await s.view();
  assert.deepEqual(v.remote.pendings.map((p) => Object.keys(p).sort()), [['clientHost', 'clientName', 'expiresAt', 'id', 'redirectHost', 'unverified']], 'no code on the page');
  assert.deepEqual(await s.approveCode('9999'), { ok: false, message: "That code doesn't match. 2 tries left." });
  assert.deepEqual(await s.approveCode('1234'), { ok: true, message: REMOTE_MESSAGES.allowed('Claude') });
  assert.deepEqual(await s.denyAll(), { ok: true, message: REMOTE_MESSAGES.denyAll });
  assert.deepEqual(await s.disconnectWebApp(CLAUDE_ID), { ok: true, message: 'Claude is signed out.' });
  const all = await s.disconnectAll();
  assert.equal(all.ok, true);
  assert.deepEqual(f.calls, ['switch true', 'pair', 'code 9999', 'code 1234', 'deny all', `revoke ${CLAUDE_ID}`, 'close', 'revoke null']);
  assert.match(approveMessage({ kind: 'locked' }), /Wrong code 3 times/);
  assert.equal(REMOTE_MESSAGES.notifyTitle, 'A web app wants to connect');
  assert.doesNotMatch(REMOTE_MESSAGES.notifyBody, /\d{4}/);
});

test('page: web access needs the main switch and a web address; "Not set up yet" until then', async (t) => {
  const f = fakeRemote({ baseUrl: () => null, enabled: () => true });
  const s = service(t, f.host);
  const v = await s.view();
  assert.equal(v.remote.state, 'not-set-up');
  assert.equal(REMOTE_MESSAGES.notSetUp, 'Not set up yet. Finish the Tailscale steps above.');
  assert.deepEqual(await s.openPairing(), { ok: false, message: REMOTE_MESSAGES.notSetUp });
  const offMain = service(t, fakeRemote({ enabled: () => true }).host, false);
  assert.equal((await offMain.view()).remote.state, 'off');
  assert.deepEqual(await offMain.openPairing(), { ok: false, message: REMOTE_MESSAGES.needsMain });
  // A failed sign-out shows in Disconnect all.
  const failing = service(t, fakeRemote({ revoke: async () => false }).host);
  const all = await failing.disconnectAll();
  assert.equal(all.ok, false);
  assert.match(all.failures.join(' '), /Web apps/);
});

test('page: the app HTML has the web-access box and its words', () => {
  const html = readFileSync(path.join(__dirname, '..', '..', 'static', 'app.html'), 'utf8');
  for (const id of ['cx-web', 'cx-remote', 'cx-remote-url', 'cx-pair', 'cx-pair-status', 'cx-pending', 'cx-pending-list', 'cx-code', 'cx-code-status', 'cx-allow', 'cx-deny', 'cx-webapps', 'cx-webapps-empty']) assert.ok(html.includes(`id="${id}"`), id);
  // The PC asks for the code; it never shows one.
  assert.ok(html.includes('Type the 4-digit code your browser shows'));
  assert.ok(!html.includes('cx-pending-code'));
  assert.ok(html.includes('Deny all'));
  assert.ok(html.includes(REMOTE_MESSAGES.switchLabel));
  assert.ok(html.includes(REMOTE_MESSAGES.keepsTokens));
});

// ---- Settings ----

test('settings: web access is off by default; only a real true turns it on; the web address must be plain https', () => {
  assert.equal(DEFAULT_SETTINGS.connectorsRemoteEnabled, false);
  assert.equal(DEFAULT_SETTINGS.connectorsRemoteBaseUrl, null);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, connectorsRemoteEnabled: 'yes' as unknown as boolean }).connectorsRemoteEnabled, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, connectorsRemoteEnabled: true }).connectorsRemoteEnabled, true);
  const url = (v: unknown) => normalizeSettings({ ...DEFAULT_SETTINGS, connectorsRemoteBaseUrl: v as string }).connectorsRemoteBaseUrl;
  assert.equal(url('https://PC.Tailnet.ts.net/'), 'https://pc.tailnet.ts.net');
  assert.equal(url('https://pc.tailnet.ts.net'), 'https://pc.tailnet.ts.net');
  for (const bad of ['http://pc.tailnet.ts.net', 'https://pc.tailnet.ts.net/mcp', 'https://pc.tailnet.ts.net/?x=1', 'https://u:p@pc.tailnet.ts.net', 'https://127.0.0.1:47822', 'http://127.0.0.1:47822', 'https://localhost', 'nope', 42, null]) assert.equal(url(bad), null, String(bad));
  // The local http address only with the test-copy override.
  assert.equal(cleanRemoteBaseUrl('http://127.0.0.1:47822', { allowLocalHttp: true }), 'http://127.0.0.1:47822');
  assert.equal(cleanRemoteBaseUrl('http://example.com:47822', { allowLocalHttp: true }), null);
});
