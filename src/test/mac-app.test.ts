import assert from 'node:assert/strict';
import { spawnSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { realClipboard } from '../main/clipboard/setup';
import { checkShortcut } from '../main/clipboard/shortcuts';
import { meetingAppFor } from '../main/meetings/detector';
import { darwinRelease, hasAudioTap, hasLiveEngine, macLimits } from '../main/platform/mac/features';
import { ComputerAudio, launchTap, peakOfPcm, SILENCE_WARNING_MS } from '../main/platform/mac/system-audio';
import type { Helper } from '../main/helper';
import { AT_LOGIN_ARG, LOGIN_LABEL, loginAgentFile, loginAgentPlist, setLoginAgent } from '../main/platform/mac/login-item';
import { macSyncedFolderService } from '../main/platform/mac/synced-folders';
import { isTerminal } from '../main/selection';
import { hotkeyName, localizeText } from '../shared/platform-words';
import { appKind } from '../shared/style';

test('Mac wording swaps what does not apply, and Windows text is untouched', () => {
  const cases: [string, string][] = [
    ['Stays on this PC.', 'Stays on this Mac.'],
    ['Move to another PC', 'Move to another Mac'],
    ['Start with Windows', 'Open at Login'],
    ['Opens quietly in the tray when you sign in.', 'Starts quietly in the menu bar when you log in.'],
    ['Follow Windows', 'Follow macOS'],
    ['Windows default', 'System default'],
    ['Stored encrypted with your Windows account. Leave empty', 'Stored in the macOS Keychain. Leave empty'],
    ['Windows secure storage isn\'t working', 'The macOS Keychain isn\'t working'],
    ['Home (Ctrl+1)', 'Home (Cmd+1)'],
    ['Also in the tray menu.', 'Also in the menu bar menu.'],
  ];
  for (const [windows, mac] of cases) {
    assert.equal(localizeText(windows, true), mac);
    assert.equal(localizeText(windows, false), windows, 'Windows keeps its own wording');
  }
});

test('words that merely contain PC are left alone', () => {
  assert.equal(localizeText('PCM audio and EPCOT', true), 'PCM audio and EPCOT');
});

test('hotkeys read as this keyboard names them, and saved values never change', () => {
  assert.equal(hotkeyName('RAlt', true), 'Right Option');
  assert.equal(hotkeyName('Ctrl+Alt+M', true), 'Control+Option+M');
  assert.equal(hotkeyName('Ctrl+Win', true), 'Control+Command');
  assert.equal(hotkeyName('F5', true), 'F5');
  assert.equal(hotkeyName('Ctrl+Alt+M', false), 'Ctrl+Alt+M');
});

test('Open at Login starts Updraft quietly, and turning it off removes it', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'updraft-login-'));
  const program = ['/Apps/Updraft & Co/Updraft', '/project'];
  setLoginAgent(true, program, home);
  const file = loginAgentFile(home);
  const plist = readFileSync(file, 'utf8');
  assert.match(plist, new RegExp(`<string>${LOGIN_LABEL}</string>`));
  assert.match(plist, /<string>\/Apps\/Updraft &amp; Co\/Updraft<\/string>/, 'odd characters in a path are escaped');
  assert.match(plist, new RegExp(`<string>${AT_LOGIN_ARG}</string>`));
  assert.doesNotMatch(plist, /KeepAlive/, 'Quit stays quit');
  if (process.platform === 'darwin') assert.equal(spawnSync('plutil', ['-lint', file]).status, 0, 'macOS accepts the file');
  setLoginAgent(false, program, home);
  assert.equal(existsSync(file), false);
  setLoginAgent(false, program, home);
  rmSync(home, { recursive: true, force: true });
});

test('the login file names only what it was given', () => {
  assert.match(loginAgentPlist(['/a']), /<string>\/a<\/string>\s*<string>--at-login<\/string>/);
});

