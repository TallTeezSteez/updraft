// connectors-oauth.json in userData: the web apps signed in to web access (step 6). Only one-way SHA-256 hashes of
// tokens are kept, never a token, so the file can't be used to connect and the worker needs no safeStorage.
//
// Each sign-in is a "family": its access tokens (1 hour each, only for the web address they were made for) and, only
// if the app asked for offline_access, one refresh token at a time (30 days, a new one on every use). Using an old
// refresh token again means it was copied, so the whole family is signed out. The file only appears when the first
// web app connects, and goes when the last one is signed out. Plain Node (written atomically): the worker owns it
// while it runs; main only reads it, or signs apps out with async I/O when no worker is running.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { writeFileAtomic } from '../fs-atomic';

const ACCESS_TTL_MS = 60 * 60_000;
const REFRESH_TTL_MS = 30 * 86_400_000;
/** How often a family's "last used" time is saved (so a busy chat doesn't write the file on every call). */
const TOUCH_SAVE_MS = 60_000;
const MAX_OLD_REFRESH = 20;
const MAX_ACCESS = 5;
const MAX_FAMILIES = 50;

const ACCESS_PREFIX = 'upa_';
const REFRESH_PREFIX = 'upr_';

export function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function newToken(prefix: string): string {
  return `${prefix}${randomBytes(32).toString('base64url')}`;
}

export interface Family {
  id: string;
  clientId: string;
  clientName: string;
  clientHost: string;
  /** The audience: <web address>/mcp. A token is refused anywhere else. */
  resource: string;
  scope: string;
  created: number;
  lastUsed: number;
  /** null: the app didn't ask for offline_access, so it has no refresh token. */
  refresh: { hash: string; exp: number } | null;
  /** Refresh tokens already used: seeing one again signs the family out. */
  old: string[];
  access: { hash: string; exp: number }[];
  /**
   * Set only for an app whose document declares private_key_jwt: how it actually signed in, which every refresh and
   * revocation must use too. 'private_key_jwt': a valid signed assertion each time. 'none': a public client (PKCE
   * at sign-in, nothing at refresh), as ChatGPT does (seen live 2026-11-08). Missing: any other app (older files too).
   */
  authMethod?: 'private_key_jwt' | 'none';
}

export interface Issued {
  accessToken: string;
  /** Only when offline_access was granted. */
  refreshToken: string | null;
  expiresIn: number;
  scope: string;
  family: Family;
}

export interface WebAppRecord {
  clientId: string;
  name: string;
  host: string;
  connectedAt: number;
  lastUsed: number;
}

/** A family is signed in while its refresh token, or (without one) any access token, still works. */
function familyLive(f: Family, now: number): boolean {
  return f.refresh ? f.refresh.exp > now : f.access.some((a) => a.exp > now);
}

function validFamily(f: Partial<Family> | null): f is Family {
  return Boolean(
    f &&
      typeof f.id === 'string' &&
      typeof f.clientId === 'string' &&
      typeof f.clientName === 'string' &&
      typeof f.clientHost === 'string' &&
      typeof f.resource === 'string' &&
      typeof f.scope === 'string' &&
      typeof f.created === 'number' &&
      typeof f.lastUsed === 'number' &&
      (f.refresh === null || (f.refresh && typeof f.refresh.hash === 'string' && typeof f.refresh.exp === 'number')) &&
      Array.isArray(f.old) &&
      Array.isArray(f.access),
  );
}

function parseFamilies(raw: string): Family[] {
  try {
    const parsed = JSON.parse(raw) as { families?: unknown };
    if (!Array.isArray(parsed.families)) return [];
    return (parsed.families as Partial<Family>[]).filter(validFamily).map((f) => {
      const { authMethod, ...rest } = f;
      return {
        ...rest,
        old: f.old.filter((h): h is string => typeof h === 'string'),
        access: f.access.filter((a) => a && typeof a.hash === 'string' && typeof a.exp === 'number'),
        ...(authMethod === 'private_key_jwt' || authMethod === 'none' ? { authMethod } : {}),
      };
    });
  } catch {
    return [];
  }
}

/** The connected web apps, one per client, newest use first. */
function webApps(families: Family[], now = Date.now()): WebAppRecord[] {
  const byClient = new Map<string, WebAppRecord>();
  for (const f of families) {
    if (!familyLive(f, now)) continue;
    const r = byClient.get(f.clientId);
    if (!r) byClient.set(f.clientId, { clientId: f.clientId, name: f.clientName, host: f.clientHost, connectedAt: f.created, lastUsed: f.lastUsed });
    else {
      r.connectedAt = Math.min(r.connectedAt, f.created);
      r.lastUsed = Math.max(r.lastUsed, f.lastUsed);
    }
  }
  return [...byClient.values()].sort((a, b) => b.lastUsed - a.lastUsed);
}

