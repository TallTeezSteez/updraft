// Settings › Connectors: the switch, the AI apps (Connect with an approval step), your accounts, the read
// log and Disconnect all. Work happens only when the section is opened or something is clicked. The one timer is web
// access's countdown: once a second, only while pairing is open or an approval waits and the section is open.
// The rules (which rows get a button, status lines, the filter) live in shared/connectors.ts, where they're tested.
// Explicit .js: this runs as a browser ES module.
import {
  ACCOUNTS,
  AI_APPS,
  ALL_APPS,
  BADGES,
  MESSAGES,
  REMOTE_MESSAGES,
  TAILSCALE_WORDS,
  ago,
  fallbackWarning,
  onlineLine,
  tailscaleChecklist,
  appMessages,
  appRow,
  approvalList,
  canReadHint,
  filterRows,
  logFilters,
  pairingLeft,
  type AiAppId,
  type ConnectorsApi,
  type ConnectorsView,
} from '../shared/connectors.js';
import { $, confirmDialog, errorText, formatDay, formatTime, toast } from './dom.js';
import { say } from './platform.js';
import { hasObsidian, obsidianRowElement, refreshObsidian } from './obsidian-row.js';
import { driftRowElement } from './drift-row.js';
import type { ModalElement } from './modal.js';
import { accountRowsElement, hasAccounts, refreshAccounts } from './account-rows.js';

const api = () => (window as unknown as { connectorsApi?: ConnectorsApi }).connectorsApi;

let view: ConnectorsView | null = null;
let filter = ALL_APPS;
/** A step this page started is running: every button waits. */
let localBusy = false;
let visible = false;
let loading: Promise<void> | null = null;
let again = false;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const busy = () => localBusy || Boolean(view?.busy);

function renderSwitch(v: ConnectorsView): void {
  const sw = $<HTMLInputElement>('cx-enabled');
  sw.checked = v.enabled;
  sw.disabled = busy();
  $('cx-off').hidden = v.enabled;
  $('cx-can-read').textContent = canReadHint(v.enabled && v.historyShared, v.enabled && v.clipboardShared);
  // The dictation-history sub-switch: greyed and unclickable while Connectors is off.
  const hs = $<HTMLInputElement>('cx-history');
  hs.checked = v.historyShared;
  hs.disabled = busy() || !v.enabled;
  $('cx-history-row').classList.toggle('off', !v.enabled);
  $('cx-history-home').hidden = v.homeHistory;
  // The clipboard-history sub-switch: the same rules; hidden when this copy can't share clipboard history at all.
  const cs = $<HTMLInputElement>('cx-clipboard');
  cs.checked = v.clipboardShared;
  cs.disabled = busy() || !v.enabled;
  $('cx-clipboard-row').hidden = !v.clipboardReady;
  $('cx-clipboard-row').classList.toggle('off', !v.enabled);
  $('cx-clipboard-home').hidden = v.homeClipboard;
  const state = $('cx-state');
  const text = v.state === 'error' ? (v.stateMessage ?? '') : '';
  state.textContent = say(text);
  state.hidden = !text;
}

// ---- Web access (step 6): the box under the claude.ai and Claude phone app row ----

/** Ticks once a second only while pairing is open or an approval waits, and the section is open. */
let ticker: number | null = null;

function stopTicker(): void {
  if (ticker !== null) window.clearInterval(ticker);
  ticker = null;
}

