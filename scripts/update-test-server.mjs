// Serves a test update on this computer only, so a real update can be tried without posting anything:
//   node scripts/update-test-server.mjs release-test/0.5.91 [port] [--sign] [--fresh] [--paused] [--kbps 2000]
// Then start the older copy with UPDRAFT_UPDATE_FEED=http://127.0.0.1:8977 and click Check for updates. The app only accepts
// another address when it's this computer, so a normal copy can't be pointed anywhere else.
//
// Automatic updates (the Dictation Guard): the link is rewritten to this server, which breaks the release signature, so
//   --sign     signs the served version file again with this computer's release key (docs/releasing.md), dated two
//              days ago so the one-day wait has passed. Without it, automatic updates refuse the file ("unsigned").
//   --fresh    dates it now instead (automatic updates wait: "too-new").
//   --paused   adds "autoPaused": true (automatic updates stop: "paused"; the button still works).
//   --kbps N   sends the installer at about N kilobytes a second (a slow download to dictate over).
// A development copy downloads (never installs) only with UPDRAFT_UPDATE_TEST=1; UPDRAFT_UPDATE_FIRST_CHECK_MS sets
// how long after start the first automatic check comes (default 5000 in that mode).
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadReleaseKey, releaseKeyPath, signManifest } from './release-key.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const valueOf = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const kbps = Number(valueOf('kbps') ?? 0);
const positional = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--kbps');
const folder = path.resolve(positional[0] ?? '');
const port = Number(positional[1] ?? 8977);
const names = ['latest-mac.json', 'latest-windows.json'];
if (!names.some((n) => existsSync(path.join(folder, n)))) {
  console.error(`No version file in ${folder}. Build one with: npm run release -- <version> --dry-run`);
  process.exit(1);
}
let key = null;
if (flag('sign')) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const loaded = loadReleaseKey(releaseKeyPath(), readFileSync(path.join(root, 'src', 'main', 'updates', 'verify.ts'), 'utf8'));
  if (loaded.error) {
    console.error(`Can't sign: ${loaded.error}`);
    process.exit(1);
  }
  key = loaded.key;
}
const releasedAt = () => new Date(Date.now() - (flag('fresh') ? 0 : 48 * 3_600_000)).toISOString();

http
  .createServer((req, res) => {
    const name = path.basename(decodeURIComponent(new URL(req.url, 'http://x').pathname));
    const file = path.join(folder, name);
    if (!existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    console.log(`served ${name}`);
    if (names.includes(name)) {
      const { signature: _s, releasedAt: _r, ...manifest } = JSON.parse(readFileSync(file, 'utf8'));
      manifest.url = `http://127.0.0.1:${port}/${manifest.file}`;
      const served = key ? signManifest(manifest, key, releasedAt()) : manifest;
      if (flag('paused')) served.autoPaused = true;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(served));
      return;
    }
    res.writeHead(200, { 'Content-Length': statSync(file).size });
    const stream = createReadStream(file, kbps > 0 ? { highWaterMark: 16 * 1024 } : undefined);
    if (kbps <= 0) {
      stream.pipe(res);
      return;
    }
    // Slow: one 16 KB piece at a time, paced to about --kbps.
    stream.on('data', (chunk) => {
      stream.pause();
      res.write(chunk);
      setTimeout(() => stream.resume(), (chunk.length / 1024 / kbps) * 1000);
    });
    stream.on('end', () => res.end());
    stream.on('error', () => res.destroy());
  })
  .listen(port, '127.0.0.1', () => console.log(`Test update server on http://127.0.0.1:${port}, serving ${folder}${key ? ' (signed)' : ''}. Press Ctrl+C to stop.`));
