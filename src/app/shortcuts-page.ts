// Settings › Shortcuts (behind the shortcutsPage setting): every key combo in Updraft, with a search box. Read-only:
// "Go to setting" opens the row where a key is changed. The list is fetched from main each time the page opens; the
// search only filters it here, in the window.
// Explicit .js: this runs as a browser ES module, which needs the real file name.
import { groupShortcuts, shortcutMatches, type ShortcutPlace, type ShortcutRow } from '../shared/shortcuts.js';
import type { SettingsApi } from '../shared/settings.js';
import { hotkeyText, isMac } from './platform.js';
import { $, errorText } from './dom.js';

const api = (window as unknown as { settingsApi: SettingsApi }).settingsApi;

export interface ShortcutsPageDeps {
  /** Opens a place: a Settings row (scrolled to and highlighted) or a page. */
  go(place: ShortcutPlace): void;
  /** The name of the Settings section holding a row ("General"), for "Turn on in …". */
  placeName(place: ShortcutPlace): string;
}

let deps: ShortcutsPageDeps;
let rows: ShortcutRow[] = [];
let clashOnly = false;
let loadError = '';
/** Only the newest request draws (the page can be opened twice before the first answer). */
let request = 0;

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

/**
 * The keys as <kbd> pieces in this computer's words, alternatives joined by "or" (or a range by "to"). Each combo
 * stays on one line; the cell wraps only between combos.
 */
function keysCell(row: ShortcutRow): HTMLElement {
  const cell = make('div', 'sckeys');
  if (row.keys.length === 0) {
    cell.append(make('span', 'hint', row.keysNote));
    return cell;
  }
  row.keys.forEach((spec, i) => {
    if (i > 0) cell.append(make('span', 'scor', row.keysJoin ?? 'or'));
    const combo = make('span', 'sccombo');
    hotkeyText(spec)
      .split('+')
      .forEach((part, k) => {
        if (k > 0) combo.append(make('span', 'scplus', '+'));
        combo.append(make('kbd', '', part));
      });
    cell.append(combo);
  });
  return cell;
}

function lockIcon(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const rect = document.createElementNS(ns, 'rect');
  for (const [k, v] of Object.entries({ x: '5', y: '11', width: '14', height: '10', rx: '2' })) rect.setAttribute(k, v);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M8 11V7a4 4 0 018 0v4');
  svg.append(rect, path);
  return svg;
}

function link(label: string, place: ShortcutPlace): HTMLButtonElement {
  const b = make('button', 'btn link', label);
  b.type = 'button';
  b.addEventListener('click', () => deps.go(place));
  return b;
}

function rowEl(row: ShortcutRow): HTMLElement {
  const el = make('div', row.enabled ? 'scrow' : 'scrow off');
  el.dataset.shortcut = row.id;
  const act = make('div', 'scact');
  act.append(make('span', 'label', row.label));
  if (row.description) act.append(make('span', 'hint', row.description));
  if (row.warning) act.append(make('span', 'hint scwarn', row.warning));
  const right = make('div', 'scright');
  if (row.clashes.length) right.append(make('span', 'scclash', `Same keys as ${row.clashes.join(' and ')}`));
  if (!row.owner) {
    const fixed = make('span', 'scfixed');
    fixed.append(lockIcon(), document.createTextNode('Built in'));
    right.append(fixed);
  } else if (!row.enabled && row.turnOn) {
    right.append(link(`Turn on in ${deps.placeName(row.turnOn)}`, row.turnOn));
  } else {
    right.append(link('page' in row.owner ? `Open ${row.owner.name}` : 'Go to setting', row.owner));
  }
  el.append(act, keysCell(row), right);
  return el;
}

function draw(): void {
  const query = $<HTMLInputElement>('sc-search').value;
  const clashes = rows.filter((r) => r.clashes.length > 0).length;
  const shown = rows.filter((r) => (!clashOnly || r.clashes.length > 0) && shortcutMatches(r, query, hotkeyText));
  $('sc-clashes').textContent = `Clashes (${clashes})`;
  $('sc-all').setAttribute('aria-pressed', String(!clashOnly));
  $('sc-clashes').setAttribute('aria-pressed', String(clashOnly));
  $('sc-count').textContent = rows.length ? `${shown.length} of ${rows.length} shortcuts` : '';
  const list = $('sc-list');
  list.replaceChildren(
    ...groupShortcuts(shown).flatMap(({ group, rows: inGroup }) => [make('h3', 'scgroup', group), ...inGroup.map(rowEl)]),
  );
  const empty = $('sc-empty');
  empty.textContent = loadError
    ? `Couldn't load the shortcuts: ${loadError}`
    : shown.length > 0
      ? ''
      : query.trim()
        ? `No shortcut matches "${query.trim()}".`
        : clashOnly
          ? 'No clashes. Every shortcut has its own keys.'
          : '';
  empty.hidden = !empty.textContent;
}

/** Puts the cursor in the search box. Call it once the Settings dialog is showing (showModal moves the focus). */
export function focusShortcutsSearch(): void {
  $<HTMLInputElement>('sc-search').focus();
}

/** Called each time the Shortcuts page opens: fetches the list once, then search filters it here. */
export async function showShortcutsPage(): Promise<void> {
  const mine = ++request;
  $<HTMLInputElement>('sc-search').value = '';
  clashOnly = false;
  try {
    const list = await api.listShortcuts();
    if (mine !== request) return;
    rows = list;
    loadError = '';
  } catch (err) {
    if (mine !== request) return;
    rows = [];
    loadError = errorText(err);
  }
  draw();
}

export function initShortcutsPage(d: ShortcutsPageDeps): void {
  deps = d;
  const search = $<HTMLInputElement>('sc-search');
  if (isMac) search.placeholder = 'Search by action or keys, like "meeting" or "control option"';
  search.addEventListener('input', draw);
  $('sc-all').addEventListener('click', () => {
    clashOnly = false;
    draw();
  });
  $('sc-clashes').addEventListener('click', () => {
    clashOnly = true;
    draw();
  });
}