function renderPairing(v: ConnectorsView): void {
  const r = v.remote;
  const now = Date.now();
  const left = pairingLeft(r.pairingUntil, now);
  $('cx-pair-status').textContent = say(r.state === 'on' ? (left ? REMOTE_MESSAGES.pairing(left.min, left.sec) : REMOTE_MESSAGES.pairingClosed) : '');
  const pair = $<HTMLButtonElement>('cx-pair');
  pair.textContent = left ? 'Stop waiting' : 'Connect a web app';
  pair.disabled = busy() || r.state !== 'on';
  // The requests waiting: who asked, never a code (you type the one your browser shows).
  const waiting = r.pendings.filter((p) => p.expiresAt > now);
  $('cx-pending').hidden = waiting.length === 0;
  if (waiting.length) {
    $('cx-pending-list').replaceChildren(
      ...waiting.map((p) => {
        const secs = Math.max(0, Math.ceil((p.expiresAt - now) / 1000));
        const li = el('li', undefined, say(`${p.clientName} (${p.clientHost}), sends you back to ${p.redirectHost}. ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')} left.${p.unverified ? ` ${REMOTE_MESSAGES.unverified}` : ''}`));
        return li;
      }),
    );
    // A request that came in while pairing was open can be approved until it runs out, even after the countdown.
    $<HTMLButtonElement>('cx-allow').disabled = busy();
    $<HTMLButtonElement>('cx-deny').disabled = busy();
    $('cx-pending-warn').hidden = waiting.length < 2;
  }
  // The pairing word, only while it works.
  $('cx-pair-word').hidden = !(left && r.pairingWord);
  $('cx-pair-word-text').textContent = left && r.pairingWord ? r.pairingWord : '';
  // Wrong words tried during this pairing: a warning only (they never block anything).
  const wrongWords = $('cx-wrong-words');
  wrongWords.hidden = !(left && r.wrongWords > 0);
  wrongWords.textContent = left && r.wrongWords > 0 ? say(REMOTE_MESSAGES.wrongWords(r.wrongWords)) : '';
  // A typed code's answer that came after "Still checking…".
  if (r.checkResult) {
    const status = $('cx-code-status');
    status.textContent = say(r.checkResult);
    status.className = 'status';
  }
  const ticking = visible && (left !== null || waiting.length > 0);
  if (ticking && ticker === null) {
    ticker = window.setInterval(() => {
      if (!view) return stopTicker();
      const was = Boolean(pairingLeft(view.remote.pairingUntil, Date.now()) || view.remote.pendings.some((p) => p.expiresAt > Date.now()));
      renderPairing(view);
      // Ran out: ask main once for the real state.
      if (!was) void refreshConnectors();
    }, 1000);
  } else if (!ticking) stopTicker();
}

function renderWeb(v: ConnectorsView): void {
  const r = v.remote;
  const sw = $<HTMLInputElement>('cx-remote');
  sw.checked = r.enabled;
  sw.disabled = busy() || !v.enabled;
  sw.title = v.enabled ? '' : REMOTE_MESSAGES.needsMain;
  const state = $('cx-remote-state');
  const text = r.state === 'error' ? (r.message ?? '') : '';
  state.textContent = say(text);
  state.hidden = !text;
  renderTailscale(v);
  renderPairing(v);
  const now = Date.now();
  $('cx-webapps').replaceChildren(
    ...r.apps.map((a) => {
      const row = el('div', 'field row');
      const left = el('div', 'flabel');
      const used = a.lastUsed ? `Last used ${ago(a.lastUsed, now)}.` : 'Not used yet.';
      left.append(el('span', 'cxname', `${a.name} (${a.host})`), el('span', 'hint', say(`Connected ${ago(a.connectedAt, now)}. ${used}`)));
      const b = el('button', 'btn', 'Disconnect');
      b.type = 'button';
      b.disabled = busy();
      b.addEventListener('click', () => void disconnectWebApp(a.clientId));
      row.append(left, b);
      return row;
    }),
  );
  $('cx-webapps-empty').hidden = r.apps.length > 0;
}

// ---- Tailscale Funnel (step 6b): the setup checklist, the web address and Online / Offline ----
// No timer: Tailscale is checked when the section opens (only while web access is on), on Check again, and when
// Funnel itself reports a change. Signing in and the admin pages happen in other windows, so you click Check again.

