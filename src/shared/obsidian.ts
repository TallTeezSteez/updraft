// Settings › Connectors › Your accounts › Obsidian: save each finished meeting's AI notes into a folder (your vault).
// Shared by main, the preload and the page, so the row's rules are unit-tested in Node.
// No imports: this file runs in the browser too.

export interface ObsidianView {
  /** Saving finished meetings' notes (Settings: obsidianExportEnabled). */
  enabled: boolean;
  /** The folder notes go to (Settings: obsidianFolder), or null. */
  folder: string | null;
  /** A short code for the last save that failed (e.g. "folder-missing"), or null once a save works. */
  lastError: string | null;
}

export type ObsidianPickResult =
  | { ok: true; view: ObsidianView }
  | { ok: false; reason: 'cancelled' | 'refused'; message: string; view: ObsidianView };

export interface ObsidianRowModel {
  status: string;
  /** Pick folder when off; Change and Stop when on. */
  buttons: { label: 'Pick folder' | 'Change' | 'Stop'; action: 'pick' | 'stop' }[];
  /** The status is a failure (shown in red). */
  failed: boolean;
}

export const OBSIDIAN_HINT = 'Save finished meeting notes to your vault.';

export const OBSIDIAN_MESSAGES = {
  insideMeetings: "That folder is inside your meetings folder. Pick a folder outside it, like your Obsidian vault.",
  containsMeetings: 'That folder holds your meetings folder. Pick a folder outside it, like your Obsidian vault.',
  notAFolder: "That folder can't be used. Pick another one.",
  started: 'Finished meeting notes will be saved there.',
  stopped: 'Meeting notes are no longer saved to Obsidian.',
} as const;

/** What the Obsidian row shows. */
export function obsidianRow(v: ObsidianView): ObsidianRowModel {
  if (!v.enabled || !v.folder) return { status: OBSIDIAN_HINT, buttons: [{ label: 'Pick folder', action: 'pick' }], failed: false };
  const buttons: ObsidianRowModel['buttons'] = [
    { label: 'Change', action: 'pick' },
    { label: 'Stop', action: 'stop' },
  ];
  if (v.lastError) return { status: `Last save failed (${v.lastError})`, buttons, failed: true };
  return { status: `Saving to ${v.folder}`, buttons, failed: false };
}

export const ObsidianChannel = {
  View: 'obsidian:view',
  Pick: 'obsidian:pick',
  Stop: 'obsidian:stop',
  Changed: 'obsidian:changed',
} as const;

/** Exposed to the main window by its preload script as `window.obsidianApi`. */
export interface ObsidianApi {
  view(): Promise<ObsidianView>;
  /** Shows a folder picker; on a good folder, turns saving on. */
  pick(): Promise<ObsidianPickResult>;
  stop(): Promise<ObsidianView>;
  /** A save finished or failed, or the setting changed: ask for the view again. */
  onChanged(callback: () => void): void;
}
