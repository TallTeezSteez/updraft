// Connectors' local MCP server, for apps on this PC (Claude Code, Gemini CLI, Claude Desktop's relay). The MCP part
// itself is mcp-endpoint.ts, shared with web access (remote-server.ts); the official SDK would add about 18 MB and
// 101 packages to the app.
//
// Who may talk to it:
// - it listens on 127.0.0.1 only, never on the network;
// - the Host header must be 127.0.0.1:<port> or localhost:<port>, which stops DNS-rebinding tricks (and a web
//   address such as *.ts.net is always refused here);
// - any request with an Origin header is refused: web pages always send one, Claude Code doesn't;
// - every request needs "Authorization: Bearer <key>" with the key from the tray's "Copy Claude Code setup". Web
//   access's OAuth tokens are never accepted here.
// Plain Node, so it's unit-tested without Electron.
import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { CONNECTORS_PATH } from './protocol';
import type { MeetingIndex } from './index-cache';
import { plain, serveMcp } from './mcp-endpoint';
import type { ReadLog } from './read-log';
import { localTools, type ClipboardSource, type HistorySource } from './tools';

export { PROTOCOL_VERSIONS } from './mcp-endpoint';
export const LOOPBACK = '127.0.0.1';

export interface ServerOptions {
  port: number;
  key: string;
  index: MeetingIndex;
  log: ReadLog;
  version?: string;
  /** Dictation history (main's reader, over the message port). Only this local server ever gets it. */
  history?: HistorySource;
  /** Clipboard history (main's reader, over the message port). Only this local server ever gets it. */
  clipboard?: ClipboardSource;
}

export class ConnectorServer {
  private readonly server: http.Server;
  private key: Buffer;
  private port: number;

  constructor(private readonly opts: ServerOptions) {
    this.key = Buffer.from(opts.key);
    this.port = opts.port;
    this.server = http.createServer((req, res) => void this.handle(req, res));
    this.server.requestTimeout = 30_000;
    this.server.headersTimeout = 10_000;
    this.server.keepAliveTimeout = 5_000;
    this.server.maxConnections = 32;
  }

  setKey(key: string): void {
    this.key = Buffer.from(key);
  }

  /** Listens on 127.0.0.1:port. Rejects with the system error (code EADDRINUSE when the port is taken). */
  start(): Promise<number> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      this.server.once('error', onError);
      this.server.listen({ host: LOOPBACK, port: this.opts.port, exclusive: true }, () => {
        this.server.off('error', onError);
        this.port = (this.server.address() as AddressInfo).port;
        resolve(this.port);
      });
    });
  }

  address(): AddressInfo | null {
    return (this.server.address() as AddressInfo | null) ?? null;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }

  private hostAllowed(host: string | undefined): boolean {
    if (!host) return false;
    const h = host.toLowerCase();
    return h === `${LOOPBACK}:${this.port}` || h === `localhost:${this.port}`;
  }

  private keyMatches(header: string | undefined): boolean {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
    if (!m) return false;
    const given = Buffer.from(m[1]);
    return given.length === this.key.length && timingSafeEqual(given, this.key);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      // Never from anywhere but this PC (listen() already makes sure, this is belt and braces).
      if (req.socket.remoteAddress !== LOOPBACK && req.socket.remoteAddress !== `::ffff:${LOOPBACK}`) return plain(res, 403, 'Forbidden');
      if (!this.hostAllowed(req.headers.host)) return plain(res, 403, 'Forbidden: wrong Host');
      if (req.headers.origin !== undefined) return plain(res, 403, 'Forbidden: browsers are not allowed');
      const url = new URL(req.url ?? '/', `http://${LOOPBACK}`);
      if (url.pathname !== CONNECTORS_PATH) return plain(res, 404, 'Not found');
      if (!this.keyMatches(req.headers.authorization)) return plain(res, 401, 'Unauthorized: missing or wrong key');
      const client = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '';
      // History and clipboard tools log ids = [] and only how many items they returned.
      await serveMcp(req, res, {
        index: this.opts.index,
        tools: () => localTools(this.opts.history?.listed() ?? false, this.opts.clipboard?.listed() ?? false),
        version: this.opts.version,
        history: this.opts.history,
        clipboard: this.opts.clipboard,
        record: (tool, ids, count) => void this.opts.log.record(client, tool, ids, undefined, count),
      });
    } catch {
      if (!res.headersSent) plain(res, 500, 'Internal error');
      else res.end();
    }
  }
}