function renderTailscale(v: ConnectorsView): void {
  const r = v.remote;
  const t = r.tailscale;
  const rows = tailscaleChecklist(t);
  $('cx-ts-unchecked').hidden = Boolean(t?.status);
  $('cx-ts-list').replaceChildren(
    ...(t?.status
      ? rows.map((row) => {
          const li = el('li', row.mark);
          const mark = el('span', 'cxmark', row.mark === 'ok' ? '✓' : row.mark === 'missing' ? '✕' : '–');
          mark.setAttribute('aria-hidden', 'true');
          li.append(mark, el('span', 'sr', row.mark === 'ok' ? 'Done:' : row.mark === 'missing' ? 'To do:' : 'Not checked:'), el('span', undefined, row.label));
          if (row.hint) li.append(el('span', 'hint', say(row.hint)));
          if (row.link) {
            const link = row.link;
            const b = el('button', 'btn', link.label);
            b.type = 'button';
            b.addEventListener('click', () => void api()!.openLink(link.url));
            li.append(b);
          }
          return li;
        })
      : []),
  );
  const check = $<HTMLButtonElement>('cx-ts-check');
  check.disabled = Boolean(t?.checking) || busy();
  check.textContent = t?.checking ? TAILSCALE_WORDS.checking : TAILSCALE_WORDS.check;
  // The address to paste into claude.ai, once it's set up; a private Copy next to it.
  const base = r.baseUrl;
  $('cx-remote-url').textContent = base ? `${base}/mcp` : REMOTE_MESSAGES.notSetUp;
  $<HTMLButtonElement>('cx-ts-copy').hidden = !base;
  $('cx-ts-online').textContent = say(base ? onlineLine(t, r.state) : '');
  const change = $('cx-ts-change');
  change.hidden = !t?.addressChange;
  change.textContent = t?.addressChange ? say(TAILSCALE_WORDS.changed(t.addressChange.from, t.addressChange.to)) : '';
  // Not on 443: claude.ai probably can't reach it.
  const fallback = $('cx-ts-fallback');
  const warn = fallbackWarning(t);
  fallback.hidden = !warn;
  fallback.textContent = warn ? say(warn) : '';
}

async function checkTailscale(): Promise<void> {
  const a = api();
  if (!a) return;
  const result = await run(async () => {
    view = await a.checkTailscale();
    return true;
  });
  if (result) render();
}

async function copyWebAddress(): Promise<void> {
  const result = await run(() => api()!.copyWebAddress());
  if (result) toast(say(result.message));
}

async function disconnectWebApp(clientId: string): Promise<void> {
  // "Signed out" only once the worker confirmed it (it can take a few seconds if it had to be restarted).
  toast('Signing out…');
  const result = await run(() => api()!.disconnectWebApp(clientId));
  if (result) toast(say(result.message));
}

async function approveTyped(): Promise<void> {
  const input = $<HTMLInputElement>('cx-code');
  const code = input.value.trim();
  const status = $('cx-code-status');
  if (!/^\d{4}$/.test(code)) {
    status.textContent = 'Type the 4 digits your browser shows.';
    status.className = 'status err';
    return;
  }
  const result = await run(() => api()!.approveCode(code));
  input.value = '';
  if (!result) return;
  status.textContent = say(result.message);
  // "Still checking…" isn't an error: the answer may well be yes, and it shows here when it comes.
  status.className = `status ${result.ok ? 'ok' : result.checking ? '' : 'err'}`;
  if (result.ok) toast(say(result.message));
}

async function denyAll(): Promise<void> {
  const result = await run(() => api()!.denyAll());
  $<HTMLInputElement>('cx-code').value = '';
  $('cx-code-status').textContent = '';
  if (result) toast(say(result.message));
}

async function togglePairing(): Promise<void> {
  if (pairingLeft(view?.remote.pairingUntil ?? null, Date.now())) {
    await run(() => api()!.closePairing());
    return;
  }
  const result = await run(() => api()!.openPairing());
  if (result && !result.ok) toast(say(result.message));
}

