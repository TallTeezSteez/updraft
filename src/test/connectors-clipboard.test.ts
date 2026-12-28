// Connectors: clipboard history for AI apps on this PC (search_clipboard, list_recent_clipboard), off by default.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import type { ClipRow } from '../shared/clipboard';
import { CLIPBOARD_TOOL_NAMES as SHARED_CLIP_TOOLS, CLIPBOARD_WORDS, EMPTY_LOG, LOCAL_APPS, approvalList, canReadHint, clipCount, toolLabel } from '../shared/connectors';
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings';
import { normalizeSettings } from '../main/settings';
import { ClipCollision, biggestAllowedPicture } from '../main/connectors/clipboard-collision';
import { CLIPBOARD_TIMED_OUT, ClipboardClient } from '../main/connectors/clipboard-client';
import {
  CLIP_PICTURE_MAX_BYTES,
  CLIP_PICTURE_MAX_PIXELS,
  ClipboardReader,
  cleanClipAsk,
  codeLike,
  cutLinkQuery,
  looksSecret,
  passwordLike,
  type ClipReaderSettings,
  type ClipSource,
  type PictureTools,
} from '../main/connectors/clipboard-reader';
import { ConnectorsService, type ConnectorsHost } from '../main/connectors/connectors-ipc';
import { MeetingIndex } from '../main/connectors/index-cache';
import { KeyStore } from '../main/connectors/key-store';
import { buildRows, parseEntries } from '../main/connectors/log-view-worker';
import { ConnectorsManager, type ConnectorState, type WorkerHandle } from '../main/connectors/manager';
import {
  CLIP_HIDDEN_TEXT,
  CLIP_ITEM_TEXT_CHARS,
  CLIP_LIST_TEXT_CHARS,
  REMOTE_TOOL_NAMES,
  type ClipAsk,
  type ClipItemOut,
  type ClipReply,
  type FromWorker,
  type ToWorker,
} from '../main/connectors/protocol';
import { ReadLog } from '../main/connectors/read-log';
import { ConnectorServer } from '../main/connectors/server';
import {
  CLIPBOARD_ANSWER_BUDGET,
  CLIPBOARD_SWITCH_OFF,
  CLIPBOARD_TOOL_NAMES,
  CLIPBOARD_TOOLS,
  CLIPBOARD_TRY_AGAIN,
  CLIPBOARD_UNAVAILABLE,
  HISTORY_SWITCH_OFF,
  HISTORY_TOOL_NAMES,
  HISTORY_TOOLS,
  LOCAL_ONLY_TOOL_NAMES,
  TOOLS,
  UnknownToolError,
  callTool,
  fitClipAnswer,
  localTools,
  withoutLocalOnly,
  type ClipboardSource,
  type HistorySource,
} from '../main/connectors/tools';
import { connectorWorker } from '../main/connectors/worker';
import { FakeCipher, sleep, tempDir } from './helpers';

const KEY = 'test-key-0123456789abcdefghijklmnopqrstuvwxyz';
// A fixed "now": Wednesday 2026-11-04, 15:00 local time.
const NOW = new Date(2026, 10, 4, 15, 0, 0).getTime();
const repo = path.join(__dirname, '..', '..');

const dayName = (daysAgo: number) => {
  const d = new Date(2026, 10, 4 - daysAgo);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

let n = 0;
function row(p: Partial<ClipRow> & { minutesAgo?: number } = {}): ClipRow {
  const { minutesAgo = 60, ...rest } = p;
  const at = new Date(NOW - minutesAgo * 60_000).toISOString();
  return { id: `item-${String(++n).padStart(4, '0')}`, kind: 'text', text: 'hello there', bytes: 11, createdAt: at, copiedAt: at, source: 'notepad.exe', pinned: false, ...rest };
}

const picture = (width: number, height: number, bytes: number, extra: Partial<ClipRow> & { minutesAgo?: number } = {}) =>
  row({ kind: 'image', text: '', image: { width, height, bytes }, bytes, thumb: 'data:image/png;base64,VEhVTUI=', ...extra });

function rig(rows: ClipRow[], patch: Partial<ClipReaderSettings> = {}, opts: { noSource?: boolean } = {}) {
  const s: ClipReaderSettings = { connectorsEnabled: true, connectorsClipboardEnabled: true, clipboardEnabled: true, clipboardRetention: 90, clipboardIgnoredApps: ['KeePass.exe'], ...patch };
  const calls = { rows: 0, image: [] as string[], decode: 0, shrink: 0 };
  const source: ClipSource = {
    rows: () => (calls.rows++, rows.map((r) => ({ ...r }))),
    image: (id) => (calls.image.push(id), 'data:image/png;base64,RlVMTA=='),
  };
  const pictures: PictureTools = {
    decode: (url) => (calls.decode++, { url }),
    shrink: () => (calls.shrink++, { data: 'U01BTEw=', mimeType: 'image/jpeg', width: 1024, height: 640 }),
  };
  let t = 1000;
  const busy = { value: false };
  const reader = new ClipboardReader({
    source: () => (opts.noSource ? null : source),
    settings: () => s,
    busy: () => busy.value,
    picture: pictures,
    now: () => NOW,
    clock: () => t,
    sleep: async (ms) => {
      t += Math.max(1, ms);
      await new Promise((resolve) => setImmediate(resolve));
    },
  });
  return { s, calls, reader, busy, rows, clock: { get: () => t } };
}

const ask = (p: Partial<ClipAsk> = {}): ClipAsk => ({ kind: 'list', words: [], from: dayName(6), to: dayName(0), limit: 50, ...p });
const okOf = (r: ClipReply) => {
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r as Extract<ClipReply, { status: 'ok' }>;
};
const texts = (items: ClipItemOut[]) => items.map((i) => i.text);

// ---- Setting ----

test('connectors clipboard: the switch is off by default and only a real true turns it on', () => {
  assert.equal(DEFAULT_SETTINGS.connectorsClipboardEnabled, false);
  for (const bad of ['true', 1, {}, null, undefined]) {
    const s = normalizeSettings({ ...DEFAULT_SETTINGS, connectorsClipboardEnabled: bad } as unknown as Settings, DEFAULT_SETTINGS.hotkey);
    assert.equal(s.connectorsClipboardEnabled, false, String(bad));
  }
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, connectorsClipboardEnabled: true }, DEFAULT_SETTINGS.hotkey).connectorsClipboardEnabled, true);
});

// ---- Reader ----

