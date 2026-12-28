// Settings › Connectors: what the page shows and what it asks main for. Shared by main, the preload and the page,
// so the rules (which apps can connect, status lines, friendly names, the log filter) are unit-tested in Node.
// No imports: this file runs in the browser too.

export type AiAppId = 'claude-code' | 'gemini-cli' | 'claude-desktop' | 'claude-ai' | 'chatgpt' | 'gemini-app' | 'grok';
/**
 * ready: Connect works now. web: connects through web access (step 6; its controls are under the row). next: the
 * next step of the plan. later: planned. not-yet: the app itself can't yet.
 */
export type Availability = 'ready' | 'web' | 'next' | 'later' | 'not-yet';

export interface AiApp {
  id: AiAppId;
  name: string;
  availability: Availability;
  /** Shown instead of the usual status line. */
  note?: string;
}

/** The "AI apps" list, in the order the page shows it. Only `ready` apps get a button. */
export const AI_APPS: readonly AiApp[] = [
  { id: 'claude-code', name: 'Claude Code', availability: 'ready' },
  { id: 'gemini-cli', name: 'Gemini CLI', availability: 'ready' },
  { id: 'claude-desktop', name: 'Claude Desktop', availability: 'ready' },
  // The Claude phone app uses the connectors you add on claude.ai, so it's one row (and one connection).
  { id: 'claude-ai', name: 'claude.ai and Claude phone app', availability: 'web' },
  { id: 'chatgpt', name: 'ChatGPT', availability: 'web', note: 'Read-only search on Pro.' },
  { id: 'gemini-app', name: 'Gemini app', availability: 'not-yet', note: "They don't support custom connectors yet." },
  { id: 'grok', name: 'Grok', availability: 'not-yet', note: "They don't support custom connectors yet." },
];

export const BADGES: Record<Exclude<Availability, 'ready' | 'web'>, string> = { next: 'Next step', later: 'Coming later', 'not-yet': 'Not yet' };

/** Which row a web app belongs to, by the host its metadata document is on. */
export function webAppFor(host: string): AiAppId | null {
  if (host === 'claude.ai' || host === 'claude.com') return 'claude-ai';
  if (host === 'chatgpt.com') return 'chatgpt';
  return null;
}

/** A read through web access: the name the app gave in its metadata document, marked "(web)". */
export function friendlyRemoteClient(client: string, host: string): { app: AiAppId | null; name: string } {
  return { app: webAppFor(host), name: `${client.trim() || 'Unknown'} (web)` };
}

/** "Your accounts": placeholders only in this step (no sign-in code yet). */
export const ACCOUNTS: readonly { id: string; name: string; hint: string }[] = [
  { id: 'google', name: 'Google', hint: 'Calendar names your recordings. Drive saves notes.' },
  { id: 'microsoft', name: 'Microsoft (Outlook)', hint: 'Outlook calendar and mail.' },
  { id: 'obsidian', name: 'Obsidian', hint: 'Save finished meeting notes to your vault.' },
];

/**
 * The client names apps send (the first word of their User-Agent, as the read log keeps it) and what the page calls
 * them. Claude Code sends "claude-code/<version> (sdk-cli)" (checked against Claude Code 2.1.319 on the gaming PC;
 * its MCP clientInfo name is "claude-code" too).
 */
const CLIENT_NAMES: readonly { prefix: string; app: AiAppId; name: string }[] = [
  { prefix: 'claude-code', app: 'claude-code', name: 'Claude Code' },
  // Gemini CLI sends the User-Agent Connect gives it ("gemini-cli"; checked against Gemini CLI 0.67.0).
  { prefix: 'gemini-cli', app: 'gemini-cli', name: 'Gemini CLI' },
  // The relay inside updraft.mcpb (Claude Desktop runs it; its User-Agent is "updraft-desktop-relay/<version>").
  { prefix: 'updraft-desktop-relay', app: 'claude-desktop', name: 'Claude Desktop' },
];

/** The friendly name for a client in the read log, and which app it is (null for one Updraft doesn't know). */
export function friendlyClient(client: string): { app: AiAppId | null; name: string } {
  const c = client.trim();
  const known = CLIENT_NAMES.find((k) => c === k.prefix || c.startsWith(`${k.prefix}/`));
  if (known) return { app: known.app, name: known.name };
  return { app: null, name: `Other (${c || 'unknown'})` };
}