function renderApps(v: ConnectorsView): void {
  const now = Date.now();
  const web = $('cx-web');
  web.hidden = false;
  renderWeb(v);
  $('cx-apps').replaceChildren(
    ...AI_APPS.flatMap((app) => {
      const m = appRow(app, v.clients[app.id], { enabled: v.enabled, busy: busy(), now });
      const row = el('div', 'field row');
      row.dataset.app = m.id;
      const left = el('div', 'cxapp flabel');
      const dot = el('span', `cxdot${m.dot === 'on' ? ' on' : ''}`);
      dot.setAttribute('aria-hidden', 'true');
      const text = el('div', 'flabel');
      text.append(el('span', 'cxname', m.name), el('span', 'hint', say(m.status)));
      left.append(dot, text);
      row.append(left);
      if (m.badge) row.append(el('span', 'pill accent', m.badge));
      else if (m.button) {
        const b = el('button', 'btn', m.button.label);
        b.type = 'button';
        b.disabled = m.button.disabled;
        b.dataset.action = m.button.action;
        if (m.button.action === 'connect' && !v.enabled) b.title = MESSAGES.off;
        b.addEventListener('click', () => void (m.button!.action === 'connect' ? askToConnect(m.id) : disconnect(m.id)));
        row.append(b);
      }
      // The web-access box sits right under the claude.ai and Claude phone app row.
      return app.id === 'claude-ai' ? [row, web] : [row];
    }),
  );
}

function renderAccounts(): void {
  $('cx-accounts').replaceChildren(
    driftRowElement(),
    ...ACCOUNTS.flatMap((a) => {
      // Google and Microsoft: real rows (with the calendar switch), shown once, in place of the Google placeholder.
      if (a.id === 'google' && hasAccounts()) return [accountRowsElement()];
      if (a.id === 'microsoft' && hasAccounts()) return [];
      // Obsidian works now (not tied to the Connectors switch); the others are still placeholders.
      if (a.id === 'obsidian' && hasObsidian()) return [obsidianRowElement()];
      const row = el('div', 'field row');
      const left = el('div', 'flabel');
      left.append(el('span', 'label', a.name), el('span', 'hint', a.hint));
      row.append(left, el('span', 'pill', BADGES.later));
      return [row];
    }),
  );
}

function renderLog(v: ConnectorsView): void {
  const filters = logFilters(v.log);
  if (!filters.includes(filter)) filter = ALL_APPS;
  $('cx-filters').hidden = v.log.total === 0;
  $('cx-filters').replaceChildren(
    ...(v.log.total
      ? filters.map((name) => {
          const b = el('button', 'btn small cxchip', name);
          b.type = 'button';
          b.setAttribute('aria-pressed', String(name === filter));
          b.addEventListener('click', () => {
            filter = name;
            renderLog(v);
          });
          return b;
        })
      : []),
  );
  const rows = filterRows(v.log.rows, filter);
  $('cx-log-rows').replaceChildren(
    ...rows.map((r) => {
      const tr = el('tr');
      const d = new Date(r.t);
      tr.append(el('td', undefined, `${formatDay(d)} ${formatTime(d)}`), el('td', undefined, r.app), el('td', undefined, r.did), el('td', undefined, r.meeting || '—'));
      return tr;
    }),
  );
  $('cx-log').hidden = rows.length === 0;
  $('cx-log-empty').hidden = rows.length > 0;
  const more = $('cx-log-more');
  more.hidden = v.log.total <= v.log.rows.length;
  more.textContent = `Showing the newest ${v.log.rows.length} of ${v.log.total} reads.`;
  $<HTMLButtonElement>('cx-clear-log').disabled = busy() || v.log.total === 0;
}

function render(): void {
  if (!view) return;
  renderSwitch(view);
  renderApps(view);
  renderLog(view);
  $<HTMLButtonElement>('cx-disconnect-all').disabled = busy();
  $<HTMLButtonElement>('cx-confirm-all-ok').disabled = busy();
}

/** Asks main for the page's state (on opening the section, and when something changed elsewhere). */
function refreshConnectors(): Promise<void> {
  const a = api();
  if (!a) return Promise.resolve();
  // Asked again while a load runs: one more load after it, so the page never keeps an older answer.
  if (loading) {
    again = true;
    return loading;
  }
  loading = a
    .view()
    .then((v) => {
      view = v;
      render();
    })
    .catch((err) => toast(`Couldn't load Connectors: ${errorText(err)}`))
    .finally(() => {
      loading = null;
      if (again) {
        again = false;
        void refreshConnectors();
      }
    });
  return loading;
}

