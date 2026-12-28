// Wires Connectors to Electron: the utilityProcess worker (below-normal priority), the safeStorage key in userData,
// the tray items, the Settings › Connectors page (connectors-ipc.ts) and the private copy of the Claude Code setup.
// Nothing starts here; `startIfEnabled` does that, and only when the setting is on.
import os from 'node:os';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { app, clipboard, ClipboardItem, nativeImage, shell, utilityProcess, type NativeImage } from 'electron';
import type { ClipRow } from '../../shared/clipboard';
import { ClipCollision, type KeyEvents } from './clipboard-collision';
import { shrinkOffMain } from './picture-shrink';
import { ClipboardReader, type ClipSource, type PictureTools } from './clipboard-reader';
import type { Settings } from '../../shared/settings';
import { safeStorageCipher } from '../history/cipher';
import { meetingsRoot } from '../meetings/setup';
import { SecretCache, bindSwitch, registerConnectorsIpc, type ConnectorsHost, type DesktopRunner } from './connectors-ipc';
import { copyPrivately, PRIVATE_COPY_FAILED } from './copy';
import { claudeSchemeWindows, copyMcpb, findClaudeDesktop, mcpbAssociatedWindows, openInstaller } from './desktop';
import { buildMcpb, MCPB_FILE, MCPB_RESOURCE_DIR } from './desktop-mcpb';
import { KeyStore } from './key-store';
import { ConnectorsManager, WORKER_FORK, type ConnectorState, type WorkerHandle } from './manager';
import { REMOTE_MESSAGES } from '../../shared/connectors';
import { readWebApps } from './oauth-store';
import { OAUTH_FILE, READ_LOG_FILE, type HistoryAsk, type HistoryReply } from './protocol';
import { config } from '../config';
import { FUNNEL_FILE, FunnelRunner, funnelPidFile } from './funnel';
import { findTailscale, processIdentity, realCli, runProgram } from './tailscale';
import { existsSync } from 'node:fs';

/** What the tray menu needs. */
export interface ConnectorsTray {
  enabled(): boolean;
  state(): ConnectorState;
  /** A short message about the last copy (e.g. it couldn't be made privately), or null. */
  notice(): string | null;
  toggle(): void;
  copySetup(): void;
  newKey(): void;
}

export interface Connectors {
  readonly tray: ConnectorsTray;
  /** What the Settings › Connectors page uses. */
  readonly host: ConnectorsHost;
  /** Call once startup has finished: starts the worker only if Connectors is on. */
  startIfEnabled(): void;
  stop(): void;
}