/** What each tool call shows as in the "Did" column. */
const TOOL_LABELS: Record<string, string> = {
  list_recent_meetings: 'Listed meetings',
  search_meetings: 'Searched meetings',
  get_transcript: 'Read a transcript',
  get_meeting_notes: 'Read AI notes',
  // ChatGPT's two tools (web access only).
  search: 'Searched meetings',
  fetch: 'Read a meeting',
  search_dictations: 'Searched dictations',
  list_recent_dictations: 'Listed dictations',
  list_drift_clips: 'Read text sent to Drift',
  search_clipboard: 'Searched clipboard',
  list_recent_clipboard: 'Listed clipboard',
};

/** The dictation-history tools: the read log keeps only how many dictations they returned. */
export const HISTORY_TOOL_NAMES: readonly string[] = ['search_dictations', 'list_recent_dictations'];
/** The clipboard-history tools: the read log keeps only how many items they returned (ids = []). */
export const CLIPBOARD_TOOL_NAMES: readonly string[] = ['search_clipboard', 'list_recent_clipboard'];

/** "3 dictations", "1 dictation": the read log's Meeting column for a history call (a count, never text). */
export function dictationCount(count: number | undefined): string {
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) return '';
  return `${count} dictation${count === 1 ? '' : 's'}`;
}

/** "3 clipboard items", "1 clipboard item": the read log's Meeting column for a clipboard call (a count, never text). */
export function clipCount(count: number | undefined): string {
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) return '';
  return `${count} clipboard item${count === 1 ? '' : 's'}`;
}

export function toolLabel(tool: string): string {
  return TOOL_LABELS[tool] ?? (tool ? `Used ${tool}` : 'Unknown');
}

/** How long the page shows reads for. */
export const LOG_DAYS = 30;
/** The most rows the page is sent. */
export const MAX_LOG_ROWS = 500;
export const DELETED_MEETING = 'Meeting deleted';

export interface LogRow {
  /** ISO time. */
  t: string;
  /** Friendly name ("Claude Code", "Other (foo/1)"). */
  app: string;
  did: string;
  /** A title, "Meeting deleted", "Budget review and 3 more", or '' for a call that touched no meeting. */
  meeting: string;
}

export interface LogData {
  /** Newest first, at most MAX_LOG_ROWS. */
  rows: LogRow[];
  /** Every app seen in the last 30 days (for the filter chips), in first-seen-newest order. */
  apps: string[];
  /** Reads in the last 30 days (may be more than rows.length). */
  total: number;
  /** Newest read per known app, ISO. */
  lastRead: Partial<Record<AiAppId, string>>;
}

export const EMPTY_LOG: LogData = { rows: [], apps: [], total: 0, lastRead: {} };

export const ALL_APPS = 'All';

/** The filter chips: All, then one per app seen. */
export function logFilters(log: LogData): string[] {
  return [ALL_APPS, ...log.apps];
}

export function filterRows(rows: readonly LogRow[], app: string): LogRow[] {
  return app === ALL_APPS ? [...rows] : rows.filter((r) => r.app === app);
}

/** waiting: set up (Claude Desktop), but no read from it since: "Waiting for first use". */
export type ClientStatus = { kind: 'not-connected' } | { kind: 'connected'; lastRead: string | null } | { kind: 'key-changed' } | { kind: 'waiting' };

/** "3 minutes ago", "just now", "2 days ago". */
export function ago(iso: string, now: number): string {
  const ms = Math.max(0, now - Date.parse(iso));
  const min = Math.floor(ms / 60_000);
  if (!Number.isFinite(min) || min < 1) return 'just now';
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'} ago`;
  if (min < 60) return plural(min, 'minute');
  const h = Math.floor(min / 60);
  if (h < 24) return plural(h, 'hour');
  return plural(Math.floor(h / 24), 'day');
}

export function statusLine(status: ClientStatus, now: number): string {
  if (status.kind === 'not-connected') return 'Not connected.';
  if (status.kind === 'key-changed') return 'Key changed: Connect again';
  if (status.kind === 'waiting') return DESKTOP_MESSAGES.waiting;
  return status.lastRead ? `Connected. Last read ${ago(status.lastRead, now)}.` : 'Connected.';
}

export type BusyKind = 'connect' | 'disconnect' | 'disconnect-all';

export interface AppRowModel {
  id: AiAppId;
  name: string;
  /** Green only while connected and Connectors is on. */
  dot: 'on' | 'off';
  status: string;
  badge: string | null;
  button: { label: 'Connect' | 'Disconnect'; action: 'connect' | 'disconnect'; disabled: boolean } | null;
}

