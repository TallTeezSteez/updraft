import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { CLIP_LIMITS, classifyText, isExpired, orderClips, searchClips } from '../shared/clipboard';
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings';
import { FakeClipboard } from '../main/clipboard/fake';
import { PhoneTransfer } from '../main/clipboard/phone';
import { ClipboardService } from '../main/clipboard/service';
import { checkShortcut } from '../main/clipboard/shortcuts';
import { ClipStore } from '../main/clipboard/store';
import { pngSize } from '../main/clipboard/windows';
import { normalizeSettings } from '../main/settings';
import { FakeCipher, settings as makeSettings, sleep, tempDir } from './helpers';
// The phone pages use a one-time certificate nobody vouches for. A phone asks about it; these test requests just accept it.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

// Every test uses the in-memory test clipboard (FakeClipboard), never the real one.

function rig(dir: string, patch: Partial<Settings> = {}) {
  let s = makeSettings(patch);
  const clip = new FakeClipboard();
  const cipher = new FakeCipher();
  const store = new ClipStore({ dir, cipher });
  const now = { t: Date.parse('2026-11-04T12:00:00Z') };
  let hidden = 0;
  const service = new ClipboardService({
    platform: clip,
    store,
    settings: { get: () => s, update: (p) => (s = { ...s, ...p }) },
    otherShortcuts: () => [
      { label: 'dictation hotkey', spec: s.hotkey },
      { label: 'meeting hotkey', spec: s.meetingHotkey },
      { label: '"Clean up" transform hotkey', spec: 'Ctrl+Alt+K' },
    ],
    hideWindows: () => void hidden++,
    notify: () => {},
    now: () => now.t,
  });
  service.start();
  return { service, clip, store, cipher, now, settings: () => s, hidden: () => hidden };
}

/** Copies in the test clipboard, then waits for the copy to settle and be kept. */
async function copy(r: ReturnType<typeof rig>, content: Parameters<FakeClipboard['copy']>[0], opts: Parameters<FakeClipboard['copy']>[1] = {}) {
  r.clip.copy(content, opts);
  await sleep(200);
}

const png = (w: number, h: number, extra = 0) => {
  const b = Buffer.alloc(33 + extra);
  b.writeUInt32BE(0x89504e47, 0);
  b.writeUInt32BE(0x0d0a1a0a, 4);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
};

test('keeps text, links, images and copied file paths, newest first, with the app and time', async (t) => {
  const r = rig(tempDir(t));
  await copy(r, { text: 'Meet at the Miller job at 9' }, { source: 'OUTLOOK.EXE' });
  r.now.t += 1000;
  await copy(r, { text: 'https://www.daikincomfort.com/products' }, { source: 'chrome.exe' });
  r.now.t += 1000;
  await copy(r, { image: { png: png(800, 600), width: 800, height: 600 } }, { source: 'SnippingTool.exe' });
  r.now.t += 1000;
  await copy(r, { files: ['C:\\Jobs\\Miller\\quote.pdf', 'C:\\Jobs\\Miller\\photo.jpg'] }, { source: 'explorer.exe' });
  const rows = r.service.view().items;
  assert.deepEqual(rows.map((i) => i.kind), ['files', 'image', 'link', 'text']);
  assert.deepEqual(rows.map((i) => i.source), ['explorer.exe', 'SnippingTool.exe', 'chrome.exe', 'OUTLOOK.EXE']);
  assert.deepEqual(rows[0].files, ['C:\\Jobs\\Miller\\quote.pdf', 'C:\\Jobs\\Miller\\photo.jpg']);
  assert.deepEqual(rows[1].image, { width: 800, height: 600, bytes: 33 });
  assert.match(rows[1].thumb ?? '', /^data:image\/png;base64,/);
  assert.equal(rows[3].copiedAt, '2026-11-04T12:00:00.000Z');
});

test('copying the same thing again moves it to the top instead of adding a duplicate', async (t) => {
  const r = rig(tempDir(t));
  await copy(r, { text: 'R-410A' });
  r.now.t += 1000;
  await copy(r, { text: 'superheat 12' });
  r.now.t += 1000;
  await copy(r, { text: 'R-410A' }, { source: 'WINWORD.EXE' });
  const rows = r.service.view().items;
  assert.deepEqual(rows.map((i) => i.text), ['R-410A', 'superheat 12']);
  assert.equal(rows[0].source, 'WINWORD.EXE');
});

