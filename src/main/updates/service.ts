// Check for updates. The button checks only when you click, and never installs by itself. "Update automatically" (off by
// default, updates/auto.ts) uses the same service, through the extra calls marked "automatic" below. Each download is
// checked against its SHA-256 before anything else happens, so a failure at any step leaves the current version as it
// is. Your settings, Claude key, history and models all live outside the app, so an update doesn't touch them.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { compareVersions, parseManifest, type UpdateManifest, type UpdateState } from '../../shared/updates';
import { downloadVerified, DownloadError, plainDownloadError, requireFreeSpace, type FetchLike } from '../download';
import { judgeForAutomatic, UPDATE_PUBLIC_KEYS, type AutoVerdict } from './verify';

const RELEASES_REPO = 'TallTeezSteez/updraft';
/** The version files live on the repo's `updates` branch, one per system. scripts/release.mjs changes them last. */
export const DEFAULT_FEED = `https://raw.githubusercontent.com/${RELEASES_REPO}/updates`;
const RELEASE_URL = `https://github.com/${RELEASES_REPO}/releases/download/`;

export function isLoopback(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && u.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

/** The address to check. A different one is only ever accepted on this computer, for testing an update. */
export function feedFrom(env: NodeJS.ProcessEnv): string {
  const override = env.UPDRAFT_UPDATE_FEED;
  return override && isLoopback(override) ? override.replace(/\/$/, '') : DEFAULT_FEED;
}

export function allowedInstallerUrl(url: string, feed: string): boolean {
  if (isLoopback(feed)) return isLoopback(url);
  return url.startsWith(RELEASE_URL);
}

export function manifestName(platform: NodeJS.Platform): string {
  return platform === 'darwin' ? 'latest-mac.json' : 'latest-windows.json';
}

/** An automatic download that's ready, saved so "Update ready" comes back after a restart. */
export interface PendingUpdate {
  version: string;
  notes: string;
  file: string;
  sha256: string;
  size: number;
}

export interface UpdateDeps {
  currentVersion: string;
  platform: NodeJS.Platform;
  feed: string;
  /** Where downloads wait: inside Updraft's data folder, away from the app itself. */
  folder: string;
  /** False in a development copy, which has nothing to update. */
  installed: boolean;
  fetch?: FetchLike;
  notify(state: UpdateState): void;
  /**
   * Windows: starts the installer. It replaces this copy once Updraft has quit. Throws if it can't start.
   * `reopen`: open Updraft again afterwards (false only for the silent install when you quit).
   */
  runInstaller(file: string, reopen: boolean): void;
  /** Mac: opens the .dmg in Finder. Resolves with an error message, or empty on success. */
  openDisk(file: string): Promise<string>;
  quit(): void;
  /** An install is starting (automatic updates log it, to say next time if it didn't work). */
  onInstallStart?(version: string, via: 'restart' | 'quit'): void;
  /** The keys automatic updates trust (tests only; the built-in ones otherwise). */
  publicKeys?: readonly string[];
}

export class UpdateService {
  private state: UpdateState = { stage: 'idle' };
  private manifest: UpdateManifest | null = null;
  /** The version file as it came, for the automatic checks (signature, pause switch, one-day wait). */
  private manifestText: string | null = null;
  private downloaded: string | null = null;
  /** The download waiting now was made by "Update automatically". */
  private automatic = false;
  private abort: AbortController | null = null;

  constructor(private readonly deps: UpdateDeps) {}

  get current(): UpdateState {
    return this.state;
  }

  private set(state: UpdateState): UpdateState {
    this.state = state;
    this.deps.notify(state);
    return state;
  }

  async check(): Promise<UpdateState> {
    if (this.state.stage === 'checking' || this.state.stage === 'downloading') return this.state;
    // An automatic update is ready: checking again would throw it away, so the panel just shows it again.
    if (this.state.stage === 'ready-to-install' && this.automatic) return this.set(this.state);
    this.set({ stage: 'checking' });
    this.manifest = null;
    this.manifestText = null;
    this.downloaded = null;
    this.automatic = false;
    const unavailable = "Couldn't check for updates. Check your internet connection and try again. You're still on your current version.";
    let res: Response;
    try {
      res = await (this.deps.fetch ?? fetch)(`${this.deps.feed}/${manifestName(this.deps.platform)}`, { headers: { 'User-Agent': 'Updraft' } });
    } catch {
      return this.set({ stage: 'error', message: unavailable });
    }
    // Nothing has been posted for this system yet, so there can't be anything newer.
    if (res.status === 404) return this.set({ stage: 'up-to-date', version: this.deps.currentVersion });
    if (!res.ok) return this.set({ stage: 'error', message: unavailable });
    const text = await res.text().catch(() => '');
    const manifest = parseManifest(text, (url) => allowedInstallerUrl(url, this.deps.feed));
    if (!manifest) return this.set({ stage: 'error', message: "The update information didn't look right, so it was ignored. You're still on your current version." });
    if (compareVersions(manifest.version, this.deps.currentVersion) <= 0) return this.set({ stage: 'up-to-date', version: this.deps.currentVersion });
    this.manifest = manifest;
    this.manifestText = text;
    return this.set({ stage: 'available', version: manifest.version, notes: manifest.notes, sizeMb: Math.round(manifest.size / 1e6) });
  }

  /**
   * Automatic: may the update the last check found be downloaded without a click? Only a newer version (check() offers
   * nothing else, so an old signed file can't roll anyone back), signed, not paused and a day old.
   */
  automaticVerdict(now: number): AutoVerdict | { ok: false; reason: 'nothing-new' } {
    const m = this.manifest;
    if (!m || !this.manifestText || this.state.stage !== 'available') return { ok: false, reason: 'nothing-new' };
    const keys = this.deps.publicKeys ?? UPDATE_PUBLIC_KEYS;
    const verdict = judgeForAutomatic(this.manifestText, (url) => allowedInstallerUrl(url, this.deps.feed), now, keys);
    if (verdict.ok && (verdict.manifest.version !== m.version || verdict.manifest.sha256 !== m.sha256 || compareVersions(m.version, this.deps.currentVersion) <= 0)) {
      return { ok: false, reason: 'nothing-new' };
    }
    return verdict;
  }

  /** The button downloads and then installs (Windows) or opens the disk (Mac). Automatic downloads stop at "ready" on both. */
  async download(opts: { automatic?: boolean } = {}): Promise<UpdateState> {
    const m = this.manifest;
    if (!m || this.state.stage === 'downloading') return this.state;
    if (!this.deps.installed) return this.set({ stage: 'error', message: 'Only the installed app can update itself. This is a development copy.', version: m.version, notes: m.notes });
    const { folder } = this.deps;
    const dest = path.join(folder, m.file);
    this.abort = new AbortController();
    let received = 0;
    let shown = -1;
    this.set({ stage: 'downloading', version: m.version, notes: m.notes, percent: 0 });
    try {
      rmSync(folder, { recursive: true, force: true }); // what an earlier attempt left
      mkdirSync(folder, { recursive: true });
      requireFreeSpace(folder, m.size);
      await downloadVerified({
        url: m.url,
        dest,
        sha256: m.sha256,
        fetch: this.deps.fetch,
        signal: this.abort.signal,
        onBytes: (n) => {
          received += n;
          const percent = Math.min(100, Math.floor((received / m.size) * 100));
          if (percent !== shown) {
            shown = percent;
            this.set({ stage: 'downloading', version: m.version, notes: m.notes, percent });
          }
        },
      });
    } catch (err) {
      if (err instanceof DownloadError && err.kind === 'cancelled') return this.set({ stage: 'available', version: m.version, notes: m.notes, sizeMb: Math.round(m.size / 1e6) });
      return this.set({ stage: 'error', message: `${plainDownloadError(err)} You're still on your current version.`, version: m.version, notes: m.notes });
    } finally {
      this.abort = null;
    }
    this.downloaded = dest;
    this.automatic = opts.automatic === true;
    // Automatic: the Mac stops here too. No Finder window opens until you click.
    if (this.automatic) return this.set({ stage: 'ready-to-install', version: m.version, notes: m.notes, automatic: true });
    if (this.deps.platform === 'darwin') return this.openDisk();
    return this.set({ stage: 'ready-to-install', version: m.version, notes: m.notes });
  }

  cancel(): UpdateState {
    this.abort?.abort();
    return this.state;
  }

  async openDisk(): Promise<UpdateState> {
    const m = this.manifest;
    if (!m || !this.downloaded) return this.state;
    const failure = await this.deps.openDisk(this.downloaded);
    if (failure) return this.set({ stage: 'error', message: `The update downloaded, but macOS couldn't open it (${failure}). You're still on your current version.`, version: m.version, notes: m.notes });
    return this.set({ stage: 'disk-open', version: m.version, notes: m.notes });
  }

  /** Windows, once you've confirmed. If the installer can't start, Updraft keeps running as it was. Mac: today's steps. */
  install(): UpdateState {
    const m = this.manifest;
    if (!m || !this.downloaded || this.state.stage !== 'ready-to-install') return this.state;
    if (this.deps.platform === 'darwin') {
      // Only an automatic download is "ready" on a Mac; opening its disk shows today's steps (the panel follows notify).
      void this.openDisk();
      return this.state;
    }
    try {
      this.deps.runInstaller(this.downloaded, true);
      // Remembered only once the installer has really started, so a failed start isn't reported as a failed update.
      if (this.automatic) this.deps.onInstallStart?.(m.version, 'restart');
    } catch (err) {
      console.error(`[updates] installer didn't start: ${err instanceof Error ? err.message : String(err)}`);
      return this.set({ stage: 'error', message: "The installer couldn't start, so nothing changed. You're still on your current version. Please try again.", version: m.version, notes: m.notes });
    }
    const state = this.set({ stage: 'installing', version: m.version });
    this.deps.quit();
    return state;
  }

  /** Windows, while Updraft quits: installs a waiting automatic update quietly, without opening Updraft again. */
  installOnQuit(): boolean {
    const m = this.manifest;
    if (this.deps.platform !== 'win32' || !m || !this.downloaded || !this.automatic || this.state.stage !== 'ready-to-install') return false;
    try {
      this.deps.onInstallStart?.(m.version, 'quit');
      this.deps.runInstaller(this.downloaded, false);
      return true;
    } catch (err) {
      console.error(`[updates] installer didn't start at quit: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** The automatic download that's waiting, to save for the next start; null when there isn't one. */
  pending(): PendingUpdate | null {
    const m = this.manifest;
    if (!m || !this.downloaded || !this.automatic || this.state.stage !== 'ready-to-install') return null;
    return { version: m.version, notes: m.notes, file: m.file, sha256: m.sha256, size: m.size };
  }

  /**
   * After a restart: brings back a saved automatic download, once its file is checked again. Returns false (and
   * changes nothing) if it's gone, changed, not newer, or something else is already happening.
   */
  async restore(p: PendingUpdate): Promise<boolean> {
    if (!['idle', 'up-to-date', 'error'].includes(this.state.stage)) return false;
    if (!/^[A-Za-z0-9._-]+$/.test(p.file) || p.file.startsWith('.') || !/^[a-f0-9]{64}$/.test(p.sha256)) return false;
    if (compareVersions(p.version, this.deps.currentVersion) <= 0) return false;
    const file = path.join(this.deps.folder, p.file);
    if (!existsSync(file)) return false;
    const hash = createHash('sha256');
    try {
      await pipeline(createReadStream(file), hash);
    } catch {
      return false;
    }
    if (hash.digest('hex') !== p.sha256) return false;
    if (!['idle', 'up-to-date', 'error'].includes(this.state.stage)) return false;
    this.manifest = { version: p.version, notes: p.notes, file: p.file, sha256: p.sha256, size: p.size, url: '' };
    this.manifestText = null;
    this.downloaded = file;
    this.automatic = true;
    this.set({ stage: 'ready-to-install', version: p.version, notes: p.notes, automatic: true });
    return true;
  }

  /** Removes what's waiting in the downloads folder (a saved update that no longer checks out). Never while one is ready. */
  clearDownloads(): void {
    if (this.state.stage === 'ready-to-install' || this.state.stage === 'downloading') return;
    rmSync(this.deps.folder, { recursive: true, force: true });
  }

  /** Keeps an automatic update ready, with a plain line under it (e.g. "Finish your meeting first"). */
  holdReady(message: string): UpdateState {
    const s = this.state;
    if (s.stage !== 'ready-to-install' || !this.automatic) return s;
    return this.set({ stage: 'ready-to-install', version: s.version, notes: s.notes, automatic: true, message });
  }

  /** A plain message in the Updates panel (e.g. "the update didn't install"), only when nothing else is showing. */
  tell(message: string): void {
    if (this.state.stage === 'idle' || this.state.stage === 'up-to-date') this.set({ stage: 'error', message });
  }

  quitForUpdate(): void {
    this.deps.quit();
  }
}

/** The installer's options: quiet, for your account, and start Updraft again when it's done. */
export const WINDOWS_INSTALLER_ARGS = ['/S', '--updated', '--force-run'];
/** The silent install when you quit: Updraft stays closed afterwards. */
export const WINDOWS_QUIT_INSTALLER_ARGS = ['/S', '--updated'];
