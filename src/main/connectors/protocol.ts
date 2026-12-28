// Connectors: what main and the connectors worker say to each other over the utilityProcess message port.
// The key and the meetings folder only ever travel this way, never in the worker's argv or environment.
// Plain types and constants only, so the worker (which can't import electron) and the tests can share them.

/** The one port Connectors listens on (127.0.0.1 only). If it's taken, Connectors stays off; it never tries another. */
export const CONNECTORS_PORT = 47821;
/** The address Claude Code is given. */
export const CONNECTORS_PATH = '/mcp';
/** Encrypted key, in userData. Only written the first time Connectors is turned on. */
export const KEY_FILE = 'connectors-key.json';
/** One line per tool call: time, client, tool, short hashes of meeting IDs. Never titles, query words or text. */
export const READ_LOG_FILE = 'connectors-reads.jsonl';

/**
 * Dictation history (Settings › Connectors' history switch): the worker asks, main reads and answers. History files
 * are encrypted with safeStorage, which only main can use, so the worker never sees a file, only the answer.
 * `from` and `to` are local days (YYYY-MM-DD); `words` are already lower case. Search words never go in any log.
 */
export interface HistoryAsk {
  kind: 'search' | 'list';
  words: string[];
  from: string;
  to: string;
  limit: number;
}

/** One dictation in an answer. `text` is at most HISTORY_TEXT_CHARS long; `cut` says it was shortened. */
export interface HistoryItem {
  at: string;
  app: string | null;
  words: number;
  text: string;
  cut: boolean;
}

export type HistoryReply =
  | { status: 'ok'; items: HistoryItem[]; more: boolean; unreadable: number }
  /** Connectors off, the history switch off, History itself off, or secure storage not working. */
  | { status: 'off'; reason: 'connectors-off' | 'switch-off' | 'history-off' | 'unavailable' }
  /** History kept changing while it was read (3 tries). */
  | { status: 'changed' }
  /** Another history read is still running. */
  | { status: 'busy' }
  | { status: 'failed' };

/** The most text one dictation in an answer has. */
export const HISTORY_TEXT_CHARS = 2000;

/**
 * Clipboard history (Settings › Connectors' clipboard switch): the worker asks, main reads ClipboardService's live list
 * and answers (clipboard-reader.ts). `from` and `to` are local days; `words` are already lower case; `id` only for
 * kind 'item'. Search words and ids never go in any log.
 */
export type ClipKindOut = 'text' | 'link' | 'image';

export interface ClipAsk {
  kind: 'search' | 'list' | 'item';
  words: string[];
  from: string;
  to: string;
  limit: number;
  /** Only this kind of item. */
  only?: ClipKindOut;
  /** kind 'item': the one item to return in full. */
  id?: string;
}

/** A picture in an answer: base64 data and its type. */
export interface ClipPicture {
  data: string;
  mimeType: string;
}

/** One copied item in an answer. Copied text only ever travels in `text`, never as anything that could look like an instruction. */
export interface ClipItemOut {
  id: string;
  kind: ClipKindOut;
  /** When it was last copied (ISO). */
  at: string;
  app: string | null;
  pinned: boolean;
  name?: string;
  /** At most CLIP_LIST_TEXT_CHARS (list, search) or CLIP_ITEM_TEXT_CHARS (one item); `cut` says it was shortened. */
  text: string;
  cut: boolean;
  /** It looked like a password, key or code: `text` is only CLIP_HIDDEN_TEXT. */
  hidden?: boolean;
  /** A link's query was removed (it had a token, key, code or signature in it). */
  queryRemoved?: boolean;
  image?: { width: number; height: number; bytes: number };
  /** List and search: the stored small preview (at most CLIP_THUMBS_PER_CALL per answer). */
  thumb?: ClipPicture;
  /** One item: the picture, made smaller (at most CLIP_PICTURE_SIDE px). */
  picture?: ClipPicture & { width: number; height: number };
  /** One item: why the picture isn't included ('too-big': over the size limit; 'unreadable': couldn't be read). */
  pictureLeftOut?: 'too-big' | 'unreadable' | 'off';
}

