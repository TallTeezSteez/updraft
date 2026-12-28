// Clipboard pictures for AI apps, made smaller OFF Updraft's main thread: a short-lived worker thread decodes the
// PNG, shrinks it to at most CLIP_PICTURE_SIDE px and CLIP_PICTURE_BYTES, and hands back a PNG. Main only reads and
// decrypts the stored picture (one paced step) and starts the worker. Plain JavaScript and Node's own zlib: no library.
//
// Clipboard history stores pictures as Electron's own 8-bit PNGs (toPNG), so this reads 8-bit, non-interlaced PNGs
// (gray, RGB, palette, gray+alpha, RGBA). Anything else comes back null ("unreadable"), never an error on main.
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { deflateSync, inflateSync } from 'node:zlib';

export const PICTURE_WORKER_KIND = 'updraft-clip-picture';
export const PICTURE_WORKER_TIMEOUT_MS = 15_000;
/** Refuse to unpack anything bigger than this many pixels, whatever the file says (a hostile or broken PNG). */
export const MAX_DECODE_PIXELS = 40_000_000;

export interface Decoded {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel. */
  rgba: Uint8Array;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** An 8-bit, non-interlaced PNG -> RGBA, or null. */
export function decodePng(png: Buffer): Decoded | null {
  if (png.length < 33 || !png.subarray(0, 8).equals(SIGNATURE)) return null;
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idat: Buffer[] = [];
  while (pos + 8 <= png.length) {
    const len = png.readUInt32BE(pos);
    const type = png.toString('latin1', pos + 4, pos + 8);
    const data = png.subarray(pos + 8, pos + 8 + len);
    if (data.length !== len) return null;
    pos += 12 + len;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const depth = data[8];
      colorType = data[9];
      const interlace = data[12];
      if (depth !== 8 || interlace !== 0 || ![0, 2, 3, 4, 6].includes(colorType)) return null;
      if (!width || !height || width * height > MAX_DECODE_PIXELS) return null;
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!width || colorType < 0 || !idat.length || (colorType === 3 && !palette)) return null;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType as 0 | 2 | 3 | 4 | 6];
  const stride = width * channels;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height + 1 });
  } catch {
    return null;
  }
  if (raw.length < (stride + 1) * height) return null;
  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0;
      const b = prev[i];
      const c = i >= channels ? prev[i - channels] : 0;
      let v = line[i];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (f !== 0) return null;
      cur[i] = v & 0xff;
    }
    const o = y * width * 4;
    for (let x = 0; x < width; x++) {
      const d = o + x * 4;
      const s = x * channels;
      if (colorType === 6) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s + 1];
        rgba[d + 2] = cur[s + 2];
        rgba[d + 3] = cur[s + 3];
      } else if (colorType === 2) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s + 1];
        rgba[d + 2] = cur[s + 2];
        rgba[d + 3] = 255;
      } else if (colorType === 0 || colorType === 4) {
        rgba[d] = rgba[d + 1] = rgba[d + 2] = cur[s];
        rgba[d + 3] = colorType === 4 ? cur[s + 1] : 255;
      } else {
        const k = cur[s];
        rgba[d] = palette![k * 3] ?? 0;
        rgba[d + 1] = palette![k * 3 + 1] ?? 0;
        rgba[d + 2] = palette![k * 3 + 2] ?? 0;
        rgba[d + 3] = trns && k < trns.length ? trns[k] : 255;
      }
    }
    [prev, cur] = [cur, prev];
  }
  return { width, height, rgba };
}

/** Shrinks by averaging each box of source pixels (good for screenshots and text). Never makes it bigger. */
export function resizeBox(src: Decoded, width: number, height: number): Decoded {
  if (width >= src.width && height >= src.height) return src;
  const out = new Uint8Array(width * height * 4);
  const sx = src.width / width;
  const sy = src.height / height;
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.min(src.height, Math.floor((y + 1) * sy)));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.min(src.width, Math.floor((x + 1) * sx)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let yy = y0; yy < y1; yy++) {
        let i = (yy * src.width + x0) * 4;
        for (let xx = x0; xx < x1; xx++, i += 4) {
          r += src.rgba[i];
          g += src.rgba[i + 1];
          b += src.rgba[i + 2];
          a += src.rgba[i + 3];
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * width + x) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = Math.round(a / n);
    }
  }
  return { width, height, rgba: out };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** RGBA -> PNG (RGB when every pixel is opaque). Each row uses the filter with the smallest sum, as most encoders do. */