test("never kept: Updraft's own dictation pastes, private copies (password managers), ignored apps, paused, off, too big", async (t) => {
  const r = rig(tempDir(t), { clipboardIgnoredApps: ['KeePass.exe', 'SECRET.exe'] });
  await copy(r, { text: 'dictated words' }, { own: true });
  await copy(r, { text: 'hunter2' }, { private: true, source: '1Password.exe' });
  await copy(r, { text: 'from an ignored app' }, { source: 'secret.exe' });
  r.service.setPaused(true);
  await copy(r, { text: 'while paused' });
  r.service.setPaused(false);
  await copy(r, { text: 'x'.repeat(CLIP_LIMITS.maxTextChars + 1) });
  await copy(r, { image: { png: png(9000, 9000), width: 9000, height: 9000 } });
  // Updraft's own work: a dictation copied instead of pasted, and Transforms' copy and restore.
  r.service.ignoreText('a dictation, copied because you switched apps');
  await copy(r, { text: 'a dictation, copied because you switched apps' });
  r.now.t += 2000;
  await r.service.quietly(async () => copy(r, { text: 'your selection, copied by a transform' }));
  r.now.t += 2000;
  assert.equal(r.service.view().items.length, 0);
  assert.deepEqual(r.service.skipped, { private: 1, own: 3, ignored: 1, tooBig: 2, paused: 1 });
  // Off: nothing at all.
  r.service.setPaused(false);
  const off = rig(tempDir(t), { clipboardEnabled: false });
  await copy(off, { text: 'anything' });
  assert.equal(off.service.view().items.length, 0);
  // And a normal copy after all that is kept.
  await copy(r, { text: 'kept' });
  assert.deepEqual(r.service.view().items.map((i) => i.text), ['kept']);
});

test('pinned items: on top in your order, renamed, reordered; unpinning drops the name and shortcut', async (t) => {
  const r = rig(tempDir(t));
  for (const [i, text] of ['one', 'two', 'three', 'four'].entries()) {
    r.now.t += 1000 * i;
    await copy(r, { text });
  }
  const id = (text: string) => r.service.view().items.find((i) => i.text === text)!.id;
  r.service.pin(id('one'), true);
  r.service.pin(id('three'), true);
  assert.deepEqual(r.service.view().items.map((i) => i.text), ['one', 'three', 'four', 'two']);
  r.service.reorder([id('three'), id('one')]);
  assert.deepEqual(r.service.view().items.filter((i) => i.pinned).map((i) => i.text), ['three', 'one']);
  r.service.rename(id('one'), '  Office   address ');
  assert.equal(r.service.view().items.find((i) => i.text === 'one')!.name, 'Office address');
  assert.throws(() => r.service.rename(id('two'), 'x'), /Pin it first/);
  r.service.setShortcut(id('one'), 'Ctrl+Alt+1');
  r.service.pin(id('one'), false);
  const one = r.service.view().items.find((i) => i.text === 'one')!;
  assert.equal(one.pinned, false);
  assert.equal(one.name, undefined);
  assert.equal(one.shortcut, null);
});

test('Clear history keeps pinned items; Delete removes one (and its image file)', async (t) => {
  const dir = tempDir(t);
  const r = rig(dir);
  await copy(r, { text: 'keep me' });
  r.now.t += 1000;
  await copy(r, { image: { png: png(10, 10), width: 10, height: 10 } });
  r.now.t += 1000;
  await copy(r, { text: 'clear me' });
  const items = r.service.view().items;
  r.service.pin(items.find((i) => i.text === 'keep me')!.id, true);
  r.store.flush();
  const image = items.find((i) => i.kind === 'image')!;
  assert.ok(existsSync(path.join(dir, 'img', `${image.id}.dat`)));
  r.service.clear();
  assert.deepEqual(r.service.view().items.map((i) => i.text), ['keep me']);
  assert.equal(existsSync(path.join(dir, 'img', `${image.id}.dat`)), false);
  r.service.remove(r.service.view().items[0].id);
  assert.equal(r.service.view().items.length, 0);
});

