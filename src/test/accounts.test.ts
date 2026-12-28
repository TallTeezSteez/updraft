import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { MeetingsState } from '../shared/meetings';
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings';
import { accountRow, cleanMicrosoftId, wantedFeatures, type AccountView } from '../shared/accounts';
import { normalizeSettings } from '../main/settings';
import { googleEvents, outlookEvents, pickEvent, type CalendarEvent } from '../main/accounts/calendar';
import { authUrl, featuresFromScopes, scopesFor, whoFromIdToken, type FetchLike } from '../main/accounts/oauth';
import { AccountsService, GOOGLE_CLIENT_FILE, parseGoogleClientFile } from '../main/accounts/service';
import { TOKENS_FILE, TokenStore } from '../main/accounts/token-store';
import { MeetingController } from '../main/meetings/controller';
import { listMeetings } from '../main/meetings/library';
import type { Cipher } from '../main/history/cipher';
import { FakeAudio, FakeEngine, FakeNotes, fakeConvert, settings, tempDir, tone } from './helpers';

const fakeCipher: Cipher = {
  available: () => true,
  encrypt: (t) => Buffer.from(`enc:${Buffer.from(t).toString('base64')}`),
  decrypt: (b) => Buffer.from(b.toString().slice(4), 'base64').toString(),
};

const GOOGLE_FILE = JSON.stringify({ installed: { client_id: '123-abc.apps.googleusercontent.com', client_secret: 'GOCSPX-test', redirect_uris: ['http://localhost'] } });
const MS_CLIENT = '11111111-2222-3333-4444-555555555555';
const MS_TENANT = '66666666-7777-8888-9999-000000000000';

const base: AccountView = { id: 'google', setUp: true, signedIn: false, who: null, granted: [], signingIn: false, error: null };

// ---- Settings ----

test('accounts: calendar names are off by default and the Microsoft IDs must look like IDs', () => {
  assert.equal(DEFAULT_SETTINGS.calendarNamesEnabled, false);
  assert.equal(DEFAULT_SETTINGS.microsoftClientId, null);
  const s = normalizeSettings({ ...DEFAULT_SETTINGS, calendarNamesEnabled: 'yes' as unknown as boolean, microsoftClientId: 'not an id', microsoftTenantId: 'Contoso.onmicrosoft.com' });
  assert.equal(s.calendarNamesEnabled, false);
  assert.equal(s.microsoftClientId, null);
  assert.equal(s.microsoftTenantId, 'contoso.onmicrosoft.com');
  assert.equal(cleanMicrosoftId(MS_CLIENT.toUpperCase(), 'client'), MS_CLIENT);
  assert.equal(cleanMicrosoftId('contoso.com', 'client'), null, 'a client ID is always a GUID');
});

// ---- Rows ----

test('accounts: rows show waiting-for-setup, sign in, signing in, signed in and missing permissions', () => {
  assert.match(accountRow({ ...base, setUp: false }, []).status, /Waiting for setup: pick the Google Cloud client file/);
  assert.deepEqual(accountRow({ ...base, setUp: false }, []).buttons.map((b) => b.action), ['choose-file']);
  assert.match(accountRow({ ...base, id: 'microsoft', setUp: false }, []).status, /client ID and tenant ID/);
  assert.deepEqual(accountRow({ ...base, id: 'microsoft', setUp: false }, []).buttons.map((b) => b.action), ['set-up']);
  assert.deepEqual(accountRow(base, []).buttons.map((b) => b.action), ['sign-in', 'choose-file']);
  assert.deepEqual(accountRow({ ...base, signingIn: true }, []).buttons.map((b) => b.action), ['cancel']);
  const signed = { ...base, signedIn: true, who: 'me@example.com', granted: ['calendar' as const] };
  assert.equal(accountRow(signed, ['calendar']).status, 'Signed in as me@example.com. Can read: calendar.');
  assert.match(accountRow({ ...signed, granted: [] }, ['calendar']).status, /Sign in again to allow calendar/);
  assert.equal(accountRow({ ...base, error: 'cancelled.' }, []).failed, true);
  assert.deepEqual(wantedFeatures({ calendarNames: true, mailSearch: false, driveSave: false }, 'microsoft'), ['calendar']);
  assert.deepEqual(wantedFeatures({ calendarNames: false, mailSearch: false, driveSave: false }, 'google'), []);
  assert.deepEqual(wantedFeatures({ calendarNames: false, mailSearch: true, driveSave: true }, 'microsoft'), ['mail'], 'no Drive for Microsoft');
});

// ---- Sign-in pieces ----

