import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

// Tests run from dist/test; the project root is two folders up.
const root = path.join(__dirname, '..', '..');
const CSP = `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src updraft-rec:`;
const SVG_NS = 'http://www.w3.org/2000/svg';

function jsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => path.join(dir, f));
}

/** Hard-coded remote URLs in places that would make the window load something from the network. */
function remoteLoads(text: string): string[] {
  const found: string[] = [];
  const patterns = [
    /\b(?:src|href)\s*=\s*["'`](https?:\/\/[^"'`]+)/gi,
    /url\(\s*["']?(https?:\/\/[^"')]+)/gi,
    /fetch\(\s*["'`](https?:\/\/[^"'`]+)/gi,
    /\bimport\b[^;]*?["'`](https?:\/\/[^"'`]+)/gi,
  ];
  for (const re of patterns) for (const m of text.matchAll(re)) if (!m[1].startsWith(SVG_NS)) found.push(m[1]);
  if (/fonts\.googleapis/i.test(text)) found.push('fonts.googleapis');
  return found;
}

test('the main window loads nothing from the network', () => {
  const files = [
    path.join(root, 'static', 'app.html'),
    path.join(root, 'static', 'app.css'),
    // The shared theme (theme/, a copy of the app-team repo's master) loads before app.css.
    ...readdirSync(path.join(root, 'theme')).filter((f) => /\.(css|js)$/.test(f)).map((f) => path.join(root, 'theme', f)),
    ...jsFiles(path.join(root, 'dist', 'renderer', 'app')),
    ...jsFiles(path.join(root, 'dist', 'renderer', 'shared')),
  ];
  assert.ok(files.length >= 4, 'the built page scripts should exist (run npm run build)');
  for (const file of files) {
    assert.deepEqual(remoteLoads(readFileSync(file, 'utf8')), [], `remote load in ${path.relative(root, file)}`);
  }
});

test('the main window keeps a self-only Content-Security-Policy', () => {
  const html = readFileSync(path.join(root, 'static', 'app.html'), 'utf8');
  const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html);
  assert.equal(meta?.[1], CSP);
});

test('the bundled fonts and license texts are present', () => {
  // The font files ship with the shared theme (theme/fonts, loaded by theme/fonts.css); their license stays in static/fonts.
  for (const f of ['IBMPlexSans-Regular.woff2', 'IBMPlexSans-Medium.woff2', 'IBMPlexSans-SemiBold.woff2', 'IBMPlexMono-Medium.woff2']) {
    assert.ok(existsSync(path.join(root, 'theme', 'fonts', f)), f);
    assert.ok(readFileSync(path.join(root, 'theme', 'fonts.css'), 'utf8').includes(`./fonts/${f}`), f);
  }
  assert.ok(existsSync(path.join(root, 'static', 'fonts', 'OFL.txt')));
  assert.ok(existsSync(path.join(root, 'static', 'licenses', 'catppuccin-MIT.txt')));
});
