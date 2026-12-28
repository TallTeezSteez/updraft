// Writes the Updraft icon files from the drawing in src/main/icon.ts (run `npm run build` first):
//   build/icon.ico      every Windows size, for Updraft.exe, the installer and shortcuts
//   build/icon-*.png    previews (16, 24, 32, 48, 256)
//   build/updraft.svg   the vector version
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { drawIconRgba, encodePng, iconSvg, makeIco } = require(path.join(repo, 'dist', 'main', 'icon.js'));
const out = path.join(repo, 'build');
mkdirSync(out, { recursive: true });
writeFileSync(path.join(out, 'icon.ico'), makeIco());
for (const s of [16, 24, 32, 48, 256]) writeFileSync(path.join(out, `icon-${s}.png`), encodePng(drawIconRgba(s), s));
writeFileSync(path.join(out, 'updraft.svg'), iconSvg());
console.log(`icon files written to ${out}`);