export function setupConnectors(opts: {
  store: { get(): Settings; update(patch: Partial<Settings>): unknown; on(event: 'change', fn: (s: Settings, prev: Settings) => void): unknown };
  /** Tells Updraft's clipboard history the copied setup is its own. */
  markOwnCopy(text: string): void;
  /** The tray menu needs rebuilding (state changed). */
  onChanged(): void;
  /** Sends an event to the main window; given, the Settings › Connectors page's requests are registered too. */
  send?(channel: string): void;
  /** Main's dictation-history reader (history-reader.ts). Used only while connectorsHistoryEnabled is on. */
  history?: { ask(ask: HistoryAsk): Promise<HistoryReply>; abandon?(): void };
  /** Web access: says an approval is waiting, without bringing any window to the front (a tray balloon). */
  notify?(title: string, body: string): void;
  /**
   * Clipboard history, read-only (clipboard-reader.ts uses only its rows() and image()), and whether a dictation is
   * running. Absent: the clipboard switch is hidden and the clipboard tools always say "off".
   */
  clipboard?: { service(): ClipSource | null | undefined; busy(): boolean };
}): Connectors {
  const { store } = opts;
  // Clipboard history for AI apps (off by default): main's read-only reader, used only while its switch is on.
  const clipReader = opts.clipboard ? new ClipboardReader({ source: opts.clipboard.service, settings: () => store.get(), busy: opts.clipboard.busy, picture: NATIVE_PICTURES }) : null;
  if (clipReader) store.on('change', (s, prev) => clipReader.settingsChanged(s, prev));
  const userData = app.getPath('userData');
  const logFile = path.join(userData, READ_LOG_FILE);
  const oauthFile = path.join(userData, OAUTH_FILE);
  const keys = new KeyStore(userData, safeStorageCipher);
  let notice: string | null = null;
  const listeners = new Set<() => void>();
  // The page's key and salt, decrypted once until something changes (a new key always comes with a change).
  const secrets = new SecretCache(keys);
  // The tray and the page both follow every change.
  const changed = () => {
    secrets.forget();
    opts.onChanged();
    for (const fn of listeners) fn();
  };
  // Web access (step 6): the web address from Settings (or the test copy's local one). Never from a request.
  const remoteAddress = (s: Settings) => config.connectorsRemoteTestBase ?? s.connectorsRemoteBaseUrl;
  const pageChanged = () => {
    for (const fn of listeners) fn();
  };
  // Tailscale Funnel (step 6b): made below, once the manager exists; the manager's web-access changes reach it.
  let funnel: FunnelRunner | null = null;
  const manager = new ConnectorsManager({
    fork: () => utilityProcess.fork(path.join(__dirname, 'worker.js'), WORKER_FORK.args, WORKER_FORK.options) as unknown as WorkerHandle,
    setPriority: (pid) => os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL),
    keys,
    enabled: () => store.get().connectorsEnabled,
    meetingsFolder: () => meetingsRoot(store.get()),
    logFile,
    version: app.getVersion(),
    onState: () => changed(),
    historyShared: () => store.get().connectorsHistoryEnabled,
    askHistory: opts.history ? (ask) => opts.history!.ask(ask) : undefined,
    abandonHistory: () => opts.history?.abandon?.(),
    clipboardShared: () => clipReader !== null && store.get().connectorsClipboardEnabled,
    askClipboard: clipReader ? (ask) => clipReader.ask(ask) : undefined,
    abandonClipboard: () => clipReader?.abandon(),
    remoteBaseUrl: () => (store.get().connectorsRemoteEnabled ? remoteAddress(store.get()) : null),
    oauthFile,
    // Never the code (only the browser shows it) and nothing a stranger's request could use to look real.
    onApproval: () => opts.notify?.(REMOTE_MESSAGES.notifyTitle, REMOTE_MESSAGES.notifyBody),
    onRemote: () => {
      pageChanged();
      // Funnel follows web access's server: it only ever forwards to it while it's listening.
      funnel?.sync();
    },
  });
  const funnelFile = path.join(userData, FUNNEL_FILE);
  /** Both switches are on. The test copy's local address never goes online. */
  const funnelWanted = (s: Settings) => s.connectorsEnabled && s.connectorsRemoteEnabled && !config.connectorsRemoteTestBase;
  const runner = new FunnelRunner({
    find: () => findTailscale(),
    cli: (file) => realCli(file),
    wanted: () => funnelWanted(store.get()),
    serverOn: () => manager.remoteState.status === 'on',
    baseUrl: () => store.get().connectorsRemoteBaseUrl,
    setBaseUrl: (url) => store.update({ connectorsRemoteBaseUrl: url }),
    port: manager.remotePort,
    pidFile: funnelPidFile(funnelFile),
    identify: (pid) => processIdentity(pid, (file, args) => runProgram(file, args)),
    killPid: (pid) => process.kill(pid),
    onChanged: pageChanged,
  });
  funnel = runner;
  // Turning web access on checks Tailscale once; turning either switch off stops Funnel at once.
  store.on('change', (s, prev) => {
    const now = funnelWanted(s);
    if (now && !funnelWanted(prev)) void runner.check();
    else if (now !== funnelWanted(prev) || s.connectorsRemoteBaseUrl !== prev.connectorsRemoteBaseUrl) runner.sync();
  });
  // A crash's leftover Funnel (its process number is in connectors-funnel.json): stopped once startup is done.
  setTimeout(() => {
    if (existsSync(funnelFile)) void runner.cleanupLeftovers();
  }, 5000).unref();
  // The tray's check mark and the page's switch both go through this, so they always agree. Web access's switch
  // and address changes start or stop it too.
  const power = bindSwitch(store, {
    apply: () => manager.apply(),
    changed,
    folderChanged: (s, prev) => meetingsRoot(s) !== meetingsRoot(prev) || s.connectorsRemoteEnabled !== prev.connectorsRemoteEnabled || s.connectorsRemoteBaseUrl !== prev.connectorsRemoteBaseUrl,
  });
  // The history switch: a running worker lists the history tools only while it's on. The page follows it, and
  // Home's History switch (its "nothing to search" hint).
  store.on('change', (s, prev) => {
    const shared = s.connectorsHistoryEnabled !== prev.connectorsHistoryEnabled;
    if (shared) manager.applyHistory();
    if (shared || s.historyEnabled !== prev.historyEnabled) pageChanged();
  });
  // The clipboard switch: the same, with clipboard history's own switch for the hint.
  store.on('change', (s, prev) => {
    const shared = s.connectorsClipboardEnabled !== prev.connectorsClipboardEnabled;
    if (shared) manager.applyClipboard();
    if (shared || s.clipboardEnabled !== prev.clipboardEnabled) pageChanged();
  });
  if (clipReader && opts.clipboard && config.exposeTestHooks && process.env.UPDRAFT_USER_DATA_DIR && !app.isPackaged) installClipTestHooks(clipReader, opts.clipboard);
  /** Copies the setup command privately; the tray shows a notice if that failed. */
  const copySetup = async (app: 'claude-code' | 'gemini-cli' = 'claude-code'): Promise<'copied' | 'failed' | 'no-key'> => {
    const text = manager.setupCommand(app);
    if (!text) return 'no-key';
    const ok = await copyPrivately(text, {
      platform: process.platform,
      write: (entries) => clipboard.write([new ClipboardItem(entries)]),
      markOwn: opts.markOwnCopy,
    });
    const next = ok ? null : PRIVATE_COPY_FAILED;
    if (next !== notice) {
      notice = next;
      changed();
    }
    return ok ? 'copied' : 'failed';
  };
  const host: ConnectorsHost = {
    port: manager.port,
    enabled: () => store.get().connectorsEnabled,
    setEnabled: power.setEnabled,
    historyShared: () => store.get().connectorsHistoryEnabled,
    setHistoryShared: (on) => {
      if (store.get().connectorsHistoryEnabled !== on) store.update({ connectorsHistoryEnabled: on });
    },
    homeHistory: () => store.get().historyEnabled,
    ...(clipReader
      ? {
          clipboardShared: () => store.get().connectorsClipboardEnabled,
          setClipboardShared: (on: boolean) => {
            if (store.get().connectorsClipboardEnabled !== on) store.update({ connectorsClipboardEnabled: on });
          },
          homeClipboard: () => store.get().clipboardEnabled,
        }
      : {}),
    state: () => manager.state,
    key: () => secrets.key(),
    salt: () => secrets.salt(),
    newKey: () => {
      const ok = manager.newKey();
      secrets.forget();
      changed();
      return ok;
    },
    copySetup,
    onChanged: (fn) => void listeners.add(fn),
    remote: {
      enabled: () => store.get().connectorsRemoteEnabled,
      setEnabled: (on) => {
        if (store.get().connectorsRemoteEnabled !== on) store.update({ connectorsRemoteEnabled: on });
      },
      baseUrl: () => remoteAddress(store.get()),
      state: () => manager.remoteState,
      pairingUntil: () => manager.pairingUntil,
      pendings: () => manager.pendings,
      pairingWord: () => manager.pairingWord,
      lateResult: () => manager.lateResult,
      wrongWords: () => manager.wrongWords,
      openPairing: () => manager.openPairing(),
      closePairing: () => manager.closePairing(),
      approveCode: (code) => manager.approveCode(code),
      denyAll: () => manager.denyAll(),
      apps: () => readWebApps(oauthFile),
      revoke: (clientId) => manager.revoke(clientId),
      tailscale: () => runner.view(),
      checkTailscale: () => runner.check(),
      copyPrivately: (text) => copyPrivately(text, { platform: process.platform, write: (entries) => clipboard.write([new ClipboardItem(entries)]), markOwn: opts.markOwnCopy }),
      openLink: (url) => shell.openExternal(url),
    },
  };
  // Claude Desktop: only runs when you click its Connect.
  const desktop: DesktopRunner = {
    find: () => findClaudeDesktop(),
    copyKey: (key) => copyPrivately(key, { platform: process.platform, write: (entries) => clipboard.write([new ClipboardItem(entries)]), markOwn: opts.markOwnCopy }),
    open: async () =>
      (
        await openInstaller({
          platform: process.platform,
          // Packed outside app.asar by the package scripts; made fresh when running from source.
          resourceFile: app.isPackaged ? path.join(process.resourcesPath, MCPB_RESOURCE_DIR, MCPB_FILE) : null,
          buildFile: async (dest) => writeFile(dest, buildMcpb(app.getVersion(), await readFile(path.join(__dirname, 'desktop-relay.js'), 'utf8'))),
          userData,
          copy: copyMcpb,
          associated: () => mcpbAssociatedWindows(),
          schemeRegistered: () => claudeSchemeWindows(),
          openPath: (p) => shell.openPath(p),
          showItemInFolder: (p) => shell.showItemInFolder(p),
          openExternal: (url) => shell.openExternal(url),
        })
      ).how,
  };
  if (opts.send) registerConnectorsIpc({ host, userData, logFile, meetingsFolder: () => meetingsRoot(store.get()), send: opts.send, desktop });
  return {
    tray: {
      enabled: () => store.get().connectorsEnabled,
      state: () => manager.state,
      notice: () => notice,
      toggle: power.toggle,
      copySetup: () => void copySetup('claude-code'),
      newKey: () => void host.newKey(),
    },
    host,
    startIfEnabled: () => {
      power.start();
      if (funnelWanted(store.get())) void runner.check();
    },
    stop: () => {
      runner.quit();
      manager.stop();
    },
  };
}

