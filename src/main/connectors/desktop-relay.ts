// Claude Desktop's side of Connectors: the small program inside updraft.mcpb. Claude Desktop runs it with its own
// built-in Node and talks MCP to it over stdin/stdout (one JSON-RPC message per line). It passes each line on to
// Updraft's Connectors server on this PC (http://127.0.0.1:47821/mcp) and writes the answer back.
//
// - Standalone: Node's own modules only, no imports from the rest of Updraft (it's copied into the .mcpb as-is).
// - The key comes from Claude Desktop (the extension's "Updraft key", kept in Credential Manager or Keychain) in the
//   UPDRAFT_KEY environment variable. It is only ever put in the Authorization header: never in a message, an error or
//   a log line.
// - Never sends an Origin header (Updraft refuses any request that has one).
// - Each request has a time limit and a size limit for the answer. When Updraft can't be reached, the request gets a
//   clear JSON-RPC error instead of hanging.
import http from 'node:http';

export const RELAY_NAME = 'updraft-desktop-relay';
export const RELAY_KEY_ENV = 'UPDRAFT_KEY';
const DEFAULT_RELAY_PORT = 47821;
const RELAY_TIMEOUT_MS = 30_000;
/** Updraft's own answers are at most 1 MB; anything bigger is refused. */
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;
/** A line from Claude Desktop bigger than this is refused (Updraft takes 64 KB at most). */
const MAX_LINE_BYTES = 256 * 1024;

export const RELAY_ERRORS = {
  notRunning: "Updraft isn't running or Connectors is off. Open Updraft and turn on Settings › Connectors.",
  noKey: 'The Updraft key is missing. In Updraft: Settings › Connectors › Claude Desktop › Connect.',
  wrongKey: 'Updraft refused the key (it may have changed). In Updraft: Settings › Connectors › Claude Desktop › Connect again.',
  timeout: `Updraft didn't answer within ${RELAY_TIMEOUT_MS / 1000} seconds.`,
  tooLarge: "Updraft's answer was too large.",
  badAnswer: "Updraft's answer couldn't be read.",
  parse: 'Parse error',
  lineTooLarge: 'Request too large',
} as const;

export interface RelayOptions {
  key: string;
  port?: number;
  host?: string;
  version?: string;
  timeoutMs?: number;
  maxAnswerBytes?: number;
}

type Json = Record<string, unknown>;

/** Last guard: the key never leaves in anything the relay writes itself. */
export function scrubKey(text: string, key: string): string {
  return key ? text.split(key).join('[key]') : text;
}

