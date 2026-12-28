// The Connectors worker: an Electron utilityProcess (its own process, below-normal priority, set by main) that runs
// the MCP server and keeps the meetings index. Everything it needs (folder, key) arrives on the message port, never
// in argv or the environment. It can't import electron, so it only uses plain Node modules.
// Web access (step 6) runs here too, on its own port, only when main sends a config (both switches on and a web
// address set). Everything network-facing stays in this process; main only keeps settings and shows approvals.
import path from 'node:path';
import { DRIFT_CLIPS_FILE } from '../../shared/drift-clips';
import { CimdFetcher, realCimdDeps, type CimdDeps } from './cimd';
import { ClipboardClient } from './clipboard-client';
import { HistoryClient } from './history-client';
import { MeetingIndex } from './index-cache';
import { OAuthStore } from './oauth-store';
import type { FromWorker, RemoteConfig, ToWorker } from './protocol';
import { ReadLog } from './read-log';
import { RemoteServer, type RemoteLimits, type RemoteTimeouts } from './remote-server';
import { ConnectorServer } from './server';
import { setDriftClipsFile } from './tools';

export interface WorkerOptions {
  /** Tests: a fake metadata-document host. */
  cimd?: CimdDeps;
  limits?: Partial<RemoteLimits>;
  timeouts?: Partial<RemoteTimeouts>;
}

/** The worker's logic, apart from the message port (so tests can drive it in plain Node). */
export function connectorWorker(post: (msg: FromWorker) => void, opts: WorkerOptions = {}): { handle(msg: ToWorker): Promise<void>; remote(): RemoteServer | null } {
  let server: ConnectorServer | null = null;
  let index: MeetingIndex | null = null;
  let log: ReadLog | null = null;
  let version = '0';
  let timer: NodeJS.Timeout | null = null;
  // Dictation history: asked of main over the port; only the local server below gets it, never web access.
  const history = new HistoryClient(post);
  // Clipboard history: the same way, its own client, also only for the local server.
  const clipboard = new ClipboardClient(post);
  let remote: RemoteServer | null = null;
  let remoteKey = '';
  let pairingUntil: number | null = null;
  let pairingWord: string | null = null;
  const cimd = new CimdFetcher(opts.cimd ?? realCimdDeps);

  const stopRemote = async () => {
    const r = remote;
    remote = null;
    remoteKey = '';
    if (r) {
      await r.stop();
      post({ type: 'remote-stopped' });
    }
  };

  const startRemote = async (config: RemoteConfig) => {
    if (!index || !log) return;
    const key = JSON.stringify(config);
    if (remote && key === remoteKey) return;
    await stopRemote();
    const r = new RemoteServer({
      port: config.port,
      baseUrl: config.baseUrl,
      store: new OAuthStore(config.storeFile, () => post({ type: 'tokens-changed' })),
      index,
      log,
      cimd,
      version,
      limits: opts.limits,
      timeouts: opts.timeouts,
      onPendings: (list) => post({ type: 'pendings', list }),
      onPairingClosed: () => {
        pairingUntil = null;
        post({ type: 'pairing-closed' });
      },
      onWrongWords: (count) => post({ type: 'wrong-words', count }),
      onWrongHost: (headers) => post({ type: 'wrong-host', headers }),
      onDiag: (line) => post({ type: 'diag', line }),
    });
    try {
      const port = await r.start();
      remote = r;
      remoteKey = key;
      if (pairingUntil !== null) r.setPairing(pairingUntil, pairingWord);
      post({ type: 'remote-listening', port });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      post(code === 'EADDRINUSE' || code === 'EACCES'
        ? { type: 'remote-error', code: 'port-taken', message: `Port ${config.port} is in use by another program.` }
        : { type: 'remote-error', code: 'failed', message: err instanceof Error ? err.message : String(err) });
    }
  };

  const handle = async (msg: ToWorker): Promise<void> => {
    switch (msg.type) {
      case 'start': {
        if (server) return;
        index = new MeetingIndex({ root: msg.root });
        log = new ReadLog(msg.logFile, msg.salt);
        setDriftClipsFile(path.join(path.dirname(msg.logFile), DRIFT_CLIPS_FILE));
        version = msg.version;
        history.setOn(msg.history === true);
        clipboard.setOn(msg.clipboard === true);
        const s = new ConnectorServer({ port: msg.port, key: msg.key, index, log, version: msg.version, history, clipboard });
        try {
          const port = await s.start();
          server = s;
          post({ type: 'listening', port });
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          post(code === 'EADDRINUSE' || code === 'EACCES'
            ? { type: 'error', code: 'port-taken', message: `Port ${msg.port} is in use by another program.` }
            : { type: 'error', code: 'failed', message: err instanceof Error ? err.message : String(err) });
          return;
        }
        // Build the index in the background, 20 files per 30 s, until nothing is waiting; then only on tool calls.
        const idx = index;
        void idx.refresh(true).catch(() => {});
        timer = setInterval(() => {
          if (idx.stats.pending > 0) void idx.refresh().catch(() => {});
        }, 30_000);
        timer.unref();
        return;
      }
      case 'root':
        index?.setRoot(msg.root);
        return;
      case 'key':
        server?.setKey(msg.key);
        return;
      case 'remote':
        // Web access only alongside the local server (the local switch is on and its port worked).
        if (msg.config && server) await startRemote(msg.config);
        else await stopRemote();
        return;
      case 'pairing':
        pairingUntil = msg.until;
        pairingWord = msg.word ?? null;
        remote?.setPairing(msg.until, pairingWord);
        return;
      case 'approve':
        post({ type: 'approve-result', req: msg.req, result: remote ? remote.approveCode(msg.code) : { kind: 'closed' } });
        return;
      case 'deny-all':
        remote?.denyAll();
        pairingUntil = null;
        return;
      case 'revoke': {
        let ok = true;
        try {
          // The running store if web access is on (so its memory agrees), else the file itself.
          const store = remote && remote.storeFile === msg.storeFile ? remote.store : new OAuthStore(msg.storeFile);
          if (msg.clientId === null) store.revokeAll();
          else store.revokeClient(msg.clientId);
        } catch {
          ok = false;
        }
        post({ type: 'revoked', req: msg.req, ok });
        return;
      }
      case 'history-switch':
        history.setOn(msg.on === true);
        return;
      case 'history-reply':
        history.reply(msg.id, msg.reply);
        return;
      case 'clip-switch':
        clipboard.setOn(msg.on === true);
        return;
      case 'clip-reply':
        clipboard.reply(msg.id, msg.reply);
        return;
      case 'stop':
        history.stop();
        clipboard.stop();
        if (timer) clearInterval(timer);
        timer = null;
        await stopRemote();
        await server?.stop();
        server = null;
        post({ type: 'stopped' });
        return;
    }
  };

  // One message at a time, in order (a 'remote' right after 'start' waits for the local server).
  let queue: Promise<void> = Promise.resolve();
  return {
    handle(msg) {
      const run = queue.then(() => handle(msg));
      queue = run.catch(() => {});
      return run;
    },
    remote: () => remote,
  };
}

// Running as the utilityProcess: Electron gives it process.parentPort.
const parentPort = (process as NodeJS.Process & { parentPort?: Electron.ParentPort }).parentPort;
if (parentPort) {
  const worker = connectorWorker((msg) => parentPort.postMessage(msg));
  parentPort.on('message', (e) => {
    void worker.handle(e.data as ToWorker).then(() => {
      if ((e.data as ToWorker).type === 'stop') process.exit(0);
    });
  });
}