test('Keep history: 90 days by default; older unpinned items go, pinned ones never expire; at most 2000 unpinned', async (t) => {
  assert.equal(DEFAULT_SETTINGS.clipboardRetention, 90);
  const r = rig(tempDir(t), { clipboardRetention: 30 });
  await copy(r, { text: 'old' });
  await copy(r, { text: 'old but pinned' });
  r.service.pin(r.service.view().items.find((i) => i.text === 'old but pinned')!.id, true);
  r.now.t += 31 * 86_400_000;
  await copy(r, { text: 'new' });
  assert.equal(r.service.sweep(), 1);
  assert.deepEqual(r.service.view().items.map((i) => i.text).sort(), ['new', 'old but pinned']);
  assert.equal(isExpired({ pinned: false, copiedAt: '2020-01-01T00:00:00Z' }, 'forever', Date.now()), false);
  // The count limit, oldest first out.
  const many = rig(tempDir(t));
  for (let i = 0; i < CLIP_LIMITS.maxItems + 5; i++) {
    many.now.t += 1000;
    await many.service.capture({ own: false, private: false, text: true, image: false, files: [], source: null }).then(() => {});
    many.clip.content = { text: `item ${i}` };
  }
  assert.ok(many.service.view().items.length <= CLIP_LIMITS.maxItems);
});

test('Paste, Paste as plain text and Copy use the test clipboard; Paste goes to the app you were in', async (t) => {
  const r = rig(tempDir(t));
  await copy(r, { text: 'Thanks, Jamie' });
  await copy(r, { files: ['C:\\Jobs\\quote.pdf'] });
  const [files, text] = r.service.view().items;
  await r.service.paste(text.id, { target: { exe: 'OUTLOOK.EXE', pid: 7, hwnd: 99 } });
  assert.deepEqual(r.clip.pastes.at(-1), { target: { exe: 'OUTLOOK.EXE', pid: 7, hwnd: 99 }, content: { text: 'Thanks, Jamie' } });
  assert.equal(r.hidden(), 1, "Updraft's windows hide first");
  await r.service.paste(files.id, { plain: true });
  assert.deepEqual(r.clip.pastes.at(-1)!.content, { text: 'C:\\Jobs\\quote.pdf' }, 'plain text: the paths as text');
  await r.service.copy(files.id);
  assert.deepEqual(r.clip.content, { files: ['C:\\Jobs\\quote.pdf'] });
  await sleep(200);
  assert.equal(r.service.view().items.filter((i) => i.kind === 'files').length, 1, 'copying it again does not duplicate it');
});

test('instant search, link detection and ordering', () => {
  const items = [
    { kind: 'text' as const, text: 'Quote for the Miller job', name: undefined, source: 'OUTLOOK.EXE', pinned: false, copiedAt: '2026-11-02' },
    { kind: 'link' as const, text: 'https://daikin.com', name: 'Daikin site', source: 'chrome.exe', pinned: true, pinOrder: 0, copiedAt: '2026-11-01' },
    { kind: 'image' as const, text: '', name: undefined, source: 'SnippingTool.exe', pinned: false, copiedAt: '2026-11-03' },
  ];
  assert.deepEqual(searchClips(items, 'miller QUOTE').map((i) => i.kind), ['text']);
  assert.deepEqual(searchClips(items, 'daikin site').map((i) => i.kind), ['link']);
  assert.deepEqual(searchClips(items, 'screenshot').map((i) => i.kind), ['image']);
  assert.deepEqual(searchClips(items, 'outlook').map((i) => i.kind), ['text']);
  assert.equal(searchClips(items, '').length, 3);
  assert.deepEqual(orderClips(items).map((i) => i.kind), ['link', 'image', 'text']);
  assert.equal(classifyText('https://example.com/a?b=1'), 'link');
  assert.equal(classifyText('www.example.com'), 'link');
  assert.equal(classifyText('see https://example.com'), 'text');
});

