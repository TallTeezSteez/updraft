// Operating-system specific pieces live under platform/<os>/; everything else in the app is shared.

import type { BrowserWindowConstructorOptions } from 'electron';
import type { Settings } from '../../shared/settings';
import type { ComputerAudioSource } from './mac/system-audio';

export interface MicUser {
  /** Windows: a package family name ("MSTeams_8wekyb3d8bbwe") or an exe path with # for \. Macs: the app's bundle id. */
  app: string;
  inUse: boolean;
  /** When the app last started using the mic (ms since epoch). */
  since: number;
}

export interface Platform {
  /** Lists apps that use or have used the microphone; null where the OS doesn't expose it. */
  readMicUsers: (() => Promise<MicUser[]>) | null;
  /** Whether the computer's own audio (other people on a call) can be recorded. */
  systemAudioCapture: boolean;
  /** The cloud service that copies this folder off the PC (OneDrive, Dropbox...), or null if it stays local. */
  syncedFolderService(dir: string): string | null;
  /** The hotkey for a new install, when the shared default can't be pressed here; null keeps it. */
  defaultHotkey: string | null;
  /** Added to the floating pill's window so it never takes focus from your app. */
  pillWindowOptions: BrowserWindowConstructorOptions;
  /** The paste shortcut, for messages like "press Ctrl+V to paste". */
  pasteKey: string;
  /** The live engine can run here (Nemotron and speaker labels). */
  liveEngineSupported: boolean;
  /** What this system can't do, in plain words. Empty almost everywhere. */
  limits: string[];
  /** Records the computer's sound in the helper rather than through Electron (Macs). */
  computerAudio?(): ComputerAudioSource;
  /**
   * The slim pill (a thin line that grows when you point at it) works here. It needs the pill window to see the mouse
   * come near without being focused; where it can't, the setting is hidden and today's pill is used.
   */
  slimPillSupported: boolean;
  /** Password managers whose copies are never kept, for a new install; null keeps the shared list. */
  defaultIgnoredApps: string[] | null;
  /** Defaults that differ on this system (a setting you've changed yourself always wins). */
  settingsDefaults: Partial<Settings>;
}

/** The parts every system shares unless it says otherwise. */
const SHARED = { defaultHotkey: null, pillWindowOptions: {}, pasteKey: 'Ctrl+V', defaultIgnoredApps: null, settingsDefaults: {}, liveEngineSupported: true, limits: [], slimPillSupported: true };

export function currentPlatform(): Platform {
  if (process.platform === 'win32') {
    // Loaded lazily so other platforms never load Windows code.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { readMicUsers } = require('./win/mic-usage') as typeof import('./win/mic-usage');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { syncedFolderService } = require('./win/synced-folders') as typeof import('./win/synced-folders');
    return { ...SHARED, readMicUsers, systemAudioCapture: true, syncedFolderService: (dir) => syncedFolderService(dir) };
  }
  if (process.platform === 'darwin') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return (require('./mac') as typeof import('./mac')).macPlatform;
  }
  return { ...SHARED, readMicUsers: null, systemAudioCapture: false, syncedFolderService: () => null };
}
