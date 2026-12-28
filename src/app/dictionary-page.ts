// Dictionary (words and replacements) and Snippets. Everything here is saved in settings.json on this PC and
// applied to dictations locally; words also help speech recognition, cleanup and meeting notes spell names.
// Explicit .js: this runs as a browser ES module, which needs the real file name.
import { shortcutKeyHeld } from './platform.js';
import {
  mergeByKey,
  normalizeReplacements,
  normalizeSnippets,
  normalizeWords,
  parseDictionaryImport,
  parseSnippetImport,
  type Replacement,
  type Snippet,
} from '../shared/dictionary.js';
import type { Settings, SettingsApi, SettingsView } from '../shared/settings.js';
import { $, errorText, toast } from './dom.js';

const api = (window as unknown as { settingsApi: SettingsApi }).settingsApi;

type DictTab = 'all' | 'words' | 'replacements';

let view: SettingsView | null = null;
let tab: DictTab = 'all';
let importFor: 'dictionary' | 'snippets' = 'dictionary';
let onSaved: (v: SettingsView) => void = () => {};

async function save(patch: Partial<Settings>, message: string): Promise<boolean> {
  try {
    const next = await api.update(patch);
    onSaved(next);
    toast(message);
    return true;
  } catch (err) {
    toast(`Not saved: ${errorText(err)}`);
    return false;
  }
}

function deleteButton(label: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = 'btn small';
  b.textContent = 'Delete';
  b.setAttribute('aria-label', `Delete ${label}`);
  b.addEventListener('click', onClick);
  return b;
}

function entryRow(main: string, extra: string | null, kind: string, onDelete: () => void): HTMLElement {
  const row = document.createElement('div');
  row.className = 'row';
  const grow = document.createElement('div');
  grow.className = 'grow';
  const title = document.createElement('span');
  title.className = 'rowtitle';
  title.textContent = main;
  grow.append(title);
  if (extra !== null) {
    const to = document.createElement('span');
    to.className = 'meta to';
    to.textContent = ` → ${extra}`;
    grow.append(to);
  }
  const tag = document.createElement('span');
  tag.className = 'pill accent';
  tag.textContent = kind;
  row.append(grow, tag, deleteButton(main, onDelete));
  return row;
}

function renderDictionary(): void {
  if (!view) return;
  const v = view;
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-dict-tab]')) {
    const on = b.dataset.dictTab === tab;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  }
  const rows: HTMLElement[] = [];
  if (tab !== 'replacements') {
    for (const w of v.vocabulary) {
      rows.push(entryRow(w, null, 'Word', () => void save({ vocabulary: v.vocabulary.filter((x) => x !== w) }, 'Deleted')));
    }
  }
  if (tab !== 'words') {
    for (const r of v.replacements) {
      rows.push(entryRow(r.from, r.to, 'Replacement', () => void save({ replacements: v.replacements.filter((x) => x !== r) }, 'Deleted')));
    }
  }
  $<HTMLElement>('dict-list').replaceChildren(...rows);
  $<HTMLElement>('dict-empty').hidden = rows.length > 0;
  const a = $<HTMLInputElement>('dict-a');
  const b = $<HTMLInputElement>('dict-b');
  b.hidden = tab === 'words';
  b.placeholder = tab === 'replacements' ? 'Turns into' : 'Turns into (optional)';
  a.placeholder = tab === 'words' ? 'New word' : tab === 'replacements' ? 'What it hears' : 'New word, or what it hears';
  a.setAttribute('aria-label', a.placeholder);
  $<HTMLElement>('dict-hint').textContent =
    tab === 'words'
      ? 'Words are spelled exactly as you type them here, in dictation and in meeting notes.'
      : tab === 'replacements'
        ? 'Whenever a dictation contains the first, it is swapped for the second. Whole words only, any capitals.'
        : '';
}

function renderSnippets(): void {
  if (!view) return;
  const v = view;
  const rows = v.snippets.map((s) => entryRow(s.trigger, s.text, 'Snippet', () => void save({ snippets: v.snippets.filter((x) => x !== s) }, 'Deleted')));
  $<HTMLElement>('snip-list').replaceChildren(...rows);
  $<HTMLElement>('snip-empty').hidden = rows.length > 0;
}

/** Called with every new settings view. */
export function renderDictionarySettings(next: SettingsView): void {
  view = next;
  renderDictionary();
  renderSnippets();
}

function showForm(id: 'dict' | 'snip', show: boolean): void {
  const form = $<HTMLFormElement>(`${id}-form`);
  form.hidden = !show;
  if (show) {
    form.reset();
    $<HTMLInputElement>(`${id}-a`).focus();
  }
}