test('accounts: scopes are read-only (plus sign-in basics), and PKCE goes in the sign-in address', () => {
  const g = scopesFor('google', ['calendar']);
  assert.deepEqual(g, ['openid', 'email', 'https://www.googleapis.com/auth/calendar.events.readonly']);
  const m = scopesFor('microsoft', ['calendar']);
  assert.ok(m.includes('https://graph.microsoft.com/Calendars.Read') && m.includes('offline_access'));
  for (const s of [...g, ...m]) assert.doesNotMatch(s, /send|write|ReadWrite|modify|compose|\/calendar$|mail\.google\.com/i, s);
  assert.deepEqual(featuresFromScopes('microsoft', 'openid Calendars.Read offline_access'), ['calendar']);
  const u = new URL(authUrl('microsoft', { clientId: MS_CLIENT, tenant: MS_TENANT }, { redirectUri: 'http://localhost:5000/', scopes: m, state: 's1', challenge: 'c1' }));
  assert.equal(u.origin + u.pathname, `https://login.microsoftonline.com/${MS_TENANT}/oauth2/v2.0/authorize`);
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('state'), 's1');
  assert.equal(u.searchParams.get('client_secret'), null);
  const idToken = `x.${Buffer.from(JSON.stringify({ email: 'me@example.com' })).toString('base64url')}.y`;
  assert.equal(whoFromIdToken(idToken), 'me@example.com');
  assert.equal(whoFromIdToken('garbage'), null);
});

test('accounts: only a Google "Desktop app" client file is accepted', () => {
  assert.deepEqual(parseGoogleClientFile(GOOGLE_FILE), { clientId: '123-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-test' });
  assert.equal(parseGoogleClientFile(JSON.stringify({ web: { client_id: '1.apps.googleusercontent.com' } })), null);
  assert.equal(parseGoogleClientFile('not json'), null);
});

test('accounts: tokens are saved encrypted and Sign out removes them', (t) => {
  const dir = tempDir(t);
  const store = new TokenStore(dir, fakeCipher);
  store.set('google', { refreshToken: 'r-secret', accessToken: 'a', expiresAt: 1, scope: '', granted: ['calendar'], who: null });
  const raw = readFileSync(path.join(dir, TOKENS_FILE), 'utf8');
  assert.doesNotMatch(raw, /r-secret/);
  assert.equal(new TokenStore(dir, fakeCipher).get('google')?.refreshToken, 'r-secret');
  store.remove('google');
  assert.equal(existsSync(path.join(dir, TOKENS_FILE)), false);
});

// ---- Calendar ----

const HOUR = 3_600_000;
const T0 = Date.parse('2026-11-13T15:00:00Z');
const ev = (title: string, start: number, end: number, extra: Partial<CalendarEvent> = {}): CalendarEvent => ({ title, start, end, allDay: false, skipped: false, attendees: [], ...extra });

test('calendar: picks the event that overlaps the recording most; skips all-day, cancelled, declined and tiny overlaps', () => {
  const rec = { start: T0 + 2 * 60_000, end: T0 + 50 * 60_000 };
  const events = [
    ev('All hands', T0 - 8 * HOUR, T0 + 8 * HOUR, { allDay: true }),
    ev('Declined', T0, T0 + HOUR, { skipped: true }),
    ev('Before', T0 - HOUR, T0 + 3 * 60_000),
    ev('Install huddle', T0, T0 + HOUR),
    ev('Lunch', T0 + 45 * 60_000, T0 + 2 * HOUR),
  ];
  assert.equal(pickEvent(events, rec.start, rec.end)?.title, 'Install huddle');
  assert.equal(pickEvent([ev('Before', T0 - HOUR, T0 + 3 * 60_000)], rec.start, rec.end), null, 'a 1-minute overlap is not enough');
  assert.equal(pickEvent([], rec.start, rec.end), null);
});

test('calendar: names only, never emails; rooms and you are left out', () => {
  const g = googleEvents({
    items: [
      {
        summary: 'Install huddle',
        status: 'confirmed',
        start: { dateTime: '2026-11-13T15:00:00Z' },
        end: { dateTime: '2026-11-13T16:00:00Z' },
        attendees: [
          { email: 'me@x.com', displayName: 'Me', self: true },
          { email: 'jp@x.com', displayName: 'JP' },
          { email: 'room@x.com', displayName: 'Room 1', resource: true },
          { email: 'noname@x.com' },
          { displayName: 'weird@x.com' },
        ],
      },
      { summary: 'Skipped', status: 'confirmed', start: { dateTime: '2026-11-13T15:00:00Z' }, end: { dateTime: '2026-11-13T16:00:00Z' }, attendees: [{ self: true, responseStatus: 'declined' }] },
    ],
  });
  assert.deepEqual(g[0].attendees, ['JP']);
  assert.equal(g[0].start, T0);
  assert.equal(g[1].skipped, true);
  const o = outlookEvents({
    value: [
      {
        subject: 'Weekly review',
        start: { dateTime: '2026-11-13T15:00:00.0000000', timeZone: 'UTC' },
        end: { dateTime: '2026-11-13T16:00:00.0000000', timeZone: 'UTC' },
        isAllDay: false,
        isCancelled: false,
        responseStatus: { response: 'accepted' },
        attendees: [
          { type: 'required', emailAddress: { name: 'Richard', address: 'r@x.com' } },
          { type: 'resource', emailAddress: { name: 'Board room', address: 'b@x.com' } },
          { type: 'optional', emailAddress: { name: 'trevor@x.com', address: 'trevor@x.com' } },
        ],
      },
    ],
  });
  assert.deepEqual(o[0].attendees, ['Richard']);
  assert.equal(o[0].start, T0, 'Graph UTC times without a zone mark are read as UTC');
  assert.doesNotMatch(JSON.stringify([g, o]), /@x\.com/);
});

