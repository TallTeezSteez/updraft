// Finding and running an AI app's command (Claude Code's `claude`, Gemini CLI's `gemini`) for Connect and
// Disconnect, never through a shell.
//
// Node refuses to run .cmd/.bat files with execFile unless a shell is used (CVE-2024-27980), and a shell would
// mean quoting the key into a command line a shell parses. So:
// - Windows: claude.exe first (the native installer puts it in %USERPROFILE%\.local\bin; also anywhere on PATH).
//   An npm install (claude.cmd) is run as its JavaScript file: with Updraft's own program as Node
//   (ELECTRON_RUN_AS_NODE=1; the Windows build sets no fuses, so that's allowed) or with a node.exe found on PATH.
// - Mac: ~/.local/bin, /opt/homebrew/bin, /usr/local/bin, then PATH. An npm install (a script that starts with #!)
//   is run with a node found there (the Mac build turns runAsNode off, so Updraft's program can't be Node).
// - Nothing found: the page offers the private Copy setup instead.
// Gemini CLI is found the same way (CliSpec), and its npm install also needs Node 20 or newer.
//
// The key is on the child's command line for the moment `claude mcp add` runs (docs/connectors.md says so). It is
// never in Updraft's log, and no message shown or logged ever includes the command, its arguments or its output.
// Every run: no shell, hidden window, 15 s limit, started in the home folder, and lowered to below-normal priority
// right after it starts, so it never competes with dictation.
import { execFile, type ExecFileOptions } from 'node:child_process';
import { open, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const CLAUDE_TIMEOUT_MS = 15_000;

export interface ClaudeLaunch {
  /** The program to run. */
  file: string;
  /** Put before the app's own arguments (the JavaScript file, for an npm install). */
  prefix: string[];
  /** Extra environment for the child (ELECTRON_RUN_AS_NODE for Updraft-as-Node). */
  env: Record<string, string>;
  how: 'exe' | 'npm-electron' | 'npm-node';
}

export interface FindDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
  /** Updraft's own program (process.execPath). */
  execPath: string;
  /** True when running inside Electron (so execPath can act as Node on Windows). */
  electron: boolean;
  /** A regular file (following links). */
  isFile(p: string): Promise<boolean>;
  realpath(p: string): Promise<string>;
  /** The start of a file as text, or null. */
  head(p: string, bytes: number): Promise<string | null>;
  /** Updraft-as-Node's Node version (process.versions.node). Only asked when an app needs a minimum. */
  ownNodeVersion?: string;
  /** `<node> --version` for a found node (no shell, 5 s limit), or null. Only asked when an app needs a minimum. */
  nodeVersion?(file: string): Promise<string | null>;
}

function withoutRunAsNode(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

export const realFindDeps = (): FindDeps => ({
  platform: process.platform,
  env: process.env,
  home: os.homedir(),
  execPath: process.execPath,
  electron: Boolean(process.versions.electron),
  isFile: async (p) => stat(p).then((s) => s.isFile(), () => false),
  realpath: (p) => realpath(p),
  head: async (p, bytes) => {
    // Only the first bytes: claude itself can be a 300 MB program.
    let fh: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fh = await open(p, 'r');
      const buf = Buffer.alloc(bytes);
      const { bytesRead } = await fh.read(buf, 0, bytes, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } catch {
      return null;
    } finally {
      await fh?.close().catch(() => {});
    }
  },
  ownNodeVersion: process.versions.node,
  nodeVersion: (file) =>
    new Promise((resolve) => {
      try {
        const child = execFile(
          file,
          ['--version'],
          { shell: false, windowsHide: true, timeout: NODE_VERSION_TIMEOUT_MS, killSignal: 'SIGKILL', encoding: 'utf8', env: withoutRunAsNode(process.env), cwd: os.homedir() },
          (err, out) => resolve(err ? null : String(out).trim()),
        );
        if (typeof child.pid === 'number') {
          try {
            lowerPriority(child.pid);
          } catch {
            /* already gone */
          }
        }
      } catch {
        resolve(null);
      }
    }),
});

/** One `node --version` at most this long, and all of them together (every node tried in one search) at most... */
const NODE_VERSION_TIMEOUT_MS = 5000;
/** ... this long. After that, the rest count as too old (so the page offers Copy setup). */
export const NODE_VERSION_BUDGET_MS = 8000;

/** `deps.nodeVersion`, but every call of one search shares one time limit. */
export function budgetedNodeVersion(deps: FindDeps, budgetMs = NODE_VERSION_BUDGET_MS, now: () => number = Date.now): FindDeps['nodeVersion'] {
  const ask = deps.nodeVersion;
  if (!ask) return undefined;
  const end = now() + budgetMs;
  return (file) => {
    const left = end - now();
    if (left <= 0) return Promise.resolve(null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), left)));
    return Promise.race([ask(file).catch(() => null), late]).finally(() => clearTimeout(timer));
  };
}

