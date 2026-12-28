// Connectors step 4b: the page side of dictation-history search (the sub-switch, the approval line, the read log's
// count-only rows, the IPC check and the docs).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { AI_APPS, EMPTY_LOG, HISTORY_WORDS, LOCAL_APPS, approvalList, canReadHint, dictationCount, toolLabel, type AiAppId } from '../shared/connectors';
import { ConnectorsService, type ConnectorsHost } from '../main/connectors/connectors-ipc';
import { buildRows, parseEntries } from '../main/connectors/log-view-worker';
import type { ConnectorState } from '../main/connectors/manager';
import { ReadLog, type ReadEntry } from '../main/connectors/read-log';
import { approvePage } from '../main/connectors/remote-pages';
import { HISTORY_TOOLS } from '../main/connectors/tools';
import { tempDir } from './helpers';

const repo = path.join(__dirname, '..', '..');
const html = () => readFileSync(path.join(repo, 'static', 'app.html'), 'utf8');
const pageSource = () => readFileSync(path.join(repo, 'src', 'app', 'connectors-page.ts'), 'utf8');

test('page: the history sub-switch sits under the main switch, starts greyed, and its words are the approved ones', () => {
  const h = html();
  const main = h.indexOf('<label for="cx-enabled">Let AI apps search my meetings</label>');
  const sub = h.indexOf(`<label for="cx-history">${HISTORY_WORDS.label}</label>`);
  assert.ok(main > 0 && sub > main, 'sub-switch row after the main switch');
  assert.ok(sub < h.indexOf('aria-label="AI apps"'), 'inside the first group');
  assert.equal(HISTORY_WORDS.label, 'Also let them search my dictation history');
  // Greyed and unclickable until the page knows Connectors is on.
  assert.match(h, /<div class="field row cxsub off" id="cx-history-row">/);
  assert.match(h, /<label class="toggle"><input id="cx-history" type="checkbox" disabled \/><span><\/span><\/label>/);
  // The privacy sentence is always visible (no hidden attribute).
  assert.equal(
    HISTORY_WORDS.privacy,
    "When an AI app finds a dictation, its text goes to that app's AI company (like Anthropic or Google), the same as text you paste into a chat. Web and phone AIs never see your dictations.",
  );
  assert.ok(h.includes(`<span class="hint" id="cx-history-privacy">${HISTORY_WORDS.privacy}</span>`));
  // The Home hint and the new-chat note are there, hidden until needed.
  assert.equal(HISTORY_WORDS.homeOff, "History is off on Home, so there's nothing to search.");
  assert.ok(h.includes(`<span class="hint" id="cx-history-home" hidden>${HISTORY_WORDS.homeOff}</span>`));
  assert.equal(HISTORY_WORDS.newChat, 'AI apps need a new chat to see the change.');
  assert.ok(h.includes(`id="cx-history-note" role="status" hidden>${HISTORY_WORDS.newChat}</p>`));
  assert.match(h, /<ul class="cxperm" id="cx-perm">/);
});

test('page script: greys the sub-switch while Connectors is off, shows the Home hint while History is off, notes a new chat', () => {
  const src = pageSource();
  assert.match(src, /hs\.disabled = busy\(\) \|\| !v\.enabled;/);
  assert.match(src, /\$\('cx-history-row'\)\.classList\.toggle\('off', !v\.enabled\);/);
  assert.match(src, /\$\('cx-history-home'\)\.hidden = v\.homeHistory;/);
  assert.match(src, /a\.setHistoryShared\(on\)/);
  assert.match(src, /\$\('cx-history-note'\)\.hidden = false;/);
  assert.match(src, /approvalList\(app, view\.enabled && view\.historyShared[,)]/);
  assert.match(src, /canReadHint\(v\.enabled && v\.historyShared[,)]/);
});

test('what AI apps can read: dictations (with the 31-day cap) only while history is shared', () => {
  assert.ok(!/dictation/i.test(canReadHint(false)));
  assert.ok(html().includes(`<span class="hint" id="cx-can-read">${canReadHint(false)}</span>`));
  assert.match(canReadHint(true), /AI apps on this PC can also search your dictations from the last 31 days at most\./);
  assert.match(canReadHint(true), /never change or delete them/);
});