/**
 * One row of "AI apps". Apps that aren't ready never get a button. Connect is off while the switch is off; every
 * button is off while a Connect, Disconnect or Disconnect all is running.
 */
export function appRow(app: AiApp, status: ClientStatus | undefined, opts: { enabled: boolean; busy: boolean; now: number }): AppRowModel {
  if (app.availability === 'web') {
    // Web access: no button here; the switch, Connect a web app and Disconnect are in the web-access box.
    const connected = status?.kind === 'connected';
    const line = connected ? `${statusLine(status, opts.now)} Through web access.` : 'Not connected.';
    return { id: app.id, name: app.name, dot: connected && opts.enabled ? 'on' : 'off', status: app.note ? `${line} ${app.note}` : line, badge: null, button: null };
  }
  if (app.availability !== 'ready') {
    return { id: app.id, name: app.name, dot: 'off', status: app.note ?? 'Not available yet.', badge: BADGES[app.availability], button: null };
  }
  const s = status ?? { kind: 'not-connected' };
  const connected = s.kind === 'connected';
  // Waiting for first use: set up, so it can be disconnected, but not green yet.
  if (s.kind === 'waiting') return { id: app.id, name: app.name, dot: 'off', status: statusLine(s, opts.now), badge: null, button: { label: 'Disconnect', action: 'disconnect', disabled: opts.busy } };
  return {
    id: app.id,
    name: app.name,
    dot: connected && opts.enabled ? 'on' : 'off',
    status: statusLine(s, opts.now),
    badge: null,
    button: connected
      ? { label: 'Disconnect', action: 'disconnect', disabled: opts.busy }
      : { label: 'Connect', action: 'connect', disabled: opts.busy || !opts.enabled },
  };
}

export interface ConnectorsView {
  enabled: boolean;
  /** "Also let them search my dictation history" (connectorsHistoryEnabled). Works only while `enabled`. */
  historyShared: boolean;
  /** History is on on Home (historyEnabled). Off: there's nothing to search. */
  homeHistory: boolean;
  /** "Also let them search my clipboard history" (connectorsClipboardEnabled). Works only while `enabled`. */
  clipboardShared: boolean;
  /** Clipboard history itself is on (clipboardEnabled). Off: there's nothing to search. */
  homeClipboard: boolean;
  /** This copy can reach clipboard history at all (false: the row is hidden). */
  clipboardReady: boolean;
  /** The server: off, starting, on, or an error (with its message). */
  state: 'off' | 'starting' | 'on' | 'error';
  stateMessage: string | null;
  busy: BusyKind | null;
  clients: Partial<Record<AiAppId, ClientStatus>>;
  log: LogData;
  /** Web access (step 6). */
  remote: RemoteView;
}

// ---- Web access (step 6) ----

/** "Connect a web app" opens pairing this long; an approval waits this long on the PC. */
export const PAIRING_MS = 5 * 60_000;
export const APPROVAL_MS = 2 * 60_000;

/** A sign-in request waiting on the PC. Never its code: only the browser shows that, and you type it here. */
interface PendingApprovalView {
  id: string;
  clientName: string;
  clientHost: string;
  redirectHost: string;
  unverified: boolean;
  expiresAt: number;
}

/** One connected web app (all its sign-ins together). */
interface WebAppView {
  clientId: string;
  name: string;
  host: string;
  app: AiAppId | null;
  /** ISO times. */
  connectedAt: string;
  lastUsed: string | null;
}

export interface RemoteView {
  /** The sub-switch (connectorsRemoteEnabled). */
  enabled: boolean;
  /** The web address from Settings, or null (not set up yet: step 6b, Tailscale). */
  baseUrl: string | null;
  /** off: a switch is off. not-set-up: no web address yet. */
  state: 'off' | 'not-set-up' | 'starting' | 'on' | 'error';
  message: string | null;
  /** Pairing is open until (ms since 1970), or null. */
  pairingUntil: number | null;
  /** The one-time pairing word to type on the sign-in page ("K7QM-4XR2"), only while pairing is open. */
  pairingWord: string | null;
  /** Up to 3 requests waiting for a typed code. */
  pendings: PendingApprovalView[];
  /** A typed code's answer that came after "Still checking…", or null. */
  checkResult: string | null;
  /** Wrong pairing words tried during this pairing (a warning only). */
  wrongWords: number;
  apps: WebAppView[];
  /** Tailscale Funnel (step 6b): the setup checklist and whether the web address is online. */
  tailscale?: TailscaleView;
}

