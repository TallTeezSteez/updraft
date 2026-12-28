// Settings › Connectors: what the page can ask main for. ConnectorsService holds the rules (Electron-free, so it's
// unit-tested); registerConnectorsIpc only binds it to ipcMain.
// - Work happens only when the page opens or a button is clicked: no timers, no polling.
// - One Connect, Disconnect or Disconnect all at a time.
// - The key never appears in a message, a log line or an error, whatever goes wrong.
import { ipcMain } from 'electron';
import {
  AI_APPS,
  ConnectorsChannel,
  DESKTOP_MESSAGES,
  EMPTY_LOG,
  MESSAGES,
  appMessages,
  type ActionResult,
  type AiAppId,
  type BusyKind,
  type ConnectorsView,
  type DisconnectAllResult,
  type LogData,
  type RemoteView,
  REMOTE_MESSAGES,
  TAILSCALE_WORDS,
  allowedLink,
  type TailscaleView,
  approveMessage,
  webAppFor,
} from '../../shared/connectors';
import type { WebAppRecord } from './oauth-store';
import { showPairingWord, type ApproveResult, type PendingApproval } from './protocol';
import { config } from '../config';
import { ClientStore, clientStatus } from './clients';
import { ALREADY_EXISTS, NOT_IN_LIST, failureMessage, findClaude, runClaude, type ClaudeLaunch, type RunResult } from './claude-cli';
import { LogView } from './log-view';
import { startLoopDelayLog } from './loop-monitor';
import type { ConnectorState } from './manager';
import { claudeRemoveArgs, claudeSetupArgs } from './protocol';
import { findGemini, geminiRemoveArgs, geminiRemoved, geminiSetupArgs } from './gemini-cli';
import type { OpenResult } from './desktop';

/** What the page needs from Connectors (setup.ts gives the real one). */
export interface ConnectorsHost {
  readonly port: number;
  enabled(): boolean;
  setEnabled(on: boolean): void;
  /** "Also let them search my dictation history" (connectorsHistoryEnabled). */
  historyShared(): boolean;
  setHistoryShared(on: boolean): void;
  /** History is on on Home (historyEnabled). */
  homeHistory(): boolean;
  /** "Also let them search my clipboard history" (connectorsClipboardEnabled). Absent: this copy can't share it. */
  clipboardShared?(): boolean;
  setClipboardShared?(on: boolean): void;
  /** Clipboard history itself is on (clipboardEnabled). */
  homeClipboard?(): boolean;
  state(): ConnectorState;
  /** The saved key, or null. Never makes one. */
  key(): string | null;
  salt(): string | null;
  /** A new key; the old one is refused at once. False if it couldn't be made. */
  newKey(): boolean;
  copySetup(app?: CliAppId): Promise<'copied' | 'failed' | 'no-key'>;
  onChanged(fn: () => void): void;
  /** Web access (step 6). Without it the page shows web access as off. */
  remote?: RemoteHost;
}

/** What the page needs from web access (setup.ts gives the real one, backed by the manager). */
export interface RemoteHost {
  /** The sub-switch (connectorsRemoteEnabled). */
  enabled(): boolean;
  setEnabled(on: boolean): void;
  /** The web address in use, or null (not set up yet). */
  baseUrl(): string | null;
  state(): ConnectorState;
  pairingUntil(): number | null;
  /** Requests waiting on the PC (never their codes). */
  pendings(): PendingApproval[];
  /** The pairing word while "Connect a web app" is open (plain form). */
  pairingWord(): string | null;
  /** A typed code's answer that came after "Still checking…". */
  lateResult(): ApproveResult | null;
  /** Wrong pairing words tried during the current pairing. */
  wrongWords?(): number;
  openPairing(): boolean;
  closePairing(): void;
  /** Allow with the code you typed: the worker approves only the request with that code. */
  approveCode(code: string): Promise<ApproveResult>;
  denyAll(): void;
  /** Connected web apps, from connectors-oauth.json (read only). */
  apps(): Promise<WebAppRecord[]>;
  /** Signs one web app out, or all (null). True only once confirmed. */
  revoke(clientId: string | null): Promise<boolean>;
  /** Tailscale Funnel (step 6b): the checklist's state. */
  tailscale?(): TailscaleView;
  /** "Check again": runs `tailscale status` once. */
  checkTailscale?(): Promise<void>;
  /** Copies text privately (out of clipboard history). False if it couldn't be. */
  copyPrivately?(text: string): Promise<boolean>;
  /** Opens an allowed link in the browser. */
  openLink?(url: string): Promise<void>;
}