/** The section was shown or hidden: changes from the tray are followed only while it's open. */
export function connectorsShown(on: boolean): void {
  visible = on;
  if (!on) stopTicker();
  // Opening the section checks Tailscale once, only while web access is on (otherwise only on Check again).
  if (on) void refreshConnectors().then(() => (visible && view?.enabled && view.remote.enabled ? checkTailscale() : undefined));
  if (on) void refreshObsidian();
  if (on) void refreshAccounts();
}

async function run<T>(fn: () => Promise<T>): Promise<T | null> {
  if (busy()) return null;
  localBusy = true;
  render();
  try {
    return await fn();
  } catch (err) {
    toast(errorText(err));
    return null;
  } finally {
    localBusy = false;
    await refreshConnectors();
  }
}

// ---- Connect, with the approval step ----

function approvePart(part: 'ask' | 'working' | 'result' | 'install'): void {
  $('cx-approve-ask').hidden = part !== 'ask';
  $('cx-approve-working').hidden = part !== 'working';
  $('cx-approve-result').hidden = part !== 'result';
  $('cx-approve-install').hidden = part !== 'install';
}

/** The app the approval sheet is for. */
let approving: AiAppId = 'claude-code';
const CONNECTABLE: readonly AiAppId[] = ['claude-code', 'gemini-cli', 'claude-desktop'];
/** Apps set up by a terminal command: they offer the private Copy setup when Connect can't run it. */
const HAS_COPY_SETUP: readonly AiAppId[] = ['claude-code', 'gemini-cli'];

function askToConnect(app: AiAppId): void {
  if (!CONNECTABLE.includes(app) || busy() || !view?.enabled) return;
  approving = app;
  // The sheet's words are the app's own (the list of what it can read is the same for every app).
  const words = appMessages(app);
  const dialog = $<ModalElement>('cx-approve');
  $('cx-approve-title').textContent = words.title;
  $('cx-approve-intro').textContent = words.intro;
  $('cx-approve-working').textContent = words.working;
  // What it can read: the dictation line only for apps on this PC, and only while history is shared.
  const list = approvalList(app, view.enabled && view.historyShared, view.enabled && view.clipboardShared);
  const item = (yes: boolean, text: string) => {
    const li = el('li', yes ? 'yes' : 'no');
    const mark = el('span', 'cxmark', yes ? '✓' : '✕');
    mark.setAttribute('aria-hidden', 'true');
    li.append(mark, el('span', 'sr', yes ? 'Can:' : "Can't:"), ` ${text}`);
    return li;
  };
  $('cx-perm').replaceChildren(...list.yes.map((t) => item(true, t)), ...list.no.map((t) => item(false, t)));
  approvePart('ask');
  $('cx-copy-status').textContent = '';
  dialog.showModal();
  $<HTMLButtonElement>('cx-approve-cancel').focus();
}

async function allow(): Promise<void> {
  const dialog = $<ModalElement>('cx-approve');
  const app = approving;
  approvePart('working');
  const result = await run(() => api()!.connect(app));
  if (!result) {
    dialog.close();
    return;
  }
  if (result.ok && result.next === 'confirm-install') {
    // Claude Desktop: you paste the key and click Install there, then tell Updraft.
    $('cx-install-message').textContent = say(result.message);
    $('cx-install-help').textContent = say(result.help ?? '');
    approvePart('install');
    $<HTMLButtonElement>('cx-install-done').focus();
    return;
  }
  if (result.ok) {
    dialog.close();
    toast(result.message);
    return;
  }
  // Not found, or it failed: say so. Claude Code and Gemini CLI also offer the private Copy setup instead.
  const code = HAS_COPY_SETUP.includes(app);
  $('cx-approve-message').textContent = say(result.message);
  $('cx-approve-help').textContent = code ? say(result.reason === 'not-found' ? MESSAGES.notFoundHelp : 'You can also copy the setup: open a terminal, paste it and press Enter.') : '';
  $<HTMLButtonElement>('cx-copy-setup').hidden = !code || result.reason === 'off' || result.reason === 'busy';
  approvePart('result');
}

async function confirmInstall(): Promise<void> {
  const dialog = $<ModalElement>('cx-approve');
  const result = await run(() => api()!.confirmInstall(approving));
  dialog.close();
  if (result) toast(say(result.message));
}

