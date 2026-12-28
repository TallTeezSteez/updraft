// Makes updraft.mcpb, the Claude Desktop extension (see src/main/connectors/desktop-mcpb.ts). Needs the compiled app
// (dist/). The package scripts put it in the stage folder, so it lands in the resources folder outside app.asar.
//   node scripts/build-mcpb.mjs <out file> [version]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

/** Writes the extension to `outFile` and returns its size in bytes. */
export function writeMcpb(outFile, version) {
  const dist = path.join(repo, 'dist', 'main', 'connectors');
  const { buildMcpb } = require(path.join(dist, 'desktop-mcpb.js'));
  const zip = buildMcpb(version, readFileSync(path.join(dist, 'desktop-relay.js'), 'utf8'));
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, zip);
  return zip.length;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const out = process.argv[2];
  if (!out) throw new Error('usage: node scripts/build-mcpb.mjs <out file> [version]');
  const version = process.argv[3] ?? require(path.join(repo, 'package.json')).version;
  console.log(`${out}: ${writeMcpb(path.resolve(out), version)} bytes`);
}
