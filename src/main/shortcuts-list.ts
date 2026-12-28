// Settings › Shortcuts: builds the list of every key combo in Updraft, read-only. Built only when the page asks
// (settings-ipc.ts), never at startup and never while you dictate. Rows come from sources in a small registry, so a
// feature on another branch adds its keys with one registerShortcutSource call.
// It only reads settings; changing a key still happens where it lives, and normalizeSettings still decides what's
// allowed. This page only reports.
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings';
import { BUILTIN_TRANSFORMS } from '../shared/transforms';
import type { ShortcutRow } from '../shared/shortcuts';
import { parseHotkey, type Hotkey } from './keys';
import { checkShortcut, combosOverlap } from './clipboard/shortcuts';

export interface ShortcutContext {
  /** process.platform: "darwin" shows the Mac's keys. */
  platform: string;
  /** The dictation key a new install gets here (Platform.defaultHotkey); missing: the usual one for the platform. */
  defaultHotkey?: string | null;
  /** Macs: the microphone-key (F5) switch is on; null or missing where there's no such switch. */
  macMicKey?: boolean | null;
}

/**
 * A row before clashes are worked out. `global`: a key that works in any app, so it's compared with the other global
 * keys for clashes. `checkReserved`: also warn when the system or nearly every app uses it.
 */
type ShortcutDraft = Omit<ShortcutRow, 'clashes' | 'warning'> & { global?: boolean; checkReserved?: boolean };

export type ShortcutSource = (settings: Settings, ctx: ShortcutContext) => ShortcutDraft[];

const fixed = (id: string, group: string, label: string, description: string, keys: string[]): ShortcutDraft => ({
  id, group, label, description, keys, keysNote: '', defaultKeys: keys, rebindable: false, enabled: true, owner: null, turnOn: null,
});

/** Dictating, meetings and recording, clipboard and transforms: the keys you can change. */
const settingsKeys: ShortcutSource = (s, ctx) => {
  const mac = ctx.platform === 'darwin';
  // Same as platform/mac/index.ts defaultHotkey (MacBooks have neither Right Ctrl nor F13).
  const defaultHotkey = ctx.defaultHotkey ?? (mac ? 'RAlt' : DEFAULT_SETTINGS.hotkey);
  const rows: ShortcutDraft[] = [
    {
      id: 'dictate', group: 'Dictating', label: 'Dictate', description: 'Hold to talk, release to paste.',
      keys: [s.hotkey], keysNote: '', defaultKeys: [defaultHotkey], rebindable: true, enabled: true,
      owner: { elementId: 'hotkey-change' }, turnOn: null, global: true,
    },
  ];
  if (ctx.macMicKey === true || ctx.macMicKey === false) {
    rows.push({
      id: 'mac-mic-key', group: 'Dictating', label: 'Dictate with the microphone key', description: 'Hold the microphone key (F5) to talk.',
      keys: ['F5'], keysNote: '', defaultKeys: [], rebindable: false, enabled: ctx.macMicKey,
      owner: { elementId: 'mac-dictation-key' }, turnOn: { elementId: 'mac-dictation-key' },
    });
  }
  rows.push(
    {
      id: 'tap-to-toggle', group: 'Dictating', label: 'Hands-free: tap to start',
      description: `Tap the dictation key once to talk, tap again to stop. ${s.tapToToggle ? 'On.' : 'Off.'}`,
      keys: [s.hotkey], keysNote: '', defaultKeys: [defaultHotkey], rebindable: false, enabled: true,
      owner: { elementId: 'tap-toggle' }, turnOn: null,
    },
    {
      id: 'double-tap', group: 'Dictating', label: 'Hands-free: double-tap',
      description: `Double-tap the dictation key, tap again to stop. ${s.tapToToggle ? 'Off while tap to start is on.' : s.doubleTapHandsFree ? 'On.' : 'Off.'}`,
      keys: [s.hotkey], keysNote: '', defaultKeys: [defaultHotkey], rebindable: false, enabled: true,
      owner: { elementId: 'double-tap' }, turnOn: null,
    },
    fixed('cancel-hands-free', 'Dictating', 'Cancel hands-free dictation', 'Stops without pasting.', ['Esc']),
    {
      id: 'meeting', group: 'Meetings and recording', label: 'Start / stop a meeting', description: 'Records the call and writes notes.',
      keys: [s.meetingHotkey], keysNote: '', defaultKeys: [DEFAULT_SETTINGS.meetingHotkey], rebindable: true, enabled: true,
      owner: { elementId: 'meeting-hotkey-change' }, turnOn: null, global: true, checkReserved: true,
    },
    {
      id: 'clipboard-picker', group: 'Clipboard', label: 'Open the clipboard picker', description: 'Pick something you copied earlier.',
      keys: [s.clipboardPickerHotkey], keysNote: '', defaultKeys: [DEFAULT_SETTINGS.clipboardPickerHotkey], rebindable: true,
      enabled: s.clipboardEnabled, owner: { elementId: 'clip-picker-change' }, turnOn: { elementId: 'clip-enabled' },
      global: true, checkReserved: true,
    },
    // Pinned items' own keys live in the clipboard store, not in settings: one row that leads to them.
    {
      id: 'clipboard-pinned', group: 'Clipboard', label: 'Paste a pinned item', description: 'Each pinned item can have its own keys.',
      keys: [], keysNote: 'Set per item', defaultKeys: [], rebindable: true, enabled: s.clipboardEnabled,
      owner: { page: 'clipboard', name: 'Clipboard' }, turnOn: { elementId: 'clip-enabled' },
    },
  );
  for (const t of s.transforms) {
    rows.push({
      id: `transform-${t.id}`, group: 'Transforms', label: `Transform: ${t.name}`, description: 'Rewrites the text you selected.',
      keys: t.hotkey ? [t.hotkey] : [], keysNote: 'None',
      defaultKeys: [BUILTIN_TRANSFORMS.find((b) => b.id === t.id)?.hotkey ?? ''].filter(Boolean),
      rebindable: true, enabled: s.transformsEnabled,
      owner: { page: 'transforms', name: 'Transforms' }, turnOn: { page: 'transforms', name: 'Transforms' },
      global: true, checkReserved: true,
    });
  }
  return rows;
};

