// Your accounts (Google, Microsoft): setup inputs, sign-in, tokens and the calendar lookup for meeting names.
// Electron-free apart from what's passed in, so it's unit-tested. Work happens only when a button is clicked or a
// meeting recording stops (never on the dictation path, never on a timer).
//
// Setup inputs it reads, so it works the moment the owner adds them:
// - Google: the Google Cloud "Desktop app" OAuth client file, copied into userData as google-client.json by
//   "Choose client file" (or dropped there by hand).
// - Microsoft: IT's Application (client) ID and Directory (tenant) ID, in Settings (microsoftClientId/TenantId).
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  ACCOUNT_FEATURES,
  ACCOUNT_MESSAGES,
  cleanMicrosoftId,
  wantedFeatures,
  type AccountFeature,
  type AccountId,
  type AccountResult,
  type AccountSwitch,
  type MailHit,
  type MailSearchResult,
  type AccountsView,
  type AccountView,
} from '../../shared/accounts';
import type { MeetingMeta } from '../../shared/meetings';
import type { Settings } from '../../shared/settings';
import { writeFileAtomic } from '../fs-atomic';
import type { CalendarMatch } from '../meetings/controller';
import { fetchEvents, pickEvent, WINDOW_MS } from './calendar';
import { MAIL_SOURCES, mergeHits, searchGmail, searchOutlook, searchWords } from './mail';
import {
  LoopbackListener,
  OAuthError,
  authUrl,
  exchangeCode,
  featuresFromScopes,
  newState,
  pkcePair,
  refreshTokens,
  scopesFor,
  type ClientInfo,
  type FetchLike,
} from './oauth';
import type { TokenStore } from './token-store';

export const GOOGLE_CLIENT_FILE = 'google-client.json';
/** The whole calendar lookup for one meeting, both accounts together. */
export const LOOKUP_TIMEOUT_MS = 10_000;

/** A Google "Desktop app" client file -> client ID and secret, or null if it's another kind of file. */
export function parseGoogleClientFile(text: string): ClientInfo | null {
  try {
    const raw = JSON.parse(text) as { installed?: { client_id?: unknown; client_secret?: unknown } };
    const c = raw.installed;
    if (!c || typeof c.client_id !== 'string' || !/^[\w.-]+\.apps\.googleusercontent\.com$/.test(c.client_id)) return null;
    return { clientId: c.client_id, clientSecret: typeof c.client_secret === 'string' ? c.client_secret : undefined };
  } catch {
    return null;
  }
}

export interface AccountsServiceDeps {
  store: { get(): Settings; update(patch: Partial<Settings>): unknown };
  tokens: TokenStore;
  /** userData: where google-client.json lives. */
  dir: string;
  fetch: FetchLike;
  /** Opens the sign-in page in the default browser. */
  openBrowser(url: string): Promise<void>;
  /** The file picker for the Google client file: its text, or null when cancelled. */
  chooseFile(): Promise<string | null>;
  onChanged(): void;
  now?(): number;
  /** Drive save's last failure, for the row. */
  driveError?(): string | null;
}

function plainError(err: unknown): string {
  if (err instanceof OAuthError) {
    if (err.code === 'invalid_grant') return 'the sign-in expired or was removed. Sign in again.';
    if (err.code === 'invalid_client' || err.code === 'unauthorized_client') return 'the client file or IDs were refused. Check the setup.';
    return err.code;
  }
  const m = err instanceof Error ? err.message : String(err);
  if (m === 'cancelled') return 'cancelled.';
  if (m === 'timed out') return 'took longer than 5 minutes.';
  if (m === 'access_denied') return 'you said no on the sign-in page.';
  return m.slice(0, 120);
}

export class AccountsService {
  private readonly pending = new Map<AccountId, LoopbackListener>();
  private readonly errors = new Map<AccountId, string>();
  private readonly now: () => number;

