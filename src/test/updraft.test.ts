import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { inflateSync } from 'node:zlib';
import {
  APP_NAME,
  APP_USER_MODEL_ID,
  DATA_FOLDER,
  DOT_FOLDER,
  displayAppName,
  LEGACY_DATA_FOLDER,
  LEGACY_DOT_FOLDER,
  LEGACY_MEETINGS_FOLDER,
  MEETINGS_FOLDER,
} from '../shared/app-identity';
import { computeInsights, emptyStats } from '../shared/insights';
import { drawIconRgba, encodePng, ICO_SIZES, iconSvg, makeIco } from '../main/icon';

const repo = path.join(__dirname, '..', '..');

test('the visible name is Updraft, and so are the data folders (moved once from the old names)', () => {
  assert.equal(APP_NAME, 'Updraft');
  assert.equal(DATA_FOLDER, 'updraft', 'settings, key, history and logs live in %APPDATA%\\updraft');
  assert.equal(DOT_FOLDER, '.updraft');
  assert.equal(MEETINGS_FOLDER, 'Updraft Meetings');
  // The old names stay known so the move (and anything still saved with an old path) can find them.
  assert.equal(LEGACY_DATA_FOLDER, 'wisper-clone');
  assert.equal(LEGACY_DOT_FOLDER, '.wisper-clone');
  assert.equal(LEGACY_MEETINGS_FOLDER, 'Wisper Clone Meetings');
  assert.equal(APP_USER_MODEL_ID, 'com.tallteezsteez.updraft');
  const pkg = JSON.parse(readFileSync(path.join(repo, 'package.json'), 'utf8'));
  assert.equal(pkg.productName, 'Updraft');
  const index = readFileSync(path.join(repo, 'src', 'main', 'index.ts'), 'utf8');
  // userData is always set explicitly (never left to the product or package name), right after the move.
  assert.match(index, /app\.setPath\('userData', process\.env\.UPDRAFT_USER_DATA_DIR \?\? folderMoves\.userData\)/);
  assert.ok(index.indexOf('moveDataFolders(') < index.indexOf('requestSingleInstanceLock'), 'folders move before anything opens them');
  assert.ok(index.indexOf('moveDataFolders(') < index.indexOf('startFileLog()'), 'folders move before the log file opens');
  assert.match(index, /moveDataFolders\(folderPaths, \{ move: app\.isPackaged && !testCopy && !olderCopyRunning \}\)/, 'only the installed app moves folders');
});

test('history from before the rename shows the app\'s own window as Updraft, and Insights counts it once', () => {
  assert.equal(displayAppName('Wisper'), 'Updraft');
  assert.equal(displayAppName('Wisper Clone'), 'Updraft');
  assert.equal(displayAppName('OUTLOOK.EXE'), 'OUTLOOK.EXE');
  assert.equal(displayAppName(null), null);
  const stats = { ...emptyStats(), words: 30, apps: { Wisper: 10, Updraft: 5, OUTLOOK: 15 } };
  const view = computeInsights(stats, [], { now: Date.now(), counting: true, cleanupOn: false });
  assert.deepEqual(view.apps, [
    { app: 'Updraft', pct: 50 },
    { app: 'OUTLOOK', pct: 50 },
  ]);
});

test('no visible "Wisper" is left in the window, tray, pill or other pages (data names excepted)', () => {
  const visible: string[] = [];
  const allowed = /Wisper Clone Meetings|wisper-clone|UPDRAFT_|wisper\.|\.wisper-clone|LEGACY_/;
  for (const file of readdirSync(path.join(repo, 'static')).filter((f) => f.endsWith('.html'))) {
    for (const line of readFileSync(path.join(repo, 'static', file), 'utf8').split('\n')) if (/Wisper/.test(line.replace(allowed, ''))) visible.push(`${file}: ${line.trim()}`);
  }
  for (const file of ['src/main/tray.ts', 'src/main/main-window.ts', 'src/main/note-window.ts', 'src/main/launch.ts', 'src/main/meetings/phone-upload.ts', 'src/app/meetings-page.ts']) {
    // Code only: comments may name the old shortcuts.
    const src = readFileSync(path.join(repo, file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    for (const m of src.matchAll(/(['"`])((?:(?!\1).)*Wisper(?:(?!\1).)*)\1/g)) if (!allowed.test(m[2]) && !/WisperClone/.test(m[2])) visible.push(`${file}: ${m[2]}`);
  }
  assert.deepEqual(visible, []);
  assert.match(readFileSync(path.join(repo, 'static', 'app.html'), 'utf8'), /<title>Updraft<\/title>/);
});

/** Decodes one of our PNGs back to RGBA (8-bit RGBA, filter 0 rows). */
function decodePng(png: Buffer): { size: number; rgba: Buffer } {
  const size = png.readUInt32BE(16);
  let p = 8;
  const idat: Buffer[] = [];
  while (p < png.length) {
    const len = png.readUInt32BE(p);
    const type = png.toString('ascii', p + 4, p + 8);
    if (type === 'IDAT') idat.push(png.subarray(p + 8, p + 8 + len));
    p += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const rgba = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) raw.copy(rgba, y * size * 4, y * (size * 4 + 1) + 1, (y + 1) * (size * 4 + 1));
  return { size, rgba };
}

test('the icon: a dark rounded square with purple lines, as a multi-size .ico and PNGs that decode', () => {
  const ico = makeIco();
  assert.equal(ico.readUInt16LE(2), 1, 'an icon');
  assert.equal(ico.readUInt16LE(4), ICO_SIZES.length);
  for (let i = 0; i < ICO_SIZES.length; i++) {
    const e = 6 + 16 * i;
    const len = ico.readUInt32LE(e + 8);
    const off = ico.readUInt32LE(e + 12);
    const png = ico.subarray(off, off + len);
    assert.equal(png.toString('ascii', 1, 4), 'PNG');
    assert.equal(decodePng(png).size, ICO_SIZES[i]);
  }
  const { rgba } = decodePng(encodePng(drawIconRgba(256), 256));
  const at = (x: number, y: number) => [...rgba.subarray((y * 256 + x) * 4, (y * 256 + x) * 4 + 4)];
  assert.equal(at(0, 0)[3], 0, 'rounded corner is transparent');
  assert.deepEqual(at(128, 245).slice(0, 3), [30, 30, 46], 'dark Mocha background');
  assert.deepEqual(at(128, 128).slice(0, 3), [203, 166, 247], 'purple line through the middle');
  assert.match(iconSvg(), /^<svg [^>]*viewBox="0 0 24 24"/);
});

test('at tray size (16 px) the three rising lines stay apart and the arrow tip is there', () => {
  const s = 16;
  const rgba = drawIconRgba(s);
  const purple = (x: number, y: number) => {
    const i = (y * s + x) * 4;
    return rgba[i] > 120 && rgba[i + 2] > 170; // mostly mauve
  };
  // Near the bottom, a row crosses three separate lines with dark gaps between them.
  const row = 12;
  let runs = 0;
  for (let x = 0, inRun = false; x < s; x++) {
    const p = purple(x, row);
    if (p && !inRun) runs++;
    inRun = p;
  }
  assert.equal(runs, 3, 'three lines at the bottom');
  // The tip: purple near the top centre, dark at the top corners of the drawing area.
  assert.ok(purple(7, 3) || purple(8, 3), 'arrow tip');
  assert.ok(!purple(3, 3) && !purple(12, 3), 'nothing beside the tip');
});
