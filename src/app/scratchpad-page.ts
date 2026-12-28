// Scratchpad: New note (type, or hold your hotkey and talk: dictation lands in the box like any other app),
// recent notes with Copy, Edit and Delete. Saved on this PC, encrypted.
// Explicit .js: this runs as a browser ES module, which needs the real file name.
import { shortcutKeyHeld } from './platform.js';
import type { ScratchNote, ScratchpadApi, ScratchpadView } from '../shared/scratchpad.js';
import { $, confirmDialog, errorText, formatDay, formatTime, toast } from './dom.js';

const api = (window as unknown as { scratchpadApi: ScratchpadApi }).scratchpadApi;

let view: ScratchpadView | null = null;
let editingId: string | null = null;
let hotkeyLabel = '';

function small(label: string, aria: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = 'btn small';
  b.textContent = label;
  b.setAttribute('aria-label', aria);
  b.addEventListener('click', onClick);
  return b;
}

function row(n: ScratchNote): HTMLElement {
  const r = document.createElement('div');
  r.className = 'row';
  const grow = document.createElement('div');
  grow.className = 'grow';
  const text = document.createElement('div');
  text.className = 'notetext';
  text.textContent = n.text;
  const when = document.createElement('span');
  when.className = 'meta';
  const d = new Date(n.updatedAt);
  when.textContent = `${formatDay(d)}, ${formatTime(d)}`;
  grow.append(text, when);
  const short = n.text.slice(0, 30);
  const actions = document.createElement('div');
  actions.className = 'actions';
  actions.append(
    small('Copy', `Copy "${short}"`, async () => {
      await navigator.clipboard.writeText(n.text);
      toast('Copied');
    }),
    small('Edit', `Edit "${short}"`, () => openEditor(n)),
    small('Delete', `Delete "${short}"`, async () => {
      if (!(await confirmDialog('Delete this note?', 'Delete', 'Cancel'))) return;
      render(await api.remove(n.id));
      if (editingId === n.id) closeEditor();
      toast('Deleted');
    }),
  );
  r.append(grow, actions);
  return r;
}

function render(next: ScratchpadView | null = view): void {
  if (!next) return;
  view = next;
  $<HTMLElement>('sp-unavailable').hidden = next.available;
  $<HTMLButtonElement>('sp-new').disabled = !next.available;
  $<HTMLElement>('sp-list').replaceChildren(...next.notes.map(row));
  $<HTMLElement>('sp-empty').hidden = next.notes.length > 0 || !next.available;
}

function openEditor(n: ScratchNote | null): void {
  editingId = n?.id ?? null;
  const text = $<HTMLTextAreaElement>('sp-text');
  text.value = n?.text ?? '';
  text.placeholder = hotkeyLabel ? `Type, or hold ${hotkeyLabel} and talk` : 'Type, or hold your hotkey and talk';
  $<HTMLElement>('sp-saved').textContent = '';
  $<HTMLElement>('sp-editor').hidden = false;
  text.focus();
}

function closeEditor(): void {
  editingId = null;
  $<HTMLElement>('sp-editor').hidden = true;
}

async function saveNote(): Promise<void> {
  const text = $<HTMLTextAreaElement>('sp-text').value;
  if (!text.trim()) return toast('Write something first');
  try {
    await api.save(editingId, text);
    closeEditor();
    render(await api.list());
    toast('Note saved');
  } catch (err) {
    toast(`Not saved: ${errorText(err)}`);
  }
}

export function setScratchpadHotkey(label: string): void {
  hotkeyLabel = label;
}

/** Refreshed each time the page is shown. */
export function showScratchpad(shown: boolean): void {
  if (shown) void api.list().then(render, (err) => toast(errorText(err)));
}

export function initScratchpad(): void {
  $<HTMLButtonElement>('sp-new').addEventListener('click', () => openEditor(null));
  $<HTMLButtonElement>('sp-cancel').addEventListener('click', closeEditor);
  $<HTMLButtonElement>('sp-save').addEventListener('click', () => void saveNote());
  // Ctrl+Enter saves.
  $<HTMLTextAreaElement>('sp-text').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && shortcutKeyHeld(e)) {
      e.preventDefault();
      void saveNote();
    }
  });
}