// ---- The service, end to end with a fake Google ----

function fakeFetch(log: { url: string; body?: string; headers: Record<string, string> }[], calendar: unknown): FetchLike {
  return async (url, init) => {
    log.push({ url, body: init.body, headers: init.headers });
    const json = (v: unknown, status = 200) => ({ ok: status < 400, status, json: async () => v });
    if (url === 'https://oauth2.googleapis.com/token') {
      const idToken = `x.${Buffer.from(JSON.stringify({ email: 'jamie@example.com' })).toString('base64url')}.y`;
      return json({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, scope: 'openid email https://www.googleapis.com/auth/calendar.events.readonly', id_token: idToken });
    }
    if (url.startsWith('https://www.googleapis.com/calendar/v3/')) return json(calendar);
    return json({ error: 'not_found' }, 404);
  };
}

function settingsStore(patch: Partial<Settings> = {}) {
  let s: Settings = { ...DEFAULT_SETTINGS, ...patch };
  return { get: () => s, update: (p: Partial<Settings>) => (s = { ...s, ...p }) };
}

test('accounts service: waits for setup, signs in through the browser with PKCE, then names a meeting from Google Calendar', async (t) => {
  const dir = tempDir(t);
  const log: { url: string; body?: string; headers: Record<string, string> }[] = [];
  const calendar = { items: [{ summary: 'Install huddle', status: 'confirmed', start: { dateTime: '2026-11-13T15:00:00Z' }, end: { dateTime: '2026-11-13T16:00:00Z' }, attendees: [{ displayName: 'JP', email: 'jp@x.com' }] }] };
  const store = settingsStore();
  let changed = 0;
  const service = new AccountsService({
    store,
    tokens: new TokenStore(dir, fakeCipher),
    dir,
    fetch: fakeFetch(log, calendar),
    // The "browser": follows the sign-in address straight back to the loopback answer with a code.
    openBrowser: async (url) => {
      const u = new URL(url);
      assert.equal(u.searchParams.get('access_type'), 'offline');
      const back = new URL(u.searchParams.get('redirect_uri')!);
      assert.equal(back.hostname, '127.0.0.1');
      back.searchParams.set('code', 'code-1');
      back.searchParams.set('state', u.searchParams.get('state')!);
      const page = await fetch(back);
      assert.match(await page.text(), /Signed in/);
    },
    chooseFile: async () => GOOGLE_FILE,
    onChanged: () => changed++,
  });
  // Nothing set up yet.
  assert.equal(service.view().accounts[0].setUp, false);
  assert.equal((await service.signIn('google')).ok, false);
  const meta = { startedAt: '2026-11-13T15:02:00Z', endedAt: '2026-11-13T15:50:00Z', durationMs: 48 * 60_000 };
  assert.equal(await service.calendarName(meta), null, 'switch off');
  // Pick the client file, sign in.
  assert.equal((await service.chooseGoogleFile()).ok, true);
  assert.ok(existsSync(path.join(dir, GOOGLE_CLIENT_FILE)));
  store.update({ calendarNamesEnabled: true });
  const r = await service.signIn('google');
  assert.equal(r.ok, true, r.ok ? '' : r.message);
  const g = r.view.accounts[0];
  assert.deepEqual([g.signedIn, g.who, g.granted], [true, 'jamie@example.com', ['calendar']]);
  const tokenCall = new URLSearchParams(log.find((l) => l.url.endsWith('/token'))!.body);
  assert.equal(tokenCall.get('grant_type'), 'authorization_code');
  assert.ok((tokenCall.get('code_verifier') ?? '').length >= 43, 'PKCE verifier sent');
  assert.ok(changed > 0);
  // The lookup.
  const match = await service.calendarName(meta);
  assert.deepEqual(match, { title: 'Install huddle', attendees: ['JP'], source: 'google' });
  const call = log.find((l) => l.url.startsWith('https://www.googleapis.com/calendar/v3/'))!;
  assert.equal(call.headers.Authorization, 'Bearer at-1');
  // Sign out forgets the tokens.
  await service.signOut('google');
  assert.equal(service.view().accounts[0].signedIn, false);
  assert.equal(await service.calendarName(meta), null);
});