/** Keys that work only inside Updraft's own windows. They can't be changed. */
const builtInKeys: ShortcutSource = (_s, ctx) => {
  // Command on a Mac (saved as Win, the same key), Ctrl on Windows.
  const mod = ctx.platform === 'darwin' ? 'Win' : 'Ctrl';
  const pages = ['Home', 'Meetings', 'Scratchpad', 'Clipboard', 'Voice'];
  return [
    ...pages.map((p, i) => fixed(`page-${p.toLowerCase()}`, 'In the app', `Go to ${p}`, `Opens the ${p} page.`, [`${mod}+${i + 1}`])),
    fixed('open-settings', 'In the app', 'Open Settings', '', ctx.platform === 'darwin' ? ['Win+9', 'Win+,'] : ['Ctrl+9']),
    fixed('save-note', 'In the app', 'Save a snippet or scratchpad note', '', [`${mod}+Enter`]),
    fixed('close-panel', 'In the app', 'Close a window or panel', 'Also cancels a key change.', ['Esc']),
    fixed('seek', 'In the app', 'Skip back / forward 5 seconds', 'While a recording plays.', ['Left', 'Right']),
    fixed('picker-move', 'Clipboard picker', 'Move', '', ['Up', 'Down']),
    fixed('picker-paste', 'Clipboard picker', 'Paste', '', ['Enter']),
    fixed('picker-plain', 'Clipboard picker', 'Paste as plain text', '', ['Shift+Enter']),
    fixed('picker-pin', 'Clipboard picker', 'Pin or unpin', '', [`${mod}+P`]),
    {
      ...fixed('picker-nth', 'Clipboard picker', 'Paste item 1 to 9', '', [`${mod}+1`, `${mod}+9`]),
      keysJoin: 'to',
      searchKeys: [2, 3, 4, 5, 6, 7, 8].map((n) => `${mod}+${n}`),
    },
    fixed('picker-close', 'Clipboard picker', 'Close the picker', '', ['Esc']),
  ];
};

const sources: ShortcutSource[] = [settingsKeys, builtInKeys];

/** Adds rows to the list (e.g. a feature's own keys). Returns a function that takes them away again. */
export function registerShortcutSource(source: ShortcutSource): () => void {
  sources.push(source);
  return () => {
    const i = sources.indexOf(source);
    if (i >= 0) sources.splice(i, 1);
  };
}

function parsed(spec: string): Hotkey | null {
  try {
    return parseHotkey(spec);
  } catch {
    return null; // an invalid saved key can't clash
  }
}

/** Every shortcut, with the other shortcuts using the same keys and a warning for keys the system already uses. */
export function listShortcuts(settings: Settings, ctx: ShortcutContext): ShortcutRow[] {
  const mac = ctx.platform === 'darwin';
  const drafts = sources.flatMap((source) => source(settings, ctx));
  const keys = drafts.map((d) => (d.global && d.keys.length === 1 ? parsed(d.keys[0]) : null));
  const clashes = drafts.map(() => [] as string[]);
  for (let i = 0; i < drafts.length; i++) {
    for (let j = i + 1; j < drafts.length; j++) {
      const a = keys[i];
      const b = keys[j];
      if (a && b && combosOverlap(a, b)) {
        clashes[i].push(drafts[j].label);
        clashes[j].push(drafts[i].label);
      }
    }
  }
  return drafts.map(({ global: _global, checkReserved, ...row }, i) => ({
    ...row,
    clashes: clashes[i],
    warning: checkReserved && keys[i] ? (checkShortcut(row.keys[0], [], mac).warning ?? '') : '',
  }));
}
