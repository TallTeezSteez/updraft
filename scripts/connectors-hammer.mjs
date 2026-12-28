// Dictation Guard load for Connectors: while you dictate in the tested copy, this calls its Connectors server about
// 5 times a second (a mix of search_meetings and get_transcript) against that copy's own meetings folder.
// Prints counts and timings only, never meeting titles, IDs, query words or text.
//
//   node scripts/connectors-hammer.mjs --setup "<paste from the tray's Copy Claude Code setup>" [--seconds 120] [--rate 5]
//   node scripts/connectors-hammer.mjs --port 47821 --key <key> [--seconds 120] [--rate 5]
//
// Dictation history (the history switch on in the tested copy): --history calls search_dictations and
// list_recent_dictations instead, about once a second (--rate 1), always over the widest range (31 days, most results).
// The answers' text is never printed; only counts and timings.
//
//   node scripts/connectors-hammer.mjs --setup "<copied setup>" --history [--seconds 120] [--rate 1]
//
// To fill the test copy's history first (made-up dictations, written through the real store), start it with
// UPDRAFT_EXPOSE_TEST_HOOKS=1, its own UPDRAFT_USER_DATA_DIR and --inspect=9341, then:
//
//   node scripts/connectors-hammer.mjs --seed-history 30x200 [--main-port 9341]
//
// Clipboard history (the clipboard switch on in the tested copy): --clipboard calls search_clipboard,
// list_recent_clipboard and list_recent_clipboard with the id of the biggest allowed picture (a full-picture fetch), in
// turn, about once a second. Only counts, sizes and timings are printed; never text, ids or pictures.
//
//   node scripts/connectors-hammer.mjs --setup "<copied setup>" --clipboard [--seconds 120] [--rate 1]
//
// A picture at the biggest allowed size goes into the test copy's clipboard history first with (it is also put on the
// test copy's clipboard once, as anything from the phone is):
//
//   node scripts/connectors-hammer.mjs --seed-picture 1250x800 [--main-port 9341]
//
// Forced collision (test copies only: UPDRAFT_EXPOSE_TEST_HOOKS=1, UPDRAFT_USER_DATA_DIR, run from source): for the next
// 20 dictations, the key-down and the key-up each read, decode and shrink that picture at once, with no pacing. Run it,
// dictate 20 times, and it prints how long each step held the main process:
//
//   node scripts/connectors-hammer.mjs --collide [--dictations 20] [--main-port 9341]
//
// The key is never printed. Plain Node, no packages.
import http from 'node:http';

/** Runs one expression in the test copy's main process (its --inspect port) and returns the value. */
async function evaluateInMain(expression) {
  const mainPort = Number(arg('main-port', '9341'));
  const list = await (await fetch(`http://127.0.0.1:${mainPort}/json/list`)).json();
  const ws = new WebSocket(list[0].webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  try {
    return await new Promise((resolve, reject) => {
      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.id !== 1) return;
        if (msg.error || msg.result.exceptionDetails) reject(new Error(msg.error?.message ?? 'evaluation failed'));
        else resolve(msg.result.result.value);
      };
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    });
  } finally {
    ws.close();
  }
}

function percentile(list, q) {
  if (!list.length) return '-';
  const s = [...list].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))].toFixed(1);
}

const NOT_TEST_COPY ='This is not a test copy with test hooks (UPDRAFT_EXPOSE_TEST_HOOKS=1, UPDRAFT_USER_DATA_DIR, run from source). Stopping.';

const pictureSpec = arg('seed-picture');
if (pictureSpec) {
  const m = /^(\d+)x(\d+)$/.exec(pictureSpec);
  if (!m) {
    console.error('Give --seed-picture WIDTHxHEIGHT, for example 1250x800 (1 MP, the most a full-picture fetch reads).');
    process.exit(2);
  }
  const ok = await evaluateInMain(`(() => {
    const t = globalThis.__updraftTest;
    if (!process.env.UPDRAFT_USER_DATA_DIR || !t || !t.seedClipPicture) return null;
    return t.seedClipPicture(${Number(m[1])}, ${Number(m[2])}) ? t.clipPictureSizes() : false;
  })()`);
  if (ok === null) {
    console.error(NOT_TEST_COPY);
    process.exit(2);
  }
  if (ok === false) {
    console.error('The picture could not be added (clipboard history off, or too big).');
    process.exit(1);
  }
  const biggest = ok.sort((a, b) => b.width * b.height - a.width * a.height)[0];
  console.log(`Added a ${m[1]} × ${m[2]} picture. Biggest picture in clipboard history now: ${biggest.width} × ${biggest.height}, ${(biggest.bytes / 1e6).toFixed(2)} MB.`);
  process.exit(0);
}