test('Mac cloud folders are recognized, and local ones are not', () => {
  const home = '/Users/me';
  const synced = (dir: string, icloud = false) => macSyncedFolderService(dir, home, icloud);
  assert.equal(synced('/Users/me/Library/Mobile Documents/com~apple~CloudDocs/Work'), 'iCloud Drive');
  assert.equal(synced('/Users/me/Library/CloudStorage/OneDrive-Personal/Notes'), 'OneDrive');
  assert.equal(synced('/Users/me/Library/CloudStorage/OneDrive-Blue Ridge Electric'), 'OneDrive (Blue Ridge Electric)');
  assert.equal(synced('/Users/me/Library/CloudStorage/Dropbox/Notes'), 'Dropbox');
  assert.equal(synced('/Users/me/Library/CloudStorage/GoogleDrive-me@example.com/My Drive'), 'Google Drive');
  assert.equal(synced('/Users/me/Wisper Clone Meetings'), null);
  assert.equal(synced('/Users/me/Documents/Meetings'), null, 'Documents stays local unless iCloud takes it');
  assert.equal(synced('/Users/me/Documents/Meetings', true), 'iCloud Drive');
  assert.equal(synced('/Users/me/Desktop', true), 'iCloud Drive');
});

test('Mac shortcut warnings name Mac keys', () => {
  assert.match(checkShortcut('Win+C', [], true).warning ?? '', /Command\+C is a shortcut nearly every app/);
  assert.match(checkShortcut('Win+Space', [], true).warning ?? '', /macOS uses Command\+Space/);
  assert.equal(checkShortcut('Ctrl+Alt+C', [], true).warning, undefined);
  const clash = checkShortcut('Ctrl+Alt+M', [{ label: 'meeting hotkey', spec: 'Ctrl+Alt+M' }], true);
  assert.equal(clash.ok, false);
});

test('Mac apps are sorted into the right kind for Style', () => {
  assert.equal(appKind('Messages'), 'personal');
  assert.equal(appKind('Microsoft Teams'), 'work');
  assert.equal(appKind('zoom.us'), 'work');
  assert.equal(appKind('Mail'), 'email');
  assert.equal(appKind('Microsoft Outlook'), 'email');
  assert.equal(appKind('Slack'), 'work');
});

test('Mac terminals are recognized, so Transforms stay out of them', () => {
  for (const name of ['Terminal', 'iTerm2', 'Ghostty']) assert.equal(isTerminal(name), true, name);
  assert.equal(isTerminal('TextEdit'), false);
});

