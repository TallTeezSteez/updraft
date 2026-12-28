// Starts a throwaway test copy of Updraft and checks its main window through Chrome's debugging protocol.
//
//   npm run build && node scripts/smoke-test.mjs
//
// Your real Updraft is never touched: the test copy gets its own settings, history, logs, meetings folder and
// speech-engine copy under %TEMP%\updraft-smoke, and no Claude key (ANTHROPIC_API_KEY is removed for it).
// It keeps the microphone closed, never asks to record meetings, never pastes, and uses hotkeys you are
// unlikely to press. Nothing plays out loud. The folder is wiped at the start of each run (except the
// speech-engine copy, which is only refreshed from yours by reading it).
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dotPiece } from './data-folders.mjs';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.join(os.tmpdir(), 'updraft-smoke');
const userData = path.join(root, 'user-data');
const meetingsDir = path.join(root, 'meetings');
// SMOKE_WHISPER_DIR: use this speech-engine folder instead (e.g. an empty one, to prove the installed app falls back
// to the engine it bundles). Otherwise a copy of yours, made by reading it.
const whisperDir = process.env.SMOKE_WHISPER_DIR ?? path.join(root, 'whisper');
// SMOKE_EXE: test a packaged Updraft.exe (a throwaway copy of release\win-unpacked) instead of the development build.
const packagedExe = process.env.SMOKE_EXE ?? null;
const realWhisper = dotPiece('whisper');
const isMac = process.platform === 'darwin';
const electron = isMac
  ? path.join(repo, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
  : path.join(repo, 'node_modules', 'electron', 'dist', 'electron.exe');
const MAIN_PORT = 9341;
const PAGE_PORT = 9342;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Test folders ----
for (const dir of [userData, meetingsDir]) rmSync(dir, { recursive: true, force: true });
mkdirSync(userData, { recursive: true });
mkdirSync(meetingsDir, { recursive: true });
if (isMac && !process.env.SMOKE_WHISPER_DIR && !existsSync(path.join(whisperDir, 'metal'))) {
  // Quick copies that share space on disk, and only read the originals. The real install is never changed.
  mkdirSync(whisperDir, { recursive: true });
  for (const part of ['metal', 'models', 'vad']) {
    const r = spawnSync('cp', ['-cR', path.join(realWhisper, part), path.join(whisperDir, part)], { stdio: 'ignore' });
    if (r.status !== 0) throw new Error(`could not copy the speech engine (${part})`);
  }
}
if (!isMac && !process.env.SMOKE_WHISPER_DIR && !existsSync(path.join(whisperDir, 'cpu'))) {
  // robocopy only reads the source. Exit codes below 8 mean success.
  const r = spawnSync('robocopy', [realWhisper, whisperDir, '/E', '/XD', 'downloads', '/NFL', '/NDL', '/NJH', '/NJS'], { stdio: 'ignore' });
  if (r.status === null || r.status >= 8) throw new Error(`could not copy the speech engine (robocopy ${r.status})`);
}
if (!process.env.SMOKE_WHISPER_DIR) {
  // A second model in the test copy's own speech folder, so "Compare other models on this PC" has one to try: the
  // small base.en the installer bundles (copied from the last build, into the test folder only).
  const models = path.join(whisperDir, 'models');
  rmSync(path.join(models, 'ggml-smoke-dummy.bin'), { force: true });
  const baseEn = path.join(repo, 'release', 'win-unpacked', 'resources', 'whisper', 'models', 'ggml-base.en.bin');
  if (!existsSync(path.join(models, 'ggml-base.en.bin')) && existsSync(baseEn)) copyFileSync(baseEn, path.join(models, 'ggml-base.en.bin'));
}

writeFileSync(
  path.join(userData, 'settings.json'),
  JSON.stringify({
    // Not Updraft's default (RCtrl+F13): your own Updraft may be running, and in use, while the test copy runs.
    hotkey: 'Ctrl+Alt+Shift+F15',
    meetingHotkey: 'Ctrl+Alt+Shift+F14',
    keepMicWarm: false,
    meetingDetection: false,
    launchAtLogin: false,
    pasteEnabled: false,
    ...JSON.parse(process.env.SMOKE_SETTINGS ?? '{}'),
  }),
);

/** Two finished meetings, so the Meetings page and Home have something to show. */
function seedMeeting(name, meta, transcript, notes) {
  const folder = path.join(meetingsDir, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'meeting.json'), JSON.stringify(meta, null, 2));
  if (transcript) writeFileSync(path.join(folder, 'transcript.md'), transcript);
  if (notes) writeFileSync(path.join(folder, 'notes.md'), notes);
}
const baseMeta = {
  version: 1, defaultTitle: false, app: 'Teams', endedAt: null, sampleRate: 16000, error: null, recovered: false,
  audioDeleted: true, tracks: { you: true, them: true }, micLabel: 'Test mic',
};
seedMeeting(
  '2026-11-03 09-30 Install team sync',
  { ...baseMeta, title: 'Install team sync', startedAt: '2026-11-03T09:30:00.000Z', durationMs: 24 * 60_000, status: 'done' },
  '# Install team sync\n\n**Date:** Tuesday\n\n> note\n\n**You** (00:00:01): Let us start with Thursday.\n\n**Them** (00:00:05): Everything is here except the coil.\n',
  '# Install team sync\n\n**Date:** Tuesday\n\n## Summary\n\nWe went over the installs.\n\n## Decisions\n\n- Keep Thursday\n\n## Action items\n\n- [ ] Check the coil — **Owner:** You\n',
);
// Kept audio and exact line times for "Install team sync", so its transcript lines have play buttons.
// Two 8-second tracks of quiet tones, written straight to WAV files. (The test copy is muted: nothing plays aloud.)
{
  const folder = path.join(meetingsDir, '2026-11-03 09-30 Install team sync');
  const meta = JSON.parse(readFileSync(path.join(folder, 'meeting.json'), 'utf8'));
  writeFileSync(path.join(folder, 'meeting.json'), JSON.stringify({ ...meta, audioDeleted: false, endedAt: new Date(Date.now() - 3600_000).toISOString() }, null, 2));
  mkdirSync(path.join(folder, 'audio'), { recursive: true });
  const wav = (hz, seconds) => {
    const n = 16000 * seconds;
    const b = Buffer.alloc(44 + n * 2);
    b.write('RIFF', 0, 'ascii'); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8, 'ascii'); b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
    b.write('data', 36, 'ascii'); b.writeUInt32LE(n * 2, 40);
    for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / 16000) * 2000), 44 + i * 2);
    return b;
  };
  writeFileSync(path.join(folder, 'audio', 'you-0001.wav'), wav(440, 8));
  writeFileSync(path.join(folder, 'audio', 'them-0001.wav'), wav(330, 8));
  writeFileSync(
    path.join(folder, 'transcript.json'),
    JSON.stringify({ version: 1, rows: [{ track: 'you', start: 1, end: 3.2, text: 'Let us start with Thursday.' }, { track: 'them', start: 5, end: 7.5, text: 'Everything is here except the coil.' }] }),
  );
}
seedMeeting(
  '2026-11-02 13-00 Vendor check-in',
  { ...baseMeta, title: 'Vendor check-in', startedAt: '2026-11-02T13:00:00.000Z', durationMs: 41 * 60_000, status: 'notes-failed', error: 'Notes not written. No key.' },
  '# Vendor check-in\n\n**You** (00:00:01): Lead times look the same.\n',
  null,
);

