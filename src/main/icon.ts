// The Updraft icon, drawn in code so no image file is needed and it's sharp at every size: a dark Mocha rounded
// square with three curved purple air lines rising into an upward arrow. The outer two sweep into the arrowhead's
// wings; the middle one runs up into its tip. Original artwork for this app.
// Pure (no Electron): the tray and shortcuts use drawIcon; scripts/make-icons.mjs writes the .ico and PNGs.
import { deflateSync } from 'node:zlib';

/** Catppuccin Mocha (MIT): base, surface0 and mauve. */
const BASE: Rgb = [30, 30, 46];
const EDGE: Rgb = [49, 50, 68];
const MAUVE: Rgb = [203, 166, 247];
type Rgb = [number, number, number];
type Pt = [number, number];

const RADIUS = 0.23;

function cubic(p0: Pt, p1: Pt, p2: Pt, p3: Pt, steps = 40): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    out.push([
      u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
      u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
    ]);
  }
  return out;
}

/** The three air lines, as polylines in a unit square (y down). Exported for tests and the sidebar SVG. */
const TIP: Pt = [0.5, 0.2];
const WING_L: Pt = [0.3, 0.43];
const WING_R: Pt = [0.7, 0.43];

const ICON_PATHS: Pt[][] = [
  // Left: rises from the bottom, bends without a corner into the arrowhead's straight left wing, up to the tip.
  // (Its last control point lies on the wing's line, so the turn is smooth.)
  [...cubic([0.27, 0.85], [0.33, 0.7], [0.235, 0.505], WING_L), TIP],
  // Middle: a gentle S, the arrow's shaft, up into the tip.
  cubic([0.5, 0.87], [0.44, 0.7], [0.56, 0.5], [0.5, 0.26]),
  // Right: the mirror of the left.
  [...cubic([0.73, 0.85], [0.67, 0.7], [0.765, 0.505], WING_R), TIP],
];

/** The same drawing as an SVG (24-unit view box), for the window's sidebar and the docs. */
export function iconSvg(): string {
  const d = ICON_PATHS.map((pts) => `M${pts.map(([x, y]) => `${(x * 24).toFixed(2)} ${(y * 24).toFixed(2)}`).join(' L')}`).join(' ');
  return `<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><rect x="0.4" y="0.4" width="23.2" height="23.2" rx="5.5" fill="#1e1e2e" stroke="#313244" stroke-width="0.8"/><path d="${d}" fill="none" stroke="#cba6f7" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

function segDistance(px: number, py: number, a: Pt, b: Pt): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy || 1e-12;
  const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / len2));
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
}

/** Signed distance to the rounded square's edge (negative inside), in pixels. */
function boxDistance(x: number, y: number, size: number): number {
  const r = RADIUS * size;
  const h = size / 2;
  const qx = Math.abs(x - h) - (h - r);
  const qy = Math.abs(y - h) - (h - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/** RGBA pixels of the icon at `size` x `size`. */
export function drawIconRgba(size: number): Buffer {
  const buf = Buffer.alloc(size * size * 4);
  // Strokes never thinner than 1.6 px, so the lines stay clear at tray size (16 px).
  const half = Math.max(0.085 * size, 1.6) / 2;
  const edge = size >= 32 ? Math.max(1, 0.035 * size) : 0;
  const segs = ICON_PATHS.flatMap((pts) => pts.slice(1).map((p, i) => [[pts[i][0] * size, pts[i][1] * size], [p[0] * size, p[1] * size]] as [Pt, Pt]));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const bd = boxDistance(px, py, size);
      const inside = clamp01(0.5 - bd);
      if (inside === 0) continue;
      let d = Infinity;
      for (const [a, b] of segs) d = Math.min(d, segDistance(px, py, a, b));
      const line = clamp01(half - d + 0.5);
      const rim = edge ? clamp01(bd + edge + 0.5) : 0;
      let c: Rgb = BASE.map((v, i) => v + (EDGE[i] - v) * rim) as Rgb;
      c = c.map((v, i) => v + (MAUVE[i] - v) * line) as Rgb;
      const i = (y * size + x) * 4;
      buf[i] = Math.round(c[0]);
      buf[i + 1] = Math.round(c[1]);
      buf[i + 2] = Math.round(c[2]);
      buf[i + 3] = Math.round(inside * 255);
    }
  }
  return buf;
}

/** BGRA pixels (what Electron's nativeImage.createFromBitmap expects on Windows). */
export function drawIcon(size: number): Buffer {
  const rgba = drawIconRgba(size);
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    rgba[i] = rgba[i + 2];
    rgba[i + 2] = r;
  }
  return rgba;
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

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (const b of data) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** A PNG file of RGBA pixels. */
export function encodePng(rgba: Buffer, size: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];

/** A Windows .ico holding the icon at every size Windows asks for (PNG-compressed images, Vista and later). */
export function makeIco(sizes = ICO_SIZES): Buffer {
  const pngs = sizes.map((s) => encodePng(drawIconRgba(s), s));
  const header = Buffer.alloc(6 + 16 * sizes.length);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  sizes.forEach((s, i) => {
    const e = 6 + 16 * i;
    header.writeUInt8(s >= 256 ? 0 : s, e);
    header.writeUInt8(s >= 256 ? 0 : s, e + 1);
    header.writeUInt16LE(1, e + 4);
    header.writeUInt16LE(32, e + 6);
    header.writeUInt32LE(pngs[i].length, e + 8);
    header.writeUInt32LE(offset, e + 12);
    offset += pngs[i].length;
  });
  return Buffer.concat([header, ...pngs]);
}