const REMOTE_OFF: RemoteView = { enabled: false, baseUrl: null, state: 'off', message: null, pairingUntil: null, pairingWord: null, pendings: [], checkResult: null, wrongWords: 0, apps: [] };

interface ClaudeRunner {
  find(): Promise<ClaudeLaunch | null>;
  run(launch: ClaudeLaunch, args: string[]): Promise<RunResult>;
}

/** Claude Desktop (desktop.ts gives the real one). */
export interface DesktopRunner {
  find(): Promise<boolean>;
  /** Copies the key privately (out of clipboard history). False if it couldn't be. */
  copyKey(key: string): Promise<boolean>;
  /** Hands Claude Desktop updraft.mcpb: opened in its installer, or shown in a folder with the steps. */
  open(): Promise<OpenResult['how']>;
}

export interface ServiceDeps {
  host: ConnectorsHost;
  clients: ClientStore;
  log: Pick<LogView, 'read' | 'clear'>;
  claude: ClaudeRunner;
  /** Gemini CLI's command (found and run the same way). Without it, Gemini CLI can't be connected. */
  gemini?: ClaudeRunner;
  desktop?: DesktopRunner;
  now?(): number;
  /** Where one-line notes go (never the key, the command or Claude Code's output). */
  note?(line: string): void;
}

/** The apps Updraft sets up by running their own command. */
type CliAppId = 'claude-code' | 'gemini-cli';

/** How one app's command adds and removes Updraft's entry. */
interface AppCli {
  runner: ClaudeRunner;
  setupArgs(key: string, port: number): string[];
  removeArgs(): string[];
  /** The add said an older Updraft entry is there: remove only that one, then add again. */
  alreadyExists?: RegExp;
  /** The remove worked, or the entry wasn't there (in the app's own words). */
  removed(r: RunResult): boolean;
}

const appName = (id: string) => AI_APPS.find((a) => a.id === id)?.name ?? id;
/** Last guard against a key in any text that leaves this file. */
function scrub(text: string, key: string | null): string {
  return key ? text.split(key).join('[key]') : text;
}