test('shortcuts: an Updraft clash is refused; Windows-reserved and everyday keys get a warning', () => {
  const taken = [
    { label: 'dictation hotkey', spec: 'RCtrl+F13' },
    { label: 'meeting hotkey', spec: 'Ctrl+Alt+M' },
    { label: 'clipboard picker shortcut', spec: 'Ctrl+Alt+C' },
  ];
  assert.match(checkShortcut('Ctrl+Alt+M', taken).conflict ?? '', /meeting hotkey/);
  assert.match(checkShortcut('LCtrl+Alt+C', taken).conflict ?? '', /picker/, 'Ctrl and LCtrl overlap');
  assert.equal(checkShortcut('Ctrl+F13', taken).ok, false, 'Ctrl+F13 overlaps RCtrl+F13');
  assert.match(checkShortcut('Win+V', taken).warning ?? '', /Win key/);
  assert.match(checkShortcut('Alt+F4', taken).warning ?? '', /Windows reserves/);
  assert.match(checkShortcut('Ctrl+V', taken).warning ?? '', /nearly every app/);
  assert.match(checkShortcut('F7', taken).warning ?? '', /no Ctrl, Alt or Shift/);
  assert.deepEqual(checkShortcut('Ctrl+Alt+1', taken), { ok: true });
  assert.equal(checkShortcut('Ctrl+Nope', taken).ok, false);
});