/**
 * Clipboard pictures for AI apps: decoded with nativeImage, made at most `side` px on the longest side and JPEG at
 * most `bytes` long (quality 80, then 60; then a smaller side). Never the stored original.
 */
// Clipboard pictures: decoded and shrunk in a worker thread (picture-shrink.ts); nativeImage stays as the type's
// on-main fallback, unused while shrinkOffMain is set.
const NATIVE_PICTURES: PictureTools = {
  shrinkOffMain: (dataUrl, side, bytes) => shrinkOffMain(dataUrl, side, bytes),
  decode: (dataUrl) => {
    const img = nativeImage.createFromDataURL(dataUrl);
    return img.isEmpty() ? null : img;
  },
  shrink: (decoded, side, bytes) => {
    const img = decoded as NativeImage;
    const { width, height } = img.getSize();
    if (!width || !height) return null;
    for (const s of [side, Math.round(side * 0.75), Math.round(side * 0.5)]) {
      const scale = Math.min(1, s / Math.max(width, height));
      const small = scale < 1 ? img.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'good' }) : img;
      for (const quality of [80, 60]) {
        const jpg = small.toJPEG(quality);
        if (jpg.length <= bytes) {
          const size = small.getSize();
          return { data: jpg.toString('base64'), mimeType: 'image/jpeg', width: size.width, height: size.height };
        }
      }
    }
    return null;
  },
};

