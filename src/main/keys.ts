import type { KeyMessage } from '../shared/helper-protocol';

const VK_NAMES: Record<number, string> = {
  0x08: 'Backspace', 0x09: 'Tab', 0x0d: 'Enter', 0x14: 'CapsLock', 0x1b: 'Escape', 0x20: 'Space',
  0x21: 'PageUp', 0x22: 'PageDown', 0x23: 'End', 0x24: 'Home',
  0x25: 'Left', 0x26: 'Up', 0x27: 'Right', 0x28: 'Down', 0x2d: 'Insert', 0x2e: 'Delete',
  0x5b: 'LWin', 0x5c: 'RWin', 0x5d: 'Menu',
  0xa0: 'LShift', 0xa1: 'RShift', 0xa2: 'LCtrl', 0xa3: 'RCtrl', 0xa4: 'LAlt', 0xa5: 'RAlt',
};

/** Names that match either the left or right variant of a modifier. */
const MODIFIER_ALIASES: Record<string, number[]> = {
  ctrl: [0xa2, 0xa3],
  shift: [0xa0, 0xa1],
  alt: [0xa4, 0xa5],
  win: [0x5b, 0x5c],
};

export function vkName(vk: number): string {
  if (VK_NAMES[vk]) return VK_NAMES[vk];
  if ((vk >= 0x30 && vk <= 0x39) || (vk >= 0x41 && vk <= 0x5a)) return String.fromCharCode(vk);
  if (vk >= 0x70 && vk <= 0x87) return `F${vk - 0x6f}`;
  return `VK_${vk.toString(16).toUpperCase().padStart(2, '0')}`;
}

function vkFromName(name: string): number | undefined {
  const lower = name.toLowerCase();
  for (const [vk, label] of Object.entries(VK_NAMES)) {
    if (label.toLowerCase() === lower) return Number(vk);
  }
  if (/^[a-z0-9]$/.test(lower)) return lower.toUpperCase().charCodeAt(0);
  const fn = /^f(\d{1,2})$/.exec(lower);
  if (fn && Number(fn[1]) >= 1 && Number(fn[1]) <= 24) return 0x6f + Number(fn[1]);
  return undefined;
}

/** A hold-to-talk combo: every group must have one of its keys held. */
export interface Hotkey {
  label: string;
  groups: number[][];
}

/** Parses e.g. "Ctrl+Win", "RAlt", "Ctrl+Shift+Space", "F24". */
export function parseHotkey(spec: string): Hotkey {
  const parts = spec.split('+').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) throw new Error(`Empty hotkey "${spec}"`);
  const groups = parts.map((part) => {
    const alias = MODIFIER_ALIASES[part.toLowerCase()];
    if (alias) return alias;
    const vk = vkFromName(part);
    if (vk === undefined) throw new Error(`Unknown key "${part}" in hotkey "${spec}"`);
    return [vk];
  });
  return { label: parts.join('+'), groups };
}

export interface HotkeyMatch {
  /** Every key of the combo is held. */
  satisfied: boolean;
  /** Some held key is not part of the combo (e.g. Ctrl+Win+D). */
  extra: boolean;
}

export function matchHotkey(hotkey: Hotkey, held: ReadonlySet<number>): HotkeyMatch {
  const satisfied = hotkey.groups.every((group) => group.some((vk) => held.has(vk)));
  const extra = [...held].some((vk) => !hotkey.groups.some((group) => group.includes(vk)));
  return { satisfied, extra };
}

/**
 * A press-to-toggle shortcut. Fires once per press, as soon as the combo is held with no other key,
 * so a stray key that happens to be down when the combo goes down doesn't swallow the press.
 */
export class ToggleHotkey {
  private armed = true;

  constructor(public hotkey: Hotkey) {}

  /** Call after every key transition; returns true when the shortcut fires. */
  onKeysChanged(held: ReadonlySet<number>): boolean {
    const { satisfied, extra } = matchHotkey(this.hotkey, held);
    if (!satisfied) {
      this.armed = true;
      return false;
    }
    if (!this.armed || extra) return false;
    this.armed = false;
    return true;
  }
}

/**
 * Tracks which physical keys are held. Windows repeats keydown while a key is held,
 * so this collapses repeats into a single transition — what shortcut matching needs.
 */
export class KeyState {
  private readonly held = new Set<number>();

  /** Returns true if this event changed the held set (i.e. it is not an auto-repeat). */
  apply(msg: KeyMessage): boolean {
    if (msg.event === 'down') {
      if (this.held.has(msg.vk)) return false;
      this.held.add(msg.vk);
      return true;
    }
    return this.held.delete(msg.vk);
  }

  /** Forget everything, e.g. after the helper restarts and key-ups may have been lost. */
  clear(): void {
    this.held.clear();
  }

  get heldKeys(): ReadonlySet<number> {
    return this.held;
  }

  heldNames(): string[] {
    return [...this.held].map(vkName);
  }
}