// Live dictation: its files come from SMOKE_LIVE_DIR (a folder made by `npm run setup:live`, read only) if given;
// otherwise an empty folder, so the test copy falls back to Whisper pieces. A sentence for it to hear is written
// straight to a WAV file by Windows' offline voice (nothing is played aloud).
const liveDir = process.env.SMOKE_LIVE_DIR ?? path.join(root, 'live');
mkdirSync(liveDir, { recursive: true });
const liveWav = path.join(root, 'live-test.wav');
const LIVE_SENTENCE = 'Please call the supplier about the new thermostat on Thursday morning.';
/** Mac: the same test speech from the built-in voice, written to a file. Nothing is played aloud. */
const sayToWav = (text, file) => spawnSync('say', ['-o', file, '--file-format=WAVE', '--data-format=LEI16@16000', text], { stdio: 'ignore' });
if (isMac && !existsSync(liveWav)) sayToWav(LIVE_SENTENCE, liveWav);
if (!existsSync(liveWav)) {
  const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ` +
    `$f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono); ` +
    `$s.SetOutputToWaveFile('${liveWav}', $f); $s.Speak('${LIVE_SENTENCE}'); $s.SetOutputToNull(); $s.Dispose()`;
  if (!isMac) spawnSync('powershell', ['-NoProfile', '-Command', ps], { stdio: 'ignore' });
}

// A test meeting where only You speak (about 30 s, pauses between sentences), recorded later through the real
// meeting pipeline in place of the microphone. Written straight to a WAV file; nothing is played aloud.
const youOnlyWav = path.join(root, 'you-only.wav');
if (!existsSync(youOnlyWav)) {
  const sentences = [
    'Thanks everyone for joining the install review this morning.',
    'The thermostat for the Miller job arrives on Thursday.',
    'I will call the supplier about the coil this afternoon.',
    'Let us keep Friday free for the second crew.',
    'That is everything from me, see you next week.',
  ];
  if (isMac) sayToWav(sentences.join(' [[slnc 2500]] '), youOnlyWav);
  const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ` +
    `$f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono); ` +
    `$p = New-Object System.Speech.Synthesis.PromptBuilder; ` +
    sentences.map((t) => `$p.AppendText('${t}'); $p.AppendBreak([TimeSpan]::FromSeconds(2.5)); `).join('') +
    `$s.SetOutputToWaveFile('${youOnlyWav}', $f); $s.Speak($p); $s.SetOutputToNull(); $s.Dispose()`;
  if (isMac) sayToWav(sentences.join(' [[slnc 2500]] '), youOnlyWav);
  else spawnSync('powershell', ['-NoProfile', '-Command', ps], { stdio: 'ignore' });
}