// ---- Tailscale Funnel (step 6b) ----

/** What Updraft learned from `tailscale status --json` (null fields: not known). */
export interface TailscaleStatus {
  /** The tailscale command was found. */
  installed: boolean;
  /** Tailscale's background service answered. */
  running: boolean;
  /** Running, NeedsLogin, NoState, Stopped, Starting, NeedsMachineAuth (or null). */
  backendState: string | null;
  version: string | null;
  /** New enough for `tailscale funnel --https=443 <port>` (1.52 or newer, unchecked; unknown counts as yes). */
  versionOk: boolean;
  /** This PC's name on the tailnet, like pc.tailnet.ts.net (no trailing dot). */
  dnsName: string | null;
  magicDnsSuffix: string | null;
  /** MagicDNS on (null: Tailscale didn't say). */
  magicDns: boolean | null;
  /** HTTPS certificates are on for the tailnet. */
  https: boolean;
  /** The tailnet's access controls let this PC use Funnel on 443, 8443 or 10000. */
  funnel: boolean;
  /** Which of Updraft's public ports (443, then the fallbacks 8443 and 10000) Funnel may use, in order. */
  funnelPorts: number[];
}

/** Funnel's own state: off, starting, online (Tailscale said it's on the internet), or stopped with a problem. */
export type FunnelState = 'off' | 'starting' | 'online' | 'error';

export interface TailscaleView {
  /** A check has run (null status: never checked). */
  status: TailscaleStatus | null;
  checking: boolean;
  funnel: FunnelState;
  funnelMessage: string | null;
  /** An approval link Tailscale printed (https://login.tailscale.com/...), or null. */
  approvalUrl: string | null;
  /** The web address Tailscale gives this PC (https://pc.tailnet.ts.net), once every step is done. */
  baseUrl: string | null;
  /** Its public port: 443 normally; 8443 or 10000 only as a fallback (claude.ai may not reach those). */
  publicPort?: number | null;
  /** The web address in Settings changed (the PC was renamed): web apps need to connect again. */
  addressChange: { from: string; to: string } | null;
}

/** The oldest Tailscale whose `funnel` command works the way Updraft runs it (`--https=<port>`, foreground). */
export const TAILSCALE_MIN_VERSION = '1.52.0';

export const TAILSCALE_LINKS = {
  download: 'https://tailscale.com/download',
  dns: 'https://login.tailscale.com/admin/dns',
  acls: 'https://login.tailscale.com/admin/acls',
  machines: 'https://login.tailscale.com/admin/machines',
} as const;

/** Links the page may open: Tailscale's download page and its admin and approval pages. Nothing else. */
export function allowedLink(url: unknown): string | null {
  if (typeof url !== 'string' || url.length > 500) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  if (u.hostname === 'login.tailscale.com') return u.href;
  if (u.href === TAILSCALE_LINKS.download) return u.href;
  return null;
}

type ChecklistMark = 'ok' | 'missing' | 'unknown';

export interface ChecklistRow {
  id: 'installed' | 'signed-in' | 'https' | 'funnel';
  label: string;
  mark: ChecklistMark;
  /** What to do, when the step is missing. */
  hint: string | null;
  link: { label: string; url: string } | null;
}

export const TAILSCALE_WORDS = {
  title: 'Set up the web address (Tailscale)',
  check: 'Check again',
  checking: 'Checking…',
  notChecked: 'Not checked yet. Click Check again.',
  warning: "Your PC's web address is listed publicly (all secure sites are). Nobody can use it without your pairing word and code.",
  online: 'Online: web apps can reach this PC.',
  offline: 'Offline: web apps can’t reach this PC.',
  starting: 'Going online…',
  addressLabel: 'Paste this into claude.ai',
  copy: 'Copy',
  copied: 'Copied. It’s kept out of clipboard history.',
  copyFailed: "Couldn't copy privately. Try again.",
  needsSteps: 'Finish the steps above first.',
  fallback: (port: number) =>
    `Tailscale's usual port (443) is used by something else on this PC, so Updraft uses port ${port}. claude.ai only connects on port 443, so it probably can't reach this address. Free port 443 (move your own tailscale serve to another port), then click Check again.`,
  changed: (from: string, to: string) => `Your web address changed from ${from} to ${to}. Connect your web apps again.`,
} as const;

/**
 * The setup checklist: one row per step, in order. A step after a missing one shows as unknown ("–"): it can't be
 * checked until the one before it is done.
 */