test('every data-mac message is real text, and the Mac layout rules exist', () => {
  const html = readFileSync(path.join(__dirname, '..', '..', 'static', 'app.html'), 'utf8');
  const messages = [...html.matchAll(/data-mac="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(messages.length >= 2);
  for (const m of messages) assert.doesNotMatch(m, /Windows|\bPC\b/, m);
  const css = readFileSync(path.join(__dirname, '..', '..', 'static', 'app.css'), 'utf8');
  assert.match(css, /html\[data-platform="darwin"\] \.win-only/);
});

test('the real clipboard can be created on each system, and a Mac asks the helper to watch', () => {
  const calls: string[] = [];
  const helper = { on: () => helper, watchClipboard: () => calls.push('watch') } as unknown as Helper;
  const mac = realClipboard(helper, 'darwin');
  assert.equal(mac.name, 'Mac clipboard');
  mac.watch(() => {});
  assert.deepEqual(calls, ['watch']);
  assert.equal(realClipboard(helper, 'win32').name, 'Windows clipboard');
});

test('nothing built creates a class in a way that fails when it runs', () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  };
  walk(path.join(__dirname, '..', 'main'));
  assert.ok(files.length > 20);
  for (const file of files) assert.doesNotMatch(readFileSync(file, 'utf8'), /new require\(/, file);
});

test('clash messages name keys for the system they appear on', () => {
  const taken = [{ label: 'meeting hotkey', spec: 'Ctrl+Alt+M' }];
  assert.match(checkShortcut('Ctrl+Alt+M', taken, true).conflict ?? '', /^Control\+Option\+M is already/);
  assert.match(checkShortcut('Ctrl+Alt+M', taken).conflict ?? '', /^Ctrl\+Alt\+M is already/);
});

test('Windows keeps its wording, including what Macs swap', () => {
  const html = readFileSync(path.join(__dirname, '..', '..', 'static', 'app.html'), 'utf8');
  for (const text of ['Start with Windows', 'Follow Windows', 'on this PC', 'Home (Ctrl+1)']) {
    assert.ok(html.includes(text), text);
    assert.equal(localizeText(text, false), text);
  }
  for (const spec of ['RCtrl+F13', 'Ctrl+Alt+M', 'Ctrl+Win', 'RAlt']) assert.equal(hotkeyName(spec, false), spec);
});

test('Teams and Zoom on a Mac are recognized, and Windows names still are', () => {
  for (const id of ['com.microsoft.teams2', 'com.microsoft.teams2.helper', 'com.microsoft.teams']) assert.equal(meetingAppFor(id), 'teams', id);
  for (const id of ['us.zoom.xos', 'us.zoom.CptHost']) assert.equal(meetingAppFor(id), 'zoom', id);
  for (const id of ['com.github.Electron.helper', 'com.apple.Safari', 'com.tallteezsteez.updraft']) assert.equal(meetingAppFor(id), null, id);
  assert.equal(meetingAppFor('MSTeams_8wekyb3d8bbwe'), 'teams');
  assert.equal(meetingAppFor('C:#Program Files#Zoom#bin#Zoom.exe'), 'zoom');
});

test('computer audio needs macOS 14.2, which is Darwin 23.2', () => {
  assert.equal(hasAudioTap('22.6.0'), false);
  assert.equal(hasAudioTap('23.1.0'), false);
  assert.equal(hasAudioTap('23.2.0'), true);
  assert.equal(hasAudioTap('24.0.0'), true);
  assert.equal(hasAudioTap('27.2.0'), true);
});

/** Stands in for the helper's tap, so these tests run anywhere and touch no real audio. */
function fakeTap() {
  const made: (EventEmitter & { stdout: EventEmitter; stderr: EventEmitter & { setEncoding(): void }; stdin: { end(): void }; kill(): void })[] = [];
  const launch = () => {
    const proc = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: Object.assign(new EventEmitter(), { setEncoding: () => {} }),
      stdin: { end: () => proc.emit('exit', 0) },
      kill: () => {},
    });
    made.push(proc);
    return proc as unknown as ChildProcess;
  };
  return { made, launch };
}

test('computer audio lines up with the mic, and a split sample is put back together', async () => {
  const tap = fakeTap();
  let now = 1000;
  const chunks: Buffer[] = [];
  const audio = new ComputerAudio({ launch: tap.launch, appName: 'Electron', now: () => now });
  audio.start((pcm) => chunks.push(pcm), () => {});
  now = 1100; // the tap's first sound arrives 100 ms in
  tap.made[0].stdout.emit('data', Buffer.from([1, 0, 2]));
  assert.equal(chunks.reduce((n, c) => n + c.length, 0), 100 * 32, 'filled up to now with silence');
  assert.ok(chunks[0].every((b) => b === 0));
  tap.made[0].stdout.emit('data', Buffer.from([0]));
  assert.deepEqual([...chunks.at(-1)!], [2, 0], 'the split sample is whole');
  await audio.stop();
});

test('silence for a minute gives one warning, and any sound prevents it', async () => {
  for (const heard of [false, true]) {
    const tap = fakeTap();
    let now = 0;
    const warnings: string[] = [];
    const audio = new ComputerAudio({ launch: tap.launch, appName: 'Electron', now: () => now });
    audio.start(() => {}, (w) => warnings.push(w));
    tap.made[0].stdout.emit('data', heard ? Buffer.from([0, 64]) : Buffer.alloc(2));
    now = SILENCE_WARNING_MS;
    tap.made[0].stdout.emit('data', Buffer.alloc(2));
    tap.made[0].stdout.emit('data', Buffer.alloc(2));
    if (heard) assert.equal(warnings.length, 0);
    else {
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /allow Electron under System Audio Recording/);
    }
    await audio.stop();
  }
});

