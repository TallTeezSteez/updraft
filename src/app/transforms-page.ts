// Transforms: on/off, "Run after every dictation", and your transforms (each with a hotkey), with an editor.
// Explicit .js: this runs as a browser ES module, which needs the real file name.
import { hotkeyText } from './platform.js';
import type { AppApi } from '../shared/app.js';
import type { SettingsApi, SettingsView } from '../shared/settings.js';
import { newTransformId, type Transform } from '../shared/transforms.js';
import { $, confirmDialog, errorText, toast } from './dom.js';
import type { ModalElement } from './modal.js';

const api = (window as unknown as { settingsApi: SettingsApi }).settingsApi;
const appApi = (window as unknown as { appApi: AppApi }).appApi;

let view: SettingsView | null = null;
let onSaved: (v: SettingsView) => void = () => {};
let hasKey = false;
let editing: Transform | null = null;
let editHotkey: string | null = null;
let capturing = false;

/** True while a transform's hotkey is being recorded (the window's own shortcuts must not act on those keys). */
export function isCapturingTransformKey(): boolean {
  return capturing;
}

async function save(patch: Partial<SettingsView>, message?: string): Promise<boolean> {
  try {
    const next = await api.update(patch);
    onSaved(next);
    if (message) toast(message);
    return true;
  } catch (err) {
    toast(`Not saved: ${errorText(err)}`);
    return false;
  }
}

function render(): void {
  if (!view) return;
  const v = view;
  $<HTMLInputElement>('tf-enabled').checked = v.transformsEnabled;
  $<HTMLInputElement>('tf-auto').checked = v.transformAuto;
  $<HTMLInputElement>('tf-auto').disabled = !v.transformsEnabled;
  const select = $<HTMLSelectElement>('tf-auto-id');
  select.replaceChildren(
    ...v.transforms.map((t) => {
      const o = document.createElement('option');
      o.value = t.id;
      o.textContent = t.name;
      return o;
    }),
  );
  select.value = v.transformAutoId;
  select.disabled = !v.transformsEnabled;
  $<HTMLElement>('tf-note').textContent = !hasKey
    ? 'Transforms use Claude. Add a Claude key in Settings → Writing first.'
    : v.transformsEnabled
      ? 'Uses your Claude key and cleanup model. The selected text (or the dictation) is sent to Anthropic; your clipboard is put back afterwards.'
      : 'Off. Turn it on to use the hotkeys below.';
  const cards = v.transforms.map((t) => {
    const b = document.createElement('button');
    b.className = 'tcard';
    const key = document.createElement('kbd');
    key.textContent = t.hotkey ? hotkeyText(t.hotkey) : 'No hotkey';
    const name = document.createElement('strong');
    name.textContent = t.name;
    const desc = document.createElement('span');
    desc.className = 'meta';
    desc.textContent = t.instructions;
    b.append(key, name, desc);
    b.setAttribute('aria-label', `${t.name}, ${t.hotkey ? `hotkey ${hotkeyText(t.hotkey)}` : 'no hotkey'}. Edit`);
    b.addEventListener('click', () => openEditor(t));
    return b;
  });
  const add = document.createElement('button');
  add.className = 'tcard add';
  const plus = document.createElement('kbd');
  plus.textContent = 'Add';
  const addName = document.createElement('strong');
  addName.textContent = 'Create your own';
  const addDesc = document.createElement('span');
  addDesc.className = 'meta';
  addDesc.textContent = 'Write your own instructions';
  add.append(plus, addName, addDesc);
  add.addEventListener('click', () => openEditor(null));
  $<HTMLElement>('tf-cards').replaceChildren(...cards, add);
}

function openEditor(t: Transform | null): void {
  editing = t;
  editHotkey = t?.hotkey ?? null;
  $<HTMLElement>('tf-editor-title').textContent = t ? `Edit "${t.name}"` : 'Create a transform';
  $<HTMLInputElement>('tf-name').value = t?.name ?? '';
  $<HTMLTextAreaElement>('tf-instructions').value = t?.instructions ?? '';
  $<HTMLElement>('tf-hotkey').textContent = editHotkey ? hotkeyText(editHotkey) : 'None';
  $<HTMLButtonElement>('tf-delete').hidden = !t || Boolean(t.builtin);
  const dialog = $<ModalElement>('tf-editor');
  dialog.returnValue = '';
  dialog.showModal();
  $<HTMLInputElement>('tf-name').focus();
}

