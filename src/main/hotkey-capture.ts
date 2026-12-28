import { parseHotkey, vkName } from './keys';

const TIMEOUT_MS = 15_000;
const ESCAPE = 0x1b;
/** Modifiers first so labels read naturally ("RCtrl+F13", not "F13+RCtrl"). */
const MODIFIER_ORDER = [0xa2, 0xa3, 0xa0, 0xa1, 0xa4, 0xa5, 0x5b, 0x5c];

function label(keys: number[]): string {
  const sorted = [...keys].sort((a, b) => {
    const ia = MODIFIER_ORDER.indexOf(a);
    const ib = MODIFIER_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a - b;
  });
  return sorted.map(vkName).join('+');
}

/**
 * Records the next key combo from the helper's raw key stream: the largest set of keys held at
 * once, finished when everything is released. Escape on its own cancels.
 */
export class HotkeyCapture {
  private resolve: ((combo: string | null) => void) | null = null;
  private largest: number[] = [];
  private timer: NodeJS.Timeout | null = null;

  get active(): boolean {
    return this.resolve !== null;
  }

  start(): Promise<string | null> {
    this.finish(null); // only one capture at a time
    this.largest = [];
    return new Promise((resolve) => {
      this.resolve = resolve;
      this.timer = setTimeout(() => this.finish(null), TIMEOUT_MS);
    });
  }

  onKeysChanged(held: ReadonlySet<number>): void {
    if (!this.resolve) return;
    if (held.size > this.largest.length) this.largest = [...held];
    if (held.size > 0) return;

    const keys = this.largest;
    if (keys.length === 1 && keys[0] === ESCAPE) return this.finish(null);
    const combo = label(keys);
    try {
      parseHotkey(combo);
      this.finish(combo);
    } catch {
      console.warn(`[settings] can't use "${combo}" as a hotkey`);
      this.finish(null);
    }
  }

  private finish(combo: string | null): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const resolve = this.resolve;
    this.resolve = null;
    resolve?.(combo);
  }
}
