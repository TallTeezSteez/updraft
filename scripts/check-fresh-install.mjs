// Starts a built app the way a brand-new install would be: no settings, no history, no recordings, no Claude key, and a
// new home folder, so nothing of yours can be found. Then asks the running app what it has.
//   node scripts/check-fresh-install.mjs <the app's program>
//
// Everything goes to a throwaway folder and an empty Keychain entry. Your real data isn't touched. It presses no keys.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const program = process.argv[2];
if (!program || !existsSync(program)) {
  console.error('Say which program: node scripts/check-fresh-install.mjs release/mac-arm64/Updraft.app/Contents/MacOS/Updraft');
  process.exit(2);
}
const PORT = 9347;
const home = mkdtempSync(path.join(os.tmpdir(), 'updraft-fresh-'));
const data = path.join(home, 'app-data');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const env = {
  ...process.env,
  HOME: home,
  // Windows finds Documents through the real profile, and a clean test machine has nothing in it anyway.
  ...(process.platform === 'win32' ? {} : { USERPROFILE: home }),
  UPDRAFT_USER_DATA_DIR: data,
  UPDRAFT_MEETINGS_DIR: path.join(home, 'meetings'),
  UPDRAFT_TEST_PASTEBOARD: 'updraft-fresh-test',
  UPDRAFT_KEYCHAIN_SERVICE: 'Updraft TEST fresh install',
};
delete env.ANTHROPIC_API_KEY;
// The one setting that isn't a new install's: this test leaves your microphone closed.
mkdirSync(data, { recursive: true });
writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ keepMicWarm: false }));
const child = spawn(program, [`--remote-debugging-port=${PORT}`, ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : [])], { env, stdio: 'ignore', cwd: path.dirname(program) });

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -> ${detail}` : ''}`);
};

let exitedWith = null;
child.on('exit', (code) => (exitedWith = code));
let lastPages = 'no answer from the app';

async function mainPage() {
  for (let i = 0; i < 180 && exitedWith === null; i++) {
    await sleep(500);
    // On Windows Updraft starts in the tray. Starting it again is what opens its window, as a Start menu click would.
    if (i === 30 && process.platform === 'win32') spawn(program, [], { env, stdio: 'ignore', cwd: path.dirname(program) });
    try {
      const pages = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      lastPages = pages.map((p) => `${p.type} ${p.url.split('/').pop()}`).join(', ') || 'no pages';
      const page = pages.find((p) => p.type === 'page' && /app\.html/.test(p.url));
      if (page) return page;
    } catch {
      // Still starting.
    }
  }
  return null;
}

try {
  const page = await mainPage();
  check('a new install opens its window when asked', Boolean(page), page ? '' : `exit ${exitedWith}; ${lastPages}`);
  if (!page) {
    const log = path.join(data, 'logs', 'main.log');
    if (existsSync(log)) console.log(readFileSync(log, 'utf8').split('\n').slice(-25).join('\n'));
  }
  if (page) {
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });
    let id = 0;
    const ask = (expression) =>
      new Promise((resolve) => {
        const n = ++id;
        const listener = (m) => {
          const reply = JSON.parse(m.data);
          if (reply.id !== n) return;
          socket.removeEventListener('message', listener);
          resolve(reply.result?.result?.value);
        };
        socket.addEventListener('message', listener);
        socket.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
      });
    await sleep(3000);
    const seen = JSON.parse(await ask(`(async () => JSON.stringify({
      key: (await window.appApi.status()).keySource,
      keyBox: document.getElementById('api-key').value,
      saved: await window.settingsApi.get().then((s) => Object.keys(s).filter((k) => /api.?key|anthropic|secret|token/i.test(k) && s[k])),
      meetings: (await window.meetingsApi.list()).length,
      clips: (await window.clipboardApi.view()).items.length,
    }))()`) ?? '{}');
    check('it has no Claude key', seen.key === 'none', String(seen.key));
    check('the key box is empty, ready for its own key', seen.keyBox === '');
    check('no key in its settings', seen.saved?.length === 0, seen.saved?.join());
    check('no meetings', seen.meetings === 0, String(seen.meetings));
    check('no clipboard history', seen.clips === 0, String(seen.clips));
    socket.close();
  }
  const files = existsSync(data) ? readdirSync(data, { recursive: true }).map(String) : [];
  const history = files.filter((f) => /^history[\\/].+/.test(f));
  check('no dictation history', history.length === 0, history.join());
  const settings = path.join(data, 'settings.json');
  const text = existsSync(settings) ? readFileSync(settings, 'utf8') : '';
  check('nothing like a key in settings.json', !/sk-ant-/.test(text));
} finally {
  child.kill();
  await sleep(2000);
  try {
    child.kill('SIGKILL');
  } catch {
    // Already gone.
  }
  rmSync(home, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'A new install starts empty and asks for its own key.');
process.exit(failed ? 1 : 0);
