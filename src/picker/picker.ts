// The quick clipboard picker: a small keyboard-first window over the app you're in. Type to search; Up/Down to
// move; Enter pastes into the app you were using, Shift+Enter as plain text; Ctrl+P pins or unpins; Ctrl+1-9 pastes
// the first nine; Esc closes. Explicit .js: this runs as a browser ES module.
import { clipTitle, searchClips, type ClipRow, type PickerApi } from '../shared/clipboard.js';
import { localizeText } from '../shared/platform-words.js';
import { lookFor, modeOf, type Theme } from '../shared/settings.js';

const isMac = (window as unknown as { updraftPlatform?: string }).updraftPlatform === 'darwin';
const shortcut = (e: KeyboardEvent) => (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey);
const help = document.querySelector('.pk-help');
if (help) help.textContent = localizeText(help.textContent ?? '', isMac);

const api = (window as unknown as { pickerApi: PickerApi }).pickerApi;
const q = document.getElementById('pk-q') as HTMLInputElement;
const list = document.getElementById('pk-list') as HTMLElement;

let items: ClipRow[] = [];
let shown: ClipRow[] = [];
let sel = 0;

function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  return `${Math.floor(s / 86400)} d`;
}

function render(): void {
  shown = searchClips(items, q.value);
  sel = Math.max(0, Math.min(sel, shown.length - 1));
  const out: HTMLElement[] = [];
  let section = '';
  shown.forEach((it, i) => {
    const want = it.pinned ? 'Pinned' : 'Recent';
    if (want !== section) {
      section = want;
      const h = document.createElement('div');
      h.className = 'pk-section';
      h.textContent = want;
      out.push(h);
    }
    const row = document.createElement('div');
    row.className = `pk-item${i === sel ? ' on' : ''}`;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(i === sel));
    row.dataset.id = it.id;
    const key = document.createElement('span');
    key.className = 'pk-key';
    key.textContent = i < 9 ? String(i + 1) : '';
    const text = document.createElement('span');
    text.className = 'pk-text';
    if (it.kind === 'image' && it.thumb) {
      const img = document.createElement('img');
      img.src = it.thumb;
      img.alt = clipTitle(it);
      text.append(img, ` ${it.name ?? ''}`);
    } else text.textContent = `${it.pinned ? '★ ' : ''}${clipTitle(it)}`;
    if (it.pinned) text.classList.add('pk-pin');
    const meta = document.createElement('span');
    meta.className = 'pk-meta';
    meta.textContent = [it.kind === 'link' ? 'link' : it.kind === 'files' ? 'files' : '', it.source?.replace(/\.exe$/i, ''), ago(it.copiedAt)].filter(Boolean).join(' · ');
    row.append(key, text, meta);
    row.addEventListener('mousemove', () => {
      if (sel !== i) {
        sel = i;
        render();
      }
    });
    row.addEventListener('click', () => api.pick(it.id, 'paste'));
    out.push(row);
  });
  if (!shown.length) {
    const e = document.createElement('div');
    e.className = 'pk-empty';
    e.textContent = items.length ? 'Nothing matches.' : 'Nothing copied yet.';
    out.push(e);
  }
  list.replaceChildren(...out);
  list.querySelector('.pk-item.on')?.scrollIntoView({ block: 'nearest' });
}

q.addEventListener('input', () => {
  sel = 0;
  render();
});

document.addEventListener('keydown', async (e) => {
  const it = shown[sel];
  if (e.key === 'Escape') {
    e.preventDefault();
    api.close();
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    sel = Math.min(shown.length - 1, sel + 1);
    render();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    sel = Math.max(0, sel - 1);
    render();
  } else if (e.key === 'Enter' && it) {
    e.preventDefault();
    api.pick(it.id, e.shiftKey ? 'plain' : 'paste');
  } else if (shortcut(e) && !e.altKey && /^[1-9]$/.test(e.key)) {
    e.preventDefault();
    const n = shown[Number(e.key) - 1];
    if (n) api.pick(n.id, e.shiftKey ? 'plain' : 'paste');
  } else if (shortcut(e) && !e.altKey && e.key.toLowerCase() === 'p' && it) {
    e.preventDefault();
    items = await api.pin(it.id, !it.pinned);
    render();
  }
});

let opens = 0;
api.onShow((rows, theme) => {
  // One of the shared theme's four looks; Follow Windows picks Latte or Mocha.
  const look = lookFor(theme as Theme, window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = look;
  document.documentElement.dataset.mode = modeOf(look);
  // How many times it has opened (the test copy waits for a fresh list before typing).
  document.body.dataset.opened = String(++opens);
  items = rows;
  q.value = '';
  sel = 0;
  render();
  q.focus();
});
