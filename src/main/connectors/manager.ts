// Starts and stops the Connectors worker. Nothing runs (and no key is made) while the setting is off.
// Electron-free: setup.ts hands it utilityProcess, safeStorage and the paths, so the rules here are unit-tested.
import { PAIRING_MS } from '../../shared/connectors';
import { geminiSetupCommand } from './gemini-cli';
import { revokeInFile } from './oauth-store';
import { randomPairingWord } from './pairing-word';
import { CONNECTORS_PORT, REMOTE_PORT, claudeSetupCommand, diagLine, wrongHostLine, type ApproveResult, type ClipAsk, type ClipReply, type FromWorker, type HistoryAsk, type HistoryReply, type PendingApproval, type RemoteConfig, type ToWorker } from './protocol';

export type ConnectorState = { status: 'off' } | { status: 'starting' } | { status: 'on'; port: number } | { status: 'error'; message: string };

const REMOTE_PORT_TAKEN_MESSAGE = (port: number) =>
  `Port ${port} is in use by another program. Web access is off, and every web app was signed out.`;
/** How long main waits for the worker to confirm a sign-out (then restarts it) or answer a typed code. */
const WORKER_WAIT_MS = 3_000;

/** What main needs from the utilityProcess. */
export interface WorkerHandle {
  readonly pid: number | undefined;
  postMessage(msg: ToWorker): void;
  on(event: 'spawn', fn: () => void): unknown;
  on(event: 'message', fn: (msg: FromWorker) => void): unknown;
  on(event: 'exit', fn: (code: number) => void): unknown;
  kill(): boolean;
}

/** How the worker is started: no arguments and nothing secret in its options. The key goes over the message port. */
export const WORKER_FORK = { args: [] as string[], options: { serviceName: 'Updraft Connectors', stdio: 'ignore' as const } };

export interface ManagerDeps {
  fork(): WorkerHandle;
  /** Lowers the worker's priority (os.setPriority, below normal). */
  setPriority(pid: number): void;
  keys: { load(): string | null; create(): string; loadOrCreate(): string; salt(): string | null };
  enabled(): boolean;
  meetingsFolder(): string;
  logFile: string;
  version: string;
  port?: number;
  onState?(state: ConnectorState): void;
  /** The history switch (connectorsHistoryEnabled). Absent = always off. */
  historyShared?(): boolean;
  /** Main's history reader: answers the worker's history-ask. Absent = always "off". */
  askHistory?(ask: HistoryAsk): Promise<HistoryReply>;
  /** The worker gave up on the running ask: stop reading. */
  abandonHistory?(): void;
  /** The clipboard switch (connectorsClipboardEnabled). Absent = always off. */
  clipboardShared?(): boolean;
  /** Main's clipboard reader: answers the worker's clip-ask. Absent = always "off". */
  askClipboard?(ask: ClipAsk): Promise<ClipReply>;
  /** The worker gave up on the running clipboard ask: stop reading. */
  abandonClipboard?(): void;
  /**
   * Web access (step 6): the web address, only while its switch is on and one is set (null: web access off). Asked
   * only while Connectors itself is on, so nothing listens unless both switches are on.
   */
  remoteBaseUrl?(): string | null;
  /** connectors-oauth.json in userData (hashes only). */
  oauthFile?: string;
  remotePort?: number;
  /** A new sign-in request is waiting on the PC (say so without taking focus, and without its code). */
  onApproval?(pending: PendingApproval): void;
  /** Web access changed (state, pairing, approval, sign-ins): the page reads it again. */
  onRemote?(): void;
  now?(): number;
  /** How long to wait for the worker to confirm a sign-out or answer a typed code (3 s; tests shorten it). */
  workerWaitMs?: number;
  /** The timers for those waits (tests use a fake clock). */
  timers?: ManagerTimers;
}

/** setTimeout and clearTimeout, so tests can run the waits on a fake clock. */
export interface ManagerTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const REAL_TIMERS: ManagerTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