// ---- Start the test copy ----
const env = {
  ...process.env,
  UPDRAFT_USER_DATA_DIR: userData,
  UPDRAFT_MEETINGS_DIR: meetingsDir,
  UPDRAFT_WHISPER_DIR: whisperDir,
  UPDRAFT_LIVE_DIR: liveDir,
  UPDRAFT_EXPOSE_TEST_HOOKS: '1',
  // Clipboard history uses an in-memory test clipboard: the test copy never reads or writes your real clipboard.
  UPDRAFT_TEST_CLIPBOARD: '1',
  SMOKE_LIVE_WAV: liveWav,
  SMOKE_YOU_ONLY_WAV: youOnlyWav,
  SMOKE_LIVE_SENTENCE: LIVE_SENTENCE,
};
// Speaker labels' check (optional): SMOKE_SPEAKERS_WAV and SMOKE_SPEAKERS_REF are passed through from the caller.
delete env.ANTHROPIC_API_KEY;
delete env.ELECTRON_RUN_AS_NODE;
// On a Mac, a throwaway key stands in for your Keychain: an installed copy would otherwise ask for it on your screen.
const debugArgs = [`--inspect=${MAIN_PORT}`, `--remote-debugging-port=${PAGE_PORT}`, '--meetings', ...(isMac ? ['--use-mock-keychain'] : [])];
const child = packagedExe
  ? spawn(packagedExe, debugArgs, { cwd: path.dirname(packagedExe), env, stdio: ['ignore', 'pipe', 'pipe'] })
  : spawn(electron, ['.', ...debugArgs], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
child.stdout.on('data', (d) => (output += d));
child.stderr.on('data', (d) => (output += d));
let exited = false;
child.on('exit', () => (exited = true));

/** Minimal Chrome DevTools Protocol client. */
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
    this.listeners = [];
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) for (const l of this.listeners) l(msg);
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

async function target(port, match, timeoutMs = 40_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (exited) throw new Error(`the test copy exited early:\n${output}`);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const t = list.find(match);
      if (t) return t.webSocketDebuggerUrl;
    } catch {
      // not listening yet
    }
    await sleep(300);
  }
  throw new Error(`no debugging target on port ${port}`);
}