export function encodePng(img: Decoded): Buffer {
  let opaque = true;
  for (let i = 3; i < img.rgba.length; i += 4) {
    if (img.rgba[i] !== 255) {
      opaque = false;
      break;
    }
  }
  const ch = opaque ? 3 : 4;
  const stride = img.width * ch;
  const raw = Buffer.alloc((stride + 1) * img.height);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  const tries = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      for (let k = 0; k < ch; k++) cur[x * ch + k] = img.rgba[(y * img.width + x) * 4 + k];
    }
    let best = 0;
    let bestSum = Infinity;
    for (let f = 0; f < 5; f++) {
      const t = tries[f];
      let sum = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= ch ? cur[i - ch] : 0;
        const b = prev[i];
        const c = i >= ch ? prev[i - ch] : 0;
        let p = 0;
        if (f === 1) p = a;
        else if (f === 2) p = b;
        else if (f === 3) p = (a + b) >> 1;
        else if (f === 4) {
          const q = a + b - c;
          const pa = Math.abs(q - a);
          const pb = Math.abs(q - b);
          const pc = Math.abs(q - c);
          p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        const v = (cur[i] - p) & 0xff;
        t[i] = v;
        sum += v < 128 ? v : 256 - v;
      }
      if (sum < bestSum) {
        bestSum = sum;
        best = f;
      }
    }
    raw[y * (stride + 1)] = best;
    raw.set(tries[best], y * (stride + 1) + 1);
    [prev, cur] = [cur, prev];
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr[8] = 8;
  ihdr[9] = opaque ? 2 : 6;
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

export interface ShrunkPicture {
  data: string;
  mimeType: string;
  width: number;
  height: number;
}

/** A PNG data URL -> at most `side` px on the longest side and at most `bytes` long (smaller sides tried), or null. */
export function shrinkDataUrl(dataUrl: string, side: number, bytes: number): ShrunkPicture | null {
  const comma = dataUrl.indexOf(',');
  if (!dataUrl.startsWith('data:image/png;base64,') || comma < 0) return null;
  const img = decodePng(Buffer.from(dataUrl.slice(comma + 1), 'base64'));
  if (!img) return null;
  for (const s of [side, Math.round(side * 0.75), Math.round(side * 0.5), Math.round(side * 0.375)]) {
    const scale = Math.min(1, s / Math.max(img.width, img.height));
    const small = resizeBox(img, Math.max(1, Math.round(img.width * scale)), Math.max(1, Math.round(img.height * scale)));
    const png = encodePng(small);
    if (png.length <= bytes) return { data: png.toString('base64'), mimeType: 'image/png', width: small.width, height: small.height };
  }
  return null;
}

/**
 * Main's side: runs shrinkDataUrl in a short-lived worker thread. Never rejects: null when it can't (a broken
 * picture, the worker failing, or the time limit).
 */
export function shrinkOffMain(dataUrl: string, side: number, bytes: number, timeoutMs = PICTURE_WORKER_TIMEOUT_MS, script = path.join(__dirname, 'picture-worker.js')): Promise<ShrunkPicture | null> {
  return new Promise((resolve) => {
    let done = false;
    let worker: Worker;
    try {
      worker = new Worker(script, { workerData: { kind: PICTURE_WORKER_KIND, dataUrl, side, bytes }, resourceLimits: { maxOldGenerationSizeMb: 512 }, stdout: true, stderr: true });
    } catch {
      resolve(null);
      return;
    }
    const finish = (v: ShrunkPicture | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void worker.terminate().catch(() => {});
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    worker.on('message', (msg: { ok: boolean; picture?: ShrunkPicture | null }) => finish(msg.ok ? (msg.picture ?? null) : null));
    worker.on('error', () => finish(null));
    worker.on('exit', () => finish(null));
  });
}
