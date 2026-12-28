// "Update automatically" (setting autoUpdate, on by default since step 3). With it off there is no timer and nothing here runs.
// With it on: about a minute after launch, and then every 7 days, it checks; if the version file is newer, signed by a
// built-in key, not paused and a day old, it downloads quietly while nothing is being recorded or dictated, and says
// "Update ready". One click installs; on Windows it also installs quietly when you quit Updraft (never while busy).
// A ready update is saved, so the note comes back after a restart (Windows shutdown sends no quit event).
import { existsSync, readFileSync } from 'node:fs';
import { compareVersions, type UpdateState } from '../../shared/updates';
import { writeFileAtomic } from '../fs-atomic';
import { busyMessage } from './busy';
import { feedFrom, isLoopback, type PendingUpdate, type UpdateService } from './service';

export const FIRST_CHECK_MS = 60_000;
export const CHECK_EVERY_MS = 7 * 24 * 3_600_000;
/** Busy, or a check failed: try again in a while. */
export const RETRY_MS = 10 * 60_000;

/**
 * Testing only (the Dictation Guard): with a local feed (UPDRAFT_UPDATE_FEED=http://127.0.0.1:...) and
 * UPDRAFT_UPDATE_TEST=1, a development copy may download (never install), and the first automatic check comes after
 * UPDRAFT_UPDATE_FIRST_CHECK_MS (default 5 s). Anything else: the real minute, and only the installed app downloads.
 */
export function updateTestMode(env: NodeJS.ProcessEnv): { on: boolean; firstCheckMs: number } {
  const on = env.UPDRAFT_UPDATE_TEST === '1' && isLoopback(feedFrom(env));
  const raw = env.UPDRAFT_UPDATE_FIRST_CHECK_MS;
  const ms = raw === undefined || raw === '' ? NaN : Number(raw);
  return { on, firstCheckMs: on ? (Number.isFinite(ms) && ms >= 0 ? ms : 5000) : FIRST_CHECK_MS };
}

/** Saved between runs, in Updraft's data folder. No dictated text, only versions and counts. */
export interface AutoRecord {
  pending?: PendingUpdate;
  /** The last install started by an automatic update, to say at the next start whether it worked. */
  installAttempt?: { version: string; at: string; via: 'restart' | 'quit' };
  /** The version the "Update ready" notification was shown for, so it shows once. */
  notified?: string;
  /** True while Updraft runs; still true at the next start means it ended without quitting (shutdown, crash). */
  running?: boolean;
  quits?: number;
  shutdowns?: number;
}

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: Timers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clear: (h) => clearTimeout(h as NodeJS.Timeout),
};

type Service = Pick<UpdateService, 'current' | 'check' | 'automaticVerdict' | 'download' | 'cancel' | 'pending' | 'restore' | 'clearDownloads' | 'installOnQuit' | 'tell' | 'install' | 'holdReady'>;

export interface AutoDeps {
  service: Service;
  currentVersion: string;
  enabled(): boolean;
  /** What's recording or dictating (updates/busy.ts), or null. */
  busy(): string | null;
  /** The saved record (a small JSON file). */
  file: string;
  /** "Update ready": the tray item and one notification. */
  onReady(version: string, firstTime: boolean): void;
  log?(line: string): void;
  now?(): number;
  timers?: Timers;
  firstCheckMs?: number;
  /** A Mac (the busy line says "install the update" rather than "restart"). */
  mac?: boolean;
}

const STAGES_TO_CHECK = new Set(['idle', 'up-to-date', 'error', 'available']);

export class AutoUpdater {
  private timer: unknown = null;
  private launched = false;
  private ticking = false;
  /** Busy when you started quitting (meetings are stopped by then, so it's read first). */
  private busyAtQuit: string | null = null;
  private quitSeen = false;

  constructor(private readonly deps: AutoDeps) {}