  constructor(private readonly deps: AccountsServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  private get googleFile(): string {
    return path.join(this.deps.dir, GOOGLE_CLIENT_FILE);
  }

  client(id: AccountId): ClientInfo | null {
    if (id === 'google') {
      if (!existsSync(this.googleFile)) return null;
      try {
        return parseGoogleClientFile(readFileSync(this.googleFile, 'utf8'));
      } catch {
        return null;
      }
    }
    const s = this.deps.store.get();
    return s.microsoftClientId && s.microsoftTenantId ? { clientId: s.microsoftClientId, tenant: s.microsoftTenantId } : null;
  }

  private account(id: AccountId): AccountView {
    const saved = this.deps.tokens.get(id);
    return {
      id,
      setUp: this.client(id) !== null,
      signedIn: saved !== null,
      who: saved?.who ?? null,
      granted: saved?.granted ?? [],
      signingIn: this.pending.has(id),
      error: this.errors.get(id) ?? null,
    };
  }

  view(): AccountsView {
    const s = this.deps.store.get();
    return {
      calendarNames: s.calendarNamesEnabled,
      mailSearch: s.mailSearchEnabled,
      driveSave: s.driveSaveEnabled,
      driveError: s.driveSaveEnabled ? (this.deps.driveError?.() ?? null) : null,
      microsoftClientId: s.microsoftClientId,
      microsoftTenantId: s.microsoftTenantId,
      accounts: [this.account('google'), this.account('microsoft')],
    };
  }

  setSwitch(which: AccountSwitch, on: boolean): AccountsView {
    const key = ({ calendarNames: 'calendarNamesEnabled', mailSearch: 'mailSearchEnabled', driveSave: 'driveSaveEnabled' } as const)[which];
    if (key) this.deps.store.update({ [key]: on === true });
    return this.view();
  }

  /** Mail search: emails about a meeting, from every account that allowed mail. Read-only. */
  async searchMail(meta: Pick<MeetingMeta, 'title' | 'defaultTitle' | 'startedAt'>): Promise<MailSearchResult> {
    if (!this.deps.store.get().mailSearchEnabled) return { ok: false, message: ACCOUNT_MESSAGES.mailNoAccount };
    const words = searchWords(meta.title);
    if (meta.defaultTitle || !words.length) return { ok: false, message: ACCOUNT_MESSAGES.mailNeedsTitle };
    const at = Date.parse(meta.startedAt);
    if (!Number.isFinite(at)) return { ok: false, message: ACCOUNT_MESSAGES.mailNeedsTitle };
    const lists: MailHit[][] = [];
    const failed: AccountId[] = [];
    let asked = 0;
    for (const id of MAIL_SOURCES) {
      try {
        const token = await this.accessToken(id, 'mail');
        if (!token) continue;
        asked++;
        lists.push(id === 'google' ? await searchGmail(this.deps.fetch, token, words, at, 15_000) : await searchOutlook(this.deps.fetch, token, words, at, 15_000));
      } catch (err) {
        failed.push(id);
        console.warn(`[mail] ${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!asked && !failed.length) return { ok: false, message: ACCOUNT_MESSAGES.mailNoAccount };
    return { ok: true, hits: mergeHits(lists), failed };
  }

  /** Signs in (or again, to allow more): asks for what's already allowed plus what the switches need. */
  async signIn(id: AccountId): Promise<AccountResult> {
    const client = this.client(id);
    if (!client) return { ok: false, message: id === 'google' ? ACCOUNT_MESSAGES.googleSetup : ACCOUNT_MESSAGES.microsoftSetup, view: this.view() };
    this.pending.get(id)?.cancel();
    const saved = this.deps.tokens.get(id);
    const features = [...new Set<AccountFeature>([...(saved?.granted ?? []), ...wantedFeatures(this.view(), id)])];
    if (!features.length) features.push('calendar');
    const scopes = scopesFor(id, features);
    const state = newState();
    const listener = new LoopbackListener(id === 'google' ? '127.0.0.1' : 'localhost', state);
    this.pending.set(id, listener);
    this.errors.delete(id);
    this.deps.onChanged();
    let failed: string | null = 'unknown';
    try {
      const redirectUri = await listener.start();
      const { verifier, challenge } = pkcePair();
      await this.deps.openBrowser(authUrl(id, client, { redirectUri, scopes, state, challenge }));
      const { code } = await listener.result;
      const t = await exchangeCode(this.deps.fetch, id, client, { code, verifier, redirectUri, scopes }, this.now());
      const refreshToken = t.refreshToken ?? saved?.refreshToken;
      if (!refreshToken) throw new Error('no refresh token came back');
      this.deps.tokens.set(id, {
        refreshToken,
        accessToken: t.accessToken,
        expiresAt: t.expiresAt,
        scope: t.scope,
        granted: featuresFromScopes(id, t.scope).filter((f) => ACCOUNT_FEATURES[id].includes(f)),
        who: t.who ?? saved?.who ?? null,
      });
      console.log(`[accounts] ${id}: signed in (${featuresFromScopes(id, t.scope).join(', ') || 'no features'})`);
      failed = null;
    } catch (err) {
      failed = plainError(err);
      if (failed !== 'cancelled.') this.errors.set(id, failed);
      console.warn(`[accounts] ${id}: sign-in didn't finish: ${failed}`);
    } finally {
      listener.cancel();
      if (this.pending.get(id) === listener) this.pending.delete(id);
      this.deps.onChanged();
    }
    return failed === null ? { ok: true, view: this.view() } : { ok: false, message: failed === 'cancelled.' ? '' : `Sign-in didn't finish: ${failed}`, view: this.view() };
  }

  cancel(id: AccountId): AccountsView {
    this.pending.get(id)?.cancel();
    return this.view();
  }

  async signOut(id: AccountId): Promise<AccountsView> {
    const saved = this.deps.tokens.get(id);
    this.deps.tokens.remove(id);
    this.errors.delete(id);
    // Google: also tell Google to drop the sign-in (best effort; the tokens are already gone from this PC).
    if (id === 'google' && saved) {
      await this.deps
        .fetch('https://oauth2.googleapis.com/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: saved.refreshToken }).toString(),
          signal: AbortSignal.timeout(10_000),
        })
        .catch(() => undefined);
    }
    console.log(`[accounts] ${id}: signed out`);
    this.deps.onChanged();
    return this.view();
  }

  async chooseGoogleFile(): Promise<AccountResult> {
    const text = await this.deps.chooseFile();
    if (text === null) return { ok: false, message: '', view: this.view() };
    const client = parseGoogleClientFile(text);
    if (!client) return { ok: false, message: ACCOUNT_MESSAGES.badClientFile, view: this.view() };
    writeFileAtomic(this.googleFile, text);
    this.errors.delete('google');
    this.deps.onChanged();
    return { ok: true, view: this.view() };
  }

  setMicrosoftIds(clientId: unknown, tenantId: unknown): AccountResult {
    const c = cleanMicrosoftId(clientId, 'client');
    const t = cleanMicrosoftId(tenantId, 'tenant');
    if (!c || !t) return { ok: false, message: ACCOUNT_MESSAGES.badIds, view: this.view() };
    const s = this.deps.store.get();
    // New IDs mean a different app registration: the old sign-in no longer fits.
    if (s.microsoftClientId !== c || s.microsoftTenantId !== t) this.deps.tokens.remove('microsoft');
    this.deps.store.update({ microsoftClientId: c, microsoftTenantId: t });
    this.errors.delete('microsoft');
    this.deps.onChanged();
    return { ok: true, view: this.view() };
  }

  /** A fresh access token for a feature, refreshing it if it's about to run out; null if not signed in for it. */
  async accessToken(id: AccountId, feature: AccountFeature): Promise<string | null> {
    const saved = this.deps.tokens.get(id);
    const client = this.client(id);
    if (!saved || !client || !saved.granted.includes(feature)) return null;
    if (saved.accessToken && saved.expiresAt - 60_000 > this.now()) return saved.accessToken;
    try {
      const t = await refreshTokens(this.deps.fetch, id, client, saved.refreshToken, saved.scope.split(/\s+/).filter(Boolean), this.now());
      this.deps.tokens.set(id, { ...saved, accessToken: t.accessToken, expiresAt: t.expiresAt, refreshToken: t.refreshToken ?? saved.refreshToken });
      return t.accessToken;
    } catch (err) {
      const message = plainError(err);
      this.errors.set(id, message);
      // The provider took the sign-in back: forget it, so the row says "Not signed in".
      if (err instanceof OAuthError && err.code === 'invalid_grant') this.deps.tokens.remove(id);
      this.deps.onChanged();
      throw new Error(`${id} sign-in: ${message}`);
    }
  }

  /** Calendar names: the event at the time of this recording, from Google first, then Outlook. */
  async calendarName(meta: Pick<MeetingMeta, 'startedAt' | 'endedAt' | 'durationMs'>): Promise<CalendarMatch | null> {
    if (!this.deps.store.get().calendarNamesEnabled) return null;
    const start = Date.parse(meta.startedAt);
    if (!Number.isFinite(start)) return null;
    const ended = meta.endedAt ? Date.parse(meta.endedAt) : NaN;
    const end = Number.isFinite(ended) ? ended : start + Math.max(0, meta.durationMs);
    const deadline = this.now() + LOOKUP_TIMEOUT_MS;
    for (const id of ['google', 'microsoft'] as const) {
      const left = deadline - this.now();
      if (left <= 0) break;
      try {
        const token = await this.accessToken(id, 'calendar');
        if (!token) continue;
        const events = await fetchEvents(this.deps.fetch, id, token, start - WINDOW_MS, end + WINDOW_MS, Math.max(1000, deadline - this.now()));
        const e = pickEvent(events, start, end);
        if (e) {
          if (this.errors.get(id)) {
            this.errors.delete(id);
            this.deps.onChanged();
          }
          return { title: e.title, attendees: e.attendees, source: id };
        }
      } catch (err) {
        console.warn(`[calendar] ${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return null;
  }
}