if (process.argv.includes('--collide')) {
  const dictations = Number(arg('dictations', '20'));
  const started = await evaluateInMain(`(() => {
    const t = globalThis.__updraftTest;
    if (!process.env.UPDRAFT_USER_DATA_DIR || !t || !t.clipCollision) return null;
    return t.clipCollision.start(${dictations});
  })()`);
  if (started === null) {
    console.error(NOT_TEST_COPY);
    process.exit(2);
  }
  if (!started.running) {
    console.error(`Could not start: ${started.problem}`);
    process.exit(1);
  }
  console.log(`Forced collision on. Dictate ${started.target} times now (each key-down and key-up fetches the picture with no pacing)...`);
  let status = started;
  let shown = -1;
  while (status.running) {
    await new Promise((r) => setTimeout(r, 2000));
    status = await evaluateInMain('globalThis.__updraftTest.clipCollision.status()');
    if (status.dictations !== shown) console.log(`  ${status.dictations} of ${status.target} dictations`);
    shown = status.dictations;
  }
  const steps = ['readMs', 'decodeMs', 'shrinkMs'];
  console.log('');
  console.log('| When | Fetches | Step | p50 ms | p95 ms | max ms |');
  console.log('|---|---|---|---|---|---|');
  for (const at of ['down', 'up']) {
    const list = status.fetches.filter((f) => f.at === at);
    for (const step of [...steps, 'total']) {
      const ms = list.map((f) => (step === 'total' ? f.readMs + f.decodeMs + f.shrinkMs : f[step]));
      console.log(`| key-${at} | ${list.length} | ${step} | ${percentile(ms, 0.5)} | ${percentile(ms, 0.95)} | ${ms.length ? Math.max(...ms).toFixed(1) : '-'} |`);
    }
  }
  console.log('');
  console.log(`Dictations: ${status.dictations}. Fetches that failed: ${status.fetches.filter((f) => !f.ok).length}.`);
  process.exit(0);
}

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}

let port = Number(arg('port', '47821'));
let key = arg('key') ?? process.env.UPDRAFT_CONNECTORS_KEY ?? null;
const setup = arg('setup');
if (setup) {
  const p = /http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(setup);
  const k = /Bearer\s+([A-Za-z0-9_-]+)/.exec(setup);
  if (p) port = Number(p[1]);
  if (k) key = k[1];
}
const seconds = Number(arg('seconds', '120'));
const historyMode = process.argv.includes('--history');
const clipboardMode = process.argv.includes('--clipboard');
const rate = Number(arg('rate', historyMode || clipboardMode ? '1' : '5'));

const seedSpec = arg('seed-history');
if (seedSpec) {
  const m = /^(\d+)x(\d+)$/.exec(seedSpec);
  if (!m) {
    console.error('Give --seed-history DAYSxPER_DAY, for example 30x200.');
    process.exit(2);
  }
  const mainPort = Number(arg('main-port', '9341'));
  const list = await (await fetch(`http://127.0.0.1:${mainPort}/json/list`)).json();
  const ws = new WebSocket(list[0].webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  const evaluate = (expression) =>
    new Promise((resolve, reject) => {
      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.id !== 1) return;
        if (msg.error || msg.result.exceptionDetails) reject(new Error(msg.error?.message ?? 'evaluation failed'));
        else resolve(msg.result.result.value);
      };
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    });
  const started = Date.now();
  const saved = await evaluate(`(() => {
    if (!process.env.UPDRAFT_USER_DATA_DIR || !globalThis.__updraftTest || !globalThis.__updraftTest.seedHistory) return -1;
    return globalThis.__updraftTest.seedHistory(${Number(m[1])}, ${Number(m[2])});
  })()`);
  ws.close();
  if (saved < 0) {
    console.error('This is not a test copy with test hooks (UPDRAFT_EXPOSE_TEST_HOOKS=1 and UPDRAFT_USER_DATA_DIR). Stopping.');
    process.exit(2);
  }
  console.log(`Seeded the test copy's history: ${saved} made-up dictations in ${((Date.now() - started) / 1000).toFixed(1)} s.`);
  if (!historyMode) process.exit(0);
}

if (!key || !Number.isInteger(port)) {
  console.error('Give --setup "<copied setup>" or --port and --key (or UPDRAFT_CONNECTORS_KEY).');
  process.exit(2);
}

// Common words, so searches do real work in any meetings folder. They're not printed.
const WORDS = ['the', 'and', 'meeting', 'we', 'action', 'next', 'week', 'yes', 'think', 'thanks', 'today', 'plan'];
let rpcId = 1;