function rpcError(id: unknown, code: number, message: string): Json {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

/** The ids of the requests in a message (a notification has none), so each one gets an error reply. */
function requestIds(parsed: unknown): unknown[] {
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const ids: unknown[] = [];
  for (const m of list) {
    if (m && typeof m === 'object' && 'id' in m && (m as Json).id !== undefined && (m as Json).id !== null && 'method' in m) ids.push((m as Json).id);
  }
  return ids;
}

/** An error for every request in the message (nothing for notifications). A batch gets a batch back. */
function errorsFor(parsed: unknown, code: number, message: string): unknown | null {
  const ids = requestIds(parsed);
  if (!ids.length) return null;
  const errors = ids.map((id) => rpcError(id, code, message));
  return Array.isArray(parsed) ? errors : errors[0];
}

interface PostResult {
  status: number;
  body: string;
}

class RelayFailure extends Error {
  constructor(readonly kind: 'not-running' | 'timeout' | 'too-large') {
    super(kind);
  }
}

function post(body: string, opts: RelayOptions): Promise<PostResult> {
  const port = opts.port ?? DEFAULT_RELAY_PORT;
  const host = opts.host ?? '127.0.0.1';
  const timeoutMs = opts.timeoutMs ?? RELAY_TIMEOUT_MS;
  const cap = opts.maxAnswerBytes ?? MAX_ANSWER_BYTES;
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const req = http.request(
      {
        host,
        port,
        path: '/mcp',
        method: 'POST',
        // Only these headers: never an Origin.
        headers: {
          Host: `${host}:${port}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Content-Length': Buffer.byteLength(body),
          Authorization: `Bearer ${opts.key}`,
          'User-Agent': `${RELAY_NAME}/${opts.version ?? '0'}`,
        },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > cap) {
            req.destroy();
            done(() => reject(new RelayFailure('too-large')));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => done(() => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })));
        res.on('error', () => done(() => reject(new RelayFailure('not-running'))));
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      done(() => reject(new RelayFailure('timeout')));
    }, timeoutMs);
    req.on('error', () => done(() => reject(new RelayFailure('not-running'))));
    req.end(body);
  });
}

/**
 * One line from Claude Desktop in, the line to write back out (or null: nothing to answer, e.g. a notification).
 * Never throws.
 */
export async function relayLine(line: string, opts: RelayOptions): Promise<string | null> {
  const text = line.trim();
  if (!text) return null;
  if (Buffer.byteLength(text) > MAX_LINE_BYTES) return JSON.stringify(rpcError(null, -32600, RELAY_ERRORS.lineTooLarge));
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return JSON.stringify(rpcError(null, -32700, RELAY_ERRORS.parse));
  }
  const fail = (message: string, code = -32603) => {
    const out = errorsFor(parsed, code, message);
    return out === null ? null : JSON.stringify(out);
  };
  if (!opts.key) return fail(RELAY_ERRORS.noKey);
  let r: PostResult;
  try {
    r = await post(text, opts);
  } catch (err) {
    const kind = err instanceof RelayFailure ? err.kind : 'not-running';
    return fail(kind === 'timeout' ? RELAY_ERRORS.timeout : kind === 'too-large' ? RELAY_ERRORS.tooLarge : RELAY_ERRORS.notRunning);
  }
  // Notifications (and replies to Updraft): accepted, nothing comes back.
  if (r.status === 202 || (r.status >= 200 && r.status < 300 && !r.body.trim())) return null;
  if (r.status === 401) return fail(RELAY_ERRORS.wrongKey);
  if (r.status === 200 || r.status === 400) {
    // Updraft answers JSON-RPC errors (a bad request) as JSON too: pass them through.
    try {
      return JSON.stringify(JSON.parse(r.body));
    } catch {
      if (r.status === 200) return fail(RELAY_ERRORS.badAnswer);
    }
  }
  // Made only from the status code, never from what came back.
  return fail(`Updraft refused the request (HTTP ${r.status}).`);
}

/** Runs the relay on stdin/stdout. Messages may be answered out of order, as MCP allows. */
export function runRelay(opts: RelayOptions, io: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream; log(line: string): void } = { input: process.stdin, output: process.stdout, log: (l) => process.stderr.write(`${l}\n`) }): Promise<void> {
  const log = (l: string) => io.log(scrubKey(`[${RELAY_NAME}] ${l}`, opts.key));
  log(opts.key ? `started, passing messages to Updraft on port ${opts.port ?? DEFAULT_RELAY_PORT}` : 'started without a key');
  return new Promise((resolve) => {
    let buffer = '';
    let pending = 0;
    let ended = false;
    const finish = () => {
      if (ended && pending === 0) resolve();
    };
    const handle = (line: string) => {
      pending++;
      void relayLine(line, opts)
        .then((out) => {
          if (out !== null) io.output.write(`${scrubKey(out, opts.key)}\n`);
        })
        .catch(() => log('a message could not be passed on'))
        .finally(() => {
          pending--;
          finish();
        });
    };
    io.input.setEncoding?.('utf8');
    io.input.on('data', (chunk: string | Buffer) => {
      buffer += chunk.toString();
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        handle(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
      if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) {
        buffer = '';
        io.output.write(`${JSON.stringify(rpcError(null, -32600, RELAY_ERRORS.lineTooLarge))}\n`);
      }
    });
    io.input.on('end', () => {
      if (buffer.trim()) handle(buffer);
      buffer = '';
      ended = true;
      finish();
    });
  });
}

/**
 * The options from the environment Claude Desktop starts it with. The port is always Updraft's fixed one: nothing in
 * the environment can point the relay (and the key) anywhere else.
 */
export function optionsFromEnv(env: NodeJS.ProcessEnv): RelayOptions {
  const raw = (env[RELAY_KEY_ENV] ?? '').trim();
  // Claude Desktop leaves the placeholder as-is if no key was entered.
  const key = raw.startsWith('${') ? '' : raw;
  return { key, port: DEFAULT_RELAY_PORT, version: env.UPDRAFT_RELAY_VERSION || '0' };
}

/** Runs the relay for Claude Desktop and exits when stdin closes. The .mcpb's starter file calls this. */
export function startRelay(): void {
  void runRelay(optionsFromEnv(process.env)).then(() => process.exit(0));
}

if (require.main === module) startRelay();