export type ClipReply =
  | { status: 'ok'; items: ClipItemOut[]; more: boolean }
  /** Connectors off, the clipboard switch off, clipboard history itself off, or this copy can't reach clipboard history. */
  | { status: 'off'; reason: 'connectors-off' | 'switch-off' | 'clipboard-off' | 'unavailable' }
  /** kind 'item': no such item (deleted, expired, never there, or a kind that's never shared). */
  | { status: 'not-found' }
  /** Another clipboard read is still running. */
  | { status: 'busy' }
  | { status: 'failed' };

/** The most text one item has in a list or search answer. */
export const CLIP_LIST_TEXT_CHARS = 500;
/** The most text one item has when asked for by id. */
export const CLIP_ITEM_TEXT_CHARS = 20_000;
/** Search and the secret check look at the first this-many characters of each item only. */
export const CLIP_SEARCH_WINDOW_CHARS = 8000;
/** What a secret-looking item's text is replaced with. */
export const CLIP_HIDDEN_TEXT = '[hidden: looks like a secret]';
/** Stored previews (160 px) per list or search answer. */
export const CLIP_THUMBS_PER_CALL = 2;
/** The longest side of a picture sent by id, and its most bytes. */
export const CLIP_PICTURE_SIDE = 1024;
export const CLIP_PICTURE_BYTES = 200_000;

export type ToWorker =
  | { type: 'start'; root: string; key: string; salt: string; port: number; logFile: string; version: string; history?: boolean; clipboard?: boolean }
  | { type: 'root'; root: string }
  | { type: 'key'; key: string }
  /** The history switch changed: the history tools are listed only while it's on. */
  | { type: 'history-switch'; on: boolean }
  | { type: 'history-reply'; id: number; reply: HistoryReply }
  /** The clipboard switch changed: the clipboard tools are listed only while it's on. */
  | { type: 'clip-switch'; on: boolean }
  | { type: 'clip-reply'; id: number; reply: ClipReply }
  | { type: 'stop' }
  // Web access (step 6): start or stop it, open or close pairing, answer an approval, sign web apps out.
  | { type: 'remote'; config: RemoteConfig | null }
  /** Open with the pairing word main made (plain form) until `until`; null closes it. */
  | { type: 'pairing'; until: number | null; word?: string | null }
  /** Allow: the code you typed. Only the waiting request with that code is approved. Answered with 'approve-result'. */
  | { type: 'approve'; req: number; code: string }
  /** Deny all: every waiting request is refused and pairing closes. */
  | { type: 'deny-all' }
  /** clientId null: every web app. Answered with 'revoked' and the same req. */
  | { type: 'revoke'; req: number; storeFile: string; clientId: string | null };

export type FromWorker =
  | { type: 'listening'; port: number }
  | { type: 'error'; code: 'port-taken' | 'failed'; message: string }
  | { type: 'history-ask'; id: number; ask: HistoryAsk }
  /** The worker stopped waiting for that ask (its time limit): main stops reading. */
  | { type: 'history-cancel'; id: number }
  | { type: 'clip-ask'; id: number; ask: ClipAsk }
  /** The worker stopped waiting for that clipboard ask: main stops reading. */
  | { type: 'clip-cancel'; id: number }
  | { type: 'stopped' }
  | { type: 'remote-listening'; port: number }
  | { type: 'remote-error'; code: 'port-taken' | 'failed'; message: string }
  | { type: 'remote-stopped' }
  /** The requests waiting on the PC changed (one came in, was answered or ran out). */
  | { type: 'pendings'; list: PendingApproval[] }
  | { type: 'approve-result'; req: number; result: ApproveResult }
  /** Pairing closed by itself (Allow, or 3 wrong codes). */
  | { type: 'pairing-closed' }
  /** Wrong pairing words tried during this pairing (a warning on the PC; never a limit). */
  | { type: 'wrong-words'; count: number }
  /** A web app connected, refreshed or was signed out (the page reads connectors-oauth.json again). */
  | { type: 'tokens-changed' }
  /** The first request refused for its Host since web access started (for the log: Host and X-Forwarded-* only). */
  | { type: 'wrong-host'; headers: { host: string; forwardedHost: string; forwardedProto: string; forwardedFor: boolean } }
  /** A web-access diagnostics line (remote-server.ts diag(): already cleaned and rate-limited there). */
  | { type: 'diag'; line: string }
  | { type: 'revoked'; req: number; ok: boolean };