export function tailscaleChecklist(t: TailscaleView | undefined): ChecklistRow[] {
  const s = t?.status ?? null;
  const rows: ChecklistRow[] = [];
  let blocked = s === null;
  const add = (id: ChecklistRow['id'], label: string, ok: boolean, hint: string, link: ChecklistRow['link']) => {
    const mark: ChecklistMark = blocked ? 'unknown' : ok ? 'ok' : 'missing';
    rows.push({ id, label, mark, hint: mark === 'missing' ? hint : null, link: mark === 'missing' ? link : null });
    if (!ok) blocked = true;
  };
  const installed = Boolean(s?.installed && s.versionOk);
  add('installed', 'Tailscale installed', installed, s?.installed ? `Update Tailscale (${TAILSCALE_MIN_VERSION} or newer).` : 'Install Tailscale on this PC.', { label: 'Get Tailscale', url: TAILSCALE_LINKS.download });
  const state = s?.backendState ?? null;
  let signInHint = 'Open Tailscale and sign in.';
  let signInLink: ChecklistRow['link'] = null;
  if (s && !s.running) signInHint = "Open Tailscale (it isn't running).";
  else if (state === 'Stopped') signInHint = 'Open Tailscale and click Connect.';
  else if (state === 'Starting') signInHint = 'Tailscale is starting. Click Check again in a moment.';
  else if (state === 'NeedsMachineAuth') {
    signInHint = 'Approve this PC on Tailscale’s Machines page.';
    signInLink = { label: 'Open Machines', url: TAILSCALE_LINKS.machines };
  }
  add('signed-in', 'Signed in', Boolean(s?.running && state === 'Running' && s.dnsName), signInHint, signInLink);
  add('https', 'HTTPS certificates on', Boolean(s?.https && s.magicDns !== false), s?.magicDns === false ? 'Turn on MagicDNS, then click Enable HTTPS, on Tailscale’s DNS page.' : 'Click Enable HTTPS on Tailscale’s DNS page.', { label: 'Open DNS page', url: TAILSCALE_LINKS.dns });
  const approval = t?.approvalUrl ?? null;
  add('funnel', 'Funnel allowed', Boolean(s?.funnel), approval ? 'Tailscale asks you to approve Funnel for this PC.' : 'Allow Funnel for this PC in Tailscale’s access controls.', { label: approval ? 'Approve Funnel' : 'Open access controls', url: approval ?? TAILSCALE_LINKS.acls });
  // Tailscale can still ask for an approval after the checks pass; its own link then shows on the Funnel row.
  if (approval && rows[3].mark === 'ok') rows[3] = { ...rows[3], mark: 'missing', hint: 'Tailscale asks you to approve Funnel for this PC.', link: { label: 'Approve Funnel', url: approval } };
  return rows;
}

/** Every step is done, so Updraft may put the web address online. */
export function tailscaleReady(s: TailscaleStatus | null): boolean {
  return Boolean(s && s.installed && s.versionOk && s.running && s.backendState === 'Running' && s.dnsName && s.https && s.magicDns !== false && s.funnel);
}

/** The page's warning when Funnel had to use a fallback port (claude.ai only connects on 443), or null. */
export function fallbackWarning(t: TailscaleView | undefined): string | null {
  const p = t?.publicPort ?? null;
  return t?.baseUrl && p !== null && p !== 443 ? TAILSCALE_WORDS.fallback(p) : null;
}

/** The Online / Offline line. */
export function onlineLine(t: TailscaleView | undefined, remote: RemoteView['state']): string {
  if (!t || t.funnel === 'off' || remote !== 'on') return TAILSCALE_WORDS.offline;
  if (t.funnel === 'online') return TAILSCALE_WORDS.online;
  if (t.funnel === 'starting') return TAILSCALE_WORDS.starting;
  return t.funnelMessage ? `${TAILSCALE_WORDS.offline} ${t.funnelMessage}` : TAILSCALE_WORDS.offline;
}

/** What typing a code did (the worker's answer, as the page sees it). */
export type ApproveOutcome = { kind: 'approved'; clientName: string } | { kind: 'wrong'; triesLeft: number } | { kind: 'locked' } | { kind: 'closed' } | { kind: 'checking' } | { kind: 'failed' };