export class ConnectorsService {
  busy: BusyKind | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly deps: ServiceDeps) {}

  onChanged(fn: () => void): void {
    this.listeners.add(fn);
  }

  private changed(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        /* a closed window */
      }
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private note(line: string): void {
    (this.deps.note ?? console.log)(`[connectors] ${line}`);
  }

  /** Everything the page shows. Reads only; on a fresh install nothing is written and no worker starts. */
  async view(): Promise<ConnectorsView> {
    const { host } = this.deps;
    const [records, log] = await Promise.all([this.deps.clients.read(), this.deps.log.read().catch((): LogData => EMPTY_LOG)]);
    const key = Object.keys(records).length ? host.key() : null;
    const salt = key ? host.salt() : null;
    const clients: ConnectorsView['clients'] = {};
    for (const app of AI_APPS) if (app.availability === 'ready') clients[app.id] = clientStatus(records[app.id], key, salt, log.lastRead[app.id] ?? null, { firstUse: app.id === 'claude-desktop' });
    const remote = await this.remoteView();
    // Web apps' rows: connected while any of their sign-ins is, with the newest use.
    for (const app of AI_APPS) {
      if (app.availability !== 'web') continue;
      const mine = remote.apps.filter((a) => a.app === app.id);
      clients[app.id] = mine.length ? { kind: 'connected', lastRead: mine.map((a) => a.lastUsed).filter((t): t is string => t !== null).sort().at(-1) ?? null } : { kind: 'not-connected' };
    }
    const state = host.state();
    return {
      enabled: host.enabled(),
      historyShared: host.historyShared(),
      homeHistory: host.homeHistory(),
      clipboardShared: host.clipboardShared?.() ?? false,
      homeClipboard: host.homeClipboard?.() ?? false,
      clipboardReady: Boolean(host.clipboardShared && host.setClipboardShared),
      state: state.status,
      stateMessage: state.status === 'error' ? state.message : null,
      busy: this.busy,
      clients,
      log,
      remote,
    };
  }

  /** Web access for the page. Reads connectors-oauth.json only if it's there; never writes. */
  private async remoteView(): Promise<RemoteView> {
    const { host } = this.deps;
    const r = host.remote;
    if (!r) return REMOTE_OFF;
    const now = this.now();
    const enabled = r.enabled();
    const baseUrl = r.baseUrl();
    const apps = (await r.apps().catch((): WebAppRecord[] => [])).map((a) => ({
      clientId: a.clientId,
      name: a.name,
      host: a.host,
      app: webAppFor(a.host),
      connectedAt: new Date(a.connectedAt).toISOString(),
      lastUsed: a.lastUsed > a.connectedAt ? new Date(a.lastUsed).toISOString() : null,
    }));
    const s = r.state();
    let state: RemoteView['state'] = 'off';
    if (host.enabled() && enabled) state = !baseUrl ? 'not-set-up' : s.status === 'off' ? 'starting' : s.status;
    const pendings = state === 'on' ? r.pendings().filter((p) => p.expiresAt > now) : [];
    const until = state === 'on' ? r.pairingUntil() : null;
    return {
      enabled,
      baseUrl,
      state,
      message: state === 'error' && s.status === 'error' ? s.message : null,
      pairingUntil: until !== null && until > now ? until : null,
      pairingWord: state === 'on' && until !== null && until > now && r.pairingWord() ? showPairingWord(r.pairingWord()!) : null,
      checkResult: state === 'on' && r.lateResult() ? approveMessage(r.lateResult()!) : null,
      wrongWords: state === 'on' && until !== null && until > now ? (r.wrongWords?.() ?? 0) : 0,
      pendings: pendings.map((p) => ({ id: p.id, clientName: p.clientName, clientHost: p.clientHost, redirectHost: p.redirectHost, unverified: p.unverified, expiresAt: p.expiresAt })),
      apps,
      ...(r.tailscale ? { tailscale: r.tailscale() } : {}),
    };
  }

  /** "Check again" (and opening the page while web access is on): `tailscale status` once, then the page's state. */
  async checkTailscale(): Promise<ConnectorsView> {
    await this.deps.host.remote?.checkTailscale?.().catch(() => {});
    return this.view();
  }

  /** The address to paste into claude.ai (<web address>/mcp), copied privately. */
  async copyWebAddress(): Promise<{ ok: boolean; message: string }> {
    const r = this.deps.host.remote;
    const base = r?.baseUrl() ?? null;
    if (!r || !base) return { ok: false, message: TAILSCALE_WORDS.needsSteps };
    const ok = r.copyPrivately ? await r.copyPrivately(`${base}/mcp`).catch(() => false) : false;
    return ok ? { ok: true, message: TAILSCALE_WORDS.copied } : { ok: false, message: TAILSCALE_WORDS.copyFailed };
  }

  /** Opens one of Tailscale's pages; any other link is refused. */
  async openLink(url: unknown): Promise<boolean> {
    const link = allowedLink(url);
    const open = this.deps.host.remote?.openLink;
    if (!link || !open) return false;
    await open(link).catch(() => {});
    return true;
  }

  async setRemoteEnabled(on: boolean): Promise<ConnectorsView> {
    this.deps.host.remote?.setEnabled(on === true);
    return this.view();
  }

  /** "Connect a web app": sign-in requests are listened to for 5 minutes. */
  async openPairing(): Promise<{ ok: boolean; message: string }> {
    const { host } = this.deps;
    const r = host.remote;
    if (!host.enabled()) return { ok: false, message: REMOTE_MESSAGES.needsMain };
    if (!r || !r.enabled()) return { ok: false, message: `Turn on "${REMOTE_MESSAGES.switchLabel}" first.` };
    if (!r.baseUrl()) return { ok: false, message: REMOTE_MESSAGES.notSetUp };
    if (!r.openPairing()) return { ok: false, message: 'Web access is still starting. Try again in a moment.' };
    this.note('web access: pairing opened for 5 minutes');
    return { ok: true, message: 'Waiting 5 minutes for a web app. Add Updraft in the app now.' };
  }

  async closePairing(): Promise<void> {
    this.deps.host.remote?.closePairing();
  }

  /** Allow with the typed code. The answer never says which requests exist or which code was close. */
  async approveCode(code: string): Promise<{ ok: boolean; message: string; checking?: boolean }> {
    const r = this.deps.host.remote;
    if (!r) return { ok: false, message: approveMessage({ kind: 'closed' }) };
    const result = await r.approveCode(code);
    // The note never holds the code.
    this.note(`web access: typed code ${result.kind}`);
    this.changed();
    if (result.kind === 'checking') return { ok: false, checking: true, message: approveMessage(result) };
    return { ok: result.kind === 'approved', message: approveMessage(result) };
  }

  /** Deny all on the PC. */
  async denyAll(): Promise<{ ok: boolean; message: string }> {
    this.deps.host.remote?.denyAll();
    this.note('web access: denied all waiting requests');
    this.changed();
    return { ok: true, message: REMOTE_MESSAGES.denyAll };
  }

  /** Disconnect next to a web app: every token it has stops working. */
  async disconnectWebApp(clientId: string): Promise<{ ok: boolean; message: string }> {
    const r = this.deps.host.remote;
    if (!r) return { ok: false, message: REMOTE_MESSAGES.revokeFailed };
    const app = (await r.apps().catch((): WebAppRecord[] => [])).find((a) => a.clientId === clientId);
    const ok = await r.revoke(clientId);
    this.note(`web access: sign-out ${ok ? 'done' : 'failed'}`);
    this.changed();
    return ok ? { ok: true, message: REMOTE_MESSAGES.disconnected(app?.name ?? 'The web app') } : { ok: false, message: REMOTE_MESSAGES.revokeFailed };
  }

  async setEnabled(on: boolean): Promise<ConnectorsView> {
    this.deps.host.setEnabled(on === true);
    return this.view();
  }

  /**
   * The dictation-history sub-switch. Only a real boolean counts (anything else changes nothing). Turning it on is
   * refused while Connectors is off; turning it off always works.
   */
  async setHistoryShared(on: unknown): Promise<ConnectorsView> {
    const { host } = this.deps;
    if (typeof on === 'boolean' && (!on || host.enabled()) && host.historyShared() !== on) host.setHistoryShared(on);
    return this.view();
  }

  /** The clipboard-history sub-switch: the same rules as the history one; nothing changes if this copy can't share it. */
  async setClipboardShared(on: unknown): Promise<ConnectorsView> {
    const { host } = this.deps;
    if (typeof on === 'boolean' && host.clipboardShared && host.setClipboardShared && (!on || host.enabled()) && host.clipboardShared() !== on) host.setClipboardShared(on);
    return this.view();
  }

  /** Runs one step at a time; a second click while one runs is refused. */
  private async exclusive<T>(kind: BusyKind, busy: T, fn: () => Promise<T>): Promise<T> {
    if (this.busy) return busy;
    this.busy = kind;
    this.changed();
    try {
      return await fn();
    } finally {
      this.busy = null;
      this.changed();
    }
  }

  /** The app's command, if Updraft can set it up by running it (null: not this app, or not yet). */
  private cli(app: string): AppCli | null {
    if (app === 'claude-code') {
      return { runner: this.deps.claude, setupArgs: claudeSetupArgs, removeArgs: claudeRemoveArgs, alreadyExists: ALREADY_EXISTS, removed: (r) => r.ok || NOT_IN_LIST.test(r.output) };
    }
    if (app === 'gemini-cli' && this.deps.gemini) {
      // Adding again replaces Updraft's entry itself ("updated"), so there's no "already exists" step.
      return { runner: this.deps.gemini, setupArgs: geminiSetupArgs, removeArgs: geminiRemoveArgs, removed: geminiRemoved };
    }
    return null;
  }

  connect(app: AiAppId): Promise<ActionResult> {
    const busy: ActionResult = { ok: false, reason: 'busy', message: MESSAGES.busy };
    return this.exclusive('connect', busy, async (): Promise<ActionResult> => {
      if (app === 'claude-desktop') return this.connectDesktop();
      const cli = this.cli(app);
      if (!cli) return { ok: false, reason: 'failed', message: `${appName(app)} can't be connected yet.` };
      const name = appName(app);
      const words = appMessages(app);
      const { host } = this.deps;
      if (!host.enabled()) return { ok: false, reason: 'off', message: MESSAGES.off };
      const key = host.key();
      try {
        if (!key) return { ok: false, reason: 'failed', message: MESSAGES.noKeyYet };
        const launch = await cli.runner.find();
        if (!launch) {
          this.note(`connect: ${name} not found; offered Copy setup`);
          return { ok: false, reason: 'not-found', message: words.notFound };
        }
        let r = await cli.runner.run(launch, cli.setupArgs(key, host.port));
        if (!r.ok && cli.alreadyExists?.test(r.output)) {
          // An older Updraft entry (an old key): replace only that one.
          await cli.runner.run(launch, cli.removeArgs());
          r = await cli.runner.run(launch, cli.setupArgs(key, host.port));
        }
        if (!r.ok) {
          const message = failureMessage('add', r, name);
          this.note(`connect: ${name} failed (${r.timedOut ? 'timed out' : r.missing ? 'could not start' : `code ${r.code}`}, via ${launch.how})`);
          return { ok: false, reason: 'failed', message };
        }
        await this.deps.clients.record(app, key, host.salt(), new Date(this.now()));
        this.note(`connect: ${name} connected (via ${launch.how})`);
        return { ok: true, message: words.connected };
      } catch (err) {
        this.note('connect: failed unexpectedly');
        return { ok: false, reason: 'failed', message: scrub(`Couldn't connect: ${err instanceof Error ? err.message : String(err)}`, key) };
      }
    });
  }

  /** A Claude Desktop Connect ran this session, so "Done, I clicked Install" may save the record. */
  private desktopPending = false;

  /**
   * Claude Desktop: the key is copied privately, then updraft.mcpb is handed to Claude Desktop. Nothing is saved
   * until you click "Done, I clicked Install" (confirmInstall). Called inside connect's one-at-a-time step.
   */
  private async connectDesktop(): Promise<ActionResult> {
    const { host, desktop } = this.deps;
    if (!host.enabled()) return { ok: false, reason: 'off', message: MESSAGES.off };
    const key = host.key();
    try {
      if (!key) return { ok: false, reason: 'failed', message: MESSAGES.noKeyYet };
      if (!desktop || !(await desktop.find())) {
        this.note('connect: Claude Desktop not found');
        return { ok: false, reason: 'not-found', message: DESKTOP_MESSAGES.notFound };
      }
      if (!(await desktop.copyKey(key))) return { ok: false, reason: 'failed', message: MESSAGES.copyFailed };
      const how = await desktop.open();
      this.note(`connect: Claude Desktop extension ${how}`);
      if (how === 'failed') return { ok: false, reason: 'failed', message: DESKTOP_MESSAGES.fileFailed };
      this.desktopPending = true;
      return how === 'opened'
        ? { ok: true, next: 'confirm-install', message: DESKTOP_MESSAGES.opened, help: DESKTOP_MESSAGES.keyNote }
        : { ok: true, next: 'confirm-install', message: DESKTOP_MESSAGES.manual, help: `${DESKTOP_MESSAGES.manualShown} ${DESKTOP_MESSAGES.keyNote}` };
    } catch (err) {
      this.note('connect: Claude Desktop failed unexpectedly');
      return { ok: false, reason: 'failed', message: scrub(`Couldn't connect: ${err instanceof Error ? err.message : String(err)}`, key) };
    }
  }

  /** "Done, I clicked Install": saves Claude Desktop's record. The row then waits for its first read. */
  confirmInstall(app: AiAppId): Promise<ActionResult> {
    const busy: ActionResult = { ok: false, reason: 'busy', message: MESSAGES.busy };
    return this.exclusive('connect', busy, async (): Promise<ActionResult> => {
      if (app !== 'claude-desktop' || !this.desktopPending) return { ok: false, reason: 'failed', message: DESKTOP_MESSAGES.notConfirmed };
      const { host } = this.deps;
      if (!host.enabled()) return { ok: false, reason: 'off', message: MESSAGES.off };
      const key = host.key();
      if (!key) return { ok: false, reason: 'failed', message: MESSAGES.noKeyYet };
      await this.deps.clients.record(app, key, host.salt(), new Date(this.now()));
      this.desktopPending = false;
      this.note('connect: Claude Desktop recorded; waiting for first use');
      return { ok: true, message: DESKTOP_MESSAGES.done };
    });
  }

  disconnect(app: AiAppId): Promise<ActionResult> {
    const busy: ActionResult = { ok: false, reason: 'busy', message: MESSAGES.busy };
    return this.exclusive('disconnect', busy, async (): Promise<ActionResult> => {
      if (app === 'claude-desktop') {
        // Updraft can't take itself out of Claude Desktop: the record goes, and you remove the extension there.
        await this.deps.clients.remove(app);
        this.desktopPending = false;
        this.note('disconnect: Claude Desktop record removed');
        return { ok: true, message: DESKTOP_MESSAGES.disconnected };
      }
      const cli = this.cli(app);
      if (!cli) return { ok: false, reason: 'failed', message: `${appName(app)} isn't connected.` };
      const name = appName(app);
      const words = appMessages(app);
      const key = this.deps.host.key();
      try {
        const launch = await cli.runner.find();
        if (!launch) return { ok: false, reason: 'not-found', message: `${words.notFound} Updraft couldn't take itself out of it. Disconnect all (below) makes its key stop working.` };
        const r = await cli.runner.run(launch, cli.removeArgs());
        if (!cli.removed(r)) {
          this.note(`disconnect: ${name} failed (${r.timedOut ? 'timed out' : `code ${r.code}`}, via ${launch.how})`);
          return { ok: false, reason: 'failed', message: failureMessage('remove', r, name) };
        }
        await this.deps.clients.remove(app);
        this.note(`disconnect: ${name} disconnected`);
        return { ok: true, message: words.disconnected };
      } catch (err) {
        return { ok: false, reason: 'failed', message: scrub(`Couldn't disconnect: ${err instanceof Error ? err.message : String(err)}`, key) };
      }
    });
  }

  /**
   * Safety: a new key first (the old one is refused at once), then Updraft's own entry is removed from every app
   * Updraft set up. Whatever fails is listed; the records go either way, since the old key no longer works.
   */
  disconnectAll(): Promise<DisconnectAllResult> {
    const busy: DisconnectAllResult = { ok: false, newKey: false, failures: [], message: MESSAGES.busy };
    return this.exclusive('disconnect-all', busy, async (): Promise<DisconnectAllResult> => {
      const { host } = this.deps;
      const failures: string[] = [];
      const hadKey = host.key() !== null;
      const newKey = hadKey ? host.newKey() : true;
      if (!newKey) failures.push("Updraft couldn't make a new key, so the old one still works. Turn Connectors off to stop all access.");
      const records = await this.deps.clients.read();
      for (const id of Object.keys(records)) {
        const name = appName(id);
        const cli = this.cli(id);
        if (!cli) continue;
        try {
          const launch = await cli.runner.find();
          if (!launch) {
            failures.push(`${name}: not found on this PC, so Updraft's entry is still in its settings${newKey ? ' (its key no longer works)' : ''}.`);
            continue;
          }
          const r = await cli.runner.run(launch, cli.removeArgs());
          if (!cli.removed(r)) failures.push(`${name}: ${failureMessage('remove', r, name)}${newKey ? ' Its key no longer works.' : ''}`);
        } catch {
          failures.push(`${name}: couldn't be cleaned up.`);
        }
      }
      if (newKey) await this.deps.clients.clear();
      this.desktopPending = false;
      // Web access: every web app is signed out (every token and refresh token), and pairing closes.
      const remote = host.remote;
      if (remote) {
        remote.closePairing();
        if (!(await remote.revoke(null).catch(() => false))) failures.push("Web apps: Updraft couldn't sign them out. Turn off web access to stop them.");
      }
      this.note(`disconnect all: new key ${newKey ? 'made' : 'failed'}, ${failures.length} problem(s)`);
      const message = failures.length ? `${newKey ? 'The old key stopped working, so no AI app can read your meetings. ' : ''}Some steps didn't work:` : MESSAGES.allDone;
      return { ok: failures.length === 0, newKey, failures, message };
    });
  }

  async clearLog(): Promise<void> {
    await this.deps.log.clear();
    this.changed();
  }

  /**
   * The private Copy setup for Claude Code or Gemini CLI (Claude Code's when no app is given). Any other app is
   * refused, so the wrong app's command is never copied. (Claude Desktop's key is copied by its own Connect.)
   */
  async copySetup(app: AiAppId = 'claude-code'): Promise<{ ok: boolean; message: string }> {
    if (app !== 'claude-code' && app !== 'gemini-cli') return { ok: false, message: `${appName(app)} has no setup to copy.` };
    const r = await this.deps.host.copySetup(app);
    if (r === 'copied') return { ok: true, message: MESSAGES.copied };
    return { ok: false, message: r === 'no-key' ? MESSAGES.noKeyYet : MESSAGES.copyFailed };
  }
}

