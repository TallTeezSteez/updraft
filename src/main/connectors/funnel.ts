// Tailscale Funnel (Connectors step 6b): puts web access (127.0.0.1:47822, in the Connectors worker) on this PC's
// public https://<pc>.<tailnet>.ts.net address. Runs in main: it only manages one child process.
// - Funnel runs only while both switches are on, Tailscale is signed in, HTTPS certificates are on, Funnel is
//   allowed, AND Updraft's own web-access server is listening on 47822 (so it never forwards to another program).
// - Port 443 first (claude.ai only connects there). If something else uses 443: 8443, then 10000 (fallbacks that
//   may not work with claude.ai; the page warns). All taken: an error. A port someone else uses is never touched.
// - `tailscale funnel --https=443 47822` runs in the FOREGROUND as a child (never --bg): when it stops, Tailscale
//   drops the mapping by itself. Its output is read for status only (online, or an approval link).
// - Stopped when either switch goes off, when a step goes missing, before a restart and on quit.
// - Leftovers: the child's process number and start time are kept in connectors-funnel.json. If Updraft crashed,
//   the next start stops that process only if its start time matches AND its command line is our funnel command
//   (if unsure, it's left alone), and turns off a saved 443, 8443 or 10000 "/" mapping to 47822.
//   Any other serve or funnel mapping is never touched.
// - Electron-free (every program and file is injected), so it's unit-tested with a fake CLI.
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tailscaleReady, type FunnelState, type TailscaleStatus, type TailscaleView } from '../../shared/connectors';
import { cleanRemoteBaseUrl, REMOTE_PORT } from './protocol';
import { FUNNEL_PUBLIC_PORTS, approvalLink, funnelOnline, isOurFunnelCommand, parseServeStatus, parseStatus, type CliResult, type FunnelChild, type ProcessIdentity, type ServeOnPort, type TailscaleCli } from './tailscale';

/** `tailscale status` without the list of other machines: small, even on a big tailnet. */
export const STATUS_ARGS = ['status', '--json', '--peers=false'];

/** In Updraft's data folder: only the running `tailscale funnel`'s process number and start time, while it runs. */
export const FUNNEL_FILE = 'connectors-funnel.json';

/** What connectors-funnel.json holds. startedAt is null until it's known (then a leftover is never stopped). */
export interface FunnelRecord {
  pid: number;
  startedAt: string | null;
}