async function addDictionaryEntry(): Promise<void> {
  if (!view) return;
  const a = $<HTMLInputElement>('dict-a').value.trim();
  const b = tab === 'words' ? '' : $<HTMLInputElement>('dict-b').value.trim();
  if (!a) return toast('Type a word first');
  if (tab === 'replacements' && !b) return toast('Type what it should turn into');
  if (b) {
    if (view.replacements.some((r) => r.from.toLowerCase() === a.toLowerCase())) return toast(`"${a}" already has a replacement`);
    const replacements = normalizeReplacements([...view.replacements, { from: a, to: b }]);
    if (await save({ replacements }, 'Replacement added')) showForm('dict', false);
  } else {
    if (view.vocabulary.some((w) => w.toLowerCase() === a.toLowerCase())) return toast(`"${a}" is already in your dictionary`);
    if (await save({ vocabulary: normalizeWords([...view.vocabulary, a]) }, 'Word added')) showForm('dict', false);
  }
}

async function addSnippet(): Promise<void> {
  if (!view) return;
  const trigger = $<HTMLInputElement>('snip-a').value.trim();
  const text = $<HTMLTextAreaElement>('snip-b').value.trim();
  if (!trigger || !text) return toast('Type a trigger and what it turns into');
  if (view.snippets.some((s) => s.trigger.toLowerCase() === trigger.toLowerCase())) return toast(`"${trigger}" is already a snippet`);
  if (await save({ snippets: normalizeSnippets([...view.snippets, { trigger, text }]) }, 'Snippet added')) showForm('snip', false);
}

/** Reads the chosen file in the window and adds its entries. Nothing already there is changed. */
async function importFile(file: File): Promise<void> {
  if (!view) return;
  if (file.size > 2_000_000) return toast('That file is too big to import');
  const text = await file.text();
  if (importFor === 'snippets') {
    const merged = mergeByKey<Snippet>(view.snippets, parseSnippetImport(text), (s) => s.trigger);
    if (!merged.added) return toast('No new snippets found. Use one per line: trigger, text');
    await save({ snippets: merged.list }, `Imported ${merged.added} snippet${merged.added === 1 ? '' : 's'}`);
  } else {
    const parsed = parseDictionaryImport(text);
    const words = mergeByKey<string>(view.vocabulary, parsed.words, (w) => w);
    const reps = mergeByKey<Replacement>(view.replacements, parsed.replacements, (r) => r.from);
    if (!words.added && !reps.added) return toast('No new entries found. Use one word per line, or: heard, meant');
    await save(
      { vocabulary: words.list, replacements: reps.list },
      `Imported ${words.added} word${words.added === 1 ? '' : 's'} and ${reps.added} replacement${reps.added === 1 ? '' : 's'}`,
    );
  }
}

export function initDictionary(deps: { onSaved(view: SettingsView): void }, initial: SettingsView): void {
  onSaved = deps.onSaved;
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-dict-tab]')) {
    b.addEventListener('click', () => {
      tab = b.dataset.dictTab as DictTab;
      renderDictionary();
    });
  }
  $<HTMLButtonElement>('dict-add').addEventListener('click', () => showForm('dict', Boolean($<HTMLFormElement>('dict-form').hidden)));
  $<HTMLButtonElement>('dict-add-tip').addEventListener('click', () => showForm('dict', true));
  $<HTMLButtonElement>('dict-cancel').addEventListener('click', () => showForm('dict', false));
  $<HTMLFormElement>('dict-form').addEventListener('submit', (e) => {
    e.preventDefault();
    void addDictionaryEntry();
  });
  $<HTMLButtonElement>('snip-add').addEventListener('click', () => showForm('snip', Boolean($<HTMLFormElement>('snip-form').hidden)));
  $<HTMLButtonElement>('snip-cancel').addEventListener('click', () => showForm('snip', false));
  $<HTMLFormElement>('snip-form').addEventListener('submit', (e) => {
    e.preventDefault();
    void addSnippet();
  });
  // Ctrl+Enter saves a snippet from its text box (Enter alone adds a new line).
  $<HTMLTextAreaElement>('snip-b').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && shortcutKeyHeld(e)) {
      e.preventDefault();
      void addSnippet();
    }
  });

  const picker = $<HTMLInputElement>('import-picker');
  const pick = (what: 'dictionary' | 'snippets') => {
    importFor = what;
    picker.value = '';
    picker.click();
  };
  $<HTMLButtonElement>('dict-import').addEventListener('click', () => pick('dictionary'));
  $<HTMLButtonElement>('snip-import').addEventListener('click', () => pick('snippets'));
  picker.addEventListener('change', () => {
    const file = picker.files?.[0];
    if (file) void importFile(file).catch((err) => toast(`Couldn't import: ${errorText(err)}`));
  });
  renderDictionarySettings(initial);
}