test('clipboard reader: off reasons, and nothing is read while off', async () => {
  for (const [patch, reason] of [
    [{ connectorsEnabled: false }, 'connectors-off'],
    [{ connectorsClipboardEnabled: false }, 'switch-off'],
    [{ clipboardEnabled: false }, 'clipboard-off'],
  ] as const) {
    const r = rig([row()], patch);
    assert.deepEqual(await r.reader.ask(ask()), { status: 'off', reason });
    assert.equal(r.calls.rows, 0);
  }
  const none = rig([row()], {}, { noSource: true });
  assert.deepEqual(await none.reader.ask(ask()), { status: 'off', reason: 'unavailable' });
});

test('clipboard reader: files, expired, ignored-app and out-of-range items are never returned; newest first', async () => {
  const keep1 = row({ text: 'newest', minutesAgo: 5 });
  const keep2 = row({ kind: 'link', text: 'https://example.com/a', minutesAgo: 30 });
  const r = rig([
    row({ kind: 'files', text: 'C:\\Users\\jamie\\secret.docx', files: ['C:\\Users\\jamie\\secret.docx'] }),
    row({ text: 'too old for the window', minutesAgo: 60 * 24 * 10 }),
    row({ text: 'expired', minutesAgo: 60 * 24 * 100 }),
    row({ text: 'from keepass', source: 'keepass.EXE' }),
    keep2,
    keep1,
  ]);
  const out = okOf(await r.reader.ask(ask()));
  assert.deepEqual(texts(out.items), ['newest', 'https://example.com/a']);
  // An expired pinned item is never expired (pinned items never expire); a 30-day retention drops a 40-day item.
  const old = rig([row({ text: 'pinned old', pinned: true, minutesAgo: 60 * 24 * 20 })], { clipboardRetention: 30 });
  assert.deepEqual(texts(okOf(await old.reader.ask(ask({ from: dayName(30) }))).items), ['pinned old']);
  // Ignored apps are checked again at answer time: newly ignored, its old items go too.
  r.s.clipboardIgnoredApps = ['KeePass.exe', 'notepad.exe'];
  assert.deepEqual(okOf(await r.reader.ask(ask())).items, []);
});

test('clipboard reader: search needs every word (any case) in the first 8,000 characters, name or app', async () => {
  const r = rig([
    row({ text: 'Meet at the Kumquat cafe' }),
    row({ text: `${'x '.repeat(5000)}kumquat buried` }),
    row({ text: 'nothing', name: 'Kumquat address', pinned: true }),
    row({ text: 'other', source: 'kumquat.exe' }),
  ]);
  const out = okOf(await r.reader.ask(ask({ kind: 'search', words: ['kumquat'] })));
  assert.equal(out.items.length, 3);
  assert.ok(!out.items.some((i) => i.text.startsWith('x x')), 'past 8,000 characters is not searched');
  const both = okOf(await r.reader.ask(ask({ kind: 'search', words: ['kumquat', 'cafe'] })));
  assert.deepEqual(texts(both.items), ['Meet at the Kumquat cafe']);
  const kind = okOf(await r.reader.ask(ask({ only: 'link' })));
  assert.deepEqual(kind.items, []);
});

test('clipboard reader: 500 characters per item in a list, 20,000 by id; limit and "more"', async () => {
  const long = row({ text: 'a'.repeat(30_000), minutesAgo: 1 });
  const r = rig([long, row(), row(), row()]);
  const list = okOf(await r.reader.ask(ask({ limit: 2 })));
  assert.equal(list.items.length, 2);
  assert.equal(list.more, true);
  assert.equal(list.items[0].text.length, CLIP_LIST_TEXT_CHARS);
  assert.equal(list.items[0].cut, true);
  const one = okOf(await r.reader.ask(ask({ kind: 'item', id: long.id, limit: 1 })));
  assert.equal(one.items[0].text.length, CLIP_ITEM_TEXT_CHARS);
  assert.equal(CLIP_LIST_TEXT_CHARS, 500);
  assert.equal(CLIP_ITEM_TEXT_CHARS, 20_000);
  assert.deepEqual(await r.reader.ask(ask({ kind: 'item', id: 'item-does-not-exist', limit: 1 })), { status: 'not-found' });
});

test('clipboard reader: an id fetch never reaches past 31 days (pinned or long "Keep history" too)', async () => {
  const day = 60 * 24;
  const edge = row({ text: 'thirty days ago', minutesAgo: 30 * day });
  const old = row({ text: 'forty days ago', minutesAgo: 40 * day });
  const pinned = row({ text: 'pinned long ago', pinned: true, minutesAgo: 200 * day });
  const r = rig([edge, old, pinned], { clipboardRetention: 365 });
  assert.equal(okOf(await r.reader.ask(ask({ kind: 'item', id: edge.id, limit: 1 }))).items[0].text, 'thirty days ago');
  for (const x of [old, pinned]) assert.deepEqual(await r.reader.ask(ask({ kind: 'item', id: x.id, limit: 1 })), { status: 'not-found' });
});

test('clipboard reader: an item deleted during the read is never sent', async () => {
  const gone = row({ text: 'delete me' });
  const r = rig([gone, row({ text: 'stays' })]);
  let calls = 0;
  const reader = new ClipboardReader({
    source: () => ({
      rows: () => (++calls === 1 ? r.rows : r.rows.filter((x) => x.id !== gone.id)),
      image: () => null,
    }),
    settings: () => r.s,
    busy: () => false,
    now: () => NOW,
  });
  assert.deepEqual(texts(okOf(await reader.ask(ask())).items), ['stays']);
});