async function disconnect(app: AiAppId): Promise<void> {
  const result = await run(() => api()!.disconnect(app));
  if (result) toast(say(result.message));
}

// ---- Safety: Disconnect all ----

async function disconnectAll(): Promise<void> {
  $('cx-confirm-all').hidden = true;
  const result = await run(() => api()!.disconnectAll());
  if (!result) return;
  $('cx-all-result').hidden = false;
  const status = $('cx-all-status');
  status.textContent = say(result.message);
  status.className = `status ${result.ok ? 'ok' : 'err'}`;
  $('cx-all-failures').replaceChildren(...result.failures.map((f) => el('li', undefined, say(f))));
}

export function initConnectorsPage(): void {
  renderAccounts();
  const a = api();
  if (!a) return;
  a.onChanged(() => {
    if (visible) void refreshConnectors();
  });
  const sw = $<HTMLInputElement>('cx-enabled');
  sw.addEventListener('change', () => {
    const on = sw.checked;
    void run(async () => {
      view = await a.setEnabled(on);
      toast(on ? 'Connectors is on' : 'Connectors is off');
    });
  });
  const hs = $<HTMLInputElement>('cx-history');
  hs.addEventListener('change', () => {
    const on = hs.checked;
    void run(async () => {
      view = await a.setHistoryShared(on);
      // A chat that's already open keeps the tools it started with.
      $('cx-history-note').hidden = false;
    });
  });
  const cs = $<HTMLInputElement>('cx-clipboard');
  cs.addEventListener('change', () => {
    const on = cs.checked;
    void run(async () => {
      view = await a.setClipboardShared(on);
      $('cx-clipboard-note').hidden = false;
    });
  });
  const remote = $<HTMLInputElement>('cx-remote');
  remote.addEventListener('change', () => {
    const on = remote.checked;
    void run(async () => {
      view = await a.setRemoteEnabled(on);
      toast(on ? 'Web access is on' : 'Web access is off. Connected web apps stay signed in.');
    });
  });
  $('cx-ts-check').addEventListener('click', () => void checkTailscale());
  $('cx-ts-copy').addEventListener('click', () => void copyWebAddress());
  $('cx-pair').addEventListener('click', () => void togglePairing());
  $('cx-allow').addEventListener('click', () => void approveTyped());
  $('cx-code').addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Enter') void approveTyped();
  });
  $('cx-deny').addEventListener('click', () => void denyAll());
  const dialog = $<ModalElement>('cx-approve');
  // Esc doesn't close it while an app is being set up.
  dialog.addEventListener('cancel', (e) => {
    if (!$('cx-approve-working').hidden) e.preventDefault();
  });
  $('cx-approve-cancel').addEventListener('click', () => dialog.close());
  $('cx-approve-close').addEventListener('click', () => dialog.close());
  $('cx-approve-allow').addEventListener('click', () => void allow());
  $('cx-install-cancel').addEventListener('click', () => dialog.close());
  $('cx-install-done').addEventListener('click', () => void confirmInstall());
  $('cx-copy-setup').addEventListener('click', async () => {
    const b = $<HTMLButtonElement>('cx-copy-setup');
    b.disabled = true;
    try {
      const r = await a.copySetup(approving);
      const s = $('cx-copy-status');
      s.textContent = say(r.message);
      s.className = `status ${r.ok ? 'ok' : 'err'}`;
    } catch (err) {
      toast(errorText(err));
    } finally {
      b.disabled = false;
    }
  });
  $('cx-clear-log').addEventListener('click', async () => {
    if (!(await confirmDialog("Clear the read log? It can't be undone. AI apps keep their access.", 'Clear log', 'Cancel'))) return;
    await run(async () => {
      await a.clearLog();
      toast('Read log cleared');
    });
  });
  $('cx-disconnect-all').addEventListener('click', () => {
    $('cx-confirm-all').hidden = false;
    $('cx-all-result').hidden = true;
    $<HTMLButtonElement>('cx-confirm-all-cancel').focus();
  });
  $('cx-confirm-all-cancel').addEventListener('click', () => ($('cx-confirm-all').hidden = true));
  $('cx-confirm-all-ok').addEventListener('click', () => void disconnectAll());
}