test('if the tap stops it restarts a few times, then says so; stopping on purpose stays stopped', async () => {
  const tap = fakeTap();
  const warnings: string[] = [];
  const audio = new ComputerAudio({ launch: tap.launch, appName: 'Electron', restartDelayMs: 1 });
  audio.start(() => {}, (w) => warnings.push(w));
  for (let i = 0; i < 4; i++) {
    tap.made.at(-1)!.emit('exit', 1);
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(tap.made.length, 4);
  assert.match(warnings[0], /your mic is still recording/);
  const quiet = fakeTap();
  const stopped = new ComputerAudio({ launch: quiet.launch, appName: 'Electron', restartDelayMs: 1 });
  stopped.start(() => {}, () => {});
  await stopped.stop();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(quiet.made.length, 1);
});

test('an older Mac gets a clear message, with no retrying', () => {
  const tap = fakeTap();
  const warnings: string[] = [];
  const audio = new ComputerAudio({ launch: tap.launch, appName: 'Electron', restartDelayMs: 1 });
  audio.start(() => {}, (w) => warnings.push(w));
  tap.made[0].emit('exit', 3);
  assert.match(warnings[0], /macOS 14\.2/);
  assert.equal(tap.made.length, 1);
});

const REAL_HELPER = path.join(__dirname, '..', '..', 'helper', 'target', 'release', 'updraft-helper');
test('the real helper delivers its test tone as sound, and stops when asked', { skip: process.platform !== 'darwin' || !existsSync(REAL_HELPER) ? 'needs the Mac helper' : false }, async () => {
  const audio = new ComputerAudio({ launch: () => launchTap(REAL_HELPER, true), appName: 'Electron' });
  const chunks: Buffer[] = [];
  let loudest = 0;
  audio.start((pcm, peak) => {
    chunks.push(pcm);
    loudest = Math.max(loudest, peak);
  }, () => {});
  await new Promise((r) => setTimeout(r, 1200));
  await audio.stop();
  const pcm = Buffer.concat(chunks);
  assert.ok(pcm.length > 16_000, `${pcm.length} bytes`);
  assert.equal(pcm.length % 2, 0);
  assert.ok(loudest > 0.4, `loudest ${loudest}`);
  assert.ok(peakOfPcm(pcm) > 0.4);
});

test('older Macs are told what will not work, and a current one hears nothing', () => {
  assert.equal(hasLiveEngine('22.4.0'), false, 'macOS 13.3');
  assert.equal(hasLiveEngine('22.5.0'), true, 'macOS 13.4');
  assert.deepEqual(macLimits('27.2.0'), []);
  assert.deepEqual(macLimits('23.2.0'), [], 'macOS 14.2 has everything');
  const on14 = macLimits('23.1.0');
  assert.equal(on14.length, 2);
  assert.match(on14[0], /computer audio needs macOS 14\.2.*microphone only/);
  assert.match(on14[1], /Teams and Zoom.*macOS 14\.2/);
  const on13 = macLimits('22.0.0');
  assert.equal(on13.length, 3);
  assert.match(on13[2], /Nemotron.*speaker labels need macOS 13\.4/);
});

test('only a test copy can pretend to be an older Mac', () => {
  assert.equal(darwinRelease('27.2.0', { UPDRAFT_TEST_DARWIN_RELEASE: '22.0.0' }), '27.2.0');
  assert.equal(darwinRelease('27.2.0', { UPDRAFT_TEST_DARWIN_RELEASE: '22.0.0', UPDRAFT_EXPOSE_TEST_HOOKS: '1' }), '22.0.0');
});

test('the mic-only recording message names the macOS version on a Mac, and Windows text stays', () => {
  const text = 'Computer audio capture is not supported on this system; recording your mic only';
  assert.equal(localizeText(text, true), 'Recording computer audio needs macOS 14.2 or newer; recording your mic only');
  assert.equal(localizeText(text, false), text);
});

