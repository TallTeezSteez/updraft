// Tailscale (Connectors step 6b): finding the `tailscale` command, reading `tailscale status --json` and
// `tailscale serve status --json`, and running it. Electron-free and every program run is injectable, so it's
// unit-tested with a fake CLI.
// - Never through a shell: execFile/spawn with the file and an argument list, windowsHide, below-normal priority.
// - Short time limits on every one-off run. The only long-running one is `tailscale funnel` (funnel.ts).
// - Nothing here ever sees the Connectors key or any meeting text.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TAILSCALE_MIN_VERSION, type TailscaleStatus } from '../../shared/connectors';

/** One-off runs (status, serve status, funnel off) stop after this. */
const TAILSCALE_TIMEOUT_MS = 10_000;

export interface CliResult {
  /** Exit code (null if it never started or was stopped). */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The program couldn't be started (not there any more, or not allowed). */
  missing: boolean;
}

/** The running `tailscale funnel` (or a fake one in tests). */
export interface FunnelChild {
  readonly pid: number | undefined;
  onOutput(fn: (text: string) => void): void;
  onExit(fn: (code: number | null) => void): void;
  kill(): void;
}

/** How Updraft runs the tailscale command (tests give a fake one). */
export interface TailscaleCli {
  run(args: string[], timeoutMs?: number): Promise<CliResult>;
  /** Starts a long-running command (`tailscale funnel …`), its output captured for status only. */
  spawn(args: string[]): FunnelChild;
}

export const lowerPriority = (pid: number): void => os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);

function tryLower(pid: number | undefined, setPriority: (pid: number) => void): void {
  if (typeof pid !== 'number') return;
  try {
    setPriority(pid);
  } catch {
    /* already gone, or not allowed: it still runs, at normal priority */
  }
}

/** Where Tailscale's command is, on Windows and the Mac. Then PATH. */
export function tailscaleCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const pathDirs = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  if (platform === 'win32') {
    const programFiles = [env.ProgramFiles, 'C:\\Program Files'].filter((p): p is string => Boolean(p));
    return [...new Set([...programFiles.map((p) => join(p, 'Tailscale', 'tailscale.exe')), ...pathDirs.map((d) => join(d, 'tailscale.exe'))])];
  }
  return [...new Set(['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', ...pathDirs.map((d) => join(d, 'tailscale'))])];
}

/** The tailscale command's full path, or null if Tailscale isn't installed. */
export function findTailscale(opts: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; exists?(p: string): boolean } = {}): string | null {
  const exists = opts.exists ?? existsSync;
  for (const p of tailscaleCandidates(opts.platform ?? process.platform, opts.env ?? process.env)) {
    try {
      if (exists(p)) return p;
    } catch {
      /* unreadable folder on PATH */
    }
  }
  return null;
}

/** The real CLI: `file` with an argument list, no shell, hidden, below-normal priority. */
export function realCli(file: string, opts: { setPriority?(pid: number): void } = {}): TailscaleCli {
  const setPriority = opts.setPriority ?? lowerPriority;
  return {
    run: (args, timeoutMs = TAILSCALE_TIMEOUT_MS) =>
      new Promise((resolve) => {
        try {
          const child = execFile(file, args, { shell: false, windowsHide: true, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, encoding: 'utf8', cwd: os.homedir() }, (err, stdout, stderr) => {
            if (!err) return resolve({ code: 0, stdout, stderr, timedOut: false, missing: false });
            const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
            const missing = e.code === 'ENOENT' || e.code === 'EACCES';
            resolve({ code: typeof e.code === 'number' ? e.code : null, stdout: stdout ?? '', stderr: stderr ?? '', timedOut: !missing && Boolean(e.killed) && e.signal != null, missing });
          });
          tryLower(child.pid, setPriority);
        } catch {
          resolve({ code: null, stdout: '', stderr: '', timedOut: false, missing: true });
        }
      }),
    spawn: (args) => {
      const child = spawn(file, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], cwd: os.homedir() });
      tryLower(child.pid, setPriority);
      const outputs: ((text: string) => void)[] = [];
      const exits: ((code: number | null) => void)[] = [];
      let exited = false;
      const out = (b: Buffer) => {
        for (const fn of outputs) fn(b.toString('utf8'));
      };
      child.stdout?.on('data', out);
      child.stderr?.on('data', out);
      const done = (code: number | null) => {
        if (exited) return;
        exited = true;
        for (const fn of exits) fn(code);
      };
      child.on('exit', (code) => done(code));
      child.on('error', () => done(null));
      return {
        pid: child.pid,
        onOutput: (fn) => void outputs.push(fn),
        onExit: (fn) => void exits.push(fn),
        kill: () => {
          try {
            child.kill();
          } catch {
            /* already gone */
          }
        },
      };
    },
  };
}