/** Main's read for the page: never writes, an empty list if there's no file. */
export async function readWebApps(file: string, now = Date.now()): Promise<WebAppRecord[]> {
  try {
    return webApps(parseFamilies(await readFile(file, 'utf8')), now);
  } catch {
    return [];
  }
}

/**
 * Main's sign-out when no worker is running: async I/O only (never blocks main), written atomically. clientId null
 * signs every web app out. Never call this while a worker runs: the worker owns the file then.
 */
export async function revokeInFile(file: string, clientId: string | null): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  const kept = clientId === null ? [] : parseFamilies(raw).filter((f) => f.clientId !== clientId);
  if (!kept.length) {
    await unlink(file).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
    return;
  }
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify({ version: 1, families: kept }));
  await rename(tmp, file);
}

export type RefreshResult = { ok: true; issued: Issued } | { ok: false; error: 'invalid_grant' | 'invalid_scope'; reused: boolean };

export class OAuthStore {
  private families = new Map<string, Family>();
  private access = new Map<string, string>();
  private refresh = new Map<string, string>();
  private old = new Map<string, string>();
  private savedLastUsed = new Map<string, number>();

  constructor(
    readonly file: string,
    private readonly onChange?: () => void,
  ) {
    if (existsSync(file)) {
      try {
        for (const f of parseFamilies(readFileSync(file, 'utf8'))) this.add(f);
      } catch {
        /* unreadable: treated as empty */
      }
    }
  }

  private add(f: Family): void {
    this.families.set(f.id, f);
    if (f.refresh) this.refresh.set(f.refresh.hash, f.id);
    for (const h of f.old) this.old.set(h, f.id);
    for (const a of f.access) this.access.set(a.hash, f.id);
    this.savedLastUsed.set(f.id, f.lastUsed);
  }

  private drop(id: string): void {
    const f = this.families.get(id);
    if (!f) return;
    this.families.delete(id);
    if (f.refresh) this.refresh.delete(f.refresh.hash);
    for (const h of f.old) this.old.delete(h);
    for (const a of f.access) this.access.delete(a.hash);
    this.savedLastUsed.delete(id);
  }

  get size(): number {
    return this.families.size;
  }

  list(): Family[] {
    return [...this.families.values()];
  }

  /** Writes the file (or deletes it once nothing is left). Expired tokens are dropped first. */
  save(now = Date.now()): void {
    for (const f of [...this.families.values()]) {
      if (!familyLive(f, now)) {
        this.drop(f.id);
        continue;
      }
      const live = f.access.filter((a) => a.exp > now);
      for (const a of f.access) if (a.exp <= now) this.access.delete(a.hash);
      f.access = live;
    }
    if (!this.families.size) {
      if (existsSync(this.file)) unlinkSync(this.file);
    } else {
      writeFileAtomic(this.file, JSON.stringify({ version: 1, families: this.list() }));
    }
    for (const f of this.families.values()) this.savedLastUsed.set(f.id, f.lastUsed);
    this.onChange?.();
  }

  /** A new sign-in, after an approved authorization code. A refresh token only with offline_access. */
  /** One sign-in by its id (read only; for the token endpoint's client check). */
  get(id: string): Family | undefined {
    return this.families.get(id);
  }

  create(opts: { clientId: string; clientName: string; clientHost: string; resource: string; scope: string; authMethod?: 'private_key_jwt' | 'none' }, now = Date.now()): Issued {
    // At most 50 sign-ins: the oldest one goes first.
    const all = this.list().sort((a, b) => a.lastUsed - b.lastUsed);
    while (all.length >= MAX_FAMILIES) this.drop(all.shift()!.id);
    const accessToken = newToken(ACCESS_PREFIX);
    const refreshToken = opts.scope.split(' ').includes('offline_access') ? newToken(REFRESH_PREFIX) : null;
    const family: Family = {
      id: randomBytes(12).toString('hex'),
      ...opts,
      created: now,
      lastUsed: now,
      refresh: refreshToken ? { hash: tokenHash(refreshToken), exp: now + REFRESH_TTL_MS } : null,
      old: [],
      access: [{ hash: tokenHash(accessToken), exp: now + ACCESS_TTL_MS }],
    };
    this.add(family);
    this.save(now);
    return { accessToken, refreshToken, expiresIn: ACCESS_TTL_MS / 1000, scope: family.scope, family };
  }