export function approveMessage(r: ApproveOutcome): string {
  switch (r.kind) {
    case 'approved':
      return REMOTE_MESSAGES.allowed(r.clientName);
    case 'wrong':
      return `That code doesn't match. ${r.triesLeft} ${r.triesLeft === 1 ? 'try' : 'tries'} left.`;
    case 'locked':
      return 'Wrong code 3 times, so Updraft stopped waiting and refused every request. Click Connect a web app to try again.';
    case 'closed':
      return 'Nothing is waiting to be approved. Click Connect a web app first.';
    case 'checking':
      return 'Still checking… The answer will show here.';
    default:
      // The worker stopped before answering, so nothing was approved (it's safe to start again).
      return "Updraft's Connectors part stopped before checking the code, so nothing was approved. Click Connect a web app to start again.";
  }
}

export const REMOTE_MESSAGES = {
  switchLabel: 'Let web apps connect',
  switchHint: 'claude.ai, the Claude phone app and ChatGPT reach this PC through a web address. Read-only, and you approve each app on this PC.',
  notSetUp: 'Not set up yet. Finish the Tailscale steps above.',
  needsMain: 'Turn on "Let AI apps search my meetings" first.',
  pairing: (min: number, sec: number) => `Waiting for a web app: ${min}:${String(sec).padStart(2, '0')} left. Add Updraft's web address in the app now.`,
  pairingClosed: 'Click Connect a web app, then add the web address in the app within 5 minutes.',
  pairingWordLabel: 'Pairing word',
  pairingWordHint: 'Type it on the sign-in page that opens in the app. It only works until the countdown ends.',
  othersWaiting: "Other sign-ins are waiting. If you didn't start them, someone else knows your web address.",
  wrongWords: (n: number) => `${n} wrong pairing ${n === 1 ? 'word was' : 'words were'} tried. If that wasn't you, someone else knows your web address.`,
  pendingTitle: 'A web app wants to connect',
  pendingHint: 'Type the 4-digit code your browser shows, then click Allow. Updraft never shows the code here, so only the browser you used can be approved.',
  notifyTitle: 'A web app wants to connect',
  notifyBody: 'Open Updraft › Settings › Connectors and type the code your browser shows.',
  denyAll: 'Every waiting request was refused.',
  unverified: "Updraft hasn't tried this app's sign-in yet.",
  noApps: 'No web apps connected.',
  allowed: (name: string) => `${name} can now read your meetings.`,
  denied: 'Denied. Nothing was connected.',
  disconnected: (name: string) => `${name} is signed out.`,
  revokeFailed: "Couldn't sign it out. Try again, or turn off web access.",
  keepsTokens: 'Turning this off closes the web address. Connected web apps stay signed in for later; Disconnect all signs them out.',
} as const;

/** "4:59" left of pairing, or null once it's closed. */
export function pairingLeft(until: number | null, now: number): { min: number; sec: number } | null {
  if (until === null || until <= now) return null;
  const s = Math.ceil((until - now) / 1000);
  return { min: Math.floor(s / 60), sec: s % 60 };
}

/** next 'confirm-install': Claude Desktop needs a click from you; the sheet then offers "Done, I clicked Install". */
export type ActionResult = { ok: true; message: string; next?: 'confirm-install'; help?: string } | { ok: false; reason: 'busy' | 'off' | 'not-found' | 'failed'; message: string };

export interface DisconnectAllResult {
  ok: boolean;
  /** The old key stopped working. */
  newKey: boolean;
  /** One line per app that couldn't be cleaned up. */
  failures: string[];
  message: string;
}

export const MESSAGES = {
  connected: 'Claude Code is connected. Start a new Claude Code chat to use it.',
  disconnected: 'Claude Code is disconnected.',
  notFound: "Claude Code wasn't found on this PC.",
  notFoundHelp: 'If it is installed, copy the setup instead: open a terminal, paste it and press Enter.',
  copied: "Copied. It's kept out of clipboard history. Open a terminal, paste it and press Enter.",
  copyFailed: "Couldn't copy privately. Try again.",
  noKeyYet: 'Connectors is still starting. Try again in a moment.',
  off: 'Turn on "Let AI apps search my meetings" first.',
  busy: 'Wait for the last step to finish.',
  allDone: 'Every AI app is disconnected. The old key stopped working.',
  setUpWorking: 'Setting up Claude Code for you…',
} as const;

/** Settings › Connectors' dictation-history row (the sub-switch under the main switch). */
export const HISTORY_WORDS = {
  label: 'Also let them search my dictation history',
  privacy:
    "When an AI app finds a dictation, its text goes to that app's AI company (like Anthropic or Google), the same as text you paste into a chat. Web and phone AIs never see your dictations.",
  homeOff: "History is off on Home, so there's nothing to search.",
  newChat: 'AI apps need a new chat to see the change.',
  approve: 'Search and read your dictations from the last 31 days at most',
} as const;

