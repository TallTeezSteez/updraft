// Shortcut checks for the clipboard picker and pinned items: a clash with another Updraft shortcut is refused (it
// would break that one); a combination Windows or nearly every app uses is allowed, with a warning.
import type { ShortcutCheck } from '../../shared/clipboard';
import { hotkeyName } from '../../shared/platform-words';
import { parseHotkey, type Hotkey } from '../keys';

/** Windows keeps these for itself (and the Win key combos), so a global shortcut there won't behave. */
const WINDOWS_RESERVED = ['Ctrl+Alt+Delete', 'Ctrl+Shift+Escape', 'Alt+Tab', 'Alt+F4', 'Alt+Escape', 'Ctrl+Escape', 'Alt+Space', 'Ctrl+Alt+Tab'];
/** Every app uses these; taking them over would get in the way all day. */
const COMMON_APP_KEYS = ['Ctrl+C', 'Ctrl+V', 'Ctrl+X', 'Ctrl+Z', 'Ctrl+Y', 'Ctrl+A', 'Ctrl+S', 'Ctrl+P', 'Ctrl+F', 'Ctrl+W', 'Ctrl+T', 'Ctrl+N', 'Ctrl+O'];
/** The Mac's versions. Win means Command here, as it's the same key. */
const MAC_RESERVED = ['Win+Tab', 'Win+Space', 'Win+Q', 'Win+H', 'Win+M', 'Ctrl+Win+Q', 'Win+Shift+3', 'Win+Shift+4', 'Win+Shift+5', 'Win+Alt+Escape', 'Ctrl+Space'];
const MAC_APP_KEYS = ['Win+C', 'Win+V', 'Win+X', 'Win+Z', 'Win+A', 'Win+S', 'Win+P', 'Win+F', 'Win+W', 'Win+T', 'Win+N'];
const MODIFIER_VKS = new Set([0xa0, 0xa1, 0xa2, 0xa3, 0xa4, 0xa5, 0x5b, 0x5c]);

/** Two combos overlap when every key group of one shares a key with a group of the other (Ctrl matches LCtrl). */
export function combosOverlap(a: Hotkey, b: Hotkey): boolean {
  if (a.groups.length !== b.groups.length) return false;
  const used = new Set<number>();
  return a.groups.every((ga) => {
    const i = b.groups.findIndex((gb, k) => !used.has(k) && gb.some((vk) => ga.includes(vk)));
    if (i < 0) return false;
    used.add(i);
    return true;
  });
}

function checkMacShortcut(hk: Hotkey): ShortcutCheck {
  const name = hotkeyName(hk.label, true);
  for (const r of MAC_RESERVED) if (combosOverlap(hk, parseHotkey(r))) return { ok: true, warning: `macOS uses ${hotkeyName(r, true)}, so ${name} may not work, or may do both.` };
  for (const r of MAC_APP_KEYS) if (combosOverlap(hk, parseHotkey(r))) return { ok: true, warning: `${hotkeyName(r, true)} is a shortcut nearly every app uses. Updraft would fire on it too.` };
  if (!hk.groups.some((g) => g.some((vk) => MODIFIER_VKS.has(vk))) && hk.groups.length === 1) {
    return { ok: true, warning: `${name} has no Control, Option, Shift or Command, so it will fire whenever you press that key.` };
  }
  return { ok: true };
}

export function checkShortcut(spec: string, taken: { label: string; spec: string }[], mac = false): ShortcutCheck {
  let hk: Hotkey;
  try {
    hk = parseHotkey(spec);
  } catch (err) {
    return { ok: false, conflict: err instanceof Error ? err.message : String(err) };
  }
  for (const t of taken) {
    try {
      if (combosOverlap(hk, parseHotkey(t.spec))) return { ok: false, conflict: `${hotkeyName(hk.label, mac)} is already Updraft's ${t.label}.` };
    } catch {
      // an invalid saved shortcut can't clash
    }
  }
  if (mac) return checkMacShortcut(hk);
  const win = hk.groups.some((g) => g.includes(0x5b) || g.includes(0x5c));
  if (win) return { ok: true, warning: `Windows uses most Win key shortcuts (Win+V opens its own clipboard history). ${hk.label} may not work, or may do both.` };
  for (const r of WINDOWS_RESERVED) if (combosOverlap(hk, parseHotkey(r))) return { ok: true, warning: `Windows reserves ${r}, so ${hk.label} won't reach Updraft reliably.` };
  for (const r of COMMON_APP_KEYS) if (combosOverlap(hk, parseHotkey(r))) return { ok: true, warning: `${r} is a shortcut nearly every app uses. Updraft will act on it too, everywhere.` };
  if (!hk.groups.some((g) => g.some((vk) => MODIFIER_VKS.has(vk))) && hk.groups.length === 1) {
    return { ok: true, warning: `${hk.label} has no Ctrl, Alt or Shift, so it will fire whenever you press that key.` };
  }
  return { ok: true };
}