/**
 * The decrypted key and salt, kept so a page refresh doesn't decrypt the key file again on main each time. Forgotten
 * on every Connectors change (a new key, the worker starting, a port error), so it's never stale.
 */
export class SecretCache {
  private cached: { key: string | null; salt: string | null } | null = null;
  /** How many times the key file was decrypted (for tests). */
  loads = 0;

  constructor(private readonly keys: { load(): string | null; salt(): string | null }) {}

  private get(): { key: string | null; salt: string | null } {
    if (!this.cached) {
      this.loads++;
      this.cached = { key: this.keys.load(), salt: this.keys.salt() };
    }
    return this.cached;
  }

  key(): string | null {
    return this.get().key;
  }

  salt(): string | null {
    return this.get().salt;
  }

  forget(): void {
    this.cached = null;
  }
}

export interface SwitchStore<S extends { connectorsEnabled: boolean }> {
  get(): S;
  update(patch: { connectorsEnabled: boolean }): unknown;
  on(event: 'change', fn: (s: S, prev: S) => void): unknown;
}

/**
 * The one on/off switch behind the tray's check mark and the page's switch, so they always agree: either one saves
 * the setting, and every change (from either) tells both. `apply` starts or stops the worker, once startup is done.
 */
export function bindSwitch<S extends { connectorsEnabled: boolean }>(store: SwitchStore<S>, opts: { apply(): void; changed(): void; folderChanged?(s: S, prev: S): boolean }) {
  let started = false;
  store.on('change', (s, prev) => {
    const toggled = s.connectorsEnabled !== prev.connectorsEnabled;
    if (started && (toggled || opts.folderChanged?.(s, prev))) opts.apply();
    if (toggled) opts.changed();
  });
  const setEnabled = (on: boolean) => {
    started = true;
    if (store.get().connectorsEnabled !== on) store.update({ connectorsEnabled: on });
  };
  return {
    setEnabled,
    toggle: () => setEnabled(!store.get().connectorsEnabled),
    /** After startup: from now on, changes start and stop the worker. */
    start: () => {
      started = true;
      opts.apply();
    },
  };
}