/** Which app's command to find. Claude Code and Gemini CLI are found the same way. */
export interface CliSpec {
  /** The command's name: `claude`, `gemini`. */
  command: string;
  /** Windows: folders (under the home folder) tried for `<command>.exe` before PATH. */
  winExeDirs: string[][];
  /** The npm package's folder under node_modules, one part per item. */
  npmPackage: string[];
  /** The package.json "bin" entry's name, and the file tried if there's no "bin". */
  binName: string;
  defaultEntry: string;
  /** The lowest Node major version an npm install runs on, if it has one. */
  minNode?: number;
  /**
   * False: never run it with Updraft as Node, only with a real node. Gemini CLI's argument reader (yargs) sees
   * Electron and drops one argument too few, so it reads its own file name as a prompt and refuses `mcp add`.
   */
  electronNode?: boolean;
}

const CLAUDE_SPEC: CliSpec = { command: 'claude', winExeDirs: [['.local', 'bin']], npmPackage: ['@anthropic-ai', 'claude-code'], binName: 'claude', defaultEntry: 'cli.js' };

/** True if a version text ("v22.1.0", "22.1.0") has at least the major version `min`. */
export function nodeAtLeast(version: string | null | undefined, min: number): boolean {
  const m = /^v?(\d+)\./.exec((version ?? '').trim());
  return m !== null && Number(m[1]) >= min;
}

/** Whether a Node (null: Updraft-as-Node) is new enough for the app. Apps with no minimum never ask. */
async function nodeOk(deps: FindDeps, spec: CliSpec, node: string | null): Promise<boolean> {
  if (!spec.minNode) return true;
  const version = node === null ? deps.ownNodeVersion : await deps.nodeVersion?.(node).catch(() => null);
  return nodeAtLeast(version, spec.minNode);
}

/** PATH's folders, absolute ones only (a relative entry would depend on the current folder). */
function pathDirs(deps: FindDeps, p: typeof path.win32 | typeof path.posix): string[] {
  const raw = deps.env.PATH ?? deps.env.Path ?? '';
  return raw.split(deps.platform === 'win32' ? ';' : ':').map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter((d) => d && p.isAbsolute(d));
}