function rpc(method, params) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params });
  const started = process.hrtime.bigint();
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'User-Agent': 'updraft-hammer/1' }, timeout: 15_000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const ms = Number(process.hrtime.bigint() - started) / 1e6;
          let json = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode, ms, json, bytes: chunks.reduce((n, c) => n + c.length, 0) });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve({ status: 0, ms: Number(process.hrtime.bigint() - started) / 1e6, json: null, bytes: 0 }));
    req.end(body);
  });
}

const toolText = (r) => {
  try {
    return JSON.parse(r.json.result.content[0].text);
  } catch {
    return null;
  }
};

const pct = (list, q) => {
  if (!list.length) return '-';
  const s = [...list].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))].toFixed(1);
};

if (clipboardMode) {
  const listed = await rpc('tools/list', {});
  if (listed.status !== 200) {
    console.error(`Connectors answered HTTP ${listed.status}. Is it on in the tested copy, and is the key current?`);
    process.exit(1);
  }
  const names = (listed.json?.result?.tools ?? []).map((t) => t.name);
  if (!names.includes('search_clipboard')) {
    console.error('The clipboard tools are not listed. Turn on the clipboard switch (connectorsClipboardEnabled) in the tested copy.');
    process.exit(1);
  }
  const day = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const now = new Date();
  const range = { from: day(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 30).getTime()), to: day(now.getTime()) };
  // The biggest picture the tool will fetch in full (the tool's own size note says which are too big). Never printed.
  const pictures = await rpc('tools/call', { name: 'list_recent_clipboard', arguments: { ...range, kind: 'image', limit: 50 } });
  const allowed = (toolText(pictures)?.items ?? []).filter((i) => i.image && !/too big/.test(i.picture ?? ''));
  allowed.sort((a, b) => b.image.width * b.image.height - a.image.width * a.image.height);
  const pictureId = allowed[0]?.id ?? null;
  console.log(`Clipboard tools on port ${port}. Biggest picture to fetch: ${allowed[0] ? `${allowed[0].image.width} × ${allowed[0].image.height}, ${(allowed[0].image.bytes / 1e6).toFixed(2)} MB` : 'none (copy one, or use --seed-picture)'}. Running ${seconds} s at ${rate} calls/s...`);
  const kinds = ['search_clipboard', 'list_recent_clipboard', ...(pictureId ? ['picture'] : [])];
  const stats = Object.fromEntries(kinds.map((k) => [k, []]));
  const counts = { items: 0, pictures: 0, bytes: 0, tryAgain: 0, otherErrors: 0, http: 0 };
  const end = Date.now() + seconds * 1000;
  const inFlight = new Set();
  let n = 0;
  while (Date.now() < end) {
    const kind = kinds[n % kinds.length];
    const call =
      kind === 'search_clipboard'
        ? { name: kind, arguments: { query: ['the', 'http', 'a', 'png', 'and'][n % 5], ...range, limit: 20 } }
        : kind === 'list_recent_clipboard'
          ? { name: kind, arguments: { ...range, limit: 50 } }
          : { name: 'list_recent_clipboard', arguments: { id: pictureId } };
    const p = rpc('tools/call', call).then((r) => {
      stats[kind].push(r.ms);
      counts.bytes += r.bytes;
      if (r.status !== 200) counts.http++;
      else if (r.json?.result?.isError) {
        const msg = r.json.result.content?.[0]?.text ?? '';
        if (/try again in a moment/i.test(msg)) counts.tryAgain++;
        else counts.otherErrors++;
      } else {
        counts.items += toolText(r)?.items?.length ?? 0;
        counts.pictures += (r.json.result.content ?? []).filter((c) => c.type === 'image').length;
      }
      inFlight.delete(p);
    });
    inFlight.add(p);
    n++;
    await new Promise((r) => setTimeout(r, 1000 / rate));
  }
  await Promise.all(inFlight);
  console.log('');
  console.log('| Call | Calls | p50 ms | p95 ms | max ms |');
  console.log('|---|---|---|---|---|');
  for (const [k, list] of Object.entries(stats)) console.log(`| ${k} | ${list.length} | ${pct(list, 0.5)} | ${pct(list, 0.95)} | ${list.length ? Math.max(...list).toFixed(1) : '-'} |`);
  console.log('');
  console.log(`Total calls: ${n}. Items returned: ${counts.items}. Pictures returned: ${counts.pictures}. Bytes received: ${counts.bytes}. "Try again": ${counts.tryAgain}. Other tool errors: ${counts.otherErrors}. HTTP failures: ${counts.http}.`);
  process.exit(0);
}