const isApp = (v: unknown): v is AiAppId => typeof v === 'string' && AI_APPS.some((a) => a.id === v);

/** Binds the page's requests to main. Also starts the event-loop log, only in the test copy (UPDRAFT_LOOP_DELAY_LOG=1). */
export function registerConnectorsIpc(opts: { host: ConnectorsHost; userData: string; logFile: string; meetingsFolder(): string; send(channel: string): void; desktop?: DesktopRunner }): ConnectorsService {
  const service = new ConnectorsService({
    host: opts.host,
    clients: new ClientStore(opts.userData),
    log: new LogView({ logFile: opts.logFile, meetingsFolder: opts.meetingsFolder, salt: () => opts.host.salt() }),
    claude: { find: () => findClaude(), run: (launch, args) => runClaude(launch, args) },
    gemini: { find: () => findGemini(), run: (launch, args) => runClaude(launch, args) },
    desktop: opts.desktop,
  });
  const changed = () => opts.send(ConnectorsChannel.Changed);
  service.onChanged(changed);
  opts.host.onChanged(changed);
  ipcMain.handle(ConnectorsChannel.View, () => service.view());
  ipcMain.handle(ConnectorsChannel.SetEnabled, (_e, on: unknown) => service.setEnabled(on === true));
  ipcMain.handle(ConnectorsChannel.SetHistoryShared, (_e, on: unknown) => service.setHistoryShared(on));
  ipcMain.handle(ConnectorsChannel.SetClipboardShared, (_e, on: unknown) => service.setClipboardShared(on));
  ipcMain.handle(ConnectorsChannel.Connect, (_e, app: unknown) => (isApp(app) ? service.connect(app) : { ok: false, reason: 'failed', message: 'Unknown app.' }));
  ipcMain.handle(ConnectorsChannel.Disconnect, (_e, app: unknown) => (isApp(app) ? service.disconnect(app) : { ok: false, reason: 'failed', message: 'Unknown app.' }));
  ipcMain.handle(ConnectorsChannel.DisconnectAll, () => service.disconnectAll());
  ipcMain.handle(ConnectorsChannel.ClearLog, () => service.clearLog());
  // No app: Claude Code's (the old call). Another app is passed on and refused there; an unknown name is refused here.
  ipcMain.handle(ConnectorsChannel.CopySetup, (_e, app: unknown) => (app === undefined ? service.copySetup() : isApp(app) ? service.copySetup(app) : { ok: false, message: 'Unknown app.' }));
  ipcMain.handle(ConnectorsChannel.ConfirmInstall, (_e, app: unknown) => (isApp(app) ? service.confirmInstall(app) : { ok: false, reason: 'failed', message: 'Unknown app.' }));
  ipcMain.handle(ConnectorsChannel.SetRemoteEnabled, (_e, on: unknown) => service.setRemoteEnabled(on === true));
  ipcMain.handle(ConnectorsChannel.OpenPairing, () => service.openPairing());
  ipcMain.handle(ConnectorsChannel.ClosePairing, () => service.closePairing());
  ipcMain.handle(ConnectorsChannel.ApproveCode, (_e, code: unknown) => service.approveCode(typeof code === 'string' ? code.slice(0, 16) : ''));
  ipcMain.handle(ConnectorsChannel.DenyAll, () => service.denyAll());
  ipcMain.handle(ConnectorsChannel.CheckTailscale, () => service.checkTailscale());
  ipcMain.handle(ConnectorsChannel.CopyWebAddress, () => service.copyWebAddress());
  ipcMain.handle(ConnectorsChannel.OpenLink, (_e, url: unknown) => service.openLink(url));
  ipcMain.handle(ConnectorsChannel.DisconnectWebApp, (_e, clientId: unknown) => (typeof clientId === 'string' && clientId.length <= 600 ? service.disconnectWebApp(clientId) : { ok: false, message: 'Unknown web app.' }));
  if (config.loopDelayLog) startLoopDelayLog();
  return service;
}