/** Settings › Connectors: which AI apps Updraft set up itself (app, time, key fingerprint). Never the key. */
export const CLIENTS_FILE = 'connectors-clients.json';
/** The name Updraft's entry has in Claude Code's list of MCP servers. */
export const CLAUDE_SERVER_NAME = 'updraft';

/** `claude mcp add` for every folder, HTTP transport, bearer header: the arguments after `claude`, one per item. */
export function claudeSetupArgs(key: string, port = CONNECTORS_PORT): string[] {
  return ['mcp', 'add', '--scope', 'user', '--transport', 'http', CLAUDE_SERVER_NAME, `http://127.0.0.1:${port}${CONNECTORS_PATH}`, '--header', `Authorization: Bearer ${key}`];
}

/** `claude mcp remove` for Updraft's own entry only. */
export function claudeRemoveArgs(): string[] {
  return ['mcp', 'remove', '--scope', 'user', CLAUDE_SERVER_NAME];
}

/** The Claude Code command that connects to this PC's Updraft, to paste into a terminal (the same arguments). */
export function claudeSetupCommand(key: string, port = CONNECTORS_PORT): string {
  return `claude ${claudeSetupArgs(key, port).map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`;
}

// ---- Web access (step 6): claude.ai, the Claude phone app and ChatGPT, through a web address ----
// A second server in the same worker, on its own port, only while both switches are on and a web address is set.
// It accepts only OAuth access tokens (never the local key), and the local server never accepts those.

/** The web-access port (127.0.0.1 only). Tailscale Funnel (step 6b) forwards the web address here. */
export const REMOTE_PORT = 47822;
/** OAuth tokens for web access: only one-way SHA-256 hashes, never a token itself. Only written once a web app connects. */
export const OAUTH_FILE = 'connectors-oauth.json';
/** What a web app can ask for. Claude adds offline_access to get a refresh token. */
export const REMOTE_SCOPES = ['meetings.read', 'offline_access'] as const;
export const REMOTE_SCOPE = 'meetings.read';

/**
 * Where a web app's Client ID Metadata Document may live: exactly these hosts (no subdomains), https only. The
 * worker fetches it, refusing private, loopback, link-local and CGNAT addresses.
 */
export const CIMD_HOSTS: readonly string[] = ['claude.ai', 'claude.com', 'chatgpt.com'];

/**
 * Where an approval may send you back to: the redirect must be listed in the app's own document AND here, for that
 * app's host. claude.ai's was checked against its live document (https://claude.ai/oauth/mcp-oauth-client-metadata,
 * 2026-11-07). ChatGPT's hasn't been tried with the real app, so it's marked unverified.
 */
export const REDIRECT_URIS: readonly { uri: string; hosts: readonly string[]; verified: boolean }[] = [
  { uri: 'https://claude.ai/api/mcp/auth_callback', hosts: ['claude.ai', 'claude.com'], verified: true },
  { uri: 'https://chatgpt.com/connector_platform_oauth_redirect', hosts: ['chatgpt.com'], verified: false },
];

/**
 * The only tools web apps get: the four read-only meeting tools, plus ChatGPT's read-only `search` and `fetch` (step
 * 6c; the same meetings in OpenAI's shape). Dictation history (or anything else added to the local tools later) is
 * never exposed on the web address: that would need its own switch and its own review. A test keeps this list to
 * exactly these six.
 */
export const REMOTE_TOOL_NAMES: readonly string[] = Object.freeze(['list_recent_meetings', 'search_meetings', 'get_transcript', 'get_meeting_notes', 'search', 'fetch']);

/** What main tells the worker to run web access with (null: web access off). */
export interface RemoteConfig {
  /** The web address, e.g. https://pc.tailnet.ts.net. From Settings, never from a request's Host header. */
  baseUrl: string;
  port: number;
  /** connectors-oauth.json in userData. */
  storeFile: string;
}

/**
 * A sign-in request waiting on the PC. Never holds its code (only the browser shows that; you type it on the PC),
 * a token or an authorization code.
 */