test('accounts service: Microsoft waits for IT IDs; new IDs drop the old sign-in', (t) => {
  const dir = tempDir(t);
  const store = settingsStore();
  const tokens = new TokenStore(dir, fakeCipher);
  const service = new AccountsService({ store, tokens, dir, fetch: fakeFetch([], {}), openBrowser: async () => {}, chooseFile: async () => null, onChanged: () => {} });
  assert.equal(service.view().accounts[1].setUp, false);
  assert.equal(service.setMicrosoftIds('nope', MS_TENANT).ok, false);
  assert.equal(service.setMicrosoftIds(MS_CLIENT, MS_TENANT).ok, true);
  assert.equal(service.view().accounts[1].setUp, true);
  tokens.set('microsoft', { refreshToken: 'r', accessToken: null, expiresAt: 0, scope: '', granted: ['calendar'], who: null });
  service.setMicrosoftIds(MS_CLIENT, MS_TENANT);
  assert.ok(tokens.get('microsoft'), 'same IDs keep the sign-in');
  service.setMicrosoftIds('aaaaaaaa-2222-3333-4444-555555555555', MS_TENANT);
  assert.equal(tokens.get('microsoft'), null);
});

test('accounts service: a sign-in can be cancelled', async (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, GOOGLE_CLIENT_FILE), GOOGLE_FILE);
  let service: AccountsService | null = null;
  service = new AccountsService({
    store: settingsStore(),
    tokens: new TokenStore(dir, fakeCipher),
    dir,
    fetch: fakeFetch([], {}),
    openBrowser: async () => {
      setTimeout(() => service!.cancel('google'), 10);
    },
    chooseFile: async () => null,
    onChanged: () => {},
  });
  const r = await service.signIn('google');
  assert.equal(r.ok, false);
  assert.equal(r.view.accounts[0].signingIn, false);
  assert.equal(r.view.accounts[0].error, null, 'cancel is not an error');
});

// ---- The meetings pipeline ----

test('meetings: a recording on its automatic name takes the calendar name and invited names', async (t) => {
  const root = tempDir(t);
  const audio = new FakeAudio();
  let idle: () => void = () => {};
  const asked: string[] = [];
  const controller = new MeetingController({
    audio,
    convertImport: fakeConvert,
    createEngine: () => new FakeEngine(),
    notes: new FakeNotes(),
    settings: () => settings({}),
    root: () => root,
    systemAudio: true,
    calendarName: async (meta) => {
      asked.push(meta.title);
      return { title: 'Install huddle: Smith job', attendees: ['JP', 'Richard'], source: 'microsoft' };
    },
    onState: (s: MeetingsState) => {
      if (!s.job && s.queued === 0 && !s.recording) idle();
    },
    onListChanged: () => {},
  });
  await controller.start('Teams');
  audio.play({ you: tone(10), them: tone(10) });
  const done = new Promise<void>((r) => (idle = r));
  await controller.stop();
  await done;
  const [m] = listMeetings(root);
  assert.deepEqual(asked, ['Teams meeting']);
  assert.equal(m.title, 'Install huddle: Smith job', 'the calendar name wins over the notes name');
  assert.equal(m.status, 'done', m.error ?? '');
  const notes = readFileSync(path.join(root, m.id, 'notes.md'), 'utf8');
  assert.match(notes, /\*\*Invited:\*\* JP, Richard/);
  assert.match(readFileSync(path.join(root, m.id, 'transcript.md'), 'utf8'), /^# Install huddle: Smith job\n/);
});

test('meetings: no calendar match (or a failed lookup) keeps the old flow', async (t) => {
  const root = tempDir(t);
  const audio = new FakeAudio();
  let idle: () => void = () => {};
  const controller = new MeetingController({
    audio,
    convertImport: fakeConvert,
    createEngine: () => new FakeEngine(),
    notes: new FakeNotes(),
    settings: () => settings({}),
    root: () => root,
    systemAudio: true,
    calendarName: async () => {
      throw new Error('offline');
    },
    onState: (s: MeetingsState) => {
      if (!s.job && s.queued === 0 && !s.recording) idle();
    },
    onListChanged: () => {},
  });
  await controller.start('Teams');
  audio.play({ you: tone(10), them: tone(10) });
  const done = new Promise<void>((r) => (idle = r));
  await controller.stop();
  await done;
  const [m] = listMeetings(root);
  assert.equal(m.status, 'done', m.error ?? '');
  assert.equal(m.title, 'Install schedule review', 'the notes still name it');
});