/** The JSON in a command's output: from its first "{" (Tailscale may print a version warning before it). */
export function parseJsonOutput(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  try {
    const v: unknown = JSON.parse(text.slice(start));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** "1.76.1-t1234-gabcd" >= "1.52.0"? An unreadable version counts as new enough (Tailscale says the rest). */
export function versionAtLeast(version: string | null, min: string = TAILSCALE_MIN_VERSION): boolean {
  if (!version) return true;
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version.trim());
  if (!m) return true;
  const have = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
  const want = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (have[i] !== want[i]) return have[i] > want[i];
  }
  return true;
}

/** "443,8443,10000" or "1-65535": does it include `port`? */
function portsInclude(list: string, port: number): boolean {
  return list.split(',').some((part) => {
    const [a, b] = part.trim().split('-').map(Number);
    return Number.isFinite(a) && (Number.isFinite(b) ? port >= a && port <= b : port === a);
  });
}

/** The node attribute that limits Funnel's ports. */
const FUNNEL_PORTS_CAP = 'https://tailscale.com/cap/funnel-ports';

/**
 * `tailscale status --json --peers=false` (ipnstate.Status) as Updraft needs it. Tolerant: missing fields mean "not
 * known", and capabilities are read from Self.CapMap's keys (current) or Self.Capabilities (older, deprecated).
 * HTTPS certificates are on when CertDomains has a name or the node has the "https" capability. Funnel is allowed
 * when the node has the "funnel" attribute and (if a funnel-ports attribute is there) it includes 443, 8443 or 10000.
 */
export function parseStatus(result: CliResult | null): TailscaleStatus {
  const none: TailscaleStatus = { installed: result !== null && !result.missing, running: false, backendState: null, version: null, versionOk: true, dnsName: null, magicDnsSuffix: null, magicDns: null, https: false, funnel: false, funnelPorts: [] };
  if (!result || result.missing) return { ...none, installed: false };
  const j = parseJsonOutput(result.stdout);
  const backendState = j ? str(j.BackendState) : null;
  // No JSON, or no BackendState: the service didn't answer ("failed to connect to local Tailscale service").
  if (!j || !backendState) return none;
  const self = obj(j.Self);
  const tailnet = obj(j.CurrentTailnet);
  const version = str(j.Version);
  const rawDns = self ? str(self.DNSName) : null;
  const dnsName = rawDns ? rawDns.replace(/\.$/, '').toLowerCase() : null;
  const suffix = str(j.MagicDNSSuffix) ?? (tailnet ? str(tailnet.MagicDNSSuffix) : null);
  const magicDns = tailnet && typeof tailnet.MagicDNSEnabled === 'boolean' ? tailnet.MagicDNSEnabled : null;
  const caps = new Set<string>();
  const capMap = self ? obj(self.CapMap) : null;
  if (capMap) for (const k of Object.keys(capMap)) caps.add(k);
  if (self && Array.isArray(self.Capabilities)) for (const c of self.Capabilities) if (typeof c === 'string') caps.add(c);
  const certDomains = Array.isArray(j.CertDomains) ? j.CertDomains.filter((d) => typeof d === 'string' && d) : [];
  const https = certDomains.length > 0 || caps.has('https');
  let funnelPorts = caps.has('funnel') ? [...FUNNEL_PUBLIC_PORTS] : [];
  for (const c of caps) {
    if (!c.startsWith(`${FUNNEL_PORTS_CAP}?`)) continue;
    let ports: string | null = null;
    try {
      ports = new URL(c).searchParams.get('ports');
    } catch {
      /* not a URL: ignored */
    }
    if (ports !== null) funnelPorts = funnelPorts.filter((p) => portsInclude(ports!, p));
  }
  return {
    installed: true,
    running: true,
    backendState,
    version,
    versionOk: versionAtLeast(version),
    dnsName: dnsName && /^[a-z0-9.-]+$/.test(dnsName) && dnsName.includes('.') ? dnsName : null,
    magicDnsSuffix: suffix ? suffix.replace(/\.$/, '').toLowerCase() : null,
    magicDns,
    https,
    funnel: funnelPorts.length > 0,
    funnelPorts,
  };
}

