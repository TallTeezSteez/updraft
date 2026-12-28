// Connecting Claude Desktop: find it, then hand it updraft.mcpb.
//
// Claude Desktop's own custom connectors (Settings › Connectors › Add) are called from Anthropic's cloud, so they
// can't reach 127.0.0.1. A Desktop Extension runs on this PC instead: updraft.mcpb holds a small relay that passes
// messages to Updraft's Connectors server (desktop-relay.ts).
//
// Opening it:
// - If .mcpb files open with an app (Windows: a .mcpb entry in the registry; checked with reg.exe, no shell), the
//   file is opened and Claude Desktop shows its installer.
// - Otherwise (the Microsoft Store Claude Desktop registers no .mcpb type), Windows' "pick an app" box is never
//   shown: the file is shown in File Explorer or Finder, Claude Desktop is opened (claude://claude.ai/new), and the
//   sheet gives the steps from Anthropic's help (Settings › Extensions › Advanced settings › Install Extension…).
// - Mac: the file is opened; if macOS says nothing opens it, the same fallback.
// Nothing here is ever run unless the owner clicks Connect for Claude Desktop.
import { execFile } from 'node:child_process';
import { copyFile, lstat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MCPB_FILE } from './desktop-mcpb';

/** The Microsoft Store package's family name (Anthropic's publisher id). */
const STORE_PACKAGE = 'Claude_pzs8sxrjxfjjc';
export const OPEN_CLAUDE_URL = 'claude://claude.ai/new';
const REG_TIMEOUT_MS = 5_000;

export interface DesktopFindDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
  /** The path exists (a file, folder or app alias; links not followed). */
  exists(p: string): Promise<boolean>;
}

const realDesktopFindDeps = (): DesktopFindDeps => ({
  platform: process.platform,
  env: process.env,
  home: os.homedir(),
  exists: (p) => lstat(p).then(() => true, () => false),
});

/** Where Claude Desktop shows up when it's installed. */
export function desktopPlaces(deps: Pick<DesktopFindDeps, 'platform' | 'env' | 'home'>): string[] {
  if (deps.platform === 'win32') {
    const local = deps.env.LOCALAPPDATA || path.win32.join(deps.home, 'AppData', 'Local');
    return [
      // Microsoft Store (MSIX): its command alias and its data folder.
      path.win32.join(local, 'Microsoft', 'WindowsApps', 'claude-desktop.exe'),
      path.win32.join(local, 'Packages', STORE_PACKAGE),
      // The older installer.
      path.win32.join(local, 'AnthropicClaude', 'claude.exe'),
      path.win32.join(local, 'AnthropicClaude'),
    ];
  }
  if (deps.platform === 'darwin') return ['/Applications/Claude.app', path.posix.join(deps.home, 'Applications', 'Claude.app')];
  return [];
}

export async function findClaudeDesktop(deps: DesktopFindDeps = realDesktopFindDeps()): Promise<boolean> {
  for (const p of desktopPlaces(deps)) if (await deps.exists(p)) return true;
  return false;
}

/** reg.exe's answer: its exit code and output. */
export type RegQuery = (key: string) => Promise<{ code: number | null; output: string }>;

const realRegQuery: RegQuery = (key) =>
  new Promise((resolve) => {
    const reg = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
    try {
      execFile(reg, ['query', key, '/s'], { shell: false, windowsHide: true, timeout: REG_TIMEOUT_MS, maxBuffer: 64 * 1024, encoding: 'utf8' }, (err, stdout) => {
        resolve({ code: err ? (typeof err.code === 'number' ? err.code : null) : 0, output: stdout ?? '' });
      });
    } catch {
      resolve({ code: null, output: '' });
    }
  });

/** The registry keys that say which app opens .mcpb files. */
const MCPB_REG_KEYS = [
  'HKCU\\Software\\Classes\\.mcpb',
  'HKCR\\.mcpb',
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.mcpb\\UserChoice',
  // Newer Windows 11 keeps the choice here, with the ProgId in a ProgId subkey.
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.mcpb\\UserChoiceLatest',
];

/**
 * True if some app opens .mcpb files on this Windows PC: a key with a non-empty default value, an OpenWithProgids
 * list, or a UserChoice / UserChoiceLatest ProgId. A bare, empty key doesn't count (opening would show the "pick an
 * app" box).
 */
export async function mcpbAssociatedWindows(query: RegQuery = realRegQuery): Promise<boolean> {
  for (const key of MCPB_REG_KEYS) {
    const r = await query(key);
    if (r.code === 0 && regSaysAssociated(r.output)) return true;
  }
  return false;
}