const PORT_TAKEN_MESSAGE = (port: number) =>
  `Port ${port} is in use by another program. Connectors is off; a new key was made.`;

export class ConnectorsManager {
  private worker: WorkerHandle | null = null;
  private stopping = false;
  private folder: string | null = null;
  private historySent = false;
  /** The worker's ask main is reading now, if any. */
  private historyAsking: number | null = null;
  private clipboardSent = false;
  /** The worker's clipboard ask main is reading now, if any. */
  private clipAsking: number | null = null;
  state: ConnectorState = { status: 'off' };
  readonly port: number;
  /** Web access: its server, pairing and the approval waiting on the PC. */
  remoteState: ConnectorState = { status: 'off' };
  pairingUntil: number | null = null;
  /** Requests waiting on the PC, never with their codes. */
  pendings: PendingApproval[] = [];
  /** The pairing word while "Connect a web app" is open (plain form), else null. */
  pairingWord: string | null = null;
  /** A typed code's answer that came after "Still checking…" (the page shows it). */
  lateResult: ApproveResult | null = null;
  /** Wrong pairing words tried during the current pairing (a warning only). */
  wrongWords = 0;
  readonly remotePort: number;
  private begun = false;
  /** The web-access config last sent to the worker ('' for none). */
  private sentRemote = '';
  private pairingTimer: NodeJS.Timeout | null = null;
  private revokeReq = 0;
  private readonly revokeWaits = new Map<number, (ok: boolean) => void>();
  private queuedRevokes: ToWorker[] = [];
  private approveReq = 0;
  private readonly approveWaits = new Map<number, (r: ApproveResult) => void>();
  private readonly waitMs: number;
  private readonly timers: ManagerTimers;