/** connectors-funnel.json, read and written in one small step each. */
export function funnelPidFile(file: string): FunnelDeps['pidFile'] {
  return {
    read: () => {
      try {
        const j = JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown; startedAt?: unknown };
        if (typeof j.pid !== 'number' || !Number.isInteger(j.pid) || j.pid <= 0) return null;
        return { pid: j.pid, startedAt: typeof j.startedAt === 'string' && j.startedAt ? j.startedAt : null };
      } catch {
        return null;
      }
    },
    write: (rec) => {
      try {
        if (rec === null) rmSync(file, { force: true });
        else writeFileSync(file, JSON.stringify(rec));
      } catch (err) {
        console.warn(`[connectors] funnel: couldn't save ${FUNNEL_FILE}: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

/** The funnel command: public port 443 (or a fallback) to Updraft's web-access port. Never --bg. */
export function funnelArgs(port: number = REMOTE_PORT, httpsPort: number = FUNNEL_PUBLIC_PORTS[0]): string[] {
  return ['funnel', `--https=${httpsPort}`, String(port)];
}

/** Turns off only the "/" mapping on that public port (the one funnelArgs makes), never anything else. */
export function funnelOffArgs(httpsPort: number = FUNNEL_PUBLIC_PORTS[0]): string[] {
  return ['funnel', `--https=${httpsPort}`, 'off'];
}

export const FUNNEL_MESSAGES = {
  noPort: "Tailscale's ports 443, 8443 and 10000 are all used by something else on this PC (tailscale serve or funnel). Updraft leaves them alone.",
  portTaken: (p: number) => `Tailscale's port ${p} is now used by something else on this PC. Updraft leaves it alone. Click Check again.`,
  unknown: "Updraft couldn't read Tailscale's serve settings, so it didn't go online. Click Check again.",
} as const;

/** Waits between automatic restarts after Funnel stopped by itself; then it waits for Check again. */
export const RESTART_DELAYS_MS = [5_000, 30_000, 120_000];
/** Online this long: a later stop counts as new (the restart count starts again). */
const STABLE_MS = 10 * 60_000;
/** How long a stop waits for the child to end before moving on. */
const STOP_WAIT_MS = 3_000;

export interface FunnelDeps {
  /** The tailscale command's path, or null (not installed). */
  find(): string | null | Promise<string | null>;
  cli(file: string): TailscaleCli;
  /** Both switches are on (and it isn't the test copy). */
  wanted(): boolean;
  /** Updraft's web-access server is listening on its port. */
  serverOn(): boolean;
  /** connectorsRemoteBaseUrl from Settings. */
  baseUrl(): string | null;
  setBaseUrl(url: string): void;
  port?: number;
  /** connectors-funnel.json: the running child's process number and start time, so a crash's leftover can be stopped. */
  pidFile: { read(): FunnelRecord | null; write(rec: FunnelRecord | null): void };
  /** The process's start time and command line (null: can't tell, so it's never stopped). */
  identify(pid: number): Promise<ProcessIdentity | null>;
  killPid(pid: number): void;
  onChanged(): void;
  note?(line: string): void;
  schedule?(fn: () => void, ms: number): () => void;
  now?(): number;
}

const lastLine = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1)
    ?.slice(0, 160) ?? '';

export class FunnelRunner {
  private status: TailscaleStatus | null = null;
  private checking: Promise<void> | null = null;
  private child: FunnelChild | null = null;
  private stopping: Promise<void> | null = null;
  private starting: Promise<void> | null = null;
  private state: FunnelState = 'off';
  private message: string | null = null;
  private approvalUrl: string | null = null;
  private addressChange: { from: string; to: string } | null = null;
  private restarts = 0;
  private cancelRestart: (() => void) | null = null;
  private onlineAt: number | null = null;
  private leftovers: Promise<void> | null = null;
  /** Funnel was refused (its port taken) or stopped too often: it waits for the next check before trying again. */
  private waitForCheck = false;
  private quitting = false;
  /** The public port chosen at the last check (443, else 8443, else 10000), or null (none free, or not known). */
  private publicPort: number | null = null;
  /** Why no public port could be used (shown as the error until the next check). */
  private portError: string | null = null;
  /** The public port the running child uses. */
  private childPort: number | null = null;

  constructor(private readonly deps: FunnelDeps) {}

  private get port(): number {
    return this.deps.port ?? REMOTE_PORT;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private note(line: string): void {
    (this.deps.note ?? console.log)(`[connectors] funnel: ${line}`);
  }

  private changed(): void {
    try {
      this.deps.onChanged();
    } catch {
      /* a closed window */
    }
  }

  /** The web address Tailscale gives this PC (with its public port), once every step is done and a port is free. */
  private derivedBase(): string | null {
    if (!tailscaleReady(this.status) || this.publicPort === null) return null;
    // 443 is the standard port: no port in the address (cleanRemoteBaseUrl drops it anyway).
    return cleanRemoteBaseUrl(`https://${this.status!.dnsName}${this.publicPort === 443 ? '' : `:${this.publicPort}`}`);
  }

  view(): TailscaleView {
    const portError = this.portError && this.deps.wanted() && tailscaleReady(this.status) ? this.portError : null;
    return {
      status: this.status,
      checking: this.checking !== null,
      funnel: portError ? 'error' : this.state,
      funnelMessage: portError ?? this.message,
      approvalUrl: this.approvalUrl,
      baseUrl: this.derivedBase(),
      publicPort: this.derivedBase() ? this.publicPort : null,
      addressChange: this.addressChange,
    };
  }

  get running(): boolean {
    return this.child !== null;
  }

  /**
   * Runs `tailscale status --json --peers=false` once (one at a time) and, when every step is done, picks the public
   * port from `serve status`. Then starts or stops Funnel to match.
   */
  check(): Promise<void> {
    if (this.checking) return this.checking;
    this.waitForCheck = false;
    this.checking = (async () => {
      try {
        const file = await this.deps.find();
        if (!file) {
          this.status = parseStatus(null);
          return;
        }
        const cli = this.deps.cli(file);
        const r = await cli.run(STATUS_ARGS);
        // A slow answer while Funnel runs keeps what was known: one slow check never takes the address down.
        if (r.timedOut && this.status) return;
        this.status = parseStatus(r);
        if (tailscaleReady(this.status) && this.deps.wanted()) await this.choosePort(cli);
      } catch {
        this.status = parseStatus({ code: null, stdout: '', stderr: '', timedOut: false, missing: false });
      } finally {
        this.checking = null;
      }
    })().then(() => {
      this.sync();
      this.changed();
    });
    const running = this.checking;
    this.changed();
    return running;
  }

  /** Starts or stops Funnel to match the switches, Tailscale's steps and the web-access server. Cheap; call often. */
  sync(): void {
    if (this.quitting) return;
    if (!this.deps.wanted() || !tailscaleReady(this.status)) {
      void this.stop();
      return;
    }
    const base = this.derivedBase();
    if (!base) return void this.stop();
    const current = this.deps.baseUrl();
    if (current !== base) {
      if (current) {
        this.addressChange = { from: current, to: base };
        this.note(`web address changed from ${current} to ${base}`);
      } else this.note(`web address set to ${base}`);
      // The old address's Funnel (if any) goes; the server restarts for the new one and calls sync again.
      void this.stop();
      this.deps.setBaseUrl(base);
      this.changed();
      return;
    }
    // Only ever forward to Updraft's own server: if it isn't listening, another program could be on the port.
    if (!this.deps.serverOn()) {
      void this.stop();
      return;
    }
    if (!this.child && !this.starting && !this.stopping && !this.cancelRestart && !this.waitForCheck) this.starting = this.start().finally(() => (this.starting = null));
  }

  private async cli(): Promise<TailscaleCli | null> {
    const file = await this.deps.find();
    return file ? this.deps.cli(file) : null;
  }

  /** `serve status`, read for each of Updraft's public ports (null for a port: couldn't tell). */
  private async serveStatus(cli: TailscaleCli): Promise<Map<number, ServeOnPort | null>> {
    const r = await cli.run(['serve', 'status', '--json']).catch((): CliResult => ({ code: null, stdout: '', stderr: '', timedOut: false, missing: true }));
    return new Map(FUNNEL_PUBLIC_PORTS.map((p) => [p, parseServeStatus(r, this.status?.dnsName ?? null, this.port, p)]));
  }

  /**
   * The public port: the one the running child uses if still free of others, else 443, 8443, 10000, among those the
   * tailnet allows. Someone else's mapping on a port is never touched; both taken (or unreadable) is an error.
   */
  private async choosePort(cli: TailscaleCli): Promise<void> {
    const on = await this.serveStatus(cli);
    const allowed = this.status?.funnelPorts ?? [];
    if ([...on.values()].some((s) => s === null)) {
      this.publicPort = null;
      this.portError = FUNNEL_MESSAGES.unknown;
      return;
    }
    const free = allowed.filter((p) => !on.get(p)?.other);
    const pick = this.childPort !== null && free.includes(this.childPort) ? this.childPort : (free[0] ?? null);
    if (pick !== this.publicPort && pick !== null && this.publicPort !== null) this.note(`public port ${this.publicPort} is in use; using ${pick}`);
    this.publicPort = pick;
    this.portError = pick === null ? FUNNEL_MESSAGES.noPort : null;
    if (pick === null) this.note('no free public port (443, 8443 and 10000 are used by something else); nothing touched');
  }

  /** Turns off a saved (background) "/" → Updraft mapping on any of Updraft's public ports. Nothing else. */
  private async offSavedMappings(cli: TailscaleCli): Promise<boolean> {
    let any = false;
    for (const [p, s] of await this.serveStatus(cli)) {
      if (!s?.oursBackground) continue;
      await cli.run(funnelOffArgs(p));
      any = true;
    }
    return any;
  }

  /**
   * An earlier run's leftovers: its `tailscale funnel` process, stopped only if BOTH its start time matches the saved
   * one AND its command line is Updraft's `funnel --https=<443|8443|10000> <port>` (if unsure, it's left running),
   * then a saved 443, 8443 or 10000 "/" mapping to Updraft's port. Nothing else is touched.
   */
  cleanupLeftovers(): Promise<void> {
    // Once per run, and never after this run started its own (which would be its own number in the file).
    this.leftovers ??= this.doCleanup().catch(() => {});
    return this.leftovers;
  }

  private async doCleanup(): Promise<void> {
    const rec = this.deps.pidFile.read();
    if (rec !== null) {
      const now = rec.startedAt ? await this.deps.identify(rec.pid).catch(() => null) : null;
      const ours = Boolean(now && now.startedAt === rec.startedAt && isOurFunnelCommand(now.commandLine, this.port));
      if (ours) {
        try {
          this.deps.killPid(rec.pid);
          this.note(`stopped the Funnel left by an earlier run (process ${rec.pid})`);
        } catch {
          /* already gone */
        }
      } else if (now) this.note(`left process ${rec.pid} alone: it isn't the Funnel Updraft started`);
      this.deps.pidFile.write(null);
    }
    const cli = await this.cli();
    if (!cli) return;
    if (await this.offSavedMappings(cli)) this.note('turned off a saved Funnel to Updraft left by an earlier run');
  }

  private still(): boolean {
    return !this.quitting && this.deps.wanted() && tailscaleReady(this.status) && this.deps.serverOn() && this.deps.baseUrl() === this.derivedBase();
  }

  private async start(): Promise<void> {
    await this.cleanupLeftovers();
    const cli = await this.cli();
    const httpsPort = this.publicPort;
    if (!cli || httpsPort === null || !this.still() || this.child) return;
    const on = (await this.serveStatus(cli)).get(httpsPort) ?? null;
    if (!on || on.other) {
      // Something of yours took the port since the check (or it can't be told): never replaced.
      this.waitForCheck = true;
      this.portError = on ? FUNNEL_MESSAGES.portTaken(httpsPort) : FUNNEL_MESSAGES.unknown;
      this.changed();
      return;
    }
    if (on.oursBackground) await cli.run(funnelOffArgs(httpsPort));
    if (!this.still() || this.child || this.publicPort !== httpsPort) return;
    const child = cli.spawn(funnelArgs(this.port, httpsPort));
    this.child = child;
    this.childPort = httpsPort;
    const pid = child.pid;
    if (typeof pid === 'number') {
      this.deps.pidFile.write({ pid, startedAt: null });
      // Its start time, so a later cleanup can be sure it's this very process.
      void this.deps
        .identify(pid)
        .catch(() => null)
        .then((id) => {
          if (this.child === child && id) this.deps.pidFile.write({ pid, startedAt: id.startedAt });
        });
    }
    this.approvalUrl = null;
    this.onlineAt = null;
    this.setState('starting', null);
    this.note('starting');
    let output = '';
    child.onOutput((text) => {
      if (this.child !== child) return;
      output = (output + text).slice(-8192);
      const link = approvalLink(output);
      if (link && link !== this.approvalUrl) {
        this.approvalUrl = link;
        this.note('Tailscale asks for an approval (link on the Connectors page)');
        this.changed();
      }
      if (this.state !== 'online' && funnelOnline(output, this.status?.dnsName ?? null)) {
        this.approvalUrl = null;
        this.onlineAt = this.now();
        this.setState('online', null);
        this.note('online');
      }
    });
    child.onExit((code) => this.exited(child, code, output));
  }

  private exited(child: FunnelChild, code: number | null, output: string): void {
    if (this.child !== child) return;
    this.child = null;
    this.childPort = null;
    this.deps.pidFile.write(null);
    if (this.stopping || this.quitting) return;
    // Stopped by itself (Tailscale restarted, signed out, refused): say why, and try again a few times.
    if (this.onlineAt !== null && this.now() - this.onlineAt >= STABLE_MS) this.restarts = 0;
    this.onlineAt = null;
    const why = lastLine(output);
    this.note(`stopped by itself (code ${code ?? 'none'})`);
    this.setState('error', why ? `Tailscale Funnel stopped: ${why}` : 'Tailscale Funnel stopped.');
    const delay = RESTART_DELAYS_MS[this.restarts];
    if (delay === undefined) {
      this.waitForCheck = true;
      return;
    }
    this.restarts++;
    const schedule = this.deps.schedule ?? ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return () => clearTimeout(t);
    });
    this.cancelRestart = schedule(() => {
      this.cancelRestart = null;
      void this.check();
    }, delay);
  }

  private setState(state: FunnelState, message: string | null): void {
    this.state = state;
    this.message = message;
    this.changed();
  }

  /** Stops Funnel (kill, then a saved "/" mapping to Updraft on our ports is turned off). Nothing runs if it wasn't on. */
  stop(): Promise<void> {
    this.cancelRestart?.();
    this.cancelRestart = null;
    if (this.stopping) return this.stopping;
    const child = this.child;
    if (!child) {
      if (this.state !== 'off' || this.approvalUrl) {
        this.approvalUrl = null;
        this.setState('off', null);
      }
      return Promise.resolve();
    }
    this.stopping = (async () => {
      await new Promise<void>((resolve) => {
        const schedule = this.deps.schedule ?? ((fn: () => void, ms: number) => {
          const t = setTimeout(fn, ms);
          t.unref?.();
          return () => clearTimeout(t);
        });
        const cancel = schedule(resolve, STOP_WAIT_MS);
        child.onExit(() => {
          cancel();
          resolve();
        });
        child.kill();
      });
      if (this.child === child) {
        this.child = null;
        this.childPort = null;
      }
      this.deps.pidFile.write(null);
      this.note('stopped');
      const cli = await this.cli().catch(() => null);
      if (cli) await this.offSavedMappings(cli);
    })().finally(() => {
      this.stopping = null;
      this.approvalUrl = null;
      this.setState('off', null);
      // A switch may have come back on while it stopped.
      if (!this.quitting) this.sync();
    });
    return this.stopping;
  }

  /** On quit: the child is stopped at once (Tailscale drops its mapping when it ends). */
  quit(): void {
    this.quitting = true;
    this.cancelRestart?.();
    this.cancelRestart = null;
    const child = this.child;
    this.child = null;
    if (child) {
      child.kill();
      this.deps.pidFile.write(null);
    }
  }
}
