// updraft.mcpb: the Claude Desktop extension Updraft ships. It's made at package time (scripts/package.mjs and
// package-mac.mjs, via scripts/build-mcpb.mjs) and packed outside app.asar as an extra resource, so Claude Desktop
// can open it. It holds no key: Claude Desktop asks for one when it installs the extension and keeps it in
// Credential Manager (Windows) or Keychain (Mac).
//
// An .mcpb is a zip with manifest.json (spec: https://github.com/modelcontextprotocol/mcpb/blob/main/MANIFEST.md,
// manifest_version 0.3) and the server. The server is desktop-relay.js, run by Claude Desktop's built-in Node.
// The zip is written here by hand (stored + deflate, no library), with fixed times so every build is the same.
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';
import { RELAY_KEY_ENV } from './desktop-relay';

export const MCPB_FILE = 'updraft.mcpb';
/** Where it sits in the app's resources folder (outside app.asar). */
export const MCPB_RESOURCE_DIR = 'connectors';
const MCPB_MANIFEST_VERSION = '0.3';
export const MCPB_KEY_FIELD = 'updraft_key';
export const MCPB_ENTRY = 'server/index.js';
/** The relay itself, next to the starter. */
export const MCPB_RELAY = 'server/relay.js';

/**
 * The entry point: a starter that always starts the relay. Claude Desktop's built-in Node (its nodeHost) loads the
 * entry with import(), so a `require.main === module` check is false there and the relay would never start: the
 * extension sat on "starting" forever (0.7.4). System Node runs it directly; both work with this starter.
 */
export const MCPB_STARTER = `'use strict';\n// Starts Updraft's relay. Claude Desktop may run this file directly or load it with import(); either way it starts.\nrequire('./relay.js').startRelay();\n`;

/** The four read-only tools (the same names as tools.ts; a test keeps them in step). */
export const MCPB_TOOLS = [
  { name: 'list_recent_meetings', description: 'Lists your Updraft meetings, newest first.' },
  { name: 'search_meetings', description: 'Finds meetings by words in the title, transcript or AI notes.' },
  { name: 'get_transcript', description: "One meeting's transcript." },
  { name: 'get_meeting_notes', description: "One meeting's AI notes." },
] as const;

export function mcpbManifest(version: string): Record<string, unknown> {
  return {
    manifest_version: MCPB_MANIFEST_VERSION,
    name: 'updraft',
    display_name: 'Updraft',
    version,
    description: 'Lets Claude search your Updraft meetings on this computer. Read-only: transcripts and AI notes, never your own notes.',
    author: { name: 'The Updraft authors' },
    server: {
      type: 'node',
      entry_point: MCPB_ENTRY,
      mcp_config: {
        command: 'node',
        args: [`\${__dirname}/${MCPB_ENTRY}`],
        // The key goes by environment variable, as the spec recommends for secrets.
        env: { [RELAY_KEY_ENV]: `\${user_config.${MCPB_KEY_FIELD}}`, UPDRAFT_RELAY_VERSION: version },
      },
    },
    tools: MCPB_TOOLS.map((t) => ({ name: t.name, description: t.description })),
    keywords: ['meetings', 'transcripts', 'updraft'],
    compatibility: { platforms: ['win32', 'darwin'], runtimes: { node: '>=18.0.0' } },
    user_config: {
      [MCPB_KEY_FIELD]: {
        type: 'string',
        title: 'Updraft key',
        description: 'Updraft copied this when you clicked Connect in Settings › Connectors. Paste it here.',
        sensitive: true,
        required: true,
      },
    },
  };
}

/** The relay as it goes into the extension (the compiled desktop-relay.js, minus its source-map line). */
export function relayForMcpb(compiled: string): string {
  return compiled.replace(/\r?\n\/\/# sourceMappingURL=.*\s*$/, '\n');
}

// ---- A small zip writer and reader ----

export interface ZipEntry {
  name: string;
  data: Buffer;
}

// 2026-01-01 00:00, in DOS time.
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

export function writeZip(entries: readonly ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const deflated = deflateRawSync(e.data, { level: 9 });
    const useDeflate = deflated.length < e.data.length;
    const body = useDeflate ? deflated : e.data;
    const crc = crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(useDeflate ? 8 : 0, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** Reads a zip written by writeZip (or any plain zip without zip64). Checks every CRC. */
export function readZip(zip: Buffer): ZipEntry[] {
  const endAt = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (endAt < 0) throw new Error('not a zip');
  const count = zip.readUInt16LE(endAt + 10);
  let p = zip.readUInt32LE(endAt + 16);
  const out: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central directory');
    const method = zip.readUInt16LE(p + 10);
    const crc = zip.readUInt32LE(p + 16);
    const size = zip.readUInt32LE(p + 20);
    const nameLen = zip.readUInt16LE(p + 28);
    const extraLen = zip.readUInt16LE(p + 30);
    const commentLen = zip.readUInt16LE(p + 32);
    const localAt = zip.readUInt32LE(p + 42);
    const name = zip.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const dataAt = localAt + 30 + zip.readUInt16LE(localAt + 26) + zip.readUInt16LE(localAt + 28);
    const raw = zip.subarray(dataAt, dataAt + size);
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    if (crc32(data) !== crc) throw new Error(`bad CRC for ${name}`);
    out.push({ name, data });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** The whole extension: manifest.json, the starter and the relay. */
export function buildMcpb(version: string, compiledRelay: string): Buffer {
  return writeZip([
    { name: 'manifest.json', data: Buffer.from(`${JSON.stringify(mcpbManifest(version), null, 2)}\n`) },
    { name: MCPB_ENTRY, data: Buffer.from(MCPB_STARTER) },
    { name: MCPB_RELAY, data: Buffer.from(relayForMcpb(compiledRelay)) },
  ]);
}
