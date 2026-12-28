// Connectors step 6b: Tailscale Funnel. Everything runs against a fake tailscale CLI: no Tailscale, no network.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { EMPTY_LOG, REMOTE_MESSAGES, TAILSCALE_LINKS, TAILSCALE_WORDS, allowedLink, fallbackWarning, onlineLine, tailscaleChecklist, tailscaleReady, type TailscaleStatus, type TailscaleView } from '../shared/connectors';
import { CimdFetcher } from '../main/connectors/cimd';
import { ClientStore } from '../main/connectors/clients';
import { ConnectorsService, type RemoteHost } from '../main/connectors/connectors-ipc';
import { FUNNEL_FILE, FUNNEL_MESSAGES, FunnelRunner, RESTART_DELAYS_MS, STATUS_ARGS, funnelArgs, funnelOffArgs, funnelPidFile, type FunnelDeps, type FunnelRecord } from '../main/connectors/funnel';
import { MeetingIndex } from '../main/connectors/index-cache';
import { LogView } from '../main/connectors/log-view';
import { OAuthStore } from '../main/connectors/oauth-store';
import { CONNECTORS_PORT, READ_LOG_FILE, REMOTE_PORT, cleanRemoteBaseUrl, wrongHostLine } from '../main/connectors/protocol';
import { ReadLog } from '../main/connectors/read-log';
import { RemoteServer, wrongHostHeaders, type WrongHostHeaders } from '../main/connectors/remote-server';
import {
  approvalLink,
  findTailscale,
  funnelOnline,
  isOurFunnelCommand,
  processIdentity,
  parseServeStatus,
  parseStatus,
  tailscaleCandidates,
  versionAtLeast,
  type CliResult,
  type FunnelChild,
  type ProcessIdentity,
  type TailscaleCli,
} from '../main/connectors/tailscale';
import { tempDir } from './helpers';

const KEY = 'test-key-0123456789abcdefghijklmnopqrstuvwxyz';
const DNS = 'pc.tailnet-abc.ts.net';
const BASE = `https://${DNS}`;
const BASE_8443 = `https://${DNS}:8443`;

const ok = (stdout: string): CliResult => ({ code: 0, stdout, stderr: '', timedOut: false, missing: false });

/** `tailscale status --json` as Tailscale 1.9x prints it (trimmed to what matters). */
function statusJson(over: { BackendState?: string; Version?: string; caps?: string[]; certDomains?: string[]; dns?: string; magicDns?: boolean; old?: boolean } = {}): string {
  const caps = over.caps ?? ['https', 'funnel', 'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000'];
  return JSON.stringify({
    Version: over.Version ?? '1.90.6-t1234abcd-g5678',
    BackendState: over.BackendState ?? 'Running',
    Self: { DNSName: over.dns ?? `${DNS}.`, HostName: 'pc', ...(over.old ? { Capabilities: caps } : { CapMap: Object.fromEntries(caps.map((c) => [c, null])) }) },
    MagicDNSSuffix: 'tailnet-abc.ts.net',
    CurrentTailnet: { Name: 'jamie@example.com', MagicDNSSuffix: 'tailnet-abc.ts.net', MagicDNSEnabled: over.magicDns ?? true },
    CertDomains: over.certDomains ?? [DNS],
  });
}

const SERVE_EMPTY = '{}';
const serveJson = (proxy: string, where: 'bg' | 'fg' = 'bg', port = 443) => {
  const cfg = { TCP: { [port]: { HTTPS: true } }, Web: { [`${DNS}:${port}`]: { Handlers: { '/': { Proxy: proxy } } } }, AllowFunnel: { [`${DNS}:${port}`]: true } };
  return JSON.stringify(where === 'bg' ? cfg : { Foreground: { 'session-1': cfg } });
};

/** A real PC: 8443 holds a private serve; 443 is free. */
const REAL_SERVE_NOW = '{"TCP":{"8443":{"HTTPS":true}},"Web":{"desk-pc.tail0a1b2c.ts.net:8443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3000"}}}}}';
/** The same PC before: someone else's PRIVATE serve on 443 (Updraft must never touch it). */
const REAL_SERVE = '{"TCP":{"443":{"HTTPS":true}},"Web":{"desk-pc.tail0a1b2c.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3000"}}}}}';
const REAL_DNS = 'desk-pc.tail0a1b2c.ts.net';
/** Two configs in one: merges Web and TCP (to put things on several ports). */
const merge = (...jsons: string[]) => {
  const out: { TCP: Record<string, unknown>; Web: Record<string, unknown> } = { TCP: {}, Web: {} };
  for (const j of jsons) {
    const c = JSON.parse(j) as { TCP?: Record<string, unknown>; Web?: Record<string, unknown> };
    Object.assign(out.TCP, c.TCP);
    Object.assign(out.Web, c.Web);
  }
  return JSON.stringify(out);
};

class FakeChild implements FunnelChild {
  private outs: ((t: string) => void)[] = [];
  private exits: ((c: number | null) => void)[] = [];
  killed = false;
  constructor(readonly pid: number) {}
  onOutput(fn: (t: string) => void) {
    this.outs.push(fn);
  }
  onExit(fn: (c: number | null) => void) {
    this.exits.push(fn);
  }
  say(text: string) {
    for (const f of this.outs) f(text);
  }
  exit(code: number | null) {
    for (const f of this.exits.splice(0)) f(code);
  }
  kill() {
    this.killed = true;
    // Like a real process: it ends a moment after being stopped.
    setImmediate(() => this.exit(null));
  }
}

/** A fake tailscale: answers status and serve status, records every run, and hands out fake funnel children. */
function fakeCli(opts: { status?: string | CliResult; serve?: string } = {}) {
  const runs: string[][] = [];
  const spawns: string[][] = [];
  const children: FakeChild[] = [];
  const st = { status: opts.status ?? statusJson(), serve: opts.serve ?? SERVE_EMPTY };
  const cli: TailscaleCli = {
    run: async (args) => {
      runs.push(args);
      if (args[0] === 'status') {
        // Always without the peer list, so a big tailnet's answer stays small.
        assert.deepEqual(args, ['status', '--json', '--peers=false']);
        return typeof st.status === 'string' ? ok(st.status) : st.status;
      }
      if (args[0] === 'serve' && args[1] === 'status') return ok(st.serve);
      if (args[0] === 'funnel' && args.at(-1) === 'off') {
        st.serve = SERVE_EMPTY;
        return ok('');
      }
      return ok('');
    },
    spawn: (args) => {
      spawns.push(args);
      const c = new FakeChild(5000 + children.length);
      children.push(c);
      return c;
    },
  };
  return { cli, runs, spawns, children, st };
}

