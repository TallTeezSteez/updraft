// Starts Updraft the way you do on a Mac (macOS opens it, with the real clipboard code and no test hooks), in a throwaway
// data folder, and checks it finished starting. The page checks use a fake clipboard, so they can't catch a failure here.
// It presses no keys and opens no microphone. It uses a private test clipboard and a Keychain entry that doesn't exist.
//   node scripts/smoke-mac-start.mjs            after npm run build
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = path.join(repo, 'node_modules', 'electron', 'dist', 'Electron.app');
const data = mkdtempSync(path.join(os.tmpdir(), 'updraft-start-'));
const log = path.join(data, 'logs', 'main.log');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -> ${detail}` : ''}`);
};
const output = (command, args) => {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return '';
  }
};
const copies = () => output('ps', ['-eo', 'pid=,command=']).split('\n').filter((l) => l.includes('MacOS/Electron') && !l.includes('Helper')).map((l) => Number(l.trim().split(' ')[0]));

mkdirSync(data, { recursive: true });
writeFileSync(path.join(data, 'settings.json'), JSON.stringify({
  keepMicWarm: false, historyEnabled: false, clipboardEnabled: false, meetingDetection: false, meetingLiveTranscript: false,
  liveDictation: false, windowTransparency: 40, hotkey: 'Ctrl+Alt+Shift+F15', meetingHotkey: 'Ctrl+Alt+Shift+F14',
}));
const before = new Set(copies());
const windowsNow = () => output('/usr/bin/env', ['aerospace', 'list-windows', '--all', '--format', '%{window-id}|%{app-name}|%{window-title}|%{workspace}|%{window-layout}']).split('\n').filter(Boolean);
// Windows that exist now aren't this test's: your own running Updraft looks the same from outside.
const windowsBefore = new Set(windowsNow().map((l) => l.split('|')[0]));
const env = {
  UPDRAFT_USER_DATA_DIR: data,
  UPDRAFT_MEETINGS_DIR: path.join(data, 'meetings'),
  UPDRAFT_TEST_PASTEBOARD: 'updraft-start-test',
  UPDRAFT_KEYCHAIN_SERVICE: 'Updraft TEST nothing here',
};
spawnSync('open', ['-n', ...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`]), app, '--args', repo]);

const read = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');
for (let i = 0; i < 80 && !/\[main\] helper ready/.test(read()); i++) await sleep(250);
await sleep(2000);
const text = read();
check('startup reaches the keyboard helper', /\[main\] helper ready/.test(text));
check('the real Mac clipboard code runs', /\(Mac clipboard\)/.test(text));
check('no errors in the log', !/ERROR|Unhandled|startup failed/.test(text), (text.match(/.*(ERROR|Unhandled|startup failed).*/) ?? [''])[0].slice(0, 200));

// AeroSpace, if you use it, lists every window it manages: a read-only way to see the window from outside the app.
const line = windowsNow().find((l) => !windowsBefore.has(l.split('|')[0]) && /^\d+\|(Electron|Updraft)\|Updraft\|/.test(l));
if (output('/usr/bin/env', ['aerospace', '--version'])) {
  check('AeroSpace sees the new window', Boolean(line), line ?? '');
  if (line) {
    const [, , , workspace, layout] = line.split('|');
    const here = output('/usr/bin/env', ['aerospace', 'list-workspaces', '--focused']).trim();
    check('it is on the workspace in front', workspace === here, `workspace ${workspace}, in front ${here}`);
    console.log(`INFO  AeroSpace layout: ${layout}`);
  }
}
const front = output('lsappinfo', ['info', '-only', 'name', output('lsappinfo', ['front']).trim()]);
// Reported, not judged: this script may be run from the background, and macOS can refuse to let such a launch take over
// from the app you're using. Only a start from the app in front, or a menu bar or Dock click, shows the real behavior.
console.log(`INFO  app in front: ${front.split('\n')[0].trim()}`);

const mine = copies().filter((pid) => !before.has(pid));
for (const pid of mine) process.kill(pid, 'SIGTERM');
for (let i = 0; i < 40 && copies().some((pid) => mine.includes(pid)); i++) await sleep(250);
check('it quits', !copies().some((pid) => mine.includes(pid)));
rmSync(data, { recursive: true, force: true });
console.log(results.every(Boolean) ? 'ALL PASSED' : 'SOME FAILED');
process.exit(results.every(Boolean) ? 0 : 1);
