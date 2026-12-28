// Dictation Guard load for Settings › Connectors: while you dictate in the tested copy, this opens (or refreshes) its
// Connectors page every 2 seconds and reports main's event-loop delay for the run.
//
// 1. Start a throwaway test copy (never your real Updraft) with its own folders, the debugger ports and the loop log:
//      UPDRAFT_USER_DATA_DIR=<test folder>\user-data  UPDRAFT_MEETINGS_DIR=<test folder>\meetings
//      UPDRAFT_LOOP_DELAY_LOG=1   and the arguments  --inspect=9341 --remote-debugging-port=9342
//    (scripts/smoke-test.mjs shows the same setup.) Turn Connectors on in it.
// 2. node scripts/connectors-page-guard.mjs --seed            (once: 500 synthetic meetings and a 2 MB read log)
// 3. node scripts/connectors-page-guard.mjs --seconds 120     (dictate in the test copy meanwhile)
//
// Options: --main-port 9341 --page-port 9342 --every 2 (seconds) --no-touch (don't add a log line before each
// refresh; by default one is added, so every refresh really re-reads the log in the worker thread).
// It refuses to run against a copy that isn't using its own data folder. The meetings and log lines are made up;
// nothing private is read or printed. Plain Node (22+), no packages.
import { appendFileSync } from 'node:fs';
import path from 'node:path';

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);
const mainPort = Number(arg('main-port', '9341'));
const pagePort = Number(arg('page-port', '9342'));
const seconds = Number(arg('seconds', '120'));
const every = Number(arg('every', '2'));
const touch = !flag('no-touch');

class Cdp {
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });
    return new Cdp(ws);
  }
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      const p = msg.id && this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
  close() {
    this.ws.close();
  }
}

async function target(port, match) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const t = list.find(match);
  if (!t) throw new Error(`no debugging target on port ${port}`);
  return t.webSocketDebuggerUrl;
}

const main = await Cdp.connect(await target(mainPort, () => true));
const info = await main.eval(`(() => {
  const { app } = process.mainModule.require('electron');
  return { testCopy: Boolean(process.env.UPDRAFT_USER_DATA_DIR), meetings: process.env.UPDRAFT_MEETINGS_DIR || null, userData: app.getPath('userData'), loop: Boolean(globalThis.__updraftLoopDelay) };
})()`);
if (!info.testCopy || !info.meetings) {
  console.error('This is not a test copy (UPDRAFT_USER_DATA_DIR and UPDRAFT_MEETINGS_DIR must be set). Stopping.');
  process.exit(2);
}

