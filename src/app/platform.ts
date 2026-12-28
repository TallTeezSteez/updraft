// What a page needs to know about the system it's on. Explicit .js: this runs as a browser ES module.
import { hotkeyName, localizeText } from '../shared/platform-words.js';

export const isMac = (window as unknown as { updraftPlatform?: string }).updraftPlatform === 'darwin';

/** Updraft's own wording for this system. Never use it on your dictations, notes or transcripts. */
export function say(text: string): string {
  return localizeText(text, isMac);
}

export function hotkeyText(spec: string): string {
  return hotkeyName(spec, isMac);
}

/** The key that app shortcuts use here: Command on a Mac, Ctrl on Windows. */
export function shortcutKeyHeld(e: KeyboardEvent): boolean {
  return isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey;
}

/**
 * Prepares the page's fixed text and layout for this system. It runs before anything of yours is on the page. Elements
 * with data-mac have a Mac version of their whole text; everything else goes through the usual word swaps.
 */
export function localizePage(): void {
  document.documentElement.dataset.platform = isMac ? 'darwin' : 'other';
  if (!isMac) return;
  for (const el of document.querySelectorAll<HTMLElement>('[data-mac]')) el.textContent = el.dataset.mac ?? '';
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) node.textContent = say(node.textContent ?? '');
  for (const attr of ['title', 'placeholder', 'aria-label']) {
    for (const el of document.querySelectorAll(`[${attr}]`)) el.setAttribute(attr, say(el.getAttribute(attr) ?? ''));
  }
}