  constructor(private readonly deps: ManagerDeps) {
    this.port = deps.port ?? CONNECTORS_PORT;
    this.remotePort = deps.remotePort ?? REMOTE_PORT;
    this.waitMs = deps.workerWaitMs ?? WORKER_WAIT_MS;
    this.timers = deps.timers ?? REAL_TIMERS;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private remoteChanged(): void {
    this.deps.onRemote?.();
  }

  get running(): boolean {
    return this.worker !== null;
  }

  private setState(state: ConnectorState): void {
    this.state = state;
    this.deps.onState?.(state);
  }

  /** At startup and on every settings change: start or stop to match the setting; send a changed meetings folder. */
  apply(): void {
    if (!this.deps.enabled()) {
      this.stop();
      return;
    }
    if (!this.worker) {
      // A port error stays on show until Connectors is turned off and on again.
      if (this.state.status !== 'error') this.start();
      return;
    }
    const folder = this.deps.meetingsFolder();
    if (folder !== this.folder) {
      this.folder = folder;
      this.worker.postMessage({ type: 'root', root: folder });
    }
    if (this.begun) this.syncRemote();
  }

  private remoteConfig(): RemoteConfig | null {
    const baseUrl = this.deps.remoteBaseUrl?.() ?? null;
    if (!baseUrl || !this.deps.oauthFile) return null;
    return { baseUrl, port: this.remotePort, storeFile: this.deps.oauthFile };
  }

  /** Starts or stops web access in the worker to match the switches and the web address. */
  private syncRemote(): void {
    const worker = this.worker;
    if (!worker) return;
    const config = this.remoteConfig();
    const key = config ? JSON.stringify(config) : '';
    if (key === this.sentRemote) return;
    this.sentRemote = key;
    this.resetPairing();
    this.setRemoteState(config ? { status: 'starting' } : { status: 'off' });
    worker.postMessage({ type: 'remote', config });
  }

  private setRemoteState(state: ConnectorState): void {
    this.remoteState = state;
    this.remoteChanged();
  }

  private resetPairing(): void {
    if (this.pairingTimer) clearTimeout(this.pairingTimer);
    this.pairingTimer = null;
    this.pairingUntil = null;
    this.pairingWord = null;
    this.pendings = [];
  }

  /** "Connect a web app": the worker listens to sign-in requests for 5 minutes. False if web access isn't on. */
  openPairing(): boolean {
    if (!this.worker || this.remoteState.status !== 'on') return false;
    if (this.pairingTimer) clearTimeout(this.pairingTimer);
    const until = this.now() + PAIRING_MS;
    this.pairingUntil = until;
    // A fresh one-time pairing word each time; shown on the PC, typed on the sign-in page.
    const word = randomPairingWord();
    this.pairingWord = word;
    this.lateResult = null;
    this.wrongWords = 0;
    this.worker.postMessage({ type: 'pairing', until, word });
    this.pairingTimer = setTimeout(() => {
      this.pairingTimer = null;
      if (this.pairingUntil === until) {
        // The word stops working; requests already waiting can still be approved until they run out.
        this.pairingUntil = null;
        this.pairingWord = null;
        this.remoteChanged();
      }
    }, PAIRING_MS);
    this.pairingTimer.unref?.();
    this.remoteChanged();
    return true;
  }

  closePairing(): void {
    if (this.pairingTimer) clearTimeout(this.pairingTimer);
    this.pairingTimer = null;
    this.pairingUntil = null;
    this.pairingWord = null;
    this.pendings = [];
    this.worker?.postMessage({ type: 'pairing', until: null });
    this.remoteChanged();
  }

  /**
   * Allow on the PC with the code you typed. The worker checks it: only the waiting request with that code is
   * approved (the PC never knows the codes). failed if the worker didn't answer.
   */
  approveCode(code: string): Promise<ApproveResult> {
    const worker = this.worker;
    if (!worker || !this.begun || this.remoteState.status !== 'on') return Promise.resolve({ kind: 'closed' });
    const req = ++this.approveReq;
    this.lateResult = null;
    return new Promise<ApproveResult>((resolve) => {
      let answered = false;
      // Slow answer: "Still checking…" now; the real answer is kept for the page when it comes (it may have worked,
      // so the page never says to try again). A normal (ref'd) timer: someone is waiting on this promise.
      const t = this.timers.setTimeout(() => {
        if (answered) return;
        answered = true;
        resolve({ kind: 'checking' });
      }, this.waitMs);
      this.approveWaits.set(req, (result) => {
        this.timers.clearTimeout(t);
        if (result.kind === 'approved' || result.kind === 'locked') this.pairingClosed();
        if (answered) this.lateResult = result;
        else {
          answered = true;
          resolve(result);
        }
        this.remoteChanged();
      });
      worker.postMessage({ type: 'approve', req, code: code.slice(0, 16) });
    });
  }

  /** Deny all: every waiting request is refused and pairing closes. */
  denyAll(): void {
    this.worker?.postMessage({ type: 'deny-all' });
    this.pairingClosed();
    this.pendings = [];
    this.remoteChanged();
  }

  private pairingClosed(): void {
    if (this.pairingTimer) clearTimeout(this.pairingTimer);
    this.pairingTimer = null;
    this.pairingUntil = null;
    this.pairingWord = null;
  }

  /** Sends a sign-out to the worker (now, or as soon as it has started). null: no answer in time. */
  private sendRevoke(clientId: string | null, file: string, ms: number): Promise<boolean | null> {
    const req = ++this.revokeReq;
    const answer = new Promise<boolean | null>((resolve) => {
      // A normal (ref'd) timer: the sign-out is awaited, so it must always end, with an answer or with null. An
      // unref'd one let plain Node end with the promise still pending (CI).
      const t = this.timers.setTimeout(() => {
        this.revokeWaits.delete(req);
        resolve(null);
      }, ms);
      this.revokeWaits.set(req, (ok) => {
        this.timers.clearTimeout(t);
        resolve(ok);
      });
    });
    const msg: ToWorker = { type: 'revoke', req, storeFile: file, clientId };
    if (this.worker && this.begun) this.worker.postMessage(msg);
    else this.queuedRevokes.push(msg);
    return answer;
  }

  /**
   * Signs web apps out: one (by client ID) or all (null). True only once it's confirmed.
   * - A worker is running: it does it (it owns connectors-oauth.json, and its memory must agree). If it doesn't
   *   confirm within 3 seconds, it's restarted (the new one reads the file again) and asked again.
   * - No worker: main edits the file itself, with async I/O only.
   * Main never edits the file underneath a running worker.
   */
  async revoke(clientId: string | null): Promise<boolean> {
    const file = this.deps.oauthFile;
    if (!file) return true;
    if (!this.worker) return this.revokeFile(file, clientId);
    const first = await this.sendRevoke(clientId, file, this.waitMs);
    if (first !== null) {
      this.remoteChanged();
      return first;
    }
    console.warn('[connectors] the worker did not confirm a sign-out; restarting it');
    // Queued before the new worker starts, so it's done before web access starts again.
    const second: { answer: Promise<boolean | null> | null } = { answer: null };
    const restarted = await this.restartWorker(() => {
      second.answer = this.sendRevoke(clientId, file, this.waitMs * 3);
    });
    if (!restarted || !second.answer) {
      this.queuedRevokes = [];
      return this.worker ? false : this.revokeFile(file, clientId);
    }
    const ok = await second.answer;
    this.remoteChanged();
    return ok === true;
  }

  private async revokeFile(file: string, clientId: string | null): Promise<boolean> {
    try {
      await revokeInFile(file, clientId);
      this.remoteChanged();
      return true;
    } catch {
      return false;
    }
  }

  /** Stops a worker that stopped answering and starts a new one. False if none could be started. */
  private async restartWorker(beforeStart: () => void): Promise<boolean> {
    const old = this.worker;
    if (!old) return false;
    this.worker = null;
    this.begun = false;
    this.sentRemote = '';
    this.resetPairing();
    // Up to 2 seconds for the old one to go (a normal timer, cleared as soon as it exits).
    const exited = new Promise<void>((resolve) => {
      const t = this.timers.setTimeout(resolve, 2_000);
      old.on('exit', () => {
        this.timers.clearTimeout(t);
        resolve();
      });
    });
    try {
      old.kill();
    } catch {
      /* already gone */
    }
    await exited;
    if (this.worker || !this.deps.enabled()) return false;
    beforeStart();
    this.start();
    return this.worker !== null;
  }

  private start(): void {
    let key: string;
    try {
      key = this.deps.keys.loadOrCreate();
    } catch (err) {
      this.setState({ status: 'error', message: err instanceof Error ? err.message : String(err) });
      return;
    }
    this.stopping = false;
    this.setState({ status: 'starting' });
    const worker = this.deps.fork();
    this.worker = worker;
    this.folder = this.deps.meetingsFolder();
    this.historySent = this.historyOn();
    this.clipboardSent = this.clipboardOn();
    const start: ToWorker = {
      type: 'start',
      root: this.folder,
      key,
      salt: this.deps.keys.salt() ?? '',
      port: this.port,
      logFile: this.deps.logFile,
      version: this.deps.version,
      ...(this.historySent ? { history: true } : {}),
      ...(this.clipboardSent ? { clipboard: true } : {}),
    };
    let sent = false;
    const begin = () => {
      if (sent || this.worker !== worker) return;
      sent = true;
      if (worker.pid) {
        try {
          this.deps.setPriority(worker.pid);
        } catch (err) {
          console.warn(`[connectors] could not lower the worker's priority: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      worker.postMessage(start);
      this.begun = true;
      // Sign-outs asked for before it started go first, so web access starts with them done.
      for (const msg of this.queuedRevokes.splice(0)) worker.postMessage(msg);
      this.sentRemote = '';
      this.syncRemote();
    };
    worker.on('spawn', begin);
    worker.on('message', (msg) => this.onMessage(worker, msg));
    worker.on('exit', (code) => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.remoteGone();
      if (!this.stopping && this.state.status !== 'error') this.setState({ status: 'error', message: 'Connectors stopped unexpectedly. Turn it off and on to retry.' });
    });
    if (worker.pid) begin();
  }

  private historyOn(): boolean {
    return this.deps.historyShared?.() === true;
  }

  /** On every settings change: tells a running worker when the history switch changed (its tools are listed then). */
  applyHistory(): void {
    const on = this.historyOn();
    if (!this.worker || on === this.historySent) return;
    this.historySent = on;
    try {
      this.worker.postMessage({ type: 'history-switch', on });
    } catch {
      /* already gone */
    }
  }

  private answerHistory(worker: WorkerHandle, id: unknown, ask: HistoryAsk): void {
    if (typeof id !== 'number' || !Number.isInteger(id)) return;
    const reply = (r: HistoryReply) => {
      if (this.worker !== worker) return;
      try {
        worker.postMessage({ type: 'history-reply', id, reply: r });
      } catch {
        /* already gone */
      }
    };
    if (!this.deps.askHistory || !this.historyOn()) return reply({ status: 'off', reason: 'switch-off' });
    // Main reads one ask at a time (others get "busy"), so this is the one a cancel can mean.
    if (this.historyAsking === null) this.historyAsking = id;
    const done = () => {
      if (this.historyAsking === id) this.historyAsking = null;
    };
    this.deps.askHistory(ask).then(
      (r) => (done(), reply(r)),
      () => (done(), reply({ status: 'failed' })),
    );
  }

  private cancelHistory(id: unknown): void {
    if (typeof id !== 'number' || id !== this.historyAsking) return;
    this.deps.abandonHistory?.();
  }

  private clipboardOn(): boolean {
    return this.deps.clipboardShared?.() === true;
  }

  /** On every settings change: tells a running worker when the clipboard switch changed (its tools are listed then). */
  applyClipboard(): void {
    const on = this.clipboardOn();
    if (!this.worker || on === this.clipboardSent) return;
    this.clipboardSent = on;
    try {
      this.worker.postMessage({ type: 'clip-switch', on });
    } catch {
      /* already gone */
    }
  }

  private answerClipboard(worker: WorkerHandle, id: unknown, ask: ClipAsk): void {
    if (typeof id !== 'number' || !Number.isInteger(id)) return;
    const reply = (r: ClipReply) => {
      if (this.worker !== worker) return;
      try {
        worker.postMessage({ type: 'clip-reply', id, reply: r });
      } catch {
        /* already gone */
      }
    };
    if (!this.deps.askClipboard || !this.clipboardOn()) return reply({ status: 'off', reason: 'switch-off' });
    // Main reads one ask at a time (others get "busy"), so this is the one a cancel can mean.
    if (this.clipAsking === null) this.clipAsking = id;
    const done = () => {
      if (this.clipAsking === id) this.clipAsking = null;
    };
    this.deps.askClipboard(ask).then(
      (r) => (done(), reply(r)),
      () => (done(), reply({ status: 'failed' })),
    );
  }

  private cancelClipboard(id: unknown): void {
    if (typeof id !== 'number' || id !== this.clipAsking) return;
    this.deps.abandonClipboard?.();
  }

  /** The worker stopped: web access with it. */
  private remoteGone(): void {
    this.begun = false;
    this.sentRemote = '';
    this.resetPairing();
    this.queuedRevokes = [];
    for (const resolve of this.revokeWaits.values()) resolve(false);
    this.revokeWaits.clear();
    for (const resolve of this.approveWaits.values()) resolve({ kind: 'failed' });
    this.approveWaits.clear();
    if (this.remoteState.status !== 'off') this.setRemoteState({ status: 'off' });
  }

  private onRemoteMessage(msg: FromWorker): boolean {
    switch (msg.type) {
      case 'remote-listening':
        console.log(`[connectors] web access on: 127.0.0.1:${msg.port}`);
        this.setRemoteState({ status: 'on', port: msg.port });
        return true;
      case 'remote-error':
        console.warn(`[connectors] web access could not start: ${msg.code}`);
        this.resetPairing();
        if (msg.code === 'port-taken') {
          // Something else may be answering the web address: whatever tokens it saw must stop working.
          void this.revoke(null);
          this.setRemoteState({ status: 'error', message: REMOTE_PORT_TAKEN_MESSAGE(this.remotePort) });
        } else {
          this.setRemoteState({ status: 'error', message: "Web access couldn't start (details in the log)." });
        }
        return true;
      case 'remote-stopped':
        return true;
      case 'pendings': {
        const known = new Set(this.pendings.map((p) => p.id));
        this.pendings = msg.list;
        for (const p of msg.list) if (!known.has(p.id)) this.deps.onApproval?.(p);
        this.remoteChanged();
        return true;
      }
      case 'approve-result':
        this.approveWaits.get(msg.req)?.(msg.result);
        this.approveWaits.delete(msg.req);
        return true;
      case 'pairing-closed':
        this.pairingClosed();
        this.remoteChanged();
        return true;
      case 'wrong-words':
        // Only for the pairing on show (a late report from an old one is dropped).
        if (this.pairingUntil !== null) this.wrongWords = msg.count;
        this.remoteChanged();
        return true;
      case 'tokens-changed':
        this.remoteChanged();
        return true;
      case 'wrong-host':
        console.warn(`[connectors] ${wrongHostLine(msg.headers)}`);
        return true;
      case 'diag':
        console.warn(diagLine(msg.line));
        return true;
      case 'revoked':
        this.revokeWaits.get(msg.req)?.(msg.ok);
        this.revokeWaits.delete(msg.req);
        return true;
      default:
        return false;
    }
  }

  private onMessage(worker: WorkerHandle, msg: FromWorker): void {
    if (this.worker !== worker) return;
    if (this.onRemoteMessage(msg)) return;
    if (msg.type === 'history-ask') {
      this.answerHistory(worker, msg.id, msg.ask);
      return;
    }
    if (msg.type === 'history-cancel') {
      this.cancelHistory(msg.id);
      return;
    }
    if (msg.type === 'clip-ask') {
      this.answerClipboard(worker, msg.id, msg.ask);
      return;
    }
    if (msg.type === 'clip-cancel') {
      this.cancelClipboard(msg.id);
      return;
    }
    if (msg.type === 'listening') {
      console.log(`[connectors] on: 127.0.0.1:${msg.port}`);
      this.setState({ status: 'on', port: msg.port });
    } else if (msg.type === 'error') {
      console.warn(`[connectors] could not start: ${msg.code} ${msg.message}`);
      if (msg.code === 'port-taken') {
        // Something else may be pretending to be Updraft there; the key Claude Code has must stop working.
        let message = PORT_TAKEN_MESSAGE(this.port);
        try {
          this.deps.keys.create();
        } catch {
          message = `Port ${this.port} is in use by another program. Connectors is off.`;
        }
        this.halt();
        this.setState({ status: 'error', message });
      } else {
        this.halt();
        this.setState({ status: 'error', message: "Connectors couldn't start (details in the log)." });
      }
    }
  }

  /** Stops the worker (if any) and shows Off. */
  stop(): void {
    this.halt();
    if (this.state.status !== 'off') this.setState({ status: 'off' });
  }

  private halt(): void {
    const worker = this.worker;
    if (!worker) return;
    this.stopping = true;
    this.worker = null;
    this.remoteGone();
    try {
      worker.postMessage({ type: 'stop' });
    } catch {
      /* already gone */
    }
    const t = setTimeout(() => worker.kill(), 1000);
    t.unref?.();
  }

  /** Makes a new key; the old one stops working at once. Returns false if it couldn't be made. */
  newKey(): boolean {
    try {
      const key = this.deps.keys.create();
      this.worker?.postMessage({ type: 'key', key });
      return true;
    } catch (err) {
      this.setState({ status: 'error', message: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  /** The command to paste into a terminal (Claude Code's, or Gemini CLI's), or null if there's no key yet. */
  setupCommand(app: 'claude-code' | 'gemini-cli' = 'claude-code'): string | null {
    const key = this.deps.keys.load();
    if (!key) return null;
    return app === 'gemini-cli' ? geminiSetupCommand(key, this.port) : claudeSetupCommand(key, this.port);
  }
}