async function saveEditor(): Promise<void> {
  if (!view) return;
  const name = $<HTMLInputElement>('tf-name').value.trim();
  const instructions = $<HTMLTextAreaElement>('tf-instructions').value.trim();
  if (!name || !instructions) return toast('Give it a name and instructions');
  const others = view.transforms.filter((t) => t.id !== editing?.id);
  const norm = (h: string) => h.split('+').map((p) => p.trim().toLowerCase()).sort().join('+');
  const clash = editHotkey ? others.find((t) => t.hotkey && norm(t.hotkey) === norm(editHotkey!)) : undefined;
  if (clash) return toast(`${hotkeyText(editHotkey!)} is already used by "${clash.name}"`);
  if (editHotkey && (norm(editHotkey) === norm(view.hotkey) || norm(editHotkey) === norm(view.meetingHotkey))) {
    return toast(`${hotkeyText(editHotkey)} is your dictation or meeting hotkey`);
  }
  const updated: Transform = { id: editing?.id ?? newTransformId(view.transforms), name, instructions, hotkey: editHotkey, ...(editing?.builtin ? { builtin: true } : {}) };
  const transforms = editing ? view.transforms.map((t) => (t.id === editing!.id ? updated : t)) : [...view.transforms, updated];
  if (await save({ transforms }, editing ? 'Saved' : `Added "${name}"`)) $<ModalElement>('tf-editor').close();
}

export function renderTransformsSettings(next: SettingsView): void {
  view = next;
  render();
}

export function initTransforms(deps: { onSaved(view: SettingsView): void }, initial: SettingsView): void {
  onSaved = deps.onSaved;
  const refreshKey = async () => {
    hasKey = (await appApi.status()).keySource !== 'none';
    render();
  };
  appApi.onStatus((s) => {
    hasKey = s.keySource !== 'none';
    render();
  });
  $<HTMLInputElement>('tf-enabled').addEventListener('change', (e) =>
    void save({ transformsEnabled: (e.target as HTMLInputElement).checked }, (e.target as HTMLInputElement).checked ? 'Transforms on' : 'Transforms off'),
  );
  $<HTMLInputElement>('tf-auto').addEventListener('change', (e) => void save({ transformAuto: (e.target as HTMLInputElement).checked }, 'Saved'));
  $<HTMLSelectElement>('tf-auto-id').addEventListener('change', (e) => void save({ transformAutoId: (e.target as HTMLSelectElement).value }, 'Saved'));
  $<HTMLButtonElement>('tf-create').addEventListener('click', () => openEditor(null));
  $<HTMLButtonElement>('tf-save').addEventListener('click', (e) => {
    e.preventDefault();
    void saveEditor();
  });
  $<HTMLButtonElement>('tf-hotkey-clear').addEventListener('click', () => {
    editHotkey = null;
    $<HTMLElement>('tf-hotkey').textContent = 'None';
  });
  $<HTMLButtonElement>('tf-hotkey-change').addEventListener('click', async () => {
    const b = $<HTMLButtonElement>('tf-hotkey-change');
    b.disabled = true;
    capturing = true;
    $<HTMLElement>('tf-hotkey').textContent = 'Press your combo, then release...';
    try {
      const combo = await api.captureHotkey();
      if (combo) editHotkey = combo;
    } finally {
      capturing = false;
      b.disabled = false;
      $<HTMLElement>('tf-hotkey').textContent = editHotkey ?? 'None';
    }
  });
  // Esc while recording a hotkey cancels the recording, not the editor.
  $<ModalElement>('tf-editor').addEventListener('cancel', (e) => {
    if (capturing) e.preventDefault();
  });
  $<HTMLButtonElement>('tf-delete').addEventListener('click', async () => {
    if (!view || !editing || editing.builtin) return;
    const t = editing;
    $<ModalElement>('tf-editor').close();
    if (!(await confirmDialog(`Delete "${t.name}"?`, 'Delete', 'Cancel'))) return;
    await save({ transforms: view.transforms.filter((x) => x.id !== t.id) }, 'Deleted');
  });
  renderTransformsSettings(initial);
  void refreshKey();
}
