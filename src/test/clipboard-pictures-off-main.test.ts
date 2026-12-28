import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import type { ClipRow } from '../shared/clipboard';
import { CLIP_PICTURE_OFF_MAIN_MAX_BYTES, ClipboardReader, type ClipSource, type PictureTools } from '../main/connectors/clipboard-reader';
import { decodePng, encodePng, resizeBox, shrinkDataUrl, shrinkOffMain, type Decoded } from '../main/connectors/picture-shrink';
import type { ClipAsk, ClipReply } from '../main/connectors/protocol';

/** A test picture: a gradient with some sharp lines, like a screenshot. */
function testImage(width: number, height: number, alpha = false): Decoded {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      rgba[i] = (x * 255) / width;
      rgba[i + 1] = (y * 255) / height;
      rgba[i + 2] = x % 40 < 2 || y % 30 < 2 ? 0 : 200;
      rgba[i + 3] = alpha && x < 4 ? 128 : 255;
    }
  }
  return { width, height, rgba };
}

test('picture shrink: PNG round trip (RGB and RGBA), every row filter decodes', () => {
  for (const alpha of [false, true]) {
    const img = testImage(97, 61, alpha);
    const back = decodePng(encodePng(img));
    assert.ok(back);
    assert.equal(back.width, 97);
    assert.equal(back.height, 61);
    assert.deepEqual(Buffer.from(back.rgba), Buffer.from(img.rgba));
  }
});

test('picture shrink: gray and palette PNGs decode; 16-bit, interlaced and junk come back null', () => {
  const head = (w: number, h: number, depth: number, type: number, interlace = 0) => {
    const b = Buffer.alloc(13);
    b.writeUInt32BE(w, 0);
    b.writeUInt32BE(h, 4);
    b[8] = depth;
    b[9] = type;
    b[12] = interlace;
    return b;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const png = (ihdr: Buffer, raw: Buffer, extra: Buffer[] = []) => Buffer.concat([sig, chunk('IHDR', ihdr), ...extra, chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  const gray = decodePng(png(head(2, 1, 8, 0), Buffer.from([0, 10, 200])));
  assert.deepEqual([...gray!.rgba], [10, 10, 10, 255, 200, 200, 200, 255]);
  const pal = decodePng(png(head(2, 1, 8, 3), Buffer.from([0, 1, 0]), [chunk('PLTE', Buffer.from([1, 2, 3, 4, 5, 6])), chunk('tRNS', Buffer.from([255, 7]))]));
  assert.deepEqual([...pal!.rgba], [4, 5, 6, 7, 1, 2, 3, 255]);
  assert.equal(decodePng(png(head(2, 1, 16, 2), Buffer.alloc(13))), null);
  assert.equal(decodePng(png(head(2, 1, 8, 2, 1), Buffer.alloc(7))), null);
  assert.equal(decodePng(png(head(100_000, 100_000, 8, 2), Buffer.alloc(7))), null, 'too many pixels: refused before unpacking');
  assert.equal(decodePng(Buffer.from('not a png at all, not even close to one')), null);
});

test('picture shrink: a 4K screenshot comes back at most 1024 px and 200 KB as a PNG', () => {
  const big = testImage(3840, 2160);
  const url = `data:image/png;base64,${encodePng(big).toString('base64')}`;
  const small = shrinkDataUrl(url, 1024, 200_000);
  assert.ok(small);
  assert.equal(small.mimeType, 'image/png');
  assert.ok(Math.max(small.width, small.height) <= 1024);
  assert.ok(Buffer.from(small.data, 'base64').length <= 200_000);
  assert.equal(shrinkDataUrl('data:image/jpeg;base64,AAAA', 1024, 200_000), null);
  const r = resizeBox(testImage(10, 10), 5, 5);
  assert.equal(r.width, 5);
});

test('picture shrink: shrinkOffMain runs in a worker thread and never rejects', async () => {
  const url = `data:image/png;base64,${encodePng(testImage(1500, 900)).toString('base64')}`;
  const script = path.join(__dirname, '..', 'main', 'connectors', 'picture-worker.js');
  const small = await shrinkOffMain(url, 1024, 200_000, 15_000, script);
  assert.ok(small);
  assert.equal(small.width, 1024);
  assert.equal(await shrinkOffMain('data:image/png;base64,QUJD', 1024, 200_000, 15_000, script), null, 'a broken picture is null');
  assert.equal(await shrinkOffMain(url, 1024, 200_000, 15_000, path.join(__dirname, 'no-such-worker.js')), null, 'a missing worker is null');
});

test('clipboard reader: with shrinkOffMain, main only reads; the cap is 8 MB, so a full screenshot is sent', async () => {
  const at = new Date().toISOString();
  const row: ClipRow = { id: 'item-00009999', kind: 'image', text: '', image: { width: 3840, height: 2160, bytes: 5_000_000 }, bytes: 5_000_000, createdAt: at, copiedAt: at, source: 'SnippingTool.exe', pinned: false };
  const tooBig: ClipRow = { ...row, id: 'item-00009998', image: { width: 3840, height: 2160, bytes: CLIP_PICTURE_OFF_MAIN_MAX_BYTES + 1 } };
  const source: ClipSource = { rows: () => [row, tooBig], image: () => 'data:image/png;base64,RlVMTA==' };
  const calls = { decode: 0, shrink: 0, offMain: 0 };
  const picture: PictureTools = {
    decode: () => (calls.decode++, {}),
    shrink: () => (calls.shrink++, null),
    shrinkOffMain: async () => (calls.offMain++, { data: 'U01BTEw=', mimeType: 'image/png', width: 1024, height: 576 }),
  };
  const reader = new ClipboardReader({
    source: () => source,
    settings: () => ({ connectorsEnabled: true, connectorsClipboardEnabled: true, clipboardEnabled: true, clipboardRetention: 90, clipboardIgnoredApps: [] }),
    busy: () => false,
    picture,
    sleep: async () => {},
  });
  const day = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const today = day(new Date());
  const ask = (id: string): ClipAsk => ({ kind: 'item', words: [], from: today, to: today, limit: 1, id });
  const r = (await reader.ask(ask(row.id))) as Extract<ClipReply, { status: 'ok' }>;
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.items[0].picture, { data: 'U01BTEw=', mimeType: 'image/png', width: 1024, height: 576 });
  assert.deepEqual(calls, { decode: 0, shrink: 0, offMain: 1 }, 'nothing decoded on main');
  const r2 = (await reader.ask(ask(tooBig.id))) as Extract<ClipReply, { status: 'ok' }>;
  assert.equal(r2.items[0].pictureLeftOut, 'too-big');
  assert.equal(ClipboardReader.pictureAllowed({ width: 3840, height: 2160, bytes: 5_000_000 }, true), true);
  assert.equal(ClipboardReader.pictureAllowed({ width: 3840, height: 2160, bytes: 5_000_000 }), false, 'the on-main fallback keeps 1 MP / 1 MB');
});
