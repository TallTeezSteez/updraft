// Sign-in for Google and Microsoft accounts: OAuth 2.0 for desktop apps with PKCE. Your browser opens the real
// Google / Microsoft page; the answer comes back to a one-time address on this PC (127.0.0.1, a random port, open
// only while you sign in, 5 minutes at most). No secret of ours is involved: Google's "Desktop app" client file
// holds a client secret Google says isn't secret for installed apps; Microsoft's public client has none.
//
// Scopes are read-only (calendar, mail) except Drive save's drive.file, which only reaches files Updraft made.
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AccountFeature, AccountId } from '../../shared/accounts';

/** What the code needs to sign in to one account. */
export interface ClientInfo {
  clientId: string;
  /** Google's Desktop app secret (not confidential for installed apps); none for Microsoft. */
  clientSecret?: string;
  /** Microsoft only: the tenant (directory) ID or domain. */
  tenant?: string;
}

export interface Endpoints {
  auth: string;
  token: string;
}

export function endpoints(id: AccountId, client: ClientInfo): Endpoints {
  if (id === 'google') return { auth: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token' };
  const tenant = encodeURIComponent(client.tenant ?? 'organizations');
  return {
    auth: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
    token: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
  };
}

const GOOGLE_SCOPES: Record<AccountFeature, string> = {
  calendar: 'https://www.googleapis.com/auth/calendar.events.readonly',
  mail: 'https://www.googleapis.com/auth/gmail.readonly',
  drive: 'https://www.googleapis.com/auth/drive.file',
};

const MICROSOFT_SCOPES: Partial<Record<AccountFeature, string>> = {
  calendar: 'https://graph.microsoft.com/Calendars.Read',
  mail: 'https://graph.microsoft.com/Mail.Read',
};

/** The scopes to ask for: the sign-in basics plus one per feature. Never anything that sends or deletes mail. */
export function scopesFor(id: AccountId, features: readonly AccountFeature[]): string[] {
  if (id === 'google') return ['openid', 'email', ...features.map((f) => GOOGLE_SCOPES[f])];
  return ['openid', 'profile', 'offline_access', ...features.flatMap((f) => (MICROSOFT_SCOPES[f] ? [MICROSOFT_SCOPES[f]] : []))];
}

/** Which features a granted scope string covers. */
export function featuresFromScopes(id: AccountId, scope: string): AccountFeature[] {
  const granted = new Set(scope.split(/\s+/).map((s) => s.toLowerCase()));
  const table = id === 'google' ? GOOGLE_SCOPES : MICROSOFT_SCOPES;
  return (Object.keys(table) as AccountFeature[]).filter((f) => {
    const full = table[f]!.toLowerCase();
    // Microsoft sometimes answers with the short name ("Calendars.Read") instead of the full address.
    return granted.has(full) || granted.has(full.replace('https://graph.microsoft.com/', ''));
  });
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function authUrl(id: AccountId, client: ClientInfo, o: { redirectUri: string; scopes: string[]; state: string; challenge: string }): string {
  const u = new URL(endpoints(id, client).auth);
  const q = u.searchParams;
  q.set('client_id', client.clientId);
  q.set('response_type', 'code');
  q.set('redirect_uri', o.redirectUri);
  q.set('scope', o.scopes.join(' '));
  q.set('state', o.state);
  q.set('code_challenge', o.challenge);
  q.set('code_challenge_method', 'S256');
  if (id === 'google') {
    // A refresh token every time, and "Sign in again" adds features to the ones already allowed.
    q.set('access_type', 'offline');
    q.set('prompt', 'consent');
    q.set('include_granted_scopes', 'true');
  } else {
    q.set('prompt', 'select_account');
  }
  return u.toString();
}

export interface TokenAnswer {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  scope: string;
  /** From the ID token: the account's address or name, for "Signed in as". */
  who: string | null;
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

/** The name in an ID token (display only; the token came straight from the provider over HTTPS, so it isn't verified). */
export function whoFromIdToken(idToken: unknown): string | null {
  if (typeof idToken !== 'string') return null;
  try {
    const body = JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
    const v = body.email ?? body.preferred_username ?? body.name;
    return typeof v === 'string' && v.length <= 200 ? v : null;
  } catch {
    return null;
  }
}

function parseTokens(raw: unknown, now: number, scopesAsked: string[]): TokenAnswer {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (typeof r.access_token !== 'string' || !r.access_token) throw new Error('no access token in the answer');
  const expiresIn = typeof r.expires_in === 'number' ? r.expires_in : Number(r.expires_in) || 3600;
  return {
    accessToken: r.access_token,
    refreshToken: typeof r.refresh_token === 'string' ? r.refresh_token : null,
    expiresAt: now + expiresIn * 1000,
    scope: typeof r.scope === 'string' ? r.scope : scopesAsked.join(' '),
    who: whoFromIdToken(r.id_token),
  };
}

async function postForm(fetchFn: FetchLike, url: string, form: Record<string, string>, timeoutMs = 15_000): Promise<unknown> {
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const b = (body ?? {}) as Record<string, unknown>;
    const code = typeof b.error === 'string' ? b.error : `HTTP ${res.status}`;
    throw new OAuthError(code);
  }
  return body;
}

export class OAuthError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export async function exchangeCode(fetchFn: FetchLike, id: AccountId, client: ClientInfo, o: { code: string; verifier: string; redirectUri: string; scopes: string[] }, now = Date.now()): Promise<TokenAnswer> {
  const form: Record<string, string> = {
    grant_type: 'authorization_code',
    code: o.code,
    code_verifier: o.verifier,
    redirect_uri: o.redirectUri,
    client_id: client.clientId,
  };
  if (client.clientSecret) form.client_secret = client.clientSecret;
  if (id === 'microsoft') form.scope = o.scopes.join(' ');
  return parseTokens(await postForm(fetchFn, endpoints(id, client).token, form), now, o.scopes);
}

export async function refreshTokens(fetchFn: FetchLike, id: AccountId, client: ClientInfo, refreshToken: string, scopes: string[], now = Date.now()): Promise<TokenAnswer> {
  const form: Record<string, string> = { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: client.clientId };
  if (client.clientSecret) form.client_secret = client.clientSecret;
  if (id === 'microsoft') form.scope = scopes.join(' ');
  return parseTokens(await postForm(fetchFn, endpoints(id, client).token, form), now, scopes);
}

const DONE_PAGE = (ok: boolean) =>
  `<!doctype html><meta charset="utf-8"><title>Updraft</title><body style="font:16px system-ui;margin:3em">${ok ? 'Signed in. You can close this tab and go back to Updraft.' : "Sign-in didn't finish. Go back to Updraft and try again."}</body>`;

export interface LoopbackResult {
  code: string;
  redirectUri: string;
}

/**
 * Listens on 127.0.0.1 (random port) for the one answer from the browser. Google gets http://127.0.0.1:<port>/;
 * Microsoft gets http://localhost:<port>/ (what its "Mobile and desktop" redirect accepts on any port).
 * Resolves with the code; rejects on a wrong state, an error answer, cancel or the time limit.
 */
export class LoopbackListener {
  private server: http.Server | null = null;
  private settle: { resolve(r: LoopbackResult): void; reject(e: Error): void } | null = null;
  private timer: NodeJS.Timeout | null = null;
  redirectUri = '';

  constructor(private readonly host: '127.0.0.1' | 'localhost', private readonly state: string, private readonly timeoutMs = 5 * 60_000) {}

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => this.answer(req, res));
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    this.timer = setTimeout(() => this.finish(new Error('timed out')), this.timeoutMs);
    const port = (this.server.address() as AddressInfo).port;
    this.redirectUri = `http://${this.host}:${port}/`;
    return this.redirectUri;
  }

  /** Resolves with the browser's answer. Set up before the browser opens, so a fast answer is never lost. */
  readonly result: Promise<LoopbackResult> = new Promise((resolve, reject) => {
    this.settle = { resolve, reject };
  });
  // Nobody may be waiting yet when a cancel or a failed start rejects it; that's not an error.
  private readonly quiet = this.result.catch(() => undefined);

  cancel(): void {
    this.finish(new Error('cancelled'));
  }

  private answer(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || url.pathname !== '/') {
      res.writeHead(404).end();
      return;
    }
    const q = url.searchParams;
    // Anything without our state (a stray request, a favicon) is ignored, not treated as an answer.
    if (q.get('state') !== this.state) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' }).end(DONE_PAGE(false));
      return;
    }
    const code = q.get('code');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(DONE_PAGE(Boolean(code)));
    if (code) this.finish(null, { code, redirectUri: this.redirectUri });
    else this.finish(new Error(q.get('error') ?? 'no code'));
  }

  private finish(err: Error | null, result?: LoopbackResult): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const s = this.settle;
    this.settle = null;
    // Stop listening; the answer page already sent finishes on its own connection.
    this.server?.close();
    this.server?.closeIdleConnections();
    this.server = null;
    if (!s) return;
    if (err) s.reject(err);
    else s.resolve(result!);
  }
}

export function newState(): string {
  return randomBytes(16).toString('base64url');
}