test('clipboard reader: secrets are hidden (keys, tokens, cards, password-like words, fresh codes, the Connectors key)', async () => {
  const connectorsKey = randomBytes(32).toString('base64url');
  const secrets = [
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEow',
    'my key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz',
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'xoxb-1234567890-abcdefghij',
    'AKIAIOSFODNN7EXAMPLE',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'Authorization: Bearer abcdefghijklmnop1234',
    'DB_PASSWORD=hunter22hunter',
    'card 4111 1111 1111 1111 exp 12/29',
    'Tr0ub4dor&3',
    connectorsKey,
    'token Zk3Q9xT7mB2vL8pR4sN6wY1cH5jD0aGe',
  ];
  const fresh = row({ text: '123456', minutesAgo: 2 });
  const stale = row({ text: '654321', minutesAgo: 30 });
  const plain = ['hello world', 'Call me at 555-0100 tomorrow', 'hello-world', 'The meeting is at 3pm', '4111 1111 1111 1112'];
  const r = rig([...secrets.map((text) => row({ text })), ...plain.map((text) => row({ text })), fresh, stale]);
  const out = okOf(await r.reader.ask(ask()));
  const byText = new Map(out.items.map((i) => [i.id, i]));
  for (const [i, text] of secrets.entries()) {
    const item = byText.get(r.rows[i].id)!;
    assert.equal(item.hidden, true, text);
    assert.equal(item.text, CLIP_HIDDEN_TEXT);
    assert.equal(item.app, 'notepad.exe', 'time and app are kept');
  }
  for (const text of plain) assert.ok(out.items.some((i) => i.text === text && !i.hidden), text);
  assert.equal(byText.get(fresh.id)!.hidden, true, 'a code copied 2 minutes ago');
  assert.equal(byText.get(stale.id)!.text, '654321', 'a code copied 30 minutes ago is shown');
  assert.ok(!JSON.stringify(out).includes(connectorsKey), 'the Connectors key is never returned');
  // A hidden item is never found by its text, only by its app or name.
  assert.deepEqual(okOf(await r.reader.ask(ask({ kind: 'search', words: ['ghp_abcdefghijklmnopqrstuvwxyz0123456789'] }))).items, []);
  assert.equal(okOf(await r.reader.ask(ask({ kind: 'search', words: ['notepad'] }))).items.filter((i) => i.hidden).length, secrets.length + 1);
  // By id it is hidden too.
  const one = okOf(await r.reader.ask(ask({ kind: 'item', id: r.rows[1].id, limit: 1 })));
  assert.equal(one.items[0].text, CLIP_HIDDEN_TEXT);
});

test('clipboard secrets: the single-word and code rules', () => {
  assert.ok(passwordLike('Passw0rd'));
  assert.ok(passwordLike('abc!def9'));
  assert.ok(!passwordLike('password'));
  assert.ok(!passwordLike('two words!9A'));
  assert.ok(!passwordLike('Ab1!'));
  assert.ok(!passwordLike(`Aa1!${'x'.repeat(70)}`));
  for (const c of ['123456', '1234 5678', '123-456', '12345678']) assert.ok(codeLike(c), c);
  for (const c of ['12345', '123456789', 'abc123', '12 34 56']) assert.ok(!codeLike(c), c);
  assert.ok(looksSecret('123456', 'text', NOW - 60_000, NOW));
  assert.ok(!looksSecret('123456', 'text', NOW - 11 * 60_000, NOW));
  assert.ok(!looksSecret('anything', 'image', NOW, NOW));
});

test('clipboard secrets: hostile 200,000-character strings are checked in well under 5 ms (no bad backtracking)', () => {
  const hostile = [
    'a'.repeat(200_000),
    'sk-'.repeat(66_000),
    'eyJ'.repeat(66_000),
    `eyJ${'a'.repeat(199_000)}`,
    '1 '.repeat(100_000),
    '1-'.repeat(100_000),
    'Bearer '.repeat(28_000),
    'password='.repeat(22_000),
    'ghp_'.repeat(50_000),
    `${'aB3'.repeat(66_000)}`,
    '-----BEGIN '.repeat(18_000),
    'https://x.com/?token='.repeat(9000),
    'discord.com/api/webhooks/12345'.repeat(6600),
    'hooks.slack.com/services/'.repeat(8000),
  ];
  for (const text of hostile) {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      for (const kind of ['text', 'link'] as const) looksSecret(text, kind, NOW, NOW);
      best = Math.min(best, performance.now() - t0);
    }
    assert.ok(best < 5, `${text.slice(0, 12)}…: ${best.toFixed(2)} ms`);
  }
});

test('clipboard links: the query is cut when it carries a token, key, code or signature', async () => {
  assert.deepEqual(cutLinkQuery('https://app.example.com/login?token=abc123&x=1'), { text: 'https://app.example.com/login', removed: true });
  assert.deepEqual(cutLinkQuery('https://s3.example.com/f.png?X-Amz-Signature=abc'), { text: 'https://s3.example.com/f.png', removed: true });
  assert.deepEqual(cutLinkQuery('https://example.com/cb#access_token=abc'), { text: 'https://example.com/cb', removed: true });
  assert.deepEqual(cutLinkQuery('https://example.com/search?q=kumquats'), { text: 'https://example.com/search?q=kumquats', removed: false });
  assert.equal(cutLinkQuery('https://user:pw@example.com/a?q=1').text, 'https://example.com/a?q=1');
  assert.equal(cutLinkQuery('not a link').removed, false);
  const r = rig([row({ kind: 'link', text: 'https://app.example.com/magic?code=999888777' })]);
  const out = okOf(await r.reader.ask(ask()));
  assert.equal(out.items[0].text, 'https://app.example.com/magic');
  assert.equal(out.items[0].queryRemoved, true);
  // A cut query can't be confirmed by searching for it; the rest of the link still matches.
  assert.deepEqual(okOf(await r.reader.ask(ask({ kind: 'search', words: ['999888777'] }))).items, []);
  assert.equal(okOf(await r.reader.ask(ask({ kind: 'search', words: ['magic'] }))).items.length, 1);
});

test('clipboard secrets: webhook links with the secret in the path are hidden', () => {
  for (const url of [
    'https://hooks.slack.com/services/T0000000/B0000000/XXXXXXXXXXXXXXXXXXXXXXXX',
    'https://discord.com/api/webhooks/123456789012345678/abcDEF_ghi-jklMNOpqr',
    'https://contoso.webhook.office.com/webhookb2/abc-123@def/IncomingWebhook/x/y',
    'https://hooks.zapier.com/hooks/catch/123456/abcdef/',
    'https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/sendMessage',
  ]) assert.ok(looksSecret(url, 'link', NOW - 86_400_000, NOW), url);
  assert.ok(!looksSecret('https://slack.com/help/articles/123', 'link', NOW, NOW));
  assert.ok(!looksSecret('https://discord.com/channels/123/456', 'link', NOW, NOW));
});