  /** The family behind a live access token made for `audience`, or null. */
  verifyAccess(token: string, audience: string, now = Date.now()): Family | null {
    if (!token.startsWith(ACCESS_PREFIX)) return null;
    const hash = tokenHash(token);
    const id = this.access.get(hash);
    const f = id ? this.families.get(id) : undefined;
    if (!f || f.resource !== audience || !familyLive(f, now)) return null;
    const a = f.access.find((x) => x.hash === hash);
    return a && a.exp > now ? f : null;
  }

  /** The family whose current refresh token this is (live), or null. Nothing changes. */
  liveRefreshFamily(token: string, now = Date.now()): string | null {
    const id = this.refresh.get(tokenHash(token));
    const f = id ? this.families.get(id) : undefined;
    return f?.refresh && f.refresh.exp > now ? f.id : null;
  }

  /** A refresh token that was already used (so someone has a copy). Nothing changes. */
  isOldRefresh(token: string): boolean {
    return this.old.has(tokenHash(token));
  }

  /** The family a token (access, refresh or an old refresh) belongs to, or null. Nothing changes. */
  familyOf(token: string): string | null {
    const h = tokenHash(token);
    return this.refresh.get(h) ?? this.access.get(h) ?? this.old.get(h) ?? null;
  }

  /** Notes a use; saved at most once a minute per family. */
  touch(f: Family, now = Date.now()): void {
    f.lastUsed = now;
    if (now - (this.savedLastUsed.get(f.id) ?? 0) >= TOUCH_SAVE_MS) this.save(now);
  }

  /**
   * A refresh: a new refresh token and a new access token; the old refresh token stops working. Everything (app,
   * resource, scope) is checked before anything changes, so a refused refresh leaves the sign-in as it was.
   */
  refreshWith(token: string, clientId: string, resource: string | null, scope: string | null, now = Date.now()): RefreshResult {
    const hash = tokenHash(token);
    const reusedId = this.old.get(hash);
    if (reusedId) {
      // An old refresh token again: someone has a copy. Sign the whole family out.
      this.drop(reusedId);
      this.save(now);
      return { ok: false, error: 'invalid_grant', reused: true };
    }
    const id = this.refresh.get(hash);
    const f = id ? this.families.get(id) : undefined;
    if (!f?.refresh || f.refresh.exp <= now || f.clientId !== clientId || (resource !== null && resource !== f.resource)) return { ok: false, error: 'invalid_grant', reused: false };
    if (scope && !scope.split(' ').filter(Boolean).every((s) => f.scope.split(' ').includes(s))) return { ok: false, error: 'invalid_scope', reused: false };
    this.refresh.delete(hash);
    f.old.push(hash);
    this.old.set(hash, f.id);
    while (f.old.length > MAX_OLD_REFRESH) this.old.delete(f.old.shift()!);
    const accessToken = newToken(ACCESS_PREFIX);
    const refreshToken = newToken(REFRESH_PREFIX);
    f.refresh = { hash: tokenHash(refreshToken), exp: now + REFRESH_TTL_MS };
    this.refresh.set(f.refresh.hash, f.id);
    f.access.push({ hash: tokenHash(accessToken), exp: now + ACCESS_TTL_MS });
    this.access.set(tokenHash(accessToken), f.id);
    while (f.access.length > MAX_ACCESS) this.access.delete(f.access.shift()!.hash);
    f.lastUsed = now;
    this.save(now);
    return { ok: true, issued: { accessToken, refreshToken, expiresIn: ACCESS_TTL_MS / 1000, scope: f.scope, family: f } };
  }

  /** RFC 7009: a refresh token signs its family out; an access token stops working by itself. Unknown: nothing. */
  revokeToken(token: string, now = Date.now()): void {
    const hash = tokenHash(token);
    const fam = this.refresh.get(hash) ?? this.old.get(hash);
    if (fam) {
      this.drop(fam);
      this.save(now);
      return;
    }
    const id = this.access.get(hash);
    const f = id ? this.families.get(id) : undefined;
    if (!f) return;
    f.access = f.access.filter((a) => a.hash !== hash);
    this.access.delete(hash);
    this.save(now);
  }

  /** One sign-in (an authorization code was used twice). */
  revokeFamily(id: string, now = Date.now()): void {
    if (!this.families.has(id)) return;
    this.drop(id);
    this.save(now);
  }

  /** Disconnect on the page: every sign-in of one web app. */
  revokeClient(clientId: string, now = Date.now()): void {
    for (const f of this.list()) if (f.clientId === clientId) this.drop(f.id);
    this.save(now);
  }

  /** Disconnect all: every web app. */
  revokeAll(now = Date.now()): void {
    for (const f of this.list()) this.drop(f.id);
    this.save(now);
  }
}
