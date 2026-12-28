import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Platform } from '../index';
import { macSyncedFolderService } from './synced-folders';
import { darwinRelease, hasAudioTap, hasLiveEngine, macLimits } from './features';
import { ComputerAudio, launchTap } from './system-audio';

const release = darwinRelease(os.release());

export const macPlatform: Platform = {
  readMicUsers: hasAudioTap(release)
    ? () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { resolveHelperPath } = require('../../helper') as typeof import('../../helper');
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { readMacMicUsers } = require('./mic-usage') as typeof import('./mic-usage');
        return readMacMicUsers(resolveHelperPath());
      }
    : null,
  systemAudioCapture: hasAudioTap(release),
  liveEngineSupported: hasLiveEngine(release),
  limits: macLimits(release),
  computerAudio: () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { app } = require('electron') as typeof import('electron');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { resolveHelperPath } = require('../../helper') as typeof import('../../helper');
    // The throwaway test copy only ever gets a test tone, never your real audio.
    const testTone = process.env.UPDRAFT_EXPOSE_TEST_HOOKS === '1';
    return new ComputerAudio({
      launch: () => launchTap(resolveHelperPath(), testTone),
      appName: app.isPackaged ? 'Updraft' : 'Electron',
    });
  },
  syncedFolderService: (dir) => {
    const home = os.homedir();
    // iCloud keeps this folder only while "Desktop & Documents" is on.
    const icloud = existsSync(path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Documents'));
    return macSyncedFolderService(dir, home, icloud);
  },
  // MacBooks have neither Right Ctrl nor F13, so Windows' default can't be pressed here.
  defaultHotkey: 'RAlt',
  // A panel can sit in front of your app and take clicks without pulling focus away from it.
  pillWindowOptions: { type: 'panel' },
  // The slim pill's hover needs the panel to see the mouse arrive while another app is in front. Available until the
  // Mac check says otherwise; false hides the setting on Macs and keeps today's pill.
  slimPillSupported: true,
  pasteKey: 'Cmd+V',
  // Like Apple's dictation: the mic (and the orange dot) is only on while you dictate, and a tap starts/stops it.
  settingsDefaults: { keepMicWarm: false, tapToToggle: true },
  defaultIgnoredApps: ['1Password', 'Bitwarden', 'KeePassXC', 'LastPass', 'Dashlane', 'Passwords', 'Keychain Access'],
};