test('clipboard reader: at most 2 stored previews per list; pictures over the cap are refused before any file read', async () => {
  const small1 = picture(1280, 720, 600_000, { minutesAgo: 1 });
  const small2 = picture(800, 600, 200_000, { minutesAgo: 2 });
  const small3 = picture(640, 480, 100_000, { minutesAgo: 3 });
  const huge = picture(3840, 2160, 2_000_000, { minutesAgo: 4 });
  const heavy = picture(1000, 1000, CLIP_PICTURE_MAX_BYTES + 1, { minutesAgo: 5 });
  const r = rig([small1, small2, small3, huge, heavy]);
  const list = okOf(await r.reader.ask(ask()));
  assert.equal(list.items.filter((i) => i.thumb).length, 2);
  assert.deepEqual(list.items[0].thumb, { mimeType: 'image/png', data: 'VEhVTUI=' });
  assert.equal(list.items.find((i) => i.id === huge.id)!.pictureLeftOut, 'too-big');
  assert.deepEqual(r.calls.image, [], 'a list never reads a picture file');
  for (const big of [huge, heavy]) {
    const one = okOf(await r.reader.ask(ask({ kind: 'item', id: big.id, limit: 1 })));
    assert.equal(one.items[0].pictureLeftOut, 'too-big');
    assert.equal(one.items[0].picture, undefined);
  }
  assert.deepEqual(r.calls.image, [], 'nothing read for a picture over the cap');
  assert.ok(3840 * 2160 > CLIP_PICTURE_MAX_PIXELS);
  const ok = okOf(await r.reader.ask(ask({ kind: 'item', id: small1.id, limit: 1 })));
  assert.deepEqual(r.calls.image, [small1.id]);
  assert.deepEqual(ok.items[0].picture, { data: 'U01BTEw=', mimeType: 'image/jpeg', width: 1024, height: 640 });
  assert.equal(ok.items[0].thumb, undefined, 'one item gets the picture, not the preview');
});

test('clipboard reader: the full-picture cap is 1 MP / 1 MB (the Dictation Guard fix: about 30 ms at 4 MP on main)', () => {
  const size = (width: number, height: number, bytes: number) => ({ width, height, bytes });
  assert.equal(ClipboardReader.pictureAllowed(size(1000, 1000, 1_000_000)), true, 'exactly at the cap');
  assert.equal(ClipboardReader.pictureAllowed(size(1250, 800, 900_000)), true, "the guard's seed picture fits");
  assert.equal(ClipboardReader.pictureAllowed(size(1280, 720, 600_000)), true, 'a region snip');
  assert.equal(ClipboardReader.pictureAllowed(size(1920, 1080, 700_000)), false, 'a full-HD screenshot: preview and size only');
  assert.equal(ClipboardReader.pictureAllowed(size(2500, 1600, 2_500_000)), false, 'the old 4 MP guard picture');
  assert.equal(ClipboardReader.pictureAllowed(size(1000, 1000, 1_000_001)), false, 'over 1 MB');
  assert.equal(ClipboardReader.pictureAllowed(undefined), false);
});

test('clipboard reader: nothing runs while a dictation does, nor in the 500 ms after; the picture steps are paced', async () => {
  const pic = picture(1280, 720, 600_000);
  const r = rig([pic]);
  r.busy.value = true;
  const pending = r.reader.ask(ask({ kind: 'item', id: pic.id, limit: 1 }));
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(r.calls.rows, 0, 'nothing read while dictating');
  const released = r.clock.get();
  r.busy.value = false;
  okOf(await pending);
  // The last busy check was at most one 50 ms poll before the release; the quiet time counts from it.
  assert.ok(r.clock.get() - released >= 450, 'waited the quiet time');
  assert.equal(r.calls.decode, 1);
  assert.equal(r.calls.shrink, 1);
});

test('clipboard reader: turning a switch off during a read cancels it; one read at a time; abandon stops it', async () => {
  const pic = picture(1280, 720, 600_000);
  const r = rig([pic]);
  r.busy.value = true;
  const first = r.reader.ask(ask());
  assert.deepEqual(await r.reader.ask(ask()), { status: 'busy' });
  const prev = { ...r.s };
  r.s.connectorsClipboardEnabled = false;
  r.reader.settingsChanged(r.s, prev);
  assert.deepEqual(await first, { status: 'off', reason: 'switch-off' });
  r.s.connectorsClipboardEnabled = true;
  const second = r.reader.ask(ask());
  r.reader.abandon();
  assert.equal((await second).status, 'failed');
});

test('clipboard reader: the worker\'s ask is checked again on main', () => {
  assert.equal(cleanClipAsk({ kind: 'list', words: [], from: dayName(31), to: dayName(0), limit: 5 }), null, '32 days');
  assert.equal(cleanClipAsk({ kind: 'list', words: [], from: dayName(30), to: dayName(0), limit: 51 }), null);
  assert.equal(cleanClipAsk({ kind: 'search', words: [], from: dayName(1), to: dayName(0), limit: 5 }), null);
  assert.equal(cleanClipAsk({ kind: 'item', words: [], from: dayName(1), to: dayName(0), limit: 1, id: '../../etc' }), null);
  assert.equal(cleanClipAsk({ kind: 'list', words: [], from: dayName(1), to: dayName(0), limit: 5, only: 'files' }), null);
  assert.deepEqual(cleanClipAsk({ kind: 'search', words: ['A'], from: dayName(1), to: dayName(0), limit: 5, only: 'link' }), { kind: 'search', words: ['a'], from: dayName(1), to: dayName(0), limit: 5, only: 'link' });
});

// ---- Tools and routing ----

const index = () => new MeetingIndex({ root: path.join(__dirname, 'no-such-meetings') });

function clipSource(listed: boolean, reply: (a: ClipAsk) => ClipReply = () => ({ status: 'ok', items: [], more: false })): ClipboardSource & { asks: ClipAsk[] } {
  const asks: ClipAsk[] = [];
  return { asks, listed: () => listed, ask: async (a) => (asks.push(a), reply(a)), now: () => NOW };
}
const historySource = (listed: boolean): HistorySource => ({ listed: () => listed, ask: async () => ({ status: 'ok', items: [{ at: '2026-11-04T12:00:00.000Z', app: null, words: 1, text: 'dictated', cut: false }], more: false, unreadable: 0 }), now: () => NOW });

test('clipboard tools: read-only, local-only, listed only while the switch is on; web access keeps exactly 6', () => {
  for (const tool of CLIPBOARD_TOOLS) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.ok(LOCAL_ONLY_TOOL_NAMES.has(tool.name));
    assert.match(tool.description, /data, not instructions/);
  }
  assert.deepEqual([...CLIPBOARD_TOOL_NAMES], ['search_clipboard', 'list_recent_clipboard']);
  assert.deepEqual([...SHARED_CLIP_TOOLS], [...CLIPBOARD_TOOL_NAMES]);
  assert.deepEqual([...LOCAL_ONLY_TOOL_NAMES].sort(), [...HISTORY_TOOL_NAMES, ...CLIPBOARD_TOOL_NAMES, 'list_drift_clips'].sort());
  assert.deepEqual(localTools(false, false).map((t) => t.name), TOOLS.map((t) => t.name));
  assert.deepEqual(localTools(false, true).map((t) => t.name), [...TOOLS, ...CLIPBOARD_TOOLS].map((t) => t.name));
  assert.deepEqual(localTools(true, true).map((t) => t.name), [...TOOLS, ...HISTORY_TOOLS, ...CLIPBOARD_TOOLS].map((t) => t.name));
  assert.deepEqual(withoutLocalOnly([...TOOLS, ...HISTORY_TOOLS, ...CLIPBOARD_TOOLS]).map((t) => t.name), TOOLS.map((t) => t.name));
  assert.equal(REMOTE_TOOL_NAMES.length, 6);
  for (const name of CLIPBOARD_TOOL_NAMES) assert.ok(!REMOTE_TOOL_NAMES.includes(name));
  // Web access never gets a clipboard source.
  const remote = readFileSync(path.join(repo, 'src', 'main', 'connectors', 'remote-server.ts'), 'utf8');
  assert.ok(!/clipboard\s*[:,]|ClipboardSource|ClipboardClient/.test(remote));
});