  private log(line: string): void {
    (this.deps.log ?? ((l) => console.log(l)))(`[updates] ${line}`);
  }

  private read(): AutoRecord {
    try {
      if (!existsSync(this.deps.file)) return {};
      const raw: unknown = JSON.parse(readFileSync(this.deps.file, 'utf8'));
      return raw && typeof raw === 'object' ? (raw as AutoRecord) : {};
    } catch {
      return {};
    }
  }

  private write(record: AutoRecord): void {
    try {
      writeFileAtomic(this.deps.file, JSON.stringify(record));
    } catch (err) {
      this.log(`couldn't save: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private schedule(ms: number): void {
    const timers = this.deps.timers ?? realTimers;
    if (this.timer !== null) timers.clear(this.timer);
    this.timer = timers.set(() => {
      this.timer = null;
      void this.tick();
    }, ms);
  }

  get scheduled(): boolean {
    return this.timer !== null;
  }

  /** At launch: arms the first check, only when the setting is on. */
  start(): void {
    if (!this.deps.enabled() || this.timer !== null) return;
    this.schedule(this.deps.firstCheckMs ?? FIRST_CHECK_MS);
  }

  /** The setting changed. Off: no timer, and an automatic download in progress stops. A ready update stays. */
  settingChanged(): void {
    if (this.deps.enabled()) {
      this.start();
      return;
    }
    if (this.timer !== null) (this.deps.timers ?? realTimers).clear(this.timer);
    this.timer = null;
    if (this.ticking && this.deps.service.current.stage === 'downloading') this.deps.service.cancel();
  }

  /** Once per run, at the first check: counts quits vs. shutdowns, and says if the last update didn't install. */
  private launchBookkeeping(record: AutoRecord): AutoRecord {
    const r = { ...record };
    if (r.running) r.shutdowns = (r.shutdowns ?? 0) + 1;
    r.running = true;
    this.log(`ended by quitting ${r.quits ?? 0} times, without quitting (shutdown or crash) ${r.shutdowns ?? 0} times`);
    const attempt = r.installAttempt;
    if (attempt) {
      if (compareVersions(this.deps.currentVersion, attempt.version) >= 0) {
        this.log(`update to ${attempt.version} installed (started at ${attempt.via})`);
        delete r.pending;
      } else {
        this.log(`update to ${attempt.version} didn't install (started at ${attempt.via}); still on ${this.deps.currentVersion}`);
        this.deps.service.tell(`The update to version ${attempt.version} didn't install. You're still on version ${this.deps.currentVersion}. It will be tried again later, or use Check for updates.`);
        delete r.pending;
      }
      delete r.installAttempt;
    }
    return r;
  }

  async tick(): Promise<void> {
    if (!this.deps.enabled() || this.ticking) return;
    this.ticking = true;
    try {
      await this.run();
    } catch (err) {
      this.log(`check failed: ${err instanceof Error ? err.message : String(err)}`);
      this.schedule(RETRY_MS);
    } finally {
      this.ticking = false;
    }
  }