export interface PendingApproval {
  id: string;
  /** The app's own name from its document (a label), and the host its document is on (checked). */
  clientName: string;
  clientHost: string;
  /** Where Allow sends you back to. */
  redirectHost: string;
  /** The redirect hasn't been tried with the real app yet (ChatGPT). */
  unverified: boolean;
  expiresAt: number;
}

/** At most this many sign-in requests wait at once, each with its own code. */
export const MAX_PENDING = 3;
/** Wrong codes typed on the PC before pairing closes. */
export const MAX_WRONG_CODES = 3;

/**
 * What typing a code on the PC did. "wrong" never says which requests exist or how close the code was.
 * approved: that request goes ahead. wrong: no waiting request has that code. locked: 3 wrong codes, so pairing
 * closed and every waiting request was refused. closed: nothing can be approved now. checking: the worker hasn't
 * answered yet (the answer still comes, and the page shows it). failed: the worker stopped before answering, so
 * nothing was approved.
 */
export type ApproveResult =
  | { kind: 'approved'; clientName: string }
  | { kind: 'wrong'; triesLeft: number }
  | { kind: 'locked' }
  | { kind: 'closed' }
  | { kind: 'checking' }
  | { kind: 'failed' };

/**
 * The pairing word: 8 characters of Crockford base32 (0-9 and A-Z without I, L, O, U), 40 bits, shown on the PC
 * as "K7QM-4XR2" while "Connect a web app" is open, and typed on the sign-in page. Easy to read aloud and type on
 * a phone: no lookalike letters, any case, dashes and spaces ignored, O read as 0 and I or L as 1.
 */
export const PAIRING_WORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const PAIRING_WORD_LENGTH = 8;

/** A typed pairing word in its plain form (uppercase, no dashes or spaces, lookalikes fixed), or '' if it can't be one. */
export function normalizePairingWord(typed: unknown): string {
  if (typeof typed !== 'string' || typed.length > 32) return '';
  const s = typed.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return s.length === PAIRING_WORD_LENGTH && [...s].every((c) => PAIRING_WORD_ALPHABET.includes(c)) ? s : '';
}

/** "K7QM4XR2" -> "K7QM-4XR2", for showing. */
export function showPairingWord(word: string): string {
  return `${word.slice(0, 4)}-${word.slice(4)}`;
}

/**
 * A web address as saved in Settings: https only, just the origin (no path, query, user or fragment), lowercase.
 * With `allowLocalHttp` (the test copy and tests only), http://127.0.0.1:<port> and http://localhost:<port> too.
 */
export function cleanRemoteBaseUrl(raw: unknown, opts: { allowLocalHttp?: boolean } = {}): string | null {
  if (typeof raw !== 'string' || raw.length > 300) return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return null;
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (u.protocol === 'https:') {
    if (local || !/^[a-z0-9.-]+$/.test(u.hostname) || !u.hostname.includes('.')) return null;
    // No port (443, the one claude.ai uses; an explicit :443 is dropped), or a fallback Funnel port (8443, 10000).
    if (u.port && u.port !== '8443' && u.port !== '10000') return null;
    return u.origin;
  }
  if (u.protocol === 'http:' && opts.allowLocalHttp && local && u.port) return u.origin;
  return null;
}

/**
 * A diagnostics line from the worker, as main logs it: printable ASCII only, at most 2000 characters, and always
 * starting with "[connectors] web access: token" (main adds it if the worker didn't), so it can't pose as another line.
 */
export function diagLine(line: unknown): string {
  const prefix = '[connectors] web access: token';
  const s = String(line ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, 2000);
  return s.startsWith(`${prefix} `) ? s : `${prefix} ${s}`;
}

/**
 * The log line for a request refused for its Host. Values are cut again here (printable, 120 characters), so a
 * strange header can't add lines to the log. X-Forwarded-For says only whether it was there, never an address.
 */
export function wrongHostLine(h: { host: string; forwardedHost: string; forwardedProto: string; forwardedFor: boolean }): string {
  const v = (s: unknown) => JSON.stringify(String(s ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, 120));
  return `web access refused a request for another address (first one since it started): Host=${v(h.host)} X-Forwarded-Host=${v(h.forwardedHost)} X-Forwarded-Proto=${v(h.forwardedProto)} X-Forwarded-For=${h.forwardedFor ? 'present' : 'absent'}`;
}