/**
 * The public ports Updraft may use, in order. 443 first: claude.ai only connects to the standard port (seen live on
 * 2026-11-08: :8443 got no connection from claude.ai). 8443 and 10000 are fallbacks, used only when 443 is taken by
 * something else, and may not work with claude.ai. A port someone else uses is never touched.
 */
export const FUNNEL_PUBLIC_PORTS: readonly number[] = [443, 8443, 10000];

/** What's on one of Tailscale's public ports, from `tailscale serve status --json` (ipn.ServeConfig). */
export interface ServeOnPort {
  /** A saved (background) "/" on that port forwarding to Updraft's port: left by an earlier run. Safe to turn off. */
  oursBackground: boolean;
  /** A foreground session (a running `tailscale funnel`) forwarding that port's "/" to Updraft's port. */
  oursForeground: boolean;
  /** The port is used for anything else (another proxy or path, a file, a raw TCP forward): Updraft leaves it alone. */
  other: boolean;
}

function proxiesTo(handler: unknown, port: number): boolean {
  const p = obj(handler) ? str((handler as Record<string, unknown>).Proxy) : null;
  if (!p) return false;
  const target = p.replace(/^https?:\/\//, '').replace(/\/$/, '').toLowerCase();
  return target === String(port) || target === `127.0.0.1:${port}` || target === `localhost:${port}`;
}

function scanPort(config: Record<string, unknown> | null, dnsName: string | null, port: number, httpsPort: number): { ours: boolean; other: boolean } {
  const out = { ours: false, other: false };
  if (!config) return out;
  let hasWeb = false;
  for (const [hostPort, site] of Object.entries(obj(config.Web) ?? {})) {
    if (!hostPort.endsWith(`:${httpsPort}`)) continue;
    hasWeb = true;
    // Only this PC's name, "/" and Updraft's port is ours; any other path or target on that port is someone else's.
    for (const [mount, handler] of Object.entries(obj(obj(site)?.Handlers) ?? {})) {
      if (mount === '/' && proxiesTo(handler, port) && (!dnsName || hostPort.toLowerCase() === `${dnsName}:${httpsPort}`)) out.ours = true;
      else out.other = true;
    }
  }
  const tcp = obj(obj(config.TCP)?.[String(httpsPort)]);
  if (tcp && (str(tcp.TCPForward) || tcp.TerminateTLS || !hasWeb)) out.other = true;
  return out;
}

/** What's on public port `httpsPort` (Updraft's mapping is its "/" to 127.0.0.1:<port>); null if it can't be told. */
export function parseServeStatus(result: CliResult, dnsName: string | null, port: number, httpsPort: number): ServeOnPort | null {
  // "No serve config" (or `{}`): nothing anywhere.
  if (result.code !== 0 && !result.stdout.includes('{')) return null;
  const j = parseJsonOutput(result.stdout) ?? (/no serve config/i.test(result.stdout + result.stderr) || result.stdout.trim() === '' ? {} : null);
  if (!j) return null;
  const bg = scanPort(j, dnsName, port, httpsPort);
  let oursForeground = false;
  let other = bg.other;
  for (const session of Object.values(obj(j.Foreground) ?? {})) {
    const fg = scanPort(obj(session), dnsName, port, httpsPort);
    if (fg.ours) oursForeground = true;
    if (fg.other) other = true;
  }
  return { oursBackground: bg.ours, oursForeground, other };
}

/** A login.tailscale.com link Tailscale printed (an approval for Funnel or HTTPS, or a sign-in), or null. */
export function approvalLink(text: string): string | null {
  const m = /https:\/\/login\.tailscale\.com\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/.exec(text);
  if (!m) return null;
  // Trailing punctuation from a sentence isn't part of the link.
  return m[0].replace(/[.,;:!?)\]'"]+$/, '');
}

/** Tailscale says the address is on the internet ("Available on the internet:" then the https address). */
export function funnelOnline(text: string, dnsName: string | null): boolean {
  if (/available on the internet/i.test(text)) return true;
  return Boolean(dnsName && text.toLowerCase().includes(`https://${dnsName}`) && /proxy/i.test(text));
}

/** A process's start time (tagged with how it was read, so two ways never compare equal) and its command line. */
export interface ProcessIdentity {
  startedAt: string;
  commandLine: string;
}

type Run = (file: string, args: string[]) => Promise<CliResult>;

/**
 * Who `pid` is: its start time and command line. Saved right after Updraft starts `tailscale funnel`, and read again
 * before a crash's leftover is stopped, so only that exact process is ever stopped (never the Mac's menu-bar app,
 * which is the same program, nor a reused process number). Null when it can't be told: then nothing is stopped.
 * Windows: Get-CimInstance Win32_Process through PowerShell (no shell around it; the number is checked to be a
 * whole number first), then wmic. Mac: ps.
 */
export async function processIdentity(pid: number, run: Run, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): Promise<ProcessIdentity | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (platform === 'win32') {
    const root = env.SystemRoot ?? 'C:\\Windows';
    const ps = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { $p.CreationDate.ToUniversalTime().ToString('o') + '|' + $p.CommandLine }`;
    const r = await run(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script]).catch(() => null);
    const line = r && r.code === 0 ? r.stdout.trim().split(/\r?\n/).at(-1) ?? '' : '';
    const bar = line.indexOf('|');
    if (bar > 0) return { startedAt: `cim:${line.slice(0, bar)}`, commandLine: line.slice(bar + 1).trim() };
    // wmic (older Windows; gone from the newest).
    const w = await run(path.win32.join(root, 'System32', 'wbem', 'WMIC.exe'), ['process', 'where', `ProcessId=${pid}`, 'get', 'CreationDate,CommandLine', '/format:list']).catch(() => null);
    if (!w || w.code !== 0) return null;
    const field = (name: string) => new RegExp(`^${name}=(.*)$`, 'im').exec(w.stdout)?.[1]?.trim() ?? '';
    const created = field('CreationDate');
    return created ? { startedAt: `wmic:${created}`, commandLine: field('CommandLine') } : null;
  }
  const r = await run('/bin/ps', ['-p', String(pid), '-o', 'lstart=,args=']).catch(() => null);
  if (!r || r.code !== 0) return null;
  // lstart is five words ("Sun Nov  8 10:00:00 2026"); the rest is the command line.
  const words = r.stdout.trim().split(/\s+/);
  if (words.length < 6) return null;
  return { startedAt: `ps:${words.slice(0, 5).join(' ')}`, commandLine: words.slice(5).join(' ') };
}

/** The command line is Updraft's own `tailscale funnel --https=<443, 8443 or 10000> <port>`. */
export function isOurFunnelCommand(commandLine: string, port: number): boolean {
  const c = commandLine.replace(/\s+/g, ' ');
  return /tailscale(\.exe)?["']? /i.test(c) && FUNNEL_PUBLIC_PORTS.some((p) => c.includes(` funnel --https=${p} ${port}`)) && !/ off\b/.test(c);
}

/** Runs any program the same safe way (for PowerShell, wmic and ps). */
export function runProgram(file: string, args: string[], timeoutMs = TAILSCALE_TIMEOUT_MS): Promise<CliResult> {
  return realCli(file).run(args, timeoutMs);
}