test('approval sheet: the dictation line only when history is shared, and only for apps on this PC', () => {
  assert.deepEqual([...LOCAL_APPS], ['claude-code', 'gemini-cli', 'claude-desktop']);
  assert.equal(HISTORY_WORDS.approve, 'Search and read your dictations from the last 31 days at most');
  for (const app of LOCAL_APPS) {
    const on = approvalList(app, true);
    assert.ok(on.yes.includes(HISTORY_WORDS.approve), app);
    assert.ok(!on.no.some((l) => /dictation/i.test(l)), `${app}: no ✕ dictation line while shared`);
    const off = approvalList(app, false);
    assert.ok(!off.yes.some((l) => /dictation/i.test(l)), app);
    assert.ok(off.no.some((l) => /dictation history/.test(l)), `${app}: ✕ says dictations aren't shared`);
  }
  // Web and phone apps never get the line, whatever the switch says.
  const web = AI_APPS.map((a) => a.id).filter((id) => !LOCAL_APPS.includes(id));
  assert.ok(web.includes('claude-ai') && web.includes('chatgpt'));
  for (const app of web as AiAppId[]) {
    const list = approvalList(app, true);
    assert.ok(!list.yes.some((l) => /dictation/i.test(l)), app);
    assert.ok(list.no.some((l) => /dictation history/.test(l)), app);
  }
  // The sheet's static (off) list is approvalList's off list.
  const h = html();
  for (const line of [...approvalList('claude-code', false).yes, ...approvalList('claude-code', false).no]) assert.ok(h.includes(`</span> ${line}</li>`), line);
  assert.ok(!h.includes(HISTORY_WORDS.approve));
});

test("web access: the browser's approval page never offers dictations, whatever the switch says", () => {
  let body = '';
  const res = { writeHead: () => res, end: (b?: string) => void (body += b ?? ''), setHeader: () => {} } as unknown as http.ServerResponse;
  approvePage(res, { clientName: 'Claude', clientHost: 'claude.ai', redirectHost: 'claude.ai', code: '1234', unverified: false, waitUrl: '/wait' });
  assert.match(body, /Read meeting transcripts/);
  assert.ok(!/dictation/i.test(body));
  assert.ok(!body.includes(HISTORY_WORDS.approve));
  // The page's web-access box doesn't use the history words either: only the local apps' sheet does.
  const src = readFileSync(path.join(repo, 'src', 'main', 'connectors', 'remote-pages.ts'), 'utf8');
  assert.ok(!/approvalList|HISTORY_WORDS/.test(src));
  const h = html();
  const web = h.slice(h.indexOf('<label for="cx-remote">'), h.indexOf('aria-label="Your accounts"'));
  assert.ok(web.length > 0 && !/dictation/i.test(web));
});

const SALT = 'salt-0123456789abcdefghijklmnopqrstuvwxyz';

test('read log view: history rows say Searched/Listed dictations and only a count, never text or words', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'reads.jsonl');
  const log = new ReadLog(file, SALT);
  const now = new Date('2026-11-07T12:00:00Z');
  await log.record('claude-code/2.1.319', 'search_dictations', [], new Date('2026-11-07T11:00:00Z'), 3);
  await log.record('gemini-cli', 'list_recent_dictations', [], new Date('2026-11-07T11:10:00Z'), 1);
  await log.record('claude-code/2.1.319', 'list_recent_dictations', [], new Date('2026-11-07T11:20:00Z'), 0);
  await log.record('claude-code/2.1.319', 'search_dictations', [], new Date('2026-11-07T11:30:00Z')); // a failed call
  const text = readFileSync(file, 'utf8');
  const entries = parseEntries(text);
  assert.deepEqual(entries.map((e) => e.count), [3, 1, 0, undefined]);
  const view = buildRows(entries, ['2026-11-01 10-00 Budget review'], SALT, now.getTime());
  assert.deepEqual(view.rows.map((r) => [r.app, r.did, r.meeting]), [
    ['Claude Code', 'Searched dictations', ''],
    ['Claude Code', 'Listed dictations', '0 dictations'],
    ['Gemini CLI', 'Listed dictations', '1 dictation'],
    ['Claude Code', 'Searched dictations', '3 dictations'],
  ]);
  // Only counts: the Meeting column is "N dictation(s)" or empty, never anything else.
  for (const r of view.rows) assert.match(r.meeting, /^(\d+ dictations?)?$/);
  assert.equal(toolLabel('search_dictations'), 'Searched dictations');
  assert.equal(toolLabel('list_recent_dictations'), 'Listed dictations');
  for (const tool of HISTORY_TOOLS) assert.ok(!toolLabel(tool.name).startsWith('Used '), tool.name);
  assert.equal(dictationCount(2), '2 dictations');
  assert.equal(dictationCount(-1), '');
  assert.equal(dictationCount(1.5), '');
  // A broken count in the file is dropped, not shown.
  const odd = parseEntries('{"t":"2026-11-07T11:00:00Z","client":"x","tool":"search_dictations","ids":[],"count":"lots"}\n');
  assert.equal(odd[0].count, undefined);
  // A history row never shows meeting titles, even if its line somehow had meeting hashes.
  const sneaky: ReadEntry = { t: '2026-11-07T11:00:00Z', client: 'claude-code', tool: 'search_dictations', ids: ['0123456789ab'], count: 2 };
  assert.equal(buildRows([sneaky], [], SALT, now.getTime()).rows[0].meeting, '2 dictations');
});