test("a pinned item's shortcut can't clash with Updraft's or another item's", async (t) => {
  const r = rig(tempDir(t));
  await copy(r, { text: 'a' });
  await copy(r, { text: 'b' });
  const [b, a] = r.service.view().items;
  r.service.pin(a.id, true);
  r.service.pin(b.id, true);
  r.service.setShortcut(a.id, 'Ctrl+Alt+1');
  assert.throws(() => r.service.setShortcut(b.id, 'Ctrl+Alt+1'), /already Updraft's shortcut for/);
  assert.throws(() => r.service.setShortcut(b.id, 'Ctrl+Alt+K'), /transform/);
  assert.throws(() => r.service.setShortcut(b.id, 'Ctrl+Alt+C'), /picker/);
  assert.equal(r.service.checkShortcut(a.id, 'Ctrl+Alt+1').ok, true, 'its own shortcut is fine');
  assert.deepEqual(r.service.itemShortcuts(), [{ spec: 'Ctrl+Alt+1', id: a.id }]);
  assert.match(r.service.checkPickerShortcut('Ctrl+Alt+1').conflict ?? '', /shortcut for/);
});

test('saved on this PC encrypted, apart from dictation history, and back after a restart', async (t) => {
  const dir = tempDir(t);
  const r = rig(dir);
  await copy(r, { text: 'the gate code is 4471' });
  await copy(r, { image: { png: png(4, 4, 100), width: 4, height: 4 } });
  r.service.stop();
  assert.deepEqual(readdirSync(dir).sort(), ['img', 'items.dat', 'thumbs.dat']);
  for (const f of ['items.dat', 'thumbs.dat']) assert.doesNotMatch(readFileSync(path.join(dir, f), 'latin1'), /gate code|4471|data:image/);
  const again = rig(dir);
  assert.deepEqual(again.service.view().items.map((i) => i.kind), ['image', 'text']);
  assert.match((again.service.image(again.service.view().items[0].id) ?? '').slice(0, 30), /^data:image\/png;base64,/);
  // Without Windows' secure storage nothing is written (it lasts until Updraft quits).
  const plain = tempDir(t);
  const off = rig(plain);
  off.cipher.ok = false;
  await copy(off, { text: 'not saved' });
  off.service.stop();
  assert.deepEqual(readdirSync(plain), []);
});

test('the phone page: local network only, needs the secret link, offers an item, and receives text into the clipboard', async (t) => {
  const r = rig(tempDir(t));
  await copy(r, { text: 'Suction 118 PSI' });
  const item = r.service.view().items[0];
  const received: string[] = [];
  const phone = new PhoneTransfer({
    offer: () => r.service.offerFor(item.id),
    received: (c) => {
      received.push(c.text ?? '');
      r.service.fromPhone({ text: c.text });
    },
    addresses: () => ['127.0.0.1'],
    host: '127.0.0.1',
  });
  t.after(() => phone.stop());
  const s = await phone.start();
  assert.ok(s.active && s.url && s.qrSvg?.startsWith('<svg'));
  const page = await fetch(s.url!);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Updraft clipboard/);
  assert.equal((await fetch(s.url!.replace(/\/c\/[0-9a-f]+/, '/c/wrongtoken'))).status, 404);
  const offer = (await (await fetch(`${s.url}/offer`)).json()) as { text: string };
  assert.equal(offer.text, 'Suction 118 PSI');
  const sent = await fetch(`${s.url}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'From my phone: gate code 4471' }) });
  assert.equal(sent.status, 200);
  assert.deepEqual(received, ['From my phone: gate code 4471']);
  await sleep(200);
  const top = r.service.view().items[0];
  assert.equal(top.text, 'From my phone: gate code 4471');
  assert.equal(top.source, 'Phone');
  assert.deepEqual(r.clip.content, { text: 'From my phone: gate code 4471' }, 'on the (test) clipboard, ready to paste');
  assert.equal((await fetch(`${s.url}/send`, { method: 'POST', body: JSON.stringify({ image: 'data:image/heic;base64,AAAA' }) })).status, 400);
  phone.stop();
  await assert.rejects(fetch(`${s.url}/offer`));
});

test('settings: on by default, 90 days, Ctrl+Alt+C, password managers ignored; bad values repaired', () => {
  assert.equal(DEFAULT_SETTINGS.clipboardEnabled, true);
  assert.equal(DEFAULT_SETTINGS.clipboardPaused, false);
  assert.equal(DEFAULT_SETTINGS.clipboardPickerHotkey, 'Ctrl+Alt+C');
  assert.ok(DEFAULT_SETTINGS.clipboardIgnoredApps.includes('KeePass.exe'));
  const n = normalizeSettings({ ...DEFAULT_SETTINGS, clipboardRetention: 45 as never, clipboardPickerHotkey: DEFAULT_SETTINGS.hotkey, clipboardIgnoredApps: ['a.exe', 'a.exe', 'bad/name', 7 as never] });
  assert.equal(n.clipboardRetention, 90);
  assert.equal(n.clipboardPickerHotkey, 'Ctrl+Alt+C', 'it may not be the dictation hotkey');
  assert.deepEqual(n.clipboardIgnoredApps, ['a.exe']);
  for (const r of [30, 90, 365, 'forever'] as const) assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, clipboardRetention: r }).clipboardRetention, r);
});

test('image size is read from the PNG header, before anything is decoded', () => {
  assert.deepEqual(pngSize(png(1920, 1080)), { width: 1920, height: 1080 });
  assert.equal(pngSize(Buffer.from('not a png at all, really not')), null);
});

test("a copy right after Updraft's own Copy is still kept, and Copy doesn't change where an item came from", async (t) => {
  const r = rig(tempDir(t));
  await copy(r, { text: 'from Outlook' }, { source: 'OUTLOOK.EXE' });
  const [item] = r.service.view().items;
  await r.service.copy(item.id);
  await sleep(200); // the test clipboard reports Updraft's own write as a copy from Updraft.exe
  r.clip.copy({ text: 'copied a moment later' }, { source: 'chrome.exe' });
  await sleep(200);
  const rows = r.service.view().items;
  assert.deepEqual(rows.map((i) => i.text), ['copied a moment later', 'from Outlook']);
  assert.equal(rows[1].source, 'OUTLOOK.EXE');
});

test('Copy then Delete straight away: the item stays deleted (Updraft\'s own write is not a new copy)', async (t) => {
  const r = rig(tempDir(t));
  await copy(r, { text: 'delete me' }, { source: 'OUTLOOK.EXE' });
  const [item] = r.service.view().items;
  await r.service.copy(item.id);
  r.service.remove(item.id);
  await sleep(250);
  assert.equal(r.service.view().items.length, 0);
});

test('phone page: closes after its full lifetime even while it is being used', async (t) => {
  const phone = new PhoneTransfer({ offer: () => null, received: () => {}, addresses: () => ['127.0.0.1'], host: '127.0.0.1', idleTimeoutMs: 10_000, maxLifetimeMs: 400 });
  t.after(() => phone.stop());
  const s = await phone.start();
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await fetch(`${s.url}/offer`)).status, 200, 'still open');
  }
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(phone.state.active, false);
  assert.match(phone.state.status ?? '', /Closed after an hour/);
  await assert.rejects(fetch(`${s.url}/offer`));
});
