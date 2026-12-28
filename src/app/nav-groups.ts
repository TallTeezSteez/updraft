// The left menu's page group (Nov 15, 2026): Voice (Dictionary, Snippets, Style, Transforms, Insights). The group is
// one menu button; its pages show as tabs at the top. (Captures went away with screenshots and screen recording.)
// Pages and their own code are unchanged: this file only decides which button and which tab look selected.
// Explicit .js: this runs as a browser ES module, which needs the real file name.
import type { AppPage } from '../shared/app.js';

export type NavGroup = 'voice';
const LAST_KEY = 'updraft.groupPage.';

const bars = () => [...document.querySelectorAll<HTMLElement>('.subtabs[data-group]')];
const tabsOf = (group: string) => [...document.querySelectorAll<HTMLButtonElement>(`.subtabs[data-group="${group}"] .tab[data-page]`)];

/** The group a page belongs to, or null for a page with its own menu button (Home, Meetings, Clipboard...). */
export function groupOf(page: string): NavGroup | null {
  for (const bar of bars()) {
    if (tabsOf(bar.dataset.group!).some((t) => t.dataset.page === page)) return bar.dataset.group as NavGroup;
  }
  return null;
}

/** A tab is usable while it isn't hidden. */
const usable = (t: HTMLButtonElement) => !t.hidden;

/** The page a group button opens: the one used last in that group if it's still there, else the group's first tab. */
export function pageForGroup(group: string): AppPage | null {
  const tabs = tabsOf(group).filter(usable);
  let last: string | null = null;
  try {
    last = localStorage.getItem(LAST_KEY + group);
  } catch {
    /* storage unavailable */
  }
  const pick = tabs.find((t) => t.dataset.page === last) ?? tabs[0];
  return (pick?.dataset.page as AppPage | undefined) ?? null;
}

/** Marks the menu button and the tab for `page`, and shows only that page's tab bar. */
export function markPage(page: string): void {
  const group = groupOf(page);
  for (const b of document.querySelectorAll<HTMLButtonElement>('.navlist .nav')) {
    const on = b.dataset.page === page || (!!group && b.dataset.group === group);
    b.classList.toggle('on', on);
    if (on) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  for (const bar of bars()) bar.hidden = bar.dataset.group !== group;
  if (!group) return;
  for (const t of tabsOf(group)) {
    const on = t.dataset.page === page;
    t.classList.toggle('on', on);
    t.setAttribute('aria-selected', String(on));
  }
  try {
    localStorage.setItem(LAST_KEY + group, page);
  } catch {
    /* storage unavailable */
  }
}

/** Wires the group buttons and the tabs to `show`. */
export function initNavGroups(show: (page: AppPage) => void): void {
  for (const bar of bars()) {
    for (const t of tabsOf(bar.dataset.group!)) t.addEventListener('click', () => show(t.dataset.page as AppPage));
  }
}

/** The page a menu button opens (its own page, or its group's page). */
export function pageForButton(b: HTMLElement): AppPage | null {
  if (b.dataset.page) return b.dataset.page as AppPage;
  return b.dataset.group ? pageForGroup(b.dataset.group) : null;
}