class Host implements ConnectorsHost {
  readonly port = 47997;
  on = true;
  shared = false;
  home = true;
  sets: boolean[] = [];
  enabled() {
    return this.on;
  }
  setEnabled(on: boolean) {
    this.on = on;
  }
  historyShared() {
    return this.shared;
  }
  setHistoryShared(on: boolean) {
    this.sets.push(on);
    this.shared = on;
  }
  homeHistory() {
    return this.home;
  }
  state(): ConnectorState {
    return this.on ? { status: 'on', port: this.port } : { status: 'off' };
  }
  key() {
    return null;
  }
  salt() {
    return null;
  }
  newKey() {
    return true;
  }
  async copySetup() {
    return 'no-key' as const;
  }
  onChanged() {}
}

function service(host: Host) {
  return new ConnectorsService({
    host,
    clients: { read: async () => ({}), record: async () => {}, remove: async () => {}, clear: async () => {} } as never,
    log: { read: async () => EMPTY_LOG, clear: async () => {} },
    claude: { find: async () => null, run: async () => ({ ok: true, code: 0, timedOut: false, missing: false, output: '' }) },
    note: () => {},
  });
}

test('IPC: the history switch takes a real boolean only; on is refused while Connectors is off; the view reports both', async () => {
  const host = new Host();
  const s = service(host);
  let v = await s.view();
  assert.deepEqual([v.historyShared, v.homeHistory], [false, true]);
  for (const bad of ['true', 1, {}, null, undefined, [true]]) {
    v = await s.setHistoryShared(bad);
    assert.equal(v.historyShared, false, String(bad));
  }
  assert.deepEqual(host.sets, []);
  v = await s.setHistoryShared(true);
  assert.equal(v.historyShared, true);
  v = await s.setHistoryShared(true); // no change, nothing saved
  assert.deepEqual(host.sets, [true]);
  for (const bad of ['false', 0, null]) assert.equal((await s.setHistoryShared(bad)).historyShared, true);
  // Connectors off: turning it off still works, turning it on doesn't.
  host.on = false;
  assert.equal((await s.setHistoryShared(false)).historyShared, false);
  assert.equal((await s.setHistoryShared(true)).historyShared, false);
  assert.deepEqual(host.sets, [true, false]);
  host.home = false;
  assert.equal((await s.view()).homeHistory, false);
});

test('IPC: the channel is registered and passes the raw value to the check; the preload sends only a real true', () => {
  const ipc = readFileSync(path.join(repo, 'src', 'main', 'connectors', 'connectors-ipc.ts'), 'utf8');
  assert.match(ipc, /ipcMain\.handle\(ConnectorsChannel\.SetHistoryShared, \(_e, on: unknown\) => service\.setHistoryShared\(on\)\)/);
  const preload = readFileSync(path.join(repo, 'src', 'preload', 'app.ts'), 'utf8');
  assert.match(preload, /setHistoryShared: \(on\) => ipcRenderer\.invoke\(X\.SetHistoryShared, on === true\)/);
});

test('docs: connectors.md explains dictation search', () => {
  // Lines are wrapped in the docs, so compare with single spaces.
  const flat = (file: string) => readFileSync(file, 'utf8').replace(/\s+/g, ' ');
  const doc = flat(path.join(repo, 'docs', 'connectors.md'));
  assert.match(doc, /## Dictation history/);
  for (const text of ['search_dictations', 'list_recent_dictations', '31 days', '10 ms', '100 ms', HISTORY_WORDS.privacy, HISTORY_WORDS.label, 'only how many']) assert.ok(doc.includes(text), text);
  assert.ok(!doc.includes('All four only read'));
});