/** What the fake OS says a process is: Updraft's funnel, started at "T<pid>". */
const ourFunnel = async (pid: number): Promise<ProcessIdentity> => ({ startedAt: `T${pid}`, commandLine: `"C:\\Program Files\\Tailscale\\tailscale.exe" funnel --https=443 ${REMOTE_PORT}` });

function rig(over: Partial<FunnelDeps> & { status?: string | CliResult; serve?: string; installed?: boolean; base?: string | null; server?: boolean; pid?: FunnelRecord | null } = {}) {
  const fake = fakeCli({ status: over.status, serve: over.serve });
  const s: { wanted: boolean; server: boolean; base: string | null; pid: FunnelRecord | null } = { wanted: true, server: over.server ?? true, base: over.base === undefined ? null : over.base, pid: over.pid ?? null };
  const notes: string[] = [];
  const killed: number[] = [];
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const sets: string[] = [];
  let changes = 0;
  const deps: FunnelDeps = {
    find: () => (over.installed === false ? null : 'C:\\Program Files\\Tailscale\\tailscale.exe'),
    cli: () => fake.cli,
    wanted: () => s.wanted,
    serverOn: () => s.server,
    baseUrl: () => s.base,
    setBaseUrl: (url) => {
      sets.push(url);
      s.base = url;
      // Like setup.ts: a changed address in Settings syncs Funnel again.
      setImmediate(() => runner.sync());
    },
    pidFile: { read: () => s.pid, write: (rec) => void (s.pid = rec) },
    identify: ourFunnel,
    killPid: (pid) => void killed.push(pid),
    onChanged: () => void changes++,
    note: (l) => void notes.push(l),
    schedule: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      // Stop waits are let through at once; restarts wait for the test.
      if (ms === 3000) setImmediate(() => !t.cancelled && fn());
      else timers.push(t);
      return () => void (t.cancelled = true);
    },
    ...over,
  };
  const runner = new FunnelRunner(deps);
  return { runner, fake, s, notes, killed, timers, sets, changes: () => changes };
}

const tick = () => new Promise<void>((r) => setImmediate(r));
async function settle(n = 6) {
  for (let i = 0; i < n; i++) await tick();
}

// ---- Finding tailscale ----