function unique(list: string[], caseless: boolean): string[] {
  const seen = new Set<string>();
  return list.filter((x) => {
    const k = caseless ? x.toLowerCase() : x;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

async function firstFile(deps: FindDeps, list: string[]): Promise<string | null> {
  for (const f of list) if (await deps.isFile(f)) return f;
  return null;
}

/** The first node in the list that is new enough (any node, for an app with no minimum), or null. */
async function firstNode(deps: FindDeps, spec: CliSpec, list: string[]): Promise<string | null> {
  if (!spec.minNode) return firstFile(deps, list);
  for (const f of list) if ((await deps.isFile(f)) && (await nodeOk(deps, spec, f))) return f;
  return null;
}

/** The script an npm install of the app's package starts (its package.json "bin"), or null. */
async function npmEntry(deps: FindDeps, spec: CliSpec, p: typeof path.win32 | typeof path.posix, pkgDir: string): Promise<string | null> {
  let bin: string | null = null;
  const text = await deps.head(p.join(pkgDir, 'package.json'), 64 * 1024);
  if (text) {
    try {
      const pkg = JSON.parse(text) as { bin?: unknown };
      if (typeof pkg.bin === 'string') bin = pkg.bin;
      else if (pkg.bin && typeof pkg.bin === 'object' && typeof (pkg.bin as Record<string, unknown>)[spec.binName] === 'string') bin = (pkg.bin as Record<string, string>)[spec.binName];
    } catch {
      /* fall back to the default entry */
    }
  }
  const entry = p.resolve(pkgDir, bin ?? spec.defaultEntry);
  // Never anything outside the package folder.
  if (!entry.toLowerCase().startsWith(pkgDir.toLowerCase() + p.sep)) return null;
  return (await deps.isFile(entry)) ? entry : null;
}

const SCRIPT = /\.(c|m)?js$/i;

async function findWindows(deps: FindDeps, spec: CliSpec): Promise<ClaudeLaunch | null> {
  const p = path.win32;
  const dirs = pathDirs(deps, p);
  const exeName = `${spec.command}.exe`;
  const exe = await firstFile(deps, unique([...spec.winExeDirs.map((d) => p.join(deps.home, ...d, exeName)), ...dirs.map((d) => p.join(d, exeName))], true));
  if (exe) return { file: exe, prefix: [], env: {}, how: 'exe' };
  // npm: the folder holding claude.cmd (gemini.cmd) also holds node_modules\<the package>.
  const npmDirs: string[] = [];
  if (deps.env.APPDATA) npmDirs.push(p.join(deps.env.APPDATA, 'npm'));
  for (const d of dirs) if (await deps.isFile(p.join(d, `${spec.command}.cmd`))) npmDirs.push(d);
  for (const dir of unique(npmDirs, true)) {
    const entry = await npmEntry(deps, spec, p, p.join(dir, 'node_modules', ...spec.npmPackage));
    if (!entry) continue;
    if (/\.exe$/i.test(entry)) return { file: entry, prefix: [], env: {}, how: 'exe' };
    if (!SCRIPT.test(entry)) continue;
    if (deps.electron && spec.electronNode !== false && (await nodeOk(deps, spec, null))) return { file: deps.execPath, prefix: [entry], env: { ELECTRON_RUN_AS_NODE: '1' }, how: 'npm-electron' };
    const node = await firstNode(deps, spec, unique([p.join(dir, 'node.exe'), ...dirs.map((d) => p.join(d, 'node.exe'))], true));
    if (node) return { file: node, prefix: [entry], env: {}, how: 'npm-node' };
  }
  return null;
}

async function findPosix(deps: FindDeps, spec: CliSpec): Promise<ClaudeLaunch | null> {
  const p = path.posix;
  const dirs = unique([p.join(deps.home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', ...pathDirs(deps, p)], false);
  for (const dir of dirs) {
    const candidate = p.join(dir, spec.command);
    if (!(await deps.isFile(candidate))) continue;
    let real = candidate;
    try {
      real = await deps.realpath(candidate);
    } catch {
      /* use the link itself */
    }
    const head = (await deps.head(real, 256)) ?? '';
    const script = SCRIPT.test(real) || (head.startsWith('#!') && /\bnode\b/.test(head.split('\n')[0]));
    if (!script) return { file: candidate, prefix: [], env: {}, how: 'exe' };
    // The Mac build keeps runAsNode off, so a node from the usual places runs the script.
    const node = await firstNode(deps, spec, unique([p.join(p.dirname(candidate), 'node'), ...dirs.map((d) => p.join(d, 'node'))], false));
    if (node) return { file: node, prefix: [real], env: {}, how: 'npm-node' };
  }
  return null;
}

/** How to run an app's command here, or null if it isn't found (then the page offers Copy setup). */
export function findCli(spec: CliSpec, deps: FindDeps = realFindDeps()): Promise<ClaudeLaunch | null> {
  const searchDeps: FindDeps = spec.minNode ? { ...deps, nodeVersion: budgetedNodeVersion(deps) } : deps;
  return searchDeps.platform === 'win32' ? findWindows(searchDeps, spec) : findPosix(searchDeps, spec);
}

/** How to run Claude Code here, or null if it isn't found (then the page offers Copy setup). */
export function findClaude(deps: FindDeps = realFindDeps()): Promise<ClaudeLaunch | null> {
  return findCli(CLAUDE_SPEC, deps);
}

export interface RunResult {
  ok: boolean;
  /** The exit code, or null if it didn't exit by itself. */
  code: number | null;
  timedOut: boolean;
  /** The program couldn't be started at all. */
  missing: boolean;
  /**
   * What it printed (capped). Used only to recognise "already exists" and "not found"; never logged or shown,
   * because the app may echo what it was given.
   */
  output: string;
}

export type ExecFileLike = (file: string, args: string[], opts: ExecFileOptions & { encoding: 'utf8' }, cb: (err: (Error & { code?: unknown; killed?: boolean; signal?: unknown }) | null, stdout: string, stderr: string) => void) => unknown;

/** The options every run uses: no shell ever, hidden window, 15 s limit, the home folder as its folder. */
export function runOptions(launch: ClaudeLaunch, baseEnv: NodeJS.ProcessEnv, timeoutMs: number, cwd: string = os.homedir()): ExecFileOptions & { encoding: 'utf8' } {
  const env = withoutRunAsNode(baseEnv);
  Object.assign(env, launch.env);
  return { shell: false, windowsHide: true, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, encoding: 'utf8', env, cwd };
}

/** Below normal, like the Connectors worker (manager.ts). */
export const lowerPriority = (pid: number): void => os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);

/** Runs the app's command with `args`. Never throws, never rejects, never logs. */
export function runClaude(
  launch: ClaudeLaunch,
  args: string[],
  opts: { exec?: ExecFileLike; env?: NodeJS.ProcessEnv; timeoutMs?: number; cwd?: string; setPriority?(pid: number): void } = {},
): Promise<RunResult> {
  const exec = opts.exec ?? (execFile as unknown as ExecFileLike);
  const timeoutMs = opts.timeoutMs ?? CLAUDE_TIMEOUT_MS;
  const setPriority = opts.setPriority ?? lowerPriority;
  return new Promise((resolve) => {
    try {
      const child = exec(launch.file, [...launch.prefix, ...args], runOptions(launch, opts.env ?? process.env, timeoutMs, opts.cwd), (err, stdout, stderr) => {
        const output = `${stdout ?? ''}\n${stderr ?? ''}`.slice(0, 8192);
        if (!err) return resolve({ ok: true, code: 0, timedOut: false, missing: false, output });
        const missing = err.code === 'ENOENT' || err.code === 'EACCES';
        const timedOut = !missing && Boolean(err.killed) && err.signal != null;
        resolve({ ok: false, code: typeof err.code === 'number' ? err.code : null, timedOut, missing, output });
      }) as { pid?: unknown } | undefined;
      // Right after it starts: it never competes with dictation. A child that already ended is fine to skip.
      if (child && typeof child.pid === 'number') {
        try {
          setPriority(child.pid);
        } catch {
          /* already gone, or not allowed: it still runs, at normal priority */
        }
      }
    } catch {
      resolve({ ok: false, code: null, timedOut: false, missing: true, output: '' });
    }
  });
}

/** Claude Code says this when Updraft is already in its list. */
export const ALREADY_EXISTS = /already exists/i;
/**
 * ... and this when it isn't (Claude Code 2.1.319: `No MCP server named "updraft" in user scope`). Only that shape:
 * any other "not found" (a missing file, a broken install) is a real failure, so the record is kept.
 */
export const NOT_IN_LIST = /no (mcp )?server (found )?(with|named)/i;

/** A message for a failed run, made only from the step and the result's numbers: never its arguments or output. */
export function failureMessage(step: 'add' | 'remove', r: RunResult, appName = 'Claude Code'): string {
  const what = step === 'add' ? "couldn't add Updraft" : "couldn't remove Updraft";
  if (r.missing) return `${appName} couldn't be started on this PC.`;
  if (r.timedOut) return `${appName} ${what}: it didn't finish within ${CLAUDE_TIMEOUT_MS / 1000} seconds.`;
  return `${appName} ${what}${r.code === null ? '.' : ` (it stopped with code ${r.code}).`}`;
}
