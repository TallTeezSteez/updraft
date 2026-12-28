import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings';
import { isMailLink } from '../shared/accounts';
import type { MeetingMeta } from '../shared/meetings';
import { normalizeSettings } from '../main/settings';
import { DriveSaver, driveFileName } from '../main/accounts/drive';
import { gmailQuery, mergeHits, searchWords, senderName } from '../main/accounts/mail';
import { scopesFor, type FetchLike } from '../main/accounts/oauth';
import { AccountsService } from '../main/accounts/service';
import { TokenStore } from '../main/accounts/token-store';
import type { Cipher } from '../main/history/cipher';
import { tempDir } from './helpers';

const cipher: Cipher = { available: () => true, encrypt: (t) => Buffer.from(t), decrypt: (b) => b.toString() };
type Call = { url: string; method: string; body?: string; headers: Record<string, string> };

test('mail and Drive: off by default; scopes are read-only mail and drive.file (only files Updraft made)', () => {
  assert.equal(DEFAULT_SETTINGS.mailSearchEnabled, false);
  assert.equal(DEFAULT_SETTINGS.driveSaveEnabled, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, mailSearchEnabled: 1 as unknown as boolean }).mailSearchEnabled, false);
  const g = scopesFor('google', ['calendar', 'mail', 'drive']);
  assert.ok(g.includes('https://www.googleapis.com/auth/gmail.readonly'));
  assert.ok(g.includes('https://www.googleapis.com/auth/drive.file'));
  assert.ok(scopesFor('microsoft', ['mail']).includes('https://graph.microsoft.com/Mail.Read'));
  for (const s of [...g, ...scopesFor('microsoft', ['calendar', 'mail', 'drive'])]) {
    assert.doesNotMatch(s, /send|compose|modify|ReadWrite|mail\.google\.com|auth\/drive$|insert/i, s);
  }
  assert.equal(isMailLink('https://mail.google.com/mail/u/0/#all/abc'), true);
  assert.equal(isMailLink('https://outlook.office365.com/owa/?ItemID=1'), true);
  assert.equal(isMailLink('https://evil.example.com/mail.google.com'), false);
  assert.equal(isMailLink('file:///C:/x'), false);
});

test('mail: search words, Gmail query, sender names only, newest first', () => {
  assert.deepEqual(searchWords('Teams meeting'), []);
  assert.deepEqual(searchWords('Smith job: Daikin install'), ['smith', 'job', 'daikin', 'install']);
  const q = gmailQuery(['daikin'], Date.parse('2026-11-13T15:00:00Z'));
  assert.match(q, /^"daikin" after:2026\/11\/6 before:2026\/11\/21$/);
  assert.equal(senderName('"Jane Smith" <jane@x.com>'), 'Jane Smith');
  assert.equal(senderName('jane@x.com'), 'jane');
  const hits = mergeHits([
    [{ source: 'google', subject: 'a', from: 'A', at: '2026-11-10T00:00:00.000Z', preview: '', link: '' }],
    [{ source: 'microsoft', subject: 'b', from: 'B', at: '2026-11-12T00:00:00.000Z', preview: '', link: '' }, { source: 'microsoft', subject: 'bad', from: '', at: '', preview: '', link: '' }],
  ]);
  assert.deepEqual(hits.map((h) => h.subject), ['b', 'a']);
});

function signedInService(dir: string, settings: Partial<Settings>, fetchFn: FetchLike) {
  let s: Settings = { ...DEFAULT_SETTINGS, ...settings };
  const tokens = new TokenStore(dir, cipher);
  writeFileSync(path.join(dir, 'google-client.json'), JSON.stringify({ installed: { client_id: '1-a.apps.googleusercontent.com', client_secret: 'x' } }));
  tokens.set('google', { refreshToken: 'r', accessToken: 'at', expiresAt: Date.now() + 3_600_000, scope: '', granted: ['calendar', 'mail', 'drive'], who: 'me@example.com' });
  return new AccountsService({ store: { get: () => s, update: (p) => (s = { ...s, ...p }) }, tokens, dir, fetch: fetchFn, openBrowser: async () => {}, chooseFile: async () => null, onChanged: () => {} });
}