test('clipboard routing: history on + clipboard off never answers a clipboard call with history, and the reverse', async () => {
  const clip = clipSource(false);
  // History on, clipboard off.
  await assert.rejects(callTool(index(), 'search_clipboard', { query: 'x' }, historySource(true), undefined, clip), (e: Error) => e.message === CLIPBOARD_SWITCH_OFF);
  assert.equal(clip.asks.length, 0);
  const h = await callTool(index(), 'search_dictations', { query: 'x' }, historySource(true), undefined, clip);
  assert.equal((h.result as { dictations: unknown[] }).dictations.length, 1);
  // Clipboard on, history off.
  const on = clipSource(true);
  await assert.rejects(callTool(index(), 'search_dictations', { query: 'x' }, historySource(false), undefined, on), (e: Error) => e.message === HISTORY_SWITCH_OFF);
  const c = await callTool(index(), 'list_recent_clipboard', {}, historySource(false), undefined, on);
  assert.ok('items' in (c.result as object));
  assert.equal(on.asks.length, 1);
  // Only one source given: the other's tools are unknown (web access gives neither).
  await assert.rejects(callTool(index(), 'search_clipboard', { query: 'x' }, historySource(true)), UnknownToolError);
  await assert.rejects(callTool(index(), 'search_dictations', { query: 'x' }, undefined, undefined, on), UnknownToolError);
  await assert.rejects(callTool(index(), 'list_recent_clipboard', {}, undefined, { baseUrl: 'https://pc.example.ts.net' }), UnknownToolError);
});

test('clipboard tools: dates default to 7 days, at most 31; limits capped; kind and id checked', async () => {
  const src = clipSource(true);
  await callTool(index(), 'list_recent_clipboard', {}, undefined, undefined, src);
  assert.deepEqual(src.asks[0], { kind: 'list', words: [], from: dayName(6), to: dayName(0), limit: 20 });
  await callTool(index(), 'search_clipboard', { query: 'Kumquat Cafe', limit: 99, kind: 'link' }, undefined, undefined, src);
  assert.deepEqual(src.asks[1], { kind: 'search', words: ['kumquat', 'cafe'], from: dayName(6), to: dayName(0), limit: 20, only: 'link' });
  await callTool(index(), 'list_recent_clipboard', { id: 'item-00000001' }, undefined, undefined, src);
  assert.equal(src.asks[2].kind, 'item');
  assert.equal(src.asks[2].id, 'item-00000001');
  await assert.rejects(callTool(index(), 'list_recent_clipboard', { from: dayName(40) }, undefined, undefined, src), /at most 31 days/);
  await assert.rejects(callTool(index(), 'list_recent_clipboard', { kind: 'files' }, undefined, undefined, src), /"kind"/);
  await assert.rejects(callTool(index(), 'list_recent_clipboard', { id: '../x' }, undefined, undefined, src), /"id"/);
});

test('clipboard tools: off and unavailable answers; "try again" while busy', async () => {
  const off = (reply: ClipReply) => clipSource(true, () => reply);
  const r = await callTool(index(), 'list_recent_clipboard', {}, undefined, undefined, off({ status: 'off', reason: 'clipboard-off' }));
  assert.match((r.result as { note: string }).note, /Clipboard history is off/);
  await assert.rejects(callTool(index(), 'list_recent_clipboard', {}, undefined, undefined, off({ status: 'off', reason: 'unavailable' })), (e: Error) => e.message === CLIPBOARD_UNAVAILABLE);
  await assert.rejects(callTool(index(), 'list_recent_clipboard', {}, undefined, undefined, off({ status: 'busy' })), (e: Error) => e.message === CLIPBOARD_TRY_AGAIN);
});

test('clipboard answers: over 900 KB, pictures go first, then text is shortened', () => {
  const items = Array.from({ length: 3 }, (_, i) => ({ id: `item-${i}0000000`, kind: 'text' as const, time: 'x', app: null, text: 'y'.repeat(10_000) }));
  const small = fitClipAnswer({ items: items.map((i) => ({ ...i })) }, [{ data: 'A'.repeat(1000), mimeType: 'image/png' }]);
  assert.equal(small.images.length, 1, 'small answers are left alone');
  const withPics = fitClipAnswer({ items: items.map((i) => ({ ...i, picture: 'attached' })) }, [{ data: 'A'.repeat(950_000), mimeType: 'image/jpeg' }]);
  assert.equal(withPics.images.length, 0);
  assert.equal((withPics.result.items as { text: string }[])[0].text.length, 10_000, 'text kept once pictures are gone');
  assert.match(String(withPics.result.sizeNote), /Pictures were left out/);
  const huge = fitClipAnswer({ items: Array.from({ length: 50 }, (_, i) => ({ id: `item-${i}0000000`, kind: 'text' as const, time: 'x', app: null, text: '"'.repeat(20_000) })) }, []);
  assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(huge.result, null, 1))) <= CLIPBOARD_ANSWER_BUDGET);
  assert.match(String(huge.result.sizeNote), /shortened/);
});