if (flag('seed')) {
  // Runs once, in the test copy, before anything is measured. Uses its own key store for the read log's salt, so
  // the hashes match the synthetic meetings like real reads would.
  const seeded = await main.eval(`(() => {
    const req = process.mainModule.require;
    const { app } = req('electron');
    const fs = req('fs');
    const path = req('path');
    const dist = path.join(app.getAppPath(), 'dist', 'main');
    const { KeyStore } = req(path.join(dist, 'connectors', 'key-store.js'));
    const { safeStorageCipher } = req(path.join(dist, 'history', 'cipher.js'));
    const { shortHash } = req(path.join(dist, 'connectors', 'read-log.js'));
    const keys = new KeyStore(app.getPath('userData'), safeStorageCipher);
    keys.loadOrCreate();
    const salt = keys.salt() || '';
    const root = process.env.UPDRAFT_MEETINGS_DIR;
    const pad = (n) => String(n).padStart(2, '0');
    const ids = [];
    const start = Date.now() - 25 * 86400000;
    for (let i = 0; i < 500; i++) {
      const d = new Date(start + i * 3600000);
      const title = 'Guard meeting ' + (i + 1);
      const id = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + '-' + pad(d.getMinutes()) + ' ' + title;
      const folder = path.join(root, id);
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'meeting.json'), JSON.stringify({ version: 1, title, startedAt: d.toISOString(), durationMs: 1800000, status: 'done' }));
      fs.writeFileSync(path.join(folder, 'transcript.md'), '# ' + title + '\\n\\n**You:** We went over the plan for next week and the action items.\\n');
      ids.push(id);
    }
    const log = path.join(app.getPath('userData'), 'connectors-reads.jsonl');
    const tools = ['search_meetings', 'get_transcript', 'get_meeting_notes', 'list_recent_meetings'];
    const make = (bytes, offsetMin) => {
      const lines = [];
      let size = 0;
      for (let i = 0; size < bytes; i++) {
        const tool = tools[i % 4];
        const n = tool === 'search_meetings' ? 5 : tool === 'list_recent_meetings' ? 20 : 1;
        const hashes = [];
        for (let k = 0; k < n; k++) hashes.push(shortHash(ids[(i * 7 + k) % ids.length], salt));
        const line = JSON.stringify({ t: new Date(Date.now() - (offsetMin + i) * 60000 / 4).toISOString(), client: 'claude-code/2.1.319', tool, ids: hashes });
        lines.push(line);
        size += line.length + 1;
      }
      return lines.join('\\n') + '\\n';
    };
    fs.writeFileSync(log + '.old', make(1000 * 1024, 40000));
    fs.writeFileSync(log, make(1000 * 1024, 0));
    return { meetings: ids.length, logBytes: fs.statSync(log).size + fs.statSync(log + '.old').size };
  })()`);
  console.log(`Seeded the test copy: ${seeded.meetings} synthetic meetings, ${(seeded.logBytes / 1048576).toFixed(1)} MB read log.`);
  if (!process.argv.includes('--seconds')) {
    main.close();
    process.exit(0);
  }
}

if (!info.loop) console.warn('Note: UPDRAFT_LOOP_DELAY_LOG=1 was not set for the test copy, so no event-loop numbers. Refreshing anyway.');
await main.eval(`globalThis.__updraftLoopDelay?.reset(); true`);

const page = await Cdp.connect(await target(pagePort, (t) => t.type === 'page' && t.url.endsWith('/static/app.html')));
const logFile = path.join(info.userData, 'connectors-reads.jsonl');
const refresh = `(async () => {
  const dialog = document.getElementById('settings-dialog');
  if (!dialog.open) document.getElementById('open-settings').click();
  const t0 = performance.now();
  document.querySelector('.setnav .nav[data-section="connectors"]').click();
  await window.connectorsApi.view();
  return performance.now() - t0;
})()`;

console.log(`Refreshing the Connectors page every ${every} s for ${seconds} s${touch ? ' (a log line added before each)' : ''}. Dictate in the test copy now.`);
const times = [];
const end = Date.now() + seconds * 1000;
let failures = 0;
while (Date.now() < end) {
  const next = Date.now() + every * 1000;
  if (touch) appendFileSync(logFile, `${JSON.stringify({ t: new Date().toISOString(), client: 'updraft-guard/1', tool: 'search_meetings', ids: [] })}\n`);
  try {
    times.push(await page.eval(refresh));
  } catch {
    failures++;
  }
  await new Promise((r) => setTimeout(r, Math.max(0, next - Date.now())));
}
page.close();

const loop = await main.eval(`globalThis.__updraftLoopDelay ? globalThis.__updraftLoopDelay.snapshot() : null`);
main.close();
const sorted = [...times].sort((a, b) => a - b);
const pct = (p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))].toFixed(0) : '-');
console.log(`Page refreshes: ${times.length} (${failures} failed). Refresh time p50 ${pct(50)} ms, p95 ${pct(95)} ms, max ${pct(100)} ms.`);
if (loop) console.log(`Main event-loop delay over the run: p50 ${loop.p50} ms, p99 ${loop.p99} ms, max ${loop.max} ms (${loop.samples} samples). Per-10 s lines are in main.log ([loop]).`);