if (historyMode) {
  const listed = await rpc('tools/list', {});
  if (listed.status !== 200) {
    console.error(`Connectors answered HTTP ${listed.status}. Is it on in the tested copy, and is the key current?`);
    process.exit(1);
  }
  const names = (listed.json?.result?.tools ?? []).map((t) => t.name);
  if (!names.includes('search_dictations')) {
    console.error('The history tools are not listed. Turn on the history switch (connectorsHistoryEnabled) in the tested copy.');
    process.exit(1);
  }
  const day = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const now = new Date();
  const range = { from: day(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 30).getTime()), to: day(now.getTime()) };
  console.log(`History tools on port ${port}. Running ${seconds} s at ${rate} calls/s over 31 days...`);
  const stats = { search_dictations: [], list_recent_dictations: [] };
  const counts = { returned: 0, tryAgain: 0, changed: 0, otherErrors: 0, http: 0 };
  const end = Date.now() + seconds * 1000;
  const inFlight = new Set();
  let n = 0;
  while (Date.now() < end) {
    const name = n % 2 === 0 ? 'search_dictations' : 'list_recent_dictations';
    const args = name === 'search_dictations' ? { query: WORDS[n % WORDS.length], ...range, limit: 20 } : { ...range, limit: 50 };
    const p = rpc('tools/call', { name, arguments: args }).then((r) => {
      stats[name].push(r.ms);
      if (r.status !== 200) counts.http++;
      else if (r.json?.result?.isError) {
        const msg = r.json.result.content?.[0]?.text ?? '';
        if (/try again in a moment/i.test(msg)) counts.tryAgain++;
        else if (/history changed/i.test(msg)) counts.changed++;
        else counts.otherErrors++;
      } else counts.returned += toolText(r)?.dictations?.length ?? 0;
      inFlight.delete(p);
    });
    inFlight.add(p);
    n++;
    await new Promise((r) => setTimeout(r, 1000 / rate));
  }
  await Promise.all(inFlight);
  console.log('');
  console.log('| Tool | Calls | p50 ms | p95 ms | max ms |');
  console.log('|---|---|---|---|---|');
  for (const [tool, list] of Object.entries(stats)) console.log(`| ${tool} | ${list.length} | ${pct(list, 0.5)} | ${pct(list, 0.95)} | ${list.length ? Math.max(...list).toFixed(1) : '-'} |`);
  console.log('');
  console.log(`Total calls: ${n}. Dictations returned: ${counts.returned}. "Try again": ${counts.tryAgain}. "Changed": ${counts.changed}. Other tool errors: ${counts.otherErrors}. HTTP failures: ${counts.http}.`);
  process.exit(0);
}

const first = await rpc('tools/call', { name: 'list_recent_meetings', arguments: { limit: 50 } });
if (first.status !== 200) {
  console.error(`Connectors answered HTTP ${first.status}. Is it on in the tested copy, and is the key current?`);
  process.exit(1);
}
const ids = (toolText(first)?.meetings ?? []).filter((m) => m.transcript === 'yes').map((m) => m.id);
console.log(`Connectors on port ${port}: ${ids.length} meetings with a transcript. Running ${seconds} s at ${rate} calls/s...`);

const stats = { search: [], transcript: [] };
const failures = { http: 0, toolError: 0 };
let bytes = 0;
const end = Date.now() + seconds * 1000;
const inFlight = new Set();
let n = 0;
while (Date.now() < end) {
  const isSearch = !ids.length || n % 2 === 0;
  const p = (isSearch
    ? rpc('tools/call', { name: 'search_meetings', arguments: { query: WORDS[n % WORDS.length], limit: 10 } })
    : rpc('tools/call', { name: 'get_transcript', arguments: { id: ids[n % ids.length] } })
  ).then((r) => {
    bytes += r.bytes;
    if (r.status !== 200) failures.http++;
    else if (r.json?.result?.isError) failures.toolError++;
    (isSearch ? stats.search : stats.transcript).push(r.ms);
    inFlight.delete(p);
  });
  inFlight.add(p);
  n++;
  await new Promise((r) => setTimeout(r, 1000 / rate));
}
await Promise.all(inFlight);

console.log('');
console.log('| Tool | Calls | p50 ms | p95 ms | max ms |');
console.log('|---|---|---|---|---|');
for (const [name, list] of Object.entries(stats)) console.log(`| ${name} | ${list.length} | ${pct(list, 0.5)} | ${pct(list, 0.95)} | ${list.length ? Math.max(...list).toFixed(1) : '-'} |`);
console.log('');
console.log(`Total calls: ${n}. HTTP failures: ${failures.http}. Tool errors: ${failures.toolError}. Bytes received: ${bytes}.`);