/** Settings › Connectors' clipboard-history row (a sub-switch under the main switch, below dictation history). */
export const CLIPBOARD_WORDS = {
  label: 'Also let them search my clipboard history',
  privacy:
    "AI apps on this PC can then read anything you copied in the last 31 days at most, including passwords copied from Chrome, Edge or other apps that don't hide them. Text that looks like a password, key or code is hidden, but not perfectly. Copied text could also try to trick an AI app, so treat its answers with care. What it reads goes to that app's AI company. Web and phone AIs never see your clipboard.",
  homeOff: "Clipboard history is off, so there's nothing to search.",
  approve: 'Search and read what you copied in the last 31 days at most (secret-looking text hidden)',
} as const;

/** Apps that run on this PC and talk to the local server: the only ones that can get the dictation-history tools. */
export const LOCAL_APPS: readonly AiAppId[] = ['claude-code', 'gemini-cli', 'claude-desktop'];

/** The main switch's hint: what AI apps can read (dictations or clipboard only while their switch is on too). */
export function canReadHint(historyOn: boolean, clipboardOn = false): string {
  const extra = historyOn && clipboardOn ? 'your dictations and what you copied' : historyOn ? 'your dictations' : clipboardOn ? 'what you copied' : '';
  return extra
    ? `Read-only. AI apps can search your meeting transcripts and AI notes, never change or delete them. AI apps on this PC can also search ${extra} from the last 31 days at most. Each app asks for your OK first.`
    : 'Read-only. AI apps can search your meeting transcripts and AI notes, never change or delete them. Each app asks for your OK first.';
}

/**
 * The approval sheet's ✓ and ✕ lists for one app. The dictation and clipboard lines are added only for apps on this PC
 * and only while that history is shared; otherwise the ✕ list says it isn't shared.
 */
export function approvalList(app: AiAppId, historyOn: boolean, clipboardOn = false): { yes: string[]; no: string[] } {
  const yes = ['Search your meeting titles and dates', 'Read meeting transcripts', 'Read AI meeting notes'];
  const history = historyOn && LOCAL_APPS.includes(app);
  const clip = clipboardOn && LOCAL_APPS.includes(app);
  if (history) yes.push(HISTORY_WORDS.approve);
  if (clip) yes.push(CLIPBOARD_WORDS.approve);
  const no = [
    history ? 'Your own My notes, audio or Claude key' : 'Your dictation history, your own My notes, audio or Claude key',
    ...(clip ? [] : ['Your clipboard history']),
    'Change or delete anything',
  ];
  return { yes, no };
}

/**
 * The approval sheet's and each step's words for one app. Claude Code's are the MESSAGES above, Claude Desktop's the
 * DESKTOP_MESSAGES below; the others (Gemini CLI) are made from the app's name.
 */
export function appMessages(id: AiAppId): { title: string; intro: string; working: string; connected: string; disconnected: string; notFound: string } {
  const name = AI_APPS.find((a) => a.id === id)?.name ?? id;
  const title = `Connect ${name}`;
  const intro = `${name} on this computer will be able to:`;
  if (id === 'claude-code') return { title, intro, working: MESSAGES.setUpWorking, connected: MESSAGES.connected, disconnected: MESSAGES.disconnected, notFound: MESSAGES.notFound };
  if (id === 'claude-desktop') return { title, intro, working: DESKTOP_MESSAGES.working, connected: DESKTOP_MESSAGES.done, disconnected: DESKTOP_MESSAGES.disconnected, notFound: DESKTOP_MESSAGES.notFound };
  return {
    title: `Connect ${name}`,
    intro: `${name} on this computer will be able to:`,
    working: `Setting up ${name} for you…`,
    connected: `${name} is connected. Start a new ${name} chat to use it.`,
    disconnected: `${name} is disconnected.`,
    notFound: `${name} wasn't found on this PC.`,
  };
}