test('mail: searchMail asks Gmail read-only and keeps only subject, sender name, time, preview and link', async (t) => {
  const calls: Call[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers });
    const json = (v: unknown) => ({ ok: true, status: 200, json: async () => v });
    if (url.includes('/messages?')) return json({ messages: [{ id: 'm1', threadId: 't1' }] });
    if (url.includes('/messages/m1?')) {
      return json({
        threadId: 't1',
        internalDate: String(Date.parse('2026-11-12T10:00:00Z')),
        snippet: 'Here is the quote for the Daikin install',
        payload: { headers: [{ name: 'Subject', value: 'Smith job quote' }, { name: 'From', value: 'Jake <jake@x.com>' }], body: { data: 'SECRET BODY' } },
      });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const service = signedInService(tempDir(t), { mailSearchEnabled: true }, fetchFn);
  const meta = { title: 'Smith job Daikin install', defaultTitle: false, startedAt: '2026-11-13T15:00:00Z' };
  const r = await service.searchMail(meta);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.hits, [{ source: 'google', subject: 'Smith job quote', from: 'Jake', at: '2026-11-12T10:00:00.000Z', preview: 'Here is the quote for the Daikin install', link: 'https://mail.google.com/mail/u/0/#all/t1' }]);
  assert.doesNotMatch(JSON.stringify(r), /jake@x\.com|SECRET/);
  assert.ok(calls.every((c) => c.method === 'GET'), 'read-only: GETs only');
  assert.ok(calls.every((c) => c.headers.Authorization === 'Bearer at'));
  // Off, or a meeting still on its automatic name: no search at all.
  const before = calls.length;
  assert.equal((await service.searchMail({ ...meta, defaultTitle: true })).ok, false);
  service.setSwitch('mailSearch', false);
  assert.equal((await service.searchMail(meta)).ok, false);
  assert.equal(calls.length, before);
});

test('Drive save: queues after a meeting, makes the folder once, uploads notes.md (never my-notes), then updates its own file', async (t) => {
  const dir = tempDir(t);
  const meetingDir = path.join(dir, 'meetings', '2026-11-13 15-00 Smith job');
  mkdirSync(meetingDir, { recursive: true });
  writeFileSync(path.join(meetingDir, 'notes.md'), '# Smith job\n\nSummary here.\n');
  writeFileSync(path.join(meetingDir, 'my-notes.md'), 'PRIVATE');
  const calls: Call[] = [];
  let n = 0;
  const fetchFn: FetchLike = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body, headers: init.headers });
    return { ok: true, status: 200, json: async () => ({ id: `id-${++n}` }) };
  };
  let on = true;
  const drive = new DriveSaver({ settings: () => ({ driveSaveEnabled: on }), token: async () => 'tok', fetch: fetchFn, dir, onChanged: () => {} });
  const meta = { title: 'Smith job', startedAt: '2026-11-13T15:00:00' } as MeetingMeta;
  await drive.hook.onSaved(meetingDir, meta);
  await drive.idle();
  assert.equal(drive.lastError, null);
  assert.equal(calls.length, 2);
  assert.match(calls[0].body!, /"application\/vnd.google-apps.folder"/);
  assert.match(calls[1].url, /upload\/drive\/v3\/files\?uploadType=multipart$/);
  assert.match(calls[1].body!, /"name":"2026-11-13 Smith job.md".*"parents":\["id-1"\]/);
  assert.match(calls[1].body!, /Summary here/);
  assert.doesNotMatch(calls.map((c) => c.body).join(''), /PRIVATE/);
  // Saved again (renamed, notes rewritten): its own file is updated, no new folder.
  await drive.hook.onSaved(meetingDir, { ...meta, title: 'Smith job v2' });
  await drive.idle();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].method, 'PATCH');
  assert.match(calls[2].url, /files\/id-2\?uploadType=multipart/);
  // Off: nothing happens.
  on = false;
  await drive.hook.onSaved(meetingDir, meta);
  await drive.idle();
  assert.equal(calls.length, 3);
  assert.equal(driveFileName({ title: 'A/B: c', startedAt: '2026-01-02T03:00:00' }).startsWith('2026-01-02 '), true);
});

test('Drive save: no Drive sign-in is a short error for the row, never thrown into the meetings pipeline', async (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, 'notes.md'), 'x');
  const drive = new DriveSaver({ settings: () => ({ driveSaveEnabled: true }), token: async () => null, fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }), dir, onChanged: () => {} });
  await drive.hook.onSaved(dir, { title: 't', startedAt: '2026-11-13T15:00:00Z' } as MeetingMeta);
  await drive.idle();
  assert.match(drive.lastError ?? '', /not signed in/);
});