interface RegValue {
  /** The key the value is in (the HKEY_ line above it). */
  section: string;
  name: string;
  /** reg.exe shows the default value's name in brackets, in Windows' language: "(Default)", "(Standard)"… */
  isDefault: boolean;
  data: string;
}

/** Reads `reg query <key> /s` output: key lines start with HKEY_, value lines are "name  REG_TYPE  data". */
function regValues(output: string): RegValue[] {
  const values: RegValue[] = [];
  let section = '';
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^HKEY_/i.test(line)) {
      section = line;
      continue;
    }
    const m = /^(.+?)\s+(REG_[A-Z_]+)(?:\s+(.*))?$/.exec(line);
    if (!m) continue;
    const name = m[1].trim();
    values.push({ section, name, isDefault: /^\(.+\)$/.test(name), data: (m[3] ?? '').trim() });
  }
  return values;
}

export function regSaysAssociated(output: string): boolean {
  return regValues(output).some(
    (v) =>
      (/\\OpenWithProgids$/i.test(v.section) && !v.isDefault) ||
      (/\\(UserChoice|UserChoiceLatest|UserChoiceLatest\\ProgId)$/i.test(v.section) && /^ProgId$/i.test(v.name) && Boolean(v.data)) ||
      (/\\\.mcpb$/i.test(v.section) && v.isDefault && Boolean(v.data)),
  );
}

/** The registry keys of the claude:// link Claude Desktop registers (the Store app and the older installer both do). */
export const CLAUDE_SCHEME_KEYS = ['HKCU\\Software\\Classes\\claude', 'HKCR\\claude'];

/**
 * True if claude:// links open an app on this Windows PC: the claude key itself has a "URL Protocol" value. Leftover
 * folders after an uninstall don't count, so opening the link can never bring up Windows' "get an app" box.
 */
export async function claudeSchemeWindows(query: RegQuery = realRegQuery): Promise<boolean> {
  for (const key of CLAUDE_SCHEME_KEYS) {
    const r = await query(key);
    if (r.code === 0 && regSaysScheme(r.output)) return true;
  }
  return false;
}

export function regSaysScheme(output: string): boolean {
  return regValues(output).some((v) => /\\claude$/i.test(v.section) && /^URL Protocol$/i.test(v.name));
}

export interface OpenDeps {
  platform: NodeJS.Platform;
  /** updraft.mcpb in the app's resources (outside app.asar), or null when running from source. */
  resourceFile: string | null;
  /** Makes it from the compiled relay (running from source). */
  buildFile(dest: string): Promise<void>;
  /** Updraft's data folder: the file is copied here, so it's somewhere easy to find. */
  userData: string;
  copy(from: string, to: string): Promise<void>;
  associated(): Promise<boolean>;
  /** shell.openPath: '' when it worked, else the error. */
  openPath(p: string): Promise<string>;
  showItemInFolder(p: string): void;
  openExternal(url: string): Promise<void>;
  /** Windows: claude:// links open an app (claudeSchemeWindows). Not asked on the Mac, where an unknown link just fails. */
  schemeRegistered(): Promise<boolean>;
}

/** 'opened': Claude Desktop's installer should be up. 'manual': the file is shown, follow the steps. */
export type OpenResult = { how: 'opened' | 'manual'; file: string } | { how: 'failed'; file: null };

export async function openInstaller(deps: OpenDeps): Promise<OpenResult> {
  const file = path.join(deps.userData, MCPB_FILE);
  try {
    // The packaged copy first; made fresh only when running from source (or if that copy is missing).
    if (!deps.resourceFile || !(await deps.copy(deps.resourceFile, file).then(() => true, () => false))) await deps.buildFile(file);
  } catch {
    return { how: 'failed', file: null };
  }
  // Windows: only open it when something opens .mcpb files, so the "pick an app" box never appears.
  const tryOpen = deps.platform === 'win32' ? await deps.associated().catch(() => false) : deps.platform === 'darwin';
  if (tryOpen) {
    const err = await deps.openPath(file).catch((e: unknown) => String(e) || 'failed');
    if (!err) return { how: 'opened', file };
  }
  deps.showItemInFolder(file);
  // Windows: only when claude:// is registered, so leftovers of an uninstalled Claude Desktop never bring up the
  // "get an app" box.
  const openClaude = deps.platform === 'win32' ? await deps.schemeRegistered().catch(() => false) : true;
  if (openClaude) await deps.openExternal(OPEN_CLAUDE_URL).catch(() => {});
  return { how: 'manual', file };
}

export const copyMcpb = (from: string, to: string) => copyFile(from, to);