const results = [];
const pageErrors = [];
let page;
let main;
try {
  page = await Cdp.connect(await target(PAGE_PORT, (t) => t.type === 'page' && t.url.endsWith('/static/app.html')));
  page.listeners.push((msg) => {
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      const where = (d.stackTrace?.callFrames ?? []).slice(0, 4).map((f) => `${f.functionName || '?'} ${f.url.split('/').pop()}:${f.lineNumber + 1}`).join(' < ');
      pageErrors.push(`${d.exception?.description ?? d.text}${where ? ` (at ${where})` : ''}`);
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') pageErrors.push(`${msg.params.args.map((a) => a.value ?? a.description).join(' ')} [console.error at ${(msg.params.stackTrace?.callFrames ?? []).slice(0, 4).map((f) => `${f.functionName || '?'} ${f.url.split('/').pop()}:${f.lineNumber + 1}`).join(' < ')}]`);
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error' && !/favicon/.test(msg.params.entry.url ?? '')) pageErrors.push(`${msg.params.entry.text} ${msg.params.entry.url ?? ''} [${msg.params.entry.source}]`);
  });
  await page.send('Runtime.enable');
  await page.send('Log.enable');
  // Mute every window of the test copy (and any it opens) before anything can play: nothing is heard.
  // And don't let Chromium hold back its pages while they're covered by your own windows: the test copy runs
  // behind whatever you're doing, and a covered window can delay events such as a dialog closing.
  main = await Cdp.connect(await target(MAIN_PORT, () => true, 5000));
  await main.eval(`(() => {
    const { app, BrowserWindow } = process.mainModule.require('electron');
    const prepare = (w) => { w.webContents.setAudioMuted(true); w.webContents.setBackgroundThrottling(false); };
    for (const w of BrowserWindow.getAllWindows()) prepare(w);
    app.on('browser-window-created', (_e, w) => prepare(w));
    return true;
  })()`);
  main.close();
  main = null;
  // Wait for the page script to finish starting up (it shows a page once it has its settings).
  for (let i = 0; i < 100; i++) {
    if (await page.eval(`!!document.querySelector('.content > .page:not([hidden])')`)) break;
    await sleep(200);
  }
  const { forThisSystem } = await import('./smoke-mac.mjs');
  // SMOKE_ONLY=<text>: run only the checks whose names match, while working on them.
  const wanted = (check) => !process.env.SMOKE_ONLY || new RegExp(process.env.SMOKE_ONLY, 'i').test(check.name);
  const loaded = await import(`./smoke-checks.mjs?${Date.now()}`);
  const checks = loaded.checks.filter(wanted);
  const mainChecks = (loaded.mainChecks ?? []).filter(wanted);
  for (const check of checks) {
    try {
      const value = await page.eval(`(async () => { ${forThisSystem(check.run)} })()`);
      results.push({ name: check.name, ok: value === true, detail: value === true ? '' : String(value) });
    } catch (err) {
      results.push({ name: check.name, ok: false, detail: err.message });
    }
  }
  // Checks of other windows (the pill), run in the main process.
  main = await Cdp.connect(await target(MAIN_PORT, () => true, 5000));
  for (const check of mainChecks) {
    try {
      const value = await main.eval(`(async () => { const electron = process.mainModule.require('electron'); ${forThisSystem(check.run)} })()`);
      results.push({ name: check.name, ok: value === true, detail: value === true ? '' : String(value) });
    } catch (err) {
      results.push({ name: check.name, ok: false, detail: err.message });
    }
  }
  main.close();
  main = null;
  // SMOKE_SHOTS=<folder>: a picture of each page of the test copy's window (test data only), for a look by eye.
  if (process.env.SMOKE_SHOTS) {
    mkdirSync(process.env.SMOKE_SHOTS, { recursive: true });
    const shots = JSON.parse(process.env.SMOKE_SHOT_LIST ?? '[]');
    const pages = shots.length ? shots : await page.eval(`[...document.querySelectorAll('.navlist .nav')].map((b) => b.dataset.page)`);
    for (const shot of pages) {
      // An entry is a page name, or "name:js" to run some page code first.
      const [name, ...code] = String(shot).split(':');
      await page.eval(`(async () => { document.querySelector('.navlist .nav[data-page="${name.split('-')[0]}"]')?.click(); ${code.join(':')} })()`).catch(() => {});
      await sleep(400);
      const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(path.join(process.env.SMOKE_SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
    }
  }
} catch (err) {
  results.push({ name: 'start the test copy', ok: false, detail: err.message });
} finally {
  page?.close();
  // Quit through the app itself, so the helper and speech engine shut down the normal way.
  try {
    main = await Cdp.connect(await target(MAIN_PORT, () => true, 5000));
    await main.eval(`process.mainModule.require('electron').app.quit()`).catch(() => {});
    main.close();
  } catch {
    // fall through to the hard stop below
  }
  for (let i = 0; i < 60 && !exited; i++) await sleep(250);
  if (!exited) {
    if (isMac) child.kill('SIGKILL');
    else spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    results.push({ name: 'quits cleanly', ok: false, detail: 'had to be stopped' });
  } else results.push({ name: 'quits cleanly', ok: true, detail: '' });
}

results.push({ name: 'no errors in the window', ok: pageErrors.length === 0, detail: pageErrors.join('\n') });
const logFile = path.join(userData, 'logs', 'main.log');
const log = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
const badLog = log.split(/\r?\n/).filter((l) => /uncaught|unhandled|TypeError|ReferenceError|is not a function/i.test(l));
results.push({ name: 'no crashes in the log', ok: badLog.length === 0, detail: badLog.join('\n') });

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `\n      ${r.detail.replace(/\n/g, '\n      ')}` : ''}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed. Test copy: ${root}`);
process.exit(failed ? 1 : 0);