  private async run(): Promise<void> {
    const { service } = this.deps;
    let record = this.read();
    if (!this.launched) {
      this.launched = true;
      record = this.launchBookkeeping(record);
      this.write(record);
    }
    // A saved update from the last run: checked again, then "Update ready" is back, with no new download.
    if (record.pending && service.current.stage !== 'ready-to-install') {
      const busy = this.deps.busy();
      if (busy) {
        this.log(`waiting to restore the ready update: ${busy}`);
        return this.schedule(RETRY_MS);
      }
      if (await service.restore(record.pending)) {
        this.log(`update ${record.pending.version} is still ready`);
        this.ready(record.pending.version);
        return this.schedule(CHECK_EVERY_MS);
      }
      this.log(`the saved update ${record.pending.version} is gone or changed; dropped`);
      service.clearDownloads();
      record = { ...this.read(), pending: undefined };
      this.write(record);
    }
    // Never while downloading, ready, installing or waiting on the Mac disk: that would wipe what's there.
    if (!STAGES_TO_CHECK.has(service.current.stage)) return this.schedule(CHECK_EVERY_MS);
    const busyBefore = this.deps.busy();
    if (busyBefore) {
      this.log(`check skipped: ${busyBefore}`);
      return this.schedule(RETRY_MS);
    }
    const checked = await service.check();
    if (checked.stage === 'error') {
      this.log('check failed; trying again later');
      return this.schedule(RETRY_MS);
    }
    const verdict = service.automaticVerdict((this.deps.now ?? Date.now)());
    if (!verdict.ok) {
      if (verdict.reason !== 'nothing-new') this.log(`${checked.stage === 'available' ? checked.version : 'update'} not downloaded automatically: ${verdict.reason}`);
      return this.schedule(CHECK_EVERY_MS);
    }
    const busyNow = this.deps.busy();
    if (busyNow) {
      this.log(`download waits: ${busyNow}`);
      return this.schedule(RETRY_MS);
    }
    this.log(`downloading ${verdict.manifest.version} quietly`);
    const done = await service.download({ automatic: true });
    if (done.stage !== 'ready-to-install') {
      this.log(`automatic download didn't finish (${done.stage}); trying again later`);
      return this.schedule(RETRY_MS);
    }
    const pending = service.pending();
    if (pending) this.write({ ...this.read(), pending });
    this.log(`update ${done.version} is ready`);
    this.ready(done.version);
    this.schedule(CHECK_EVERY_MS);
  }

  private ready(version: string): void {
    const record = this.read();
    const firstTime = record.notified !== version;
    if (firstTime) this.write({ ...record, notified: version });
    this.deps.onReady(version, firstTime);
  }

  /** The first "before quit": read what's busy now, before the meetings and engines are stopped. */
  quitStarted(): void {
    if (this.quitSeen) return;
    this.quitSeen = true;
    this.busyAtQuit = this.deps.busy();
  }

  /** Updraft is quitting for real (will-quit). Windows: installs a waiting automatic update unless something was busy. */
  willQuit(): void {
    const record = this.read();
    // Counted only once this run's first check has counted the start, so the two always pair up (even if the
    // setting was turned off since, or that start would wrongly count as a shutdown).
    if (this.launched) {
      record.running = false;
      record.quits = (record.quits ?? 0) + 1;
    }
    if (!this.deps.enabled()) {
      if (this.launched) this.write(record);
      return;
    }
    const pending = this.deps.service.pending();
    if (pending) {
      const busy = this.busyAtQuit ?? this.deps.busy();
      if (busy) this.log(`not installing ${pending.version} at quit: ${busy}`);
      else if (this.deps.service.installOnQuit()) {
        this.log(`installing ${pending.version} quietly at quit`);
        record.installAttempt = { version: pending.version, at: new Date((this.deps.now ?? Date.now)()).toISOString(), via: 'quit' };
      }
    }
    this.write(record);
  }

  /**
   * Your click on "Restart to update" (Updates panel or tray). An automatic update waits while anything is recording
   * or dictating, with a plain line saying what to finish first; the button's own downloads install as before.
   */
  clickInstall(): UpdateState {
    const { service } = this.deps;
    const s = service.current;
    if (s.stage === 'ready-to-install' && s.automatic) {
      const busy = this.deps.busy();
      if (busy) {
        this.log(`not installing ${s.version} now: ${busy}`);
        return service.holdReady(busyMessage(busy, this.deps.mac ?? false));
      }
    }
    return service.install();
  }

  /** "Restart to update" started the installer: remembered, to say next time whether it worked. */
  installStarted(version: string, via: 'restart' | 'quit'): void {
    if (via === 'quit') return; // willQuit records it
    this.write({ ...this.read(), installAttempt: { version, at: new Date((this.deps.now ?? Date.now)()).toISOString(), via } });
  }
}