test('tailscale: found in Program Files or on PATH (Windows), in the app or Homebrew (Mac)', () => {
  const win = tailscaleCandidates('win32', { ProgramFiles: 'C:\\Program Files', PATH: 'C:\\Tools;C:\\bin' });
  assert.equal(win[0], 'C:\\Program Files\\Tailscale\\tailscale.exe');
  assert.ok(win.includes('C:\\Tools\\tailscale.exe'));
  const mac = tailscaleCandidates('darwin', { PATH: '/usr/bin' });
  assert.deepEqual(mac.slice(0, 3), ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale']);
  assert.ok(mac.includes('/usr/bin/tailscale'));
  assert.equal(findTailscale({ platform: 'win32', env: { PATH: 'C:\\Tools' }, exists: (p) => p === 'C:\\Tools\\tailscale.exe' }), 'C:\\Tools\\tailscale.exe');
  assert.equal(findTailscale({ platform: 'win32', env: {}, exists: () => false }), null);
});

// ---- tailscale status --json ----

test('status: signed in with HTTPS and Funnel is ready; the address loses its trailing dot', () => {
  const s = parseStatus(ok(statusJson({ dns: 'PC.Tailnet-ABC.ts.net.' })));
  assert.deepEqual(s, { installed: true, running: true, backendState: 'Running', version: '1.90.6-t1234abcd-g5678', versionOk: true, dnsName: 'pc.tailnet-abc.ts.net', magicDnsSuffix: 'tailnet-abc.ts.net', magicDns: true, https: true, funnel: true, funnelPorts: [443, 8443, 10000] });
  assert.equal(tailscaleReady(s), true);
});

test('status: each state Tailscale can be in', () => {
  for (const state of ['NeedsLogin', 'NoState', 'Stopped', 'Starting', 'NeedsMachineAuth']) {
    const s = parseStatus(ok(statusJson({ BackendState: state })));
    assert.equal(s.backendState, state);
    assert.equal(tailscaleReady(s), false, state);
  }
  // Not installed.
  assert.deepEqual(parseStatus(null), { ...parseStatus(null), installed: false, running: false });
  assert.equal(parseStatus({ code: null, stdout: '', stderr: '', timedOut: false, missing: true }).installed, false);
  // Installed, but its service isn't running.
  const down = parseStatus({ code: 1, stdout: '', stderr: 'failed to connect to local Tailscale service; is Tailscale running?', timedOut: false, missing: false });
  assert.equal(down.installed, true);
  assert.equal(down.running, false);
  // A version warning before the JSON is fine.
  assert.equal(parseStatus(ok(`Warning: client version "1.90.6" != tailscaled server version "1.90.4"\n${statusJson()}`)).backendState, 'Running');
});

test('status: the exact fields a real PC gives (Tailscale 1.104.5, --peers=false)', () => {
  const real = JSON.stringify({
    Version: '1.104.5-t0123456789-gabcdef012',
    BackendState: 'Running',
    Self: {
      DNSName: `${REAL_DNS}.`,
      CapMap: { funnel: null, https: null, 'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000': null },
      Capabilities: ['funnel', 'https', 'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000'],
    },
    MagicDNSSuffix: 'tail0a1b2c.ts.net',
    CurrentTailnet: { MagicDNSSuffix: 'tail0a1b2c.ts.net', MagicDNSEnabled: true },
    CertDomains: [REAL_DNS],
  });
  const s = parseStatus(ok(real));
  assert.equal(s.backendState, 'Running');
  assert.equal(s.dnsName, REAL_DNS, 'trailing dot stripped');
  assert.equal(s.magicDnsSuffix, 'tail0a1b2c.ts.net');
  assert.equal(s.magicDns, true);
  assert.equal(s.https, true);
  assert.equal(s.funnel, true);
  assert.deepEqual(s.funnelPorts, [443, 8443, 10000]);
  assert.equal(s.versionOk, true);
  assert.equal(tailscaleReady(s), true);
  // His 443 is someone else's; 8443 and 10000 are free.
  assert.deepEqual(parseServeStatus(ok(REAL_SERVE), REAL_DNS, REMOTE_PORT, 443), { oursBackground: false, oursForeground: false, other: true });
  assert.deepEqual(parseServeStatus(ok(REAL_SERVE), REAL_DNS, REMOTE_PORT, 8443), { oursBackground: false, oursForeground: false, other: false });
  assert.deepEqual(parseServeStatus(ok(REAL_SERVE), REAL_DNS, REMOTE_PORT, 10000), { oursBackground: false, oursForeground: false, other: false });
  // Now: his serve moved to 8443; 443 is free.
  assert.deepEqual(parseServeStatus(ok(REAL_SERVE_NOW), REAL_DNS, REMOTE_PORT, 443), { oursBackground: false, oursForeground: false, other: false });
  assert.deepEqual(parseServeStatus(ok(REAL_SERVE_NOW), REAL_DNS, REMOTE_PORT, 8443), { oursBackground: false, oursForeground: false, other: true });
});

test('status: HTTPS off, MagicDNS off, Funnel not allowed, Funnel ports, old Capabilities, too old', () => {
  const noHttps = parseStatus(ok(statusJson({ caps: ['funnel'], certDomains: [] })));
  assert.equal(noHttps.https, false);
  assert.equal(tailscaleReady(noHttps), false);
  // CertDomains alone counts as HTTPS on.
  assert.equal(parseStatus(ok(statusJson({ caps: ['funnel'] }))).https, true);
  assert.equal(tailscaleReady(parseStatus(ok(statusJson({ magicDns: false })))), false);
  const noFunnel = parseStatus(ok(statusJson({ caps: ['https'] })));
  assert.equal(noFunnel.funnel, false);
  assert.equal(tailscaleReady(noFunnel), false);
  assert.deepEqual(parseStatus(ok(statusJson({ caps: ['https', 'funnel', 'https://tailscale.com/cap/funnel-ports?ports=8443,10000'] }))).funnelPorts, [8443, 10000]);
  assert.deepEqual(parseStatus(ok(statusJson({ caps: ['https', 'funnel', 'https://tailscale.com/cap/funnel-ports?ports=443'] }))).funnelPorts, [443]);
  const none = parseStatus(ok(statusJson({ caps: ['https', 'funnel', 'https://tailscale.com/cap/funnel-ports?ports=9000'] })));
  assert.equal(none.funnel, false);
  assert.deepEqual(none.funnelPorts, []);
  assert.deepEqual(parseStatus(ok(statusJson({ caps: ['https', 'funnel', 'https://tailscale.com/cap/funnel-ports?ports=443,10000'] }))).funnelPorts, [443, 10000]);
  assert.equal(parseStatus(ok(statusJson({ caps: ['https', 'funnel', 'https://tailscale.com/cap/funnel-ports?ports=1-65535'] }))).funnel, true);
  assert.equal(parseStatus(ok(statusJson({ old: true }))).funnel, true, 'Self.Capabilities (older Tailscale)');
  const old = parseStatus(ok(statusJson({ Version: '1.50.1-tabc' })));
  assert.equal(old.versionOk, false);
  assert.equal(tailscaleReady(old), false);
  assert.equal(versionAtLeast('1.52.0'), true);
  assert.equal(versionAtLeast('2.0.0'), true);
  assert.equal(versionAtLeast('1.38.3'), false);
  assert.equal(versionAtLeast(null), true);
});

// ---- serve status and output ----

test('serve status: Updraft’s own mapping, someone else’s, foreground sessions and "No serve config"', () => {
  const p = (out: string, port = 443) => parseServeStatus(ok(out), DNS, REMOTE_PORT, port);
  assert.deepEqual(p(SERVE_EMPTY), { oursBackground: false, oursForeground: false, other: false });
  assert.deepEqual(parseServeStatus({ code: 0, stdout: 'No serve config\n', stderr: '', timedOut: false, missing: false }, DNS, REMOTE_PORT, 8443), { oursBackground: false, oursForeground: false, other: false });
  assert.deepEqual(p(serveJson('http://127.0.0.1:47822')), { oursBackground: true, oursForeground: false, other: false });
  assert.deepEqual(p(serveJson('http://127.0.0.1:47822', 'fg')), { oursBackground: false, oursForeground: true, other: false });
  assert.deepEqual(p(serveJson('http://127.0.0.1:3000')), { oursBackground: false, oursForeground: false, other: true });
  // His own serve on another port is neither ours nor in the way.
  assert.deepEqual(p(serveJson('http://127.0.0.1:3000', 'bg', 8443)), { oursBackground: false, oursForeground: false, other: false });
  // Our mapping is ours only on its own port; on 10000 nothing is there.
  assert.deepEqual(p(serveJson('http://127.0.0.1:47822'), 10000), { oursBackground: false, oursForeground: false, other: false });
  // Another path on 443, or a raw TCP forward, is someone else's too.
  assert.equal(p(JSON.stringify({ TCP: { 443: { HTTPS: true } }, Web: { [`${DNS}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:47822' }, '/app': { Proxy: 'http://127.0.0.1:3000' } } } } }))?.other, true);
  assert.equal(p(JSON.stringify({ TCP: { 443: { TCPForward: '127.0.0.1:22' } } }))?.other, true);
  assert.equal(parseServeStatus({ code: 1, stdout: '', stderr: 'boom', timedOut: false, missing: false }, DNS, REMOTE_PORT, 8443), null);
});

test('output: the approval link and "Available on the internet" are found', () => {
  const ask = 'Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/funnel?node=nAbC123CNTRL\n\n';
  assert.equal(approvalLink(ask), 'https://login.tailscale.com/f/funnel?node=nAbC123CNTRL');
  assert.equal(approvalLink('Visit https://login.tailscale.com/f/serve?node=x1.'), 'https://login.tailscale.com/f/serve?node=x1');
  assert.equal(approvalLink('see https://evil.example/login.tailscale.com/x'), null);
  assert.equal(funnelOnline(`Available on the internet:\n\nhttps://${DNS}/\n|-- proxy http://127.0.0.1:47822\n\nPress Ctrl+C to exit.`, DNS), true);
  assert.equal(funnelOnline('Waiting…', DNS), false);
});

test('process identity: start time and command line (Windows CIM, then wmic; Mac ps)', async () => {
  const runs: [string, string[]][] = [];
  const answers = (...outs: (CliResult | string)[]) => async (file: string, args: string[]) => {
    runs.push([file, args]);
    const o = outs.shift() ?? '';
    return typeof o === 'string' ? ok(o) : o;
  };
  const env = { SystemRoot: 'C:\\Windows' };
  const cmd = '"C:\\Program Files\\Tailscale\\tailscale.exe" funnel --https=8443 47822';
  assert.deepEqual(await processIdentity(4242, answers(`2026-11-08T15:00:00.1234567Z|${cmd}\r\n`), 'win32', env), { startedAt: 'cim:2026-11-08T15:00:00.1234567Z', commandLine: cmd });
  assert.equal(runs[0][0], 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(runs[0][1].slice(0, 4), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass']);
  assert.match(runs[0][1][5], /Get-CimInstance Win32_Process -Filter 'ProcessId=4242'/);
  // PowerShell gave nothing: wmic.
  runs.length = 0;
  const fail: CliResult = { code: 1, stdout: '', stderr: '', timedOut: false, missing: false };
  assert.deepEqual(await processIdentity(4242, answers(fail, `\r\n\r\nCommandLine=${cmd}\r\nCreationDate=20261108150000.123456-480\r\n`), 'win32', env), { startedAt: 'wmic:20261108150000.123456-480', commandLine: cmd });
  assert.equal(runs[1][0], 'C:\\Windows\\System32\\wbem\\WMIC.exe');
  assert.deepEqual(runs[1][1], ['process', 'where', 'ProcessId=4242', 'get', 'CreationDate,CommandLine', '/format:list']);
  assert.equal(await processIdentity(4242, answers(fail, fail), 'win32', env), null, 'gone, or no way to tell');
  // Mac.
  runs.length = 0;
  assert.deepEqual(await processIdentity(77, answers('Sun Nov  8 10:00:00 2026     /opt/homebrew/bin/tailscale funnel --https=8443 47822\n'), 'darwin'), { startedAt: 'ps:Sun Nov 8 10:00:00 2026', commandLine: '/opt/homebrew/bin/tailscale funnel --https=8443 47822' });
  assert.deepEqual(runs[0], ['/bin/ps', ['-p', '77', '-o', 'lstart=,args=']]);
  assert.equal(await processIdentity(77, answers(fail), 'darwin'), null);
  for (const bad of [-1, 0, 1.5, Number.NaN]) assert.equal(await processIdentity(bad, answers('x|y'), 'win32', env), null);
  // Only Updraft's own funnel command counts.
  assert.equal(isOurFunnelCommand(cmd, 47822), true);
  assert.equal(isOurFunnelCommand('/opt/homebrew/bin/tailscale funnel  --https=8443   47822', 47822), true);
  assert.equal(isOurFunnelCommand('/opt/homebrew/bin/tailscale funnel --https=10000 47822', 47822), true);
  assert.equal(isOurFunnelCommand('/opt/homebrew/bin/tailscale funnel --https=443 47822', 47822), true);
  assert.equal(isOurFunnelCommand('/opt/homebrew/bin/tailscale funnel --https=8080 47822', 47822), false);
  assert.equal(isOurFunnelCommand('/Applications/Tailscale.app/Contents/MacOS/Tailscale', 47822), false, 'the Mac menu-bar app');
  assert.equal(isOurFunnelCommand('"C:\\Program Files\\Tailscale\\tailscale-ipn.exe"', 47822), false);
  assert.equal(isOurFunnelCommand('tailscale funnel --https=8443 3000', 47822), false);
  assert.equal(isOurFunnelCommand('tailscale funnel --https=8443 off', 47822), false);
  assert.equal(isOurFunnelCommand('notepad.exe funnel --https=8443 47822', 47822), false);
});

// ---- The runner ----

test('funnel: starts only when everything is ready, with exactly `funnel --https=443 47822` (never --bg)', async () => {
  const r = rig({ server: false });
  await r.runner.check();
  await settle();
  assert.deepEqual(r.sets, [BASE], 'the web address comes from Tailscale');
  assert.equal(r.fake.spawns.length, 0, 'not before Updraft’s own server listens');
  r.s.server = true;
  r.runner.sync();
  await settle();
  assert.deepEqual(r.fake.spawns, [['funnel', '--https=443', String(REMOTE_PORT)]]);
  assert.deepEqual(funnelArgs(), ['funnel', '--https=443', '47822']);
  assert.deepEqual(funnelOffArgs(), ['funnel', '--https=443', 'off']);
  assert.deepEqual(funnelOffArgs(10000), ['funnel', '--https=10000', 'off']);
  assert.equal(fallbackWarning(r.runner.view()), null, 'no warning on 443');
  for (const args of [...r.fake.runs, ...r.fake.spawns]) assert.ok(!args.some((a) => a.includes('--bg') || a.includes('bg=')), args.join(' '));
  assert.deepEqual(r.s.pid, { pid: 5000, startedAt: 'T5000' }, 'its process number and start time are kept for a crash');
  assert.deepEqual(STATUS_ARGS, ['status', '--json', '--peers=false']);
  assert.ok(r.fake.runs.some((a) => a.join(' ') === 'status --json --peers=false'));
  assert.equal(r.runner.view().funnel, 'starting');
  r.fake.children[0].say(`Available on the internet:\n\nhttps://${DNS}/\n|-- proxy http://127.0.0.1:47822\n`);
  assert.equal(r.runner.view().funnel, 'online');
  assert.equal(r.runner.view().baseUrl, BASE);
  // Syncing again changes nothing.
  r.runner.sync();
  await settle();
  assert.equal(r.fake.spawns.length, 1);
});

test('funnel: nothing starts and no address is set when not installed, not signed in, HTTPS off or Funnel not allowed', async () => {
  const cases: [string, Parameters<typeof rig>[0]][] = [
    ['not installed', { installed: false }],
    ['service down', { status: { code: 1, stdout: '', stderr: 'failed to connect', timedOut: false, missing: false } }],
    ['needs login', { status: statusJson({ BackendState: 'NeedsLogin' }) }],
    ['no state', { status: statusJson({ BackendState: 'NoState' }) }],
    ['stopped', { status: statusJson({ BackendState: 'Stopped' }) }],
    ['https off', { status: statusJson({ caps: ['funnel'], certDomains: [] }) }],
    ['funnel not allowed', { status: statusJson({ caps: ['https'] }) }],
    ['too old', { status: statusJson({ Version: '1.40.0' }) }],
  ];
  for (const [name, over] of cases) {
    const r = rig(over);
    await r.runner.check();
    await settle();
    assert.equal(r.fake.spawns.length, 0, name);
    assert.deepEqual(r.sets, [], name);
    assert.equal(r.runner.view().baseUrl, null, name);
  }
  // A switch off: no address and nothing started either.
  const off = rig();
  off.s.wanted = false;
  await off.runner.check();
  await settle();
  assert.equal(off.fake.spawns.length, 0);
  assert.deepEqual(off.sets, []);
});

test('funnel: stops when a switch goes off or a step goes missing; a saved mapping of ours is turned off too', async () => {
  const r = rig();
  await r.runner.check();
  await settle();
  const child = r.fake.children[0];
  assert.ok(child);
  r.s.wanted = false;
  r.fake.st.serve = serveJson('http://127.0.0.1:47822');
  r.runner.sync();
  await settle(10);
  assert.equal(child.killed, true);
  assert.equal(r.s.pid, null);
  assert.deepEqual(r.fake.runs.at(-1), funnelOffArgs());
  assert.equal(r.runner.view().funnel, 'off');
  // Back on, then signed out: stopped again, and someone else's 443 mapping is never turned off.
  r.s.wanted = true;
  await r.runner.check();
  await settle();
  const second = r.fake.children[1];
  assert.ok(second);
  r.fake.st.serve = serveJson('http://127.0.0.1:3000');
  r.fake.st.status = statusJson({ BackendState: 'NeedsLogin' });
  const before = r.fake.runs.filter((a) => a.at(-1) === 'off').length;
  await r.runner.check();
  await settle(10);
  assert.equal(second.killed, true);
  assert.equal(r.fake.runs.filter((a) => a.at(-1) === 'off').length, before, 'not ours: left alone');
  // The web server stopping (port taken by another program) stops Funnel too.
  const p = rig();
  await p.runner.check();
  await settle();
  p.s.server = false;
  p.runner.sync();
  await settle(10);
  assert.equal(p.fake.children[0].killed, true);
});

test('funnel: a private serve on 8443 and 443 free: 443 is picked and 8443 is left alone', async () => {
  const r = rig({ serve: REAL_SERVE_NOW });
  await r.runner.check();
  await settle();
  assert.deepEqual(r.fake.spawns, [['funnel', '--https=443', String(REMOTE_PORT)]]);
  assert.deepEqual(r.sets, [BASE], 'no port in the address');
  assert.equal(r.runner.view().publicPort, 443);
  assert.equal(fallbackWarning(r.runner.view()), null);
  r.s.wanted = false;
  r.runner.sync();
  await settle(10);
  assert.ok(!r.fake.runs.some((a) => a.some((x) => x.includes('8443'))), JSON.stringify(r.fake.runs));
  assert.ok(!r.fake.runs.some((a) => a.at(-1) === 'off'), 'nothing of ours was saved, so nothing is turned off');
});

test('funnel: 443 belongs to someone else: falls back to 8443, never touches 443, and the page warns', async () => {
  const r = rig({ serve: REAL_SERVE });
  await r.runner.check();
  await settle();
  assert.deepEqual(r.fake.spawns, [['funnel', '--https=8443', String(REMOTE_PORT)]]);
  assert.deepEqual(r.sets, [BASE_8443]);
  assert.equal(r.runner.view().baseUrl, BASE_8443);
  assert.equal(fallbackWarning(r.runner.view()), TAILSCALE_WORDS.fallback(8443));
  assert.match(TAILSCALE_WORDS.fallback(8443), /claude\.ai only connects on port 443/);
  // Turning off later never touches his 443.
  r.s.wanted = false;
  r.runner.sync();
  await settle(10);
  assert.ok(!r.fake.runs.some((a) => a.includes('--https=443')), JSON.stringify(r.fake.runs));
  assert.ok(!r.fake.runs.some((a) => a.at(-1) === 'off'), 'nothing of ours was saved, so nothing is turned off');
});

test('funnel: 443 and 8443 taken falls back to 10000; all taken is an error and nothing starts', async () => {
  const r = rig({ serve: merge(REAL_SERVE, serveJson('http://127.0.0.1:3000', 'bg', 8443)) });
  await r.runner.check();
  await settle();
  assert.deepEqual(r.fake.spawns, [['funnel', '--https=10000', String(REMOTE_PORT)]]);
  assert.deepEqual(r.sets, [`https://${DNS}:10000`]);
  // A port the tailnet doesn't allow is skipped too.
  const only10000 = rig({ status: statusJson({ caps: ['https', 'funnel', 'https://tailscale.com/cap/funnel-ports?ports=10000'] }) });
  await only10000.runner.check();
  await settle();
  assert.deepEqual(only10000.fake.spawns, [['funnel', '--https=10000', String(REMOTE_PORT)]]);
  const both = rig({ serve: merge(REAL_SERVE, serveJson('http://127.0.0.1:3000', 'bg', 8443), serveJson('http://127.0.0.1:4000', 'bg', 10000)) });
  await both.runner.check();
  await settle();
  assert.equal(both.fake.spawns.length, 0);
  assert.deepEqual(both.sets, []);
  assert.equal(both.runner.view().funnel, 'error');
  assert.equal(both.runner.view().funnelMessage, FUNNEL_MESSAGES.noPort);
  assert.equal(both.runner.view().baseUrl, null);
  assert.ok(!both.fake.runs.some((a) => a.at(-1) === 'off'));
  // Serve settings that can't be read: fail closed.
  const unreadable = rig({ serve: 'garbage' });
  unreadable.fake.cli.run = async (args) => (args[0] === 'serve' ? { code: 1, stdout: '', stderr: 'boom', timedOut: false, missing: false } : ok(statusJson()));
  await unreadable.runner.check();
  await settle();
  assert.equal(unreadable.fake.spawns.length, 0);
  assert.equal(unreadable.runner.view().funnelMessage, FUNNEL_MESSAGES.unknown);
  // A running Funnel keeps its port when checked again (its own foreground mapping isn't "someone else").
  const keep = rig({ serve: merge(REAL_SERVE, serveJson('http://127.0.0.1:3000', 'bg', 8443)) });
  await keep.runner.check();
  await settle();
  // Now 8443 is free again (443 still his), and our running child shows as a foreground session on 10000.
  keep.fake.st.serve = JSON.stringify({ ...JSON.parse(REAL_SERVE), Foreground: { s1: JSON.parse(serveJson('http://127.0.0.1:47822', 'bg', 10000)) } });
  await keep.runner.check();
  await settle();
  assert.equal(keep.fake.children[0].killed, false, 'stays on 10000 while running');
  assert.deepEqual(keep.sets, [`https://${DNS}:10000`], 'address unchanged');
  assert.equal(keep.fake.spawns.length, 1);
});

test('settings: the web address may carry :8443 or :10000, still https only', () => {
  assert.equal(cleanRemoteBaseUrl(`https://${DNS}:8443`), `https://${DNS}:8443`);
  assert.equal(cleanRemoteBaseUrl(`https://${DNS}:10000/`), `https://${DNS}:10000`);
  assert.equal(cleanRemoteBaseUrl(`https://${DNS}:443`), `https://${DNS}`);
  for (const bad of [`http://${DNS}:8443`, `https://${DNS}:8080`, `https://${DNS}:8443/mcp`, 'https://127.0.0.1:8443']) assert.equal(cleanRemoteBaseUrl(bad), null, bad);
});

test('funnel: quit stops the child at once and forgets its number', async () => {
  const r = rig();
  await r.runner.check();
  await settle();
  r.runner.quit();
  assert.equal(r.fake.children[0].killed, true);
  assert.equal(r.s.pid, null);
  r.runner.sync();
  await settle();
  assert.equal(r.fake.spawns.length, 1, 'nothing starts after quit');
});

test('funnel: startup cleanup stops our old process and turns off only our 443 mapping', async () => {
  const r = rig({ pid: { pid: 4242, startedAt: 'T4242' }, serve: serveJson('http://127.0.0.1:47822') });
  await r.runner.cleanupLeftovers();
  assert.deepEqual(r.killed, [4242]);
  assert.equal(r.s.pid, null);
  assert.deepEqual(r.fake.runs, [['serve', 'status', '--json'], funnelOffArgs()]);
  // Once per run.
  await r.runner.cleanupLeftovers();
  assert.equal(r.fake.runs.length, 2);
  // Not sure it's the very process Updraft started: never stopped, but our mapping is still turned off.
  const unsure: [string, Parameters<typeof rig>[0]][] = [
    ['another start time (a reused number)', { pid: { pid: 4242, startedAt: 'T-old' } }],
    ['the Mac menu-bar app (same program)', { pid: { pid: 4242, startedAt: 'T4242' }, identify: async () => ({ startedAt: 'T4242', commandLine: '/Applications/Tailscale.app/Contents/MacOS/Tailscale' }) }],
    ['another tailscale command', { pid: { pid: 4242, startedAt: 'T4242' }, identify: async () => ({ startedAt: 'T4242', commandLine: 'tailscale.exe serve --https=443 3000' }) }],
    ['start time never saved', { pid: { pid: 4242, startedAt: null } }],
    ['the process can’t be looked up', { pid: { pid: 4242, startedAt: 'T4242' }, identify: async () => null }],
    ['the lookup failed', { pid: { pid: 4242, startedAt: 'T4242' }, identify: async () => Promise.reject(new Error('no')) }],
  ];
  for (const [name, over] of unsure) {
    const u = rig({ ...over, serve: serveJson('http://127.0.0.1:47822') });
    await u.runner.cleanupLeftovers();
    assert.deepEqual(u.killed, [], name);
    assert.equal(u.s.pid, null, name);
    assert.deepEqual(u.fake.runs.at(-1), funnelOffArgs(), name);
  }
  // Someone else's 443 is never turned off.
  const other = rig({ pid: { pid: 4242, startedAt: 'T-old' }, serve: merge(REAL_SERVE, serveJson('http://127.0.0.1:3000', 'bg', 8443), serveJson('http://127.0.0.1:4000', 'bg', 10000)) });
  await other.runner.cleanupLeftovers();
  assert.deepEqual(other.killed, []);
  assert.deepEqual(other.fake.runs, [['serve', 'status', '--json']]);
  // And Funnel then refuses to start over it, saying why.
  await other.runner.check();
  await settle();
  assert.equal(other.fake.spawns.length, 0);
  assert.equal(other.runner.view().funnel, 'error');
  assert.equal(other.runner.view().funnelMessage, FUNNEL_MESSAGES.noPort);
  assert.ok(!other.fake.runs.some((a) => a.at(-1) === 'off'), 'nothing of his is turned off');
  // A foreground session of ours (a running child) isn't "someone else".
  assert.equal(parseServeStatus(ok(serveJson('http://127.0.0.1:47822', 'fg')), DNS, REMOTE_PORT, 443)?.other, false);
});

test('funnel: the approval link Tailscale prints is shown, and the checklist offers it', async () => {
  const r = rig();
  await r.runner.check();
  await settle();
  r.fake.children[0].say('Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n  https://login.tailscale.com/f/funnel?node=n123\n');
  const v = r.runner.view();
  assert.equal(v.approvalUrl, 'https://login.tailscale.com/f/funnel?node=n123');
  assert.equal(v.funnel, 'starting');
  const funnelRow = tailscaleChecklist(v).find((row) => row.id === 'funnel')!;
  assert.equal(funnelRow.mark, 'missing');
  assert.deepEqual(funnelRow.link, { label: 'Approve Funnel', url: 'https://login.tailscale.com/f/funnel?node=n123' });
  assert.ok(r.notes.some((n) => /approval/.test(n)));
  assert.ok(!r.notes.some((n) => n.includes('n123')), 'the link stays on the page, out of the log');
});

test('funnel: stopping by itself is retried 3 times with waits, then waits for Check again', async () => {
  const r = rig();
  await r.runner.check();
  await settle();
  for (let i = 0; i < RESTART_DELAYS_MS.length; i++) {
    r.fake.children[i].exit(1);
    assert.equal(r.runner.view().funnel, 'error');
    assert.equal(r.timers.at(-1)!.ms, RESTART_DELAYS_MS[i]);
    r.timers.at(-1)!.fn();
    await settle();
    assert.equal(r.fake.spawns.length, i + 2);
  }
  r.fake.children.at(-1)!.say('error: tailscaled restarted\n');
  r.fake.children.at(-1)!.exit(1);
  assert.equal(r.timers.length, RESTART_DELAYS_MS.length, 'no 4th restart');
  assert.match(r.runner.view().funnelMessage ?? '', /tailscaled restarted/);
  r.runner.sync();
  await settle();
  assert.equal(r.fake.spawns.length, RESTART_DELAYS_MS.length + 1);
  await r.runner.check();
  await settle();
  assert.equal(r.fake.spawns.length, RESTART_DELAYS_MS.length + 2, 'Check again tries again');
});

test('funnel: a renamed PC changes the address and says so; a slow check keeps it online', async () => {
  const r = rig({ base: 'https://old-name.tailnet-abc.ts.net' });
  await r.runner.check();
  await settle();
  assert.deepEqual(r.sets, [BASE]);
  assert.deepEqual(r.runner.view().addressChange, { from: 'https://old-name.tailnet-abc.ts.net', to: BASE });
  assert.match(TAILSCALE_WORDS.changed('a', 'b'), /Connect your web apps again/);
  // Same address: not set again.
  const same = rig({ base: BASE });
  await same.runner.check();
  await settle();
  assert.deepEqual(same.sets, []);
  assert.equal(same.fake.spawns.length, 1);
  same.fake.st.status = { code: null, stdout: '', stderr: '', timedOut: true, missing: false };
  await same.runner.check();
  await settle();
  assert.equal(same.fake.children[0].killed, false);
});

test('funnel: the key is never involved', async (t) => {
  const r = rig();
  await r.runner.check();
  await settle();
  r.fake.children[0].say('Available on the internet');
  const everything = JSON.stringify([r.fake.runs, r.fake.spawns, r.notes, r.runner.view(), r.s]);
  assert.ok(!everything.includes(KEY));
  // The pid file holds the process number and start time only.
  const dir = tempDir(t);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, FUNNEL_FILE);
  const pf = funnelPidFile(file);
  assert.equal(pf.read(), null);
  pf.write({ pid: 1234, startedAt: 'cim:2026-11-08T15:00:00.0000000Z' });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { pid: 1234, startedAt: 'cim:2026-11-08T15:00:00.0000000Z' });
  assert.deepEqual(pf.read(), { pid: 1234, startedAt: 'cim:2026-11-08T15:00:00.0000000Z' });
  pf.write({ pid: 1234, startedAt: null });
  assert.deepEqual(pf.read(), { pid: 1234, startedAt: null });
  pf.write(null);
  assert.equal(pf.read(), null);
});

// ---- The page ----

const READY: TailscaleStatus = parseStatus(ok(statusJson()));
const view = (status: TailscaleStatus | null, over: Partial<TailscaleView> = {}): TailscaleView => ({ status, checking: false, funnel: 'off', funnelMessage: null, approvalUrl: null, baseUrl: null, addressChange: null, ...over });
const marks = (v: TailscaleView) => tailscaleChecklist(v).map((r) => r.mark);

test('page: the checklist for each state', () => {
  assert.deepEqual(marks(view(null)), ['unknown', 'unknown', 'unknown', 'unknown'], 'not checked yet');
  const none = tailscaleChecklist(view(parseStatus(null)));
  assert.deepEqual(none.map((r) => r.mark), ['missing', 'unknown', 'unknown', 'unknown']);
  assert.deepEqual(none[0].link, { label: 'Get Tailscale', url: TAILSCALE_LINKS.download });
  const login = tailscaleChecklist(view(parseStatus(ok(statusJson({ BackendState: 'NeedsLogin' })))));
  assert.deepEqual(login.map((r) => r.mark), ['ok', 'missing', 'unknown', 'unknown']);
  assert.equal(login[1].hint, 'Open Tailscale and sign in.');
  assert.equal(tailscaleChecklist(view(parseStatus(ok(statusJson({ BackendState: 'Stopped' })))))[1].hint, 'Open Tailscale and click Connect.');
  assert.match(tailscaleChecklist(view(parseStatus({ code: 1, stdout: '', stderr: 'x', timedOut: false, missing: false })))[1].hint ?? '', /isn't running/);
  const https = tailscaleChecklist(view(parseStatus(ok(statusJson({ caps: ['funnel'], certDomains: [] })))));
  assert.deepEqual(https.map((r) => r.mark), ['ok', 'ok', 'missing', 'unknown']);
  assert.deepEqual(https[2].link, { label: 'Open DNS page', url: 'https://login.tailscale.com/admin/dns' });
  const funnel = tailscaleChecklist(view(parseStatus(ok(statusJson({ caps: ['https'] })))));
  assert.deepEqual(funnel.map((r) => r.mark), ['ok', 'ok', 'ok', 'missing']);
  assert.deepEqual(funnel[3].link, { label: 'Open access controls', url: 'https://login.tailscale.com/admin/acls' });
  assert.deepEqual(marks(view(READY)), ['ok', 'ok', 'ok', 'ok']);
  assert.ok(tailscaleChecklist(view(READY)).every((r) => r.hint === null && r.link === null));
  const old = tailscaleChecklist(view(parseStatus(ok(statusJson({ Version: '1.40.0' })))));
  assert.match(old[0].hint ?? '', /Update Tailscale/);
});

test('page: Online / Offline, and only Tailscale links open', () => {
  assert.equal(onlineLine(view(READY, { funnel: 'online' }), 'on'), TAILSCALE_WORDS.online);
  assert.equal(onlineLine(view(READY, { funnel: 'online' }), 'starting'), TAILSCALE_WORDS.offline);
  assert.equal(onlineLine(view(READY, { funnel: 'starting' }), 'on'), TAILSCALE_WORDS.starting);
  assert.equal(onlineLine(view(READY, { funnel: 'error', funnelMessage: 'Tailscale Funnel stopped.' }), 'on'), `${TAILSCALE_WORDS.offline} Tailscale Funnel stopped.`);
  assert.equal(onlineLine(undefined, 'on'), TAILSCALE_WORDS.offline);
  assert.equal(allowedLink('https://login.tailscale.com/admin/dns'), 'https://login.tailscale.com/admin/dns');
  assert.equal(allowedLink('https://login.tailscale.com/f/funnel?node=n1'), 'https://login.tailscale.com/f/funnel?node=n1');
  assert.equal(allowedLink(TAILSCALE_LINKS.download), TAILSCALE_LINKS.download);
  for (const bad of ['http://login.tailscale.com/admin', 'https://login.tailscale.com.evil.example/', 'https://evil.example/', 'file:///C:/x', 'https://u@login.tailscale.com/', 'https://login.tailscale.com:444/', 42, null]) assert.equal(allowedLink(bad), null, String(bad));
});

function service(t: { after(fn: () => void): void }, remote: RemoteHost) {
  const dir = tempDir(t);
  return new ConnectorsService({
    host: {
      port: CONNECTORS_PORT,
      enabled: () => true,
      setEnabled: () => {},
      state: () => ({ status: 'on' as const, port: CONNECTORS_PORT }),
      key: () => KEY,
      salt: () => 'salt',
      newKey: () => true,
      copySetup: async () => 'copied' as const,
      onChanged: () => {},
      historyShared: () => false,
      setHistoryShared: () => {},
      homeHistory: () => true,
      remote,
    },
    clients: new ClientStore(dir),
    log: new LogView({ logFile: path.join(dir, READ_LOG_FILE), meetingsFolder: () => dir, salt: () => null, run: async () => EMPTY_LOG }),
    claude: { find: async () => null, run: async () => ({ ok: true, code: 0, output: '', timedOut: false, missing: false }) },
    note: () => {},
  });
}

function remote(over: Partial<RemoteHost> = {}): { host: RemoteHost; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    host: {
      enabled: () => true,
      setEnabled: () => {},
      baseUrl: () => BASE,
      state: () => ({ status: 'on', port: REMOTE_PORT }),
      pairingUntil: () => null,
      pendings: () => [],
      pairingWord: () => null,
      lateResult: () => null,
      openPairing: () => true,
      closePairing: () => {},
      approveCode: async () => ({ kind: 'closed' }),
      denyAll: () => {},
      apps: async () => [],
      revoke: async () => true,
      tailscale: () => view(READY, { funnel: 'online', baseUrl: BASE }),
      checkTailscale: async () => void calls.push('check'),
      copyPrivately: async (text) => (calls.push(`copy ${text}`), true),
      openLink: async (url) => void calls.push(`open ${url}`),
      ...over,
    },
  };
}

test('page: Check again, the private Copy of <address>/mcp, and links', async (t) => {
  const f = remote();
  const s = service(t, f.host);
  const v = await s.checkTailscale();
  assert.equal(v.remote.tailscale?.funnel, 'online');
  assert.deepEqual(await s.copyWebAddress(), { ok: true, message: TAILSCALE_WORDS.copied });
  assert.equal(await s.openLink('https://login.tailscale.com/admin/acls'), true);
  assert.equal(await s.openLink('https://evil.example/'), false);
  assert.deepEqual(f.calls, ['check', `copy ${BASE}/mcp`, 'open https://login.tailscale.com/admin/acls']);
  // No address yet: nothing to copy, and the page says what's missing.
  const none = service(t, remote({ baseUrl: () => null }).host);
  assert.deepEqual(await none.copyWebAddress(), { ok: false, message: TAILSCALE_WORDS.needsSteps });
  assert.equal((await none.view()).remote.state, 'not-set-up');
  assert.equal(REMOTE_MESSAGES.notSetUp, 'Not set up yet. Finish the Tailscale steps above.');
  const failing = service(t, remote({ copyPrivately: async () => false }).host);
  assert.deepEqual(await failing.copyWebAddress(), { ok: false, message: TAILSCALE_WORDS.copyFailed });
});

test('page: the app HTML has the checklist, the Copy button and the public-address warning', () => {
  const html = readFileSync(path.join(__dirname, '..', '..', 'static', 'app.html'), 'utf8');
  for (const id of ['cx-ts', 'cx-ts-check', 'cx-ts-list', 'cx-ts-unchecked', 'cx-ts-online', 'cx-ts-change', 'cx-ts-fallback', 'cx-ts-copy', 'cx-remote-url']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(html.includes(TAILSCALE_WORDS.warning));
  assert.ok(html.includes(TAILSCALE_WORDS.title));
  assert.ok(!html.includes('needs Tailscale (next step)'));
});

// ---- The Host header, for diagnosing Funnel live ----

test('remote: the first refused Host is reported once, with Host and X-Forwarded-* only', async (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'Meetings');
  mkdirSync(root);
  const seen: WrongHostHeaders[] = [];
  const server = new RemoteServer({
    port: 0,
    baseUrl: BASE,
    store: new OAuthStore(path.join(dir, 'oauth.json')),
    index: new MeetingIndex({ root }),
    log: new ReadLog(path.join(dir, READ_LOG_FILE), 'salt'),
    cimd: new CimdFetcher({ resolve: async () => [], get: async () => Promise.reject(new Error('no')) }),
    onWrongHost: (h) => void seen.push(h),
  });
  const port = await server.start();
  t.after(() => server.stop());
  const get = (headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/.well-known/oauth-protected-resource/mcp', headers }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    });
  assert.equal(await get({ Host: '127.0.0.1:47822', 'X-Forwarded-Host': DNS, 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '203.0.113.9', Authorization: 'Bearer secret', Cookie: 'c=1' }), 403);
  assert.equal(await get({ Host: 'other.example' }), 403);
  assert.equal(await get({ Host: DNS }), 200);
  assert.deepEqual(seen, [{ host: '127.0.0.1:47822', forwardedHost: DNS, forwardedProto: 'https', forwardedFor: true }]);
  const line = wrongHostLine(seen[0]);
  assert.equal(line, `web access refused a request for another address (first one since it started): Host="127.0.0.1:47822" X-Forwarded-Host="${DNS}" X-Forwarded-Proto="https" X-Forwarded-For=present`);
  assert.ok(!line.includes('203.0.113.9') && !line.includes('secret') && !line.includes('c=1'));
  // Strange characters can't add lines to the log.
  assert.ok(!wrongHostLine({ host: 'a\nb', forwardedHost: '', forwardedProto: '', forwardedFor: false }).includes('\n'));
  assert.deepEqual(wrongHostHeaders({ headers: { host: 'x\u0000y' } } as unknown as http.IncomingMessage), { host: 'x?y', forwardedHost: '', forwardedProto: '', forwardedFor: false });
});

test('remote: with a :8443 web address, Host, discovery, issuer and token audience all use the port', async (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'Meetings');
  mkdirSync(root);
  const store = new OAuthStore(path.join(dir, 'oauth.json'));
  const server = new RemoteServer({
    port: 0,
    baseUrl: BASE_8443,
    store,
    index: new MeetingIndex({ root }),
    log: new ReadLog(path.join(dir, READ_LOG_FILE), 'salt'),
    cimd: new CimdFetcher({ resolve: async () => [], get: async () => Promise.reject(new Error('no')) }),
  });
  const port = await server.start();
  t.after(() => server.stop());
  const call = (method: string, p: string, headers: Record<string, string>, body?: string) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
      });
      req.on('error', reject);
      req.end(body);
    });
  const host = `${DNS}:8443`;
  assert.equal(server.resource, `https://${DNS}:8443/mcp`);
  const prm = await call('GET', '/.well-known/oauth-protected-resource/mcp', { Host: host });
  assert.equal(prm.status, 200);
  assert.deepEqual([JSON.parse(prm.text).resource, JSON.parse(prm.text).authorization_servers], [`https://${DNS}:8443/mcp`, [`https://${DNS}:8443`]]);
  const as = JSON.parse((await call('GET', '/.well-known/oauth-authorization-server', { Host: host })).text);
  assert.equal(as.issuer, `https://${DNS}:8443`);
  assert.equal(as.token_endpoint, `https://${DNS}:8443/token`);
  // Without the port it's another address: refused.
  assert.equal((await call('GET', '/.well-known/oauth-protected-resource/mcp', { Host: DNS })).status, 403);
  // The 401 points at the :8443 metadata.
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const mcpHeaders = (token?: string) => ({ Host: host, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) });
  const anon = await call('POST', '/mcp', mcpHeaders(), ping);
  assert.equal(anon.status, 401);
  assert.match(String(anon.headers['www-authenticate']), new RegExp(`resource_metadata="https://${DNS.replace(/\./g, '\\.')}:8443/\\.well-known/oauth-protected-resource/mcp"`));
  // Token audience: one made for <base>:8443/mcp works; one for the address without the port doesn't.
  const good = store.create({ clientId: 'https://claude.ai/oauth/mcp-oauth-client-metadata', clientName: 'Claude', clientHost: 'claude.ai', resource: server.resource, scope: 'meetings.read' });
  const bad = store.create({ clientId: 'https://claude.ai/oauth/mcp-oauth-client-metadata', clientName: 'Claude', clientHost: 'claude.ai', resource: `https://${DNS}/mcp`, scope: 'meetings.read' });
  assert.equal((await call('POST', '/mcp', mcpHeaders(good.accessToken), ping)).status, 200);
  assert.equal((await call('POST', '/mcp', mcpHeaders(bad.accessToken), ping)).status, 401);
});