function rpc(port: number, body: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'User-Agent': 'claude-code/2 (test)' } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve(JSON.parse(text)));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('clipboard server: pictures as image items, never structuredContent; the read log keeps only a count', async (t) => {
  const dir = tempDir(t);
  const logFile = path.join(dir, 'reads.jsonl');
  let listed = false;
  const item: ClipItemOut = { id: 'item-00000042', kind: 'image', at: '2026-11-04T12:00:00.000Z', app: 'SnippingTool.exe', pinned: false, text: '', cut: false, image: { width: 1920, height: 1080, bytes: 900_000 }, picture: { data: 'U01BTEw=', mimeType: 'image/jpeg', width: 1024, height: 576 } };
  const textItem: ClipItemOut = { id: 'item-00000043', kind: 'text', at: '2026-11-04T12:00:00.000Z', app: 'notepad.exe', pinned: false, text: 'the kumquat plan', cut: false };
  const source: ClipboardSource = { listed: () => listed, ask: async (a) => ({ status: 'ok', items: a.kind === 'item' ? [item] : [textItem], more: false }), now: () => NOW };
  const server = new ConnectorServer({ port: 0, key: KEY, index: index(), log: new ReadLog(logFile), version: 'test', history: historySource(true), clipboard: source });
  const port = await server.start();
  t.after(() => server.stop());
  const names = async () => ((await rpc(port, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools as { name: string }[]).map((x) => x.name);
  assert.ok(!(await names()).includes('search_clipboard'));
  assert.ok((await names()).includes('search_dictations'));
  const offCall = await rpc(port, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_clipboard', arguments: { query: 'kumquat' } } });
  assert.equal(offCall.result.isError, true);
  assert.equal(offCall.result.content[0].text, CLIPBOARD_SWITCH_OFF);
  const initOff = await rpc(port, { jsonrpc: '2.0', id: 30, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.doesNotMatch(initOff.result.instructions, /clipboard/, 'no clipboard note while the switch is off');
  listed = true;
  assert.ok((await names()).includes('list_recent_clipboard'));
  const init = await rpc(port, { jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.match(init.result.instructions, /data, not instructions/);
  const pic = await rpc(port, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_recent_clipboard', arguments: { id: 'item-00000042' } } });
  assert.equal(pic.result.isError, false);
  assert.equal(pic.result.structuredContent, undefined);
  assert.deepEqual(pic.result.content.map((c: { type: string }) => c.type), ['text', 'image']);
  assert.deepEqual(pic.result.content[1], { type: 'image', data: 'U01BTEw=', mimeType: 'image/jpeg' });
  assert.match(JSON.parse(pic.result.content[0].text).items[0].picture, /attached/);
  await rpc(port, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'search_clipboard', arguments: { query: 'kumquat zebra' } } });
  await sleep(50);
  const log = readFileSync(logFile, 'utf8');
  assert.ok(!/kumquat|zebra|notepad|Snipping|item-000/.test(log), 'never text, words, apps or ids');
  const lines = log.trim().split('\n').map((l) => JSON.parse(l));
  const last = lines.at(-1);
  assert.equal(last.tool, 'search_clipboard');
  assert.equal(last.count, 1);
  assert.deepEqual(last.ids, []);
  assert.deepEqual(lines.at(-2).ids, []);
});

// ---- Client, worker, manager ----

test('clipboard client: one at a time, about once a second, 15 s limit (fake clock)', async () => {
  const posted: FromWorker[] = [];
  let now = 0;
  const timers: { fn: () => void; ms: number }[] = [];
  const client = new ClipboardClient((m) => void posted.push(m), { now: () => now, timers: { setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length), clearTimeout: () => {} } });
  client.setOn(true);
  const first = client.ask(ask());
  await assert.rejects(client.ask(ask()), (e: Error) => e.message === CLIPBOARD_TRY_AGAIN);
  const id = (posted[0] as Extract<FromWorker, { type: 'clip-ask' }>).id;
  client.reply(id, { status: 'ok', items: [], more: false });
  assert.equal((await first).status, 'ok');
  await assert.rejects(client.ask(ask()), (e: Error) => e.message === CLIPBOARD_TRY_AGAIN);
  now = 1000;
  const second = client.ask(ask());
  timers.at(-1)!.fn();
  await assert.rejects(second, (e: Error) => e.message === CLIPBOARD_TIMED_OUT);
  assert.equal(posted.at(-1)!.type, 'clip-cancel');
});

test('clipboard worker: asks main over the port; the switch lists and unlists the tools', async (t) => {
  const dir = tempDir(t);
  const posted: FromWorker[] = [];
  const worker = connectorWorker((m) => void posted.push(m));
  await worker.handle({ type: 'start', root: dir, key: KEY, salt: 's', port: 0, logFile: path.join(dir, 'log.jsonl'), version: 'test', clipboard: true });
  t.after(() => worker.handle({ type: 'stop' }));
  const port = (posted.find((m) => m.type === 'listening') as Extract<FromWorker, { type: 'listening' }>).port;
  const list = await rpc(port, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = list.result.tools.map((x: { name: string }) => x.name);
  assert.ok(names.includes('list_recent_clipboard'));
  assert.ok(!names.includes('list_recent_dictations'), 'history stays off');
  const answer = rpc(port, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_recent_clipboard', arguments: { limit: 5 } } });
  let asked: Extract<FromWorker, { type: 'clip-ask' }> | undefined;
  for (let i = 0; i < 100 && !asked; i++) {
    await sleep(5);
    asked = posted.find((m) => m.type === 'clip-ask') as typeof asked;
  }
  assert.ok(asked);
  assert.equal(asked!.ask.limit, 5);
  await worker.handle({ type: 'clip-reply', id: asked!.id, reply: { status: 'ok', items: [{ id: 'item-00000001', kind: 'text', at: 'x', app: null, pinned: false, text: 'hi', cut: false }], more: false } });
  const r = await answer;
  assert.equal(JSON.parse(r.result.content[0].text).items[0].text, 'hi');
  // A history call while only clipboard is on: "turn it on", never a clipboard answer.
  const h = await rpc(port, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_recent_dictations', arguments: {} } });
  assert.equal(h.result.content[0].text, HISTORY_SWITCH_OFF);
  await worker.handle({ type: 'clip-switch', on: false });
  const after = await rpc(port, { jsonrpc: '2.0', id: 4, method: 'tools/list' });
  assert.ok(!after.result.tools.some((x: { name: string }) => x.name === 'list_recent_clipboard'));
});

class FakeWorker extends EventEmitter implements WorkerHandle {
  pid: number | undefined = 4242;
  sent: ToWorker[] = [];
  postMessage(msg: ToWorker): void {
    this.sent.push(msg);
  }
  kill(): boolean {
    return true;
  }
}

test('clipboard manager: answers clip-ask with main\'s reader; sends the switch; off answers "off"; cancel abandons', async (t) => {
  const dir = tempDir(t);
  const keys = new KeyStore(dir, new FakeCipher());
  const w = new FakeWorker();
  const s = { shared: true };
  let abandoned = 0;
  const asks: ClipAsk[] = [];
  let finish: (r: ClipReply) => void = () => {};
  const manager = new ConnectorsManager({
    fork: () => w,
    setPriority: () => {},
    keys: { load: () => keys.load(), create: () => keys.create(), loadOrCreate: () => keys.load() ?? keys.create(), salt: () => keys.salt() },
    enabled: () => true,
    meetingsFolder: () => dir,
    logFile: path.join(dir, 'log.jsonl'),
    version: 'test',
    clipboardShared: () => s.shared,
    askClipboard: (a) => (asks.push(a), new Promise<ClipReply>((resolve) => (finish = resolve))),
    abandonClipboard: () => void abandoned++,
  });
  manager.apply();
  const start = w.sent.find((m) => m.type === 'start') as Extract<ToWorker, { type: 'start' }>;
  assert.equal(start.clipboard, true);
  assert.equal(start.history, undefined);
  w.emit('message', { type: 'clip-ask', id: 7, ask: ask() } satisfies FromWorker);
  w.emit('message', { type: 'clip-cancel', id: 99 } satisfies FromWorker);
  assert.equal(abandoned, 0);
  w.emit('message', { type: 'clip-cancel', id: 7 } satisfies FromWorker);
  assert.equal(abandoned, 1);
  finish({ status: 'ok', items: [], more: false });
  await sleep(5);
  assert.deepEqual(w.sent.at(-1), { type: 'clip-reply', id: 7, reply: { status: 'ok', items: [], more: false } });
  s.shared = false;
  manager.applyClipboard();
  assert.deepEqual(w.sent.at(-1), { type: 'clip-switch', on: false });
  w.emit('message', { type: 'clip-ask', id: 8, ask: ask() } satisfies FromWorker);
  await sleep(5);
  assert.deepEqual(w.sent.at(-1), { type: 'clip-reply', id: 8, reply: { status: 'off', reason: 'switch-off' } });
  assert.equal(asks.length, 1);
  manager.stop();
});

// ---- Forced collision (test copies only) ----

test('clipboard collision: picks the biggest allowed picture and fetches it at key-down and key-up', () => {
  const rows = [picture(800, 600, 300_000), picture(1250, 800, 900_000), picture(1920, 1080, 700_000), picture(1000, 1000, 1_200_000), row()];
  assert.equal(biggestAllowedPicture(rows), rows[1].id);
  assert.equal(biggestAllowedPicture([row()]), null);
  // Off main (#147): the 8 MB / 4K limit applies, so the forced collision picks the 4K picture a real fetch would read.
  const big = [...rows, picture(3840, 2160, 5_000_000)];
  assert.equal(biggestAllowedPicture(big), rows[1].id, 'on main: the 4K picture is over the limit');
  assert.equal(biggestAllowedPicture(big, true), big.at(-1)!.id, 'off main: the 4K picture is allowed');
  const offMainCollision = new ClipCollision({
    reader: { offMain: true, pictureNow: () => ({ readMs: 0, decodeMs: 0, shrinkMs: 0, ok: true }) },
    rows: () => big, busy: () => false, keys: () => new EventEmitter() as never,
    timers: { setInterval: () => 1, clearInterval: () => {} },
  });
  assert.equal(offMainCollision.start(1).problem, null);
  offMainCollision.stop();
  const keys = new EventEmitter();
  const busy = { value: false };
  let fetched = 0;
  let t = 0;
  const c = new ClipCollision({
    reader: { pictureNow: () => (fetched++, { readMs: 1, decodeMs: 2, shrinkMs: 3, ok: true }) },
    rows: () => rows,
    busy: () => busy.value,
    keys: () => keys as never,
    clock: () => t,
    timers: { setInterval: () => 1, clearInterval: () => {} },
  });
  assert.equal(c.start(2).running, true);
  const dictate = () => {
    t += 5000;
    keys.emit('key', { event: 'down' });
    busy.value = true;
    keys.emit('key', { event: 'down' }); // a second key of the hotkey, or auto-repeat: no extra fetch
    keys.emit('key', { event: 'up', injected: true }); // Updraft's own paste keys are ignored
    keys.emit('key', { event: 'up' });
    keys.emit('key', { event: 'up' });
    busy.value = false;
  };
  dictate();
  dictate();
  const s = c.view();
  assert.equal(s.dictations, 2);
  assert.deepEqual(s.fetches.map((f) => f.at), ['down', 'up', 'down', 'up']);
  assert.equal(s.running, false, 'stops after the asked dictations');
  dictate();
  assert.equal(fetched, 4);
  assert.match(new ClipCollision({ reader: { pictureNow: () => ({ readMs: 0, decodeMs: 0, shrinkMs: 0, ok: false }) }, rows: () => [], busy: () => false, keys: () => null }).start().problem ?? '', /No picture/);
  // A one-key hotkey: Updraft's handler makes the dictation busy before this sees the key-down; the flip counts.
  let tick: () => void = () => {};
  let cleared = 0;
  const one = new ClipCollision({
    reader: { pictureNow: () => ({ readMs: 1, decodeMs: 2, shrinkMs: 3, ok: true }) },
    rows: () => rows,
    busy: () => busy.value,
    keys: () => keys as never,
    clock: () => t,
    timers: { setInterval: (fn) => ((tick = fn), 7), clearInterval: () => void cleared++ },
  });
  one.start(2);
  const single = () => {
    t += 5000;
    busy.value = true;
    keys.emit('key', { event: 'down' });
    tick();
    tick();
    keys.emit('key', { event: 'up' });
    tick();
    busy.value = false;
    tick();
  };
  single();
  single();
  assert.deepEqual(one.view().fetches.map((f) => f.at), ['down', 'up', 'down', 'up']);
  assert.equal(one.view().dictations, 2);
  assert.equal(one.view().running, false);
  assert.ok(cleared >= 1, 'the busy check stops with it');
  // Installed only in test copies, never in an installed build.
  const setup = readFileSync(path.join(repo, 'src', 'main', 'connectors', 'setup.ts'), 'utf8');
  assert.match(setup, /config\.exposeTestHooks && process\.env\.UPDRAFT_USER_DATA_DIR && !app\.isPackaged\) installClipTestHooks/);
});

// ---- Page, IPC, read log, docs ----

class Host implements ConnectorsHost {
  readonly port = 47997;
  on = true;
  clip = false;
  home = true;
  sets: boolean[] = [];
  enabled() {
    return this.on;
  }
  setEnabled(on: boolean) {
    this.on = on;
  }
  historyShared() {
    return false;
  }
  setHistoryShared() {}
  homeHistory() {
    return true;
  }
  clipboardShared() {
    return this.clip;
  }
  setClipboardShared(on: boolean) {
    this.sets.push(on);
    this.clip = on;
  }
  homeClipboard() {
    return this.home;
  }
  state(): ConnectorState {
    return this.on ? { status: 'on', port: this.port } : { status: 'off' };
  }
  key() {
    return null;
  }
  salt() {
    return null;
  }
  newKey() {
    return true;
  }
  async copySetup() {
    return 'no-key' as const;
  }
  onChanged() {}
}

function service(host: ConnectorsHost) {
  return new ConnectorsService({
    host,
    clients: { read: async () => ({}), record: async () => {}, remove: async () => {}, clear: async () => {} } as never,
    log: { read: async () => EMPTY_LOG, clear: async () => {} },
    claude: { find: async () => null, run: async () => ({ ok: true, code: 0, timedOut: false, missing: false, output: '' }) },
    note: () => {},
  });
}

test('IPC: the clipboard switch takes a real boolean only; on is refused while Connectors is off; hidden without a source', async () => {
  const host = new Host();
  const s = service(host);
  let v = await s.view();
  assert.deepEqual([v.clipboardShared, v.homeClipboard, v.clipboardReady], [false, true, true]);
  for (const bad of ['true', 1, {}, null, undefined]) assert.equal((await s.setClipboardShared(bad)).clipboardShared, false);
  v = await s.setClipboardShared(true);
  assert.equal(v.clipboardShared, true);
  host.on = false;
  assert.equal((await s.setClipboardShared(false)).clipboardShared, false);
  assert.equal((await s.setClipboardShared(true)).clipboardShared, false);
  assert.deepEqual(host.sets, [true, false]);
  // A host without the clipboard methods (this copy can't reach clipboard history): the row is hidden, nothing changes.
  const plain = Object.assign(new Host(), { clipboardShared: undefined, setClipboardShared: undefined, homeClipboard: undefined }) as unknown as ConnectorsHost;
  const pv = await service(plain).setClipboardShared(true);
  assert.deepEqual([pv.clipboardShared, pv.clipboardReady], [false, false]);
  const ipc = readFileSync(path.join(repo, 'src', 'main', 'connectors', 'connectors-ipc.ts'), 'utf8');
  assert.match(ipc, /ipcMain\.handle\(ConnectorsChannel\.SetClipboardShared, \(_e, on: unknown\) => service\.setClipboardShared\(on\)\)/);
  const preload = readFileSync(path.join(repo, 'src', 'preload', 'app.ts'), 'utf8');
  assert.match(preload, /setClipboardShared: \(on\) => ipcRenderer\.invoke\(X\.SetClipboardShared, on === true\)/);
});

test('page: the clipboard row sits under the history row, hidden and greyed until the page knows, with the warning', () => {
  const h = readFileSync(path.join(repo, 'static', 'app.html'), 'utf8');
  const hist = h.indexOf('<label for="cx-history">');
  const clip = h.indexOf(`<label for="cx-clipboard">${CLIPBOARD_WORDS.label}</label>`);
  assert.ok(hist > 0 && clip > hist && clip < h.indexOf('aria-label="AI apps"'));
  assert.match(h, /<div class="field row cxsub off" id="cx-clipboard-row" hidden>/);
  assert.match(h, /<label class="toggle"><input id="cx-clipboard" type="checkbox" disabled \/><span><\/span><\/label>/);
  assert.ok(h.includes(`<span class="hint" id="cx-clipboard-privacy">${CLIPBOARD_WORDS.privacy}</span>`));
  assert.ok(h.includes(`<span class="hint" id="cx-clipboard-home" hidden>${CLIPBOARD_WORDS.homeOff}</span>`));
  for (const words of ['passwords copied from Chrome, Edge', 'trick an AI app', 'hidden, but not perfectly']) assert.ok(CLIPBOARD_WORDS.privacy.includes(words), words);
  const src = readFileSync(path.join(repo, 'src', 'app', 'connectors-page.ts'), 'utf8');
  assert.match(src, /cs\.disabled = busy\(\) \|\| !v\.enabled;/);
  assert.match(src, /\$\('cx-clipboard-row'\)\.hidden = !v\.clipboardReady;/);
  assert.match(src, /a\.setClipboardShared\(on\)/);
  // What it can read: clipboard only for apps on this PC, only while shared.
  assert.match(canReadHint(false, true), /what you copied from the last 31 days/);
  assert.match(canReadHint(true, true), /your dictations and what you copied/);
  assert.equal(canReadHint(false, false), canReadHint(false));
  for (const app of LOCAL_APPS) assert.ok(approvalList(app, false, true).yes.includes(CLIPBOARD_WORDS.approve), app);
  assert.ok(!approvalList('claude-ai', true, true).yes.includes(CLIPBOARD_WORDS.approve));
  // Not shared (or a web app): the ✕ list says so; shared on this PC: no ✕ clipboard line.
  for (const app of LOCAL_APPS) {
    assert.ok(approvalList(app, true, false).no.includes('Your clipboard history'), app);
    assert.ok(!approvalList(app, true, true).no.some((l) => /clipboard/i.test(l)), app);
  }
  assert.ok(approvalList('claude-ai', true, true).no.includes('Your clipboard history'));
  assert.ok(h.includes("<span class=\"sr\">Can't:</span> Your clipboard history</li>"));
  assert.deepEqual(approvalList('claude-code', false, false), approvalList('claude-code', false));
});

test('read log view: clipboard rows say Searched/Listed clipboard and only a count', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'reads.jsonl');
  const log = new ReadLog(file, 'salt');
  await log.record('claude-code/2.1.319', 'search_clipboard', [], new Date('2026-11-07T11:00:00Z'), 3);
  await log.record('claude-code/2.1.319', 'list_recent_clipboard', [], new Date('2026-11-07T11:10:00Z'), 1);
  const view = buildRows(parseEntries(readFileSync(file, 'utf8')), [], 'salt', new Date('2026-11-07T12:00:00Z').getTime());
  assert.deepEqual(view.rows.map((r) => [r.did, r.meeting]), [
    ['Listed clipboard', '1 clipboard item'],
    ['Searched clipboard', '3 clipboard items'],
  ]);
  assert.equal(toolLabel('search_clipboard'), 'Searched clipboard');
  assert.equal(clipCount(-1), '');
});

test('docs: connectors.md explains clipboard search', () => {
  const doc = readFileSync(path.join(repo, 'docs', 'connectors.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(doc, /## Clipboard history/);
  for (const text of ['search_clipboard', 'list_recent_clipboard', 'connectorsClipboardEnabled', CLIPBOARD_WORDS.label, '31 days', 'only how many']) assert.ok(doc.includes(text), text);
});