/** Claude Desktop (step 5): Updraft hands it updraft.mcpb; you click Install there. */
export const DESKTOP_MESSAGES = {
  working: 'Opening Claude Desktop…',
  opened: 'Claude Desktop is open. Paste the key Updraft copied, then click Install.',
  manual:
    'In Claude Desktop: Settings › Desktop app › Extensions › Manage (or Settings › Extensions) › Advanced settings › Install Extension…, pick updraft.mcpb, paste the key Updraft copied, click Install.',
  manualShown: 'updraft.mcpb is shown in a folder window, so you can pick it.',
  keyNote: "The key is kept out of clipboard history. Claude Desktop may warn that the extension isn't verified: it comes with Updraft and only talks to Updraft on this PC.",
  notFound: "Claude Desktop wasn't found on this PC. Install it first, then click Connect again.",
  fileFailed: "Updraft couldn't get the Claude Desktop extension ready. Try again.",
  done: 'Claude Desktop is set up. Start a new chat in Claude Desktop to use it.',
  notConfirmed: 'Click Connect first.',
  waiting: 'Waiting for first use.',
  disconnected: 'Claude Desktop is disconnected. In Claude Desktop: Settings › Extensions (or Settings › Desktop app › Extensions) › Updraft › Remove.',
  confirm: 'Done, I clicked Install',
} as const;

export const ConnectorsChannel = {
  View: 'connectors:view',
  SetEnabled: 'connectors:setEnabled',
  SetHistoryShared: 'connectors:setHistoryShared',
  SetClipboardShared: 'connectors:setClipboardShared',
  Connect: 'connectors:connect',
  Disconnect: 'connectors:disconnect',
  DisconnectAll: 'connectors:disconnectAll',
  ClearLog: 'connectors:clearLog',
  CopySetup: 'connectors:copySetup',
  ConfirmInstall: 'connectors:confirmInstall',
  Changed: 'connectors:changed',
  SetRemoteEnabled: 'connectors:setRemoteEnabled',
  OpenPairing: 'connectors:openPairing',
  ClosePairing: 'connectors:closePairing',
  ApproveCode: 'connectors:approveCode',
  DenyAll: 'connectors:denyAll',
  DisconnectWebApp: 'connectors:disconnectWebApp',
  CheckTailscale: 'connectors:checkTailscale',
  CopyWebAddress: 'connectors:copyWebAddress',
  OpenLink: 'connectors:openLink',
} as const;

/** Exposed to the main window by its preload script as `window.connectorsApi`. */
export interface ConnectorsApi {
  view(): Promise<ConnectorsView>;
  setEnabled(on: boolean): Promise<ConnectorsView>;
  /** The dictation-history sub-switch. Turning it on is refused while Connectors is off. */
  setHistoryShared(on: boolean): Promise<ConnectorsView>;
  /** The clipboard-history sub-switch. Turning it on is refused while Connectors is off. */
  setClipboardShared(on: boolean): Promise<ConnectorsView>;
  connect(app: AiAppId): Promise<ActionResult>;
  disconnect(app: AiAppId): Promise<ActionResult>;
  disconnectAll(): Promise<DisconnectAllResult>;
  clearLog(): Promise<void>;
  /** Claude Code's or Gemini CLI's setup command, copied privately (Claude Code's if no app is given; others refused). */
  copySetup(app?: AiAppId): Promise<{ ok: boolean; message: string }>;
  /** "Done, I clicked Install" (Claude Desktop): saves the record; the row waits for first use. */
  confirmInstall(app: AiAppId): Promise<ActionResult>;
  /** Web access: the sub-switch. */
  setRemoteEnabled(on: boolean): Promise<ConnectorsView>;
  /** "Connect a web app": pairing opens for 5 minutes. */
  openPairing(): Promise<{ ok: boolean; message: string }>;
  closePairing(): Promise<void>;
  /** Allow: the code typed on the PC. Only the waiting request with that code is approved. */
  approveCode(code: string): Promise<{ ok: boolean; message: string; checking?: boolean }>;
  /** Deny all: every waiting request is refused and pairing closes. */
  denyAll(): Promise<{ ok: boolean; message: string }>;
  /** Signs one web app out (every token it has). */
  disconnectWebApp(clientId: string): Promise<{ ok: boolean; message: string }>;
  /** "Check again": runs `tailscale status` once and answers with the page's state. */
  checkTailscale(): Promise<ConnectorsView>;
  /** Copies the web address to paste into claude.ai (<base>/mcp), kept out of clipboard history. */
  copyWebAddress(): Promise<{ ok: boolean; message: string }>;
  /** Opens a Tailscale page in the browser (only Tailscale's download, admin and approval pages). */
  openLink(url: string): Promise<boolean>;
  /** Something changed elsewhere (the tray, the server's state, a step finishing): ask for the view again. */
  onChanged(callback: () => void): void;
}