/**
 * Test copies only (never an installed build): the Dictation Guard's forced collision (scripts/connectors-hammer.mjs
 * --collide) and a made-up picture to measure with (--seed-picture). Timings only; never a picture or its id.
 */
function installClipTestHooks(reader: ClipboardReader, clip: { service(): ClipSource | null | undefined; busy(): boolean }): void {
  const hooks = () => (globalThis as { __updraftTest?: { helper?: KeyEvents } }).__updraftTest;
  const collision = new ClipCollision({ reader, rows: () => clip.service()?.rows() ?? [], busy: clip.busy, keys: () => hooks()?.helper ?? null });
  const seedPicture = (width: number, height: number): boolean => {
    const service = clip.service() as (ClipSource & { fromPhone?(c: { image: { png: Buffer; width: number; height: number; thumb: string } }): unknown }) | null | undefined;
    if (!service?.fromPhone || !(width > 0 && height > 0 && width * height <= 40_000_000)) return false;
    // Screenshot-like: smooth areas with bands of noise, so the PNG is a realistic few megabytes.
    const buf = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) {
      const noisy = y % 100 < 20;
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        buf[i] = noisy ? (Math.random() * 256) | 0 : (x * 7) & 255;
        buf[i + 1] = noisy ? (Math.random() * 256) | 0 : (y * 3) & 255;
        buf[i + 2] = noisy ? (Math.random() * 256) | 0 : ((x + y) >> 2) & 255;
        buf[i + 3] = 255;
      }
    }
    const img = nativeImage.createFromBitmap(buf, { width, height });
    service.fromPhone({ image: { png: img.toPNG(), width, height, thumb: img.resize({ width: 160 }).toDataURL() } });
    return true;
  };
  const sizes = (): { width: number; height: number; bytes: number }[] =>
    (clip.service()?.rows() ?? []).filter((r: ClipRow) => r.kind === 'image' && r.image).map((r) => ({ ...r.image! }));
  Object.assign((globalThis as { __updraftTest?: object }).__updraftTest ?? {}, {
    clipCollision: { start: (n?: number) => collision.start(n), stop: () => collision.stop(), status: () => collision.view() },
    seedClipPicture: seedPicture,
    clipPictureSizes: sizes,
  });
}
