// Clipboard: what you copied, pinned items on top (rename, reorder, shortcuts), instant search, and per item Paste,
// Paste as plain text, Copy, Pin and Delete. Phone shows a QR code for moving things to and from your phone.
// Explicit .js: this runs as a browser ES module.
import { hotkeyText, say } from './platform.js';
import { clipTitle, searchClips, type ClipboardApi, type ClipboardView, type ClipRow, type PhoneTransferState } from '../shared/clipboard.js';
import type { SettingsApi } from '../shared/settings.js';
import type { DriftApi } from '../shared/drift-clips.js';
import { $, confirmDialog, errorText, formatDay, formatTime, promptDialog, toast } from './dom.js';

const api = (window as unknown as { clipboardApi: ClipboardApi }).clipboardApi;
const settingsApi = (window as unknown as { settingsApi: SettingsApi }).settingsApi;
const driftApi = (window as unknown as { driftApi: DriftApi }).driftApi;
/** Settings › driftClipsEnabled: text and link items get a "Send to Drift" button. */
let driftOn = false;

let view: ClipboardView | null = null;
let shown = false;

const KIND: Record<ClipRow['kind'], string> = { text: 'Text', link: 'Link', image: 'Image', files: 'Files' };

function when(iso: string): string {
  const d = new Date(iso);
  return `${formatDay(d)}, ${formatTime(d)}`;
}

function button(label: string, fn: () => Promise<void> | void, cls = '', aria?: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = `btn small ${cls}`;
  b.textContent = label;
  if (aria) b.setAttribute('aria-label', aria);
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await fn();
    } catch (err) {
      toast(errorText(err));
    } finally {
      b.disabled = false;
    }
  });
  return b;
}

/** Asks for a shortcut (press it), checks it, and warns or refuses as needed. */
async function pickShortcut(id: string, current: string | null | undefined): Promise<void> {
  toast('Press the shortcut (Esc to cancel)');
  const spec = await settingsApi.captureHotkey();
  if (!spec) {
    if (current && (await confirmDialog(`Remove the shortcut ${hotkeyText(current)}?`, 'Remove', 'Keep'))) view = await api.setShortcut(id, null);
    return render();
  }
  const check = await api.checkShortcut(id, spec);
  if (!check.ok) return toast(`Not set: ${check.conflict}`);
  if (check.warning && !(await confirmDialog(`${check.warning} Use ${hotkeyText(spec)} anyway?`, 'Use it', 'Cancel'))) return;
  view = await api.setShortcut(id, spec);
  toast(`${hotkeyText(spec)} now pastes this item`);
  render();
}

function row(it: ClipRow, pinnedIndex: number, pinnedCount: number): HTMLElement {
  const r = document.createElement('div');
  r.className = 'cliprow';
  r.dataset.id = it.id;
  const icon = document.createElement('div');
  icon.className = 'clipicon';
  if (it.kind === 'image' && it.thumb) {
    const img = document.createElement('img');
    img.src = it.thumb;
    img.alt = clipTitle(it);
    icon.append(img);
  } else icon.textContent = KIND[it.kind];
  const text = document.createElement('div');
  text.className = 'cliptext';
  if (it.name) {
    const n = document.createElement('span');
    n.className = 'clipname';
    n.textContent = `${it.name}  `;
    text.append(n);
  }
  text.append(it.kind === 'image' ? `Image ${it.image?.width ?? '?'} × ${it.image?.height ?? '?'}` : it.text);
  const meta = document.createElement('div');
  meta.className = 'clipmeta';
  const info = document.createElement('span');
  info.className = 'meta';
  info.textContent = [KIND[it.kind], it.source ? `from ${it.source.replace(/\.exe$/i, '')}` : null, when(it.copiedAt)].filter(Boolean).join(' · ');
  meta.append(info);
  if (it.shortcut) {
    const k = document.createElement('kbd');
    k.textContent = hotkeyText(it.shortcut);
    meta.append(k);
  }
  const actions = document.createElement('div');
  actions.className = 'actions';
  const textish = it.kind === 'text' || it.kind === 'link';
  actions.append(button('Paste', () => api.paste(it.id), 'clippaste', `Paste "${clipTitle(it)}"`));
  if (textish) actions.append(button('Paste as plain text', () => api.paste(it.id, true), 'clipplain'));
  if (textish && driftOn) {
    actions.append(button('Send to Drift', async () => {
      const ok = await driftApi.send(it.text, it.source ? it.source.replace(/\.exe$/i, '') : 'Clipboard');
      toast(ok ? 'Sent to Drift. It shows up in Reading the next time Drift checks.' : 'Send to Drift is off.');
    }, 'clipdrift', `Send "${clipTitle(it)}" to Drift as a highlight`));
  }
  actions.append(
    button('Copy', async () => {
      await api.copy(it.id);
      toast('Copied');
    }, 'clipcopy'),
    button(it.pinned ? 'Unpin' : 'Pin', async () => {
      view = await api.pin(it.id, !it.pinned);
      render();
    }, 'clippin'),
  );
  if (it.pinned) {
    actions.append(
      button('Name', async () => {
        const name = await promptDialog('A short name for this pinned item', it.name ?? '', 'Save');
        if (name === null) return;
        view = await api.rename(it.id, name);
        render();
      }, 'clipname-btn more'),
      button(it.shortcut ? 'Shortcut' : 'Add shortcut', () => pickShortcut(it.id, it.shortcut), 'clipshortcut more'),
    );
    const move = (delta: number) => async () => {
      const pinned = (view?.items ?? []).filter((x) => x.pinned).map((x) => x.id);
      const at = pinned.indexOf(it.id);
      const to = at + delta;
      if (to < 0 || to >= pinned.length) return;
      [pinned[at], pinned[to]] = [pinned[to], pinned[at]];
      view = await api.reorder(pinned);
      render();
    };
    if (pinnedIndex > 0) actions.append(button('↑', move(-1), 'clipup more', 'Move up'));
    if (pinnedIndex < pinnedCount - 1) actions.append(button('↓', move(1), 'clipdown more', 'Move down'));
  }
  actions.append(
    button('Phone', async () => renderPhone(await api.phoneStart(it.id)), 'clipphone more', 'Send this to your phone'),
    button('Delete', async () => {
      view = await api.remove(it.id);
      render();
    }, 'clipdelete'),
  );
  meta.append(actions);
  r.append(icon, text, meta);
  return r;
}

function render(): void {
  const v = view;
  if (!v) return;
  const q = $<HTMLInputElement>('clip-search').value;
  const items = searchClips(v.items, q);
  const pinned = items.filter((i) => i.pinned);
  const recent = items.filter((i) => !i.pinned);
  $<HTMLElement>('clip-pinned').replaceChildren(...pinned.map((it, k) => row(it, k, pinned.length)));
  $<HTMLElement>('clip-pinned-head').classList.toggle('empty', pinned.length === 0);
  $<HTMLElement>('clip-list').replaceChildren(...recent.map((it) => row(it, -1, 0)));
  const empty = items.length === 0;
  $<HTMLElement>('clip-empty').hidden = !empty;
  $<HTMLElement>('clip-empty-text').textContent = v.items.length ? 'Nothing matches your search.' : 'Copy something in any app and it shows up here.';
  $<HTMLElement>('clip-hotkey').textContent = hotkeyText(v.pickerHotkey);
  const status = $<HTMLElement>('clip-status');
  status.hidden = v.enabled && !v.paused;
  status.textContent = !v.enabled ? 'Clipboard history is off (Settings → Clipboard). Nothing new is kept.' : v.paused ? 'Capture is paused. Nothing new is kept until you click Resume capture.' : '';
  const pause = $<HTMLButtonElement>('clip-pause');
  pause.textContent = v.paused ? 'Resume capture' : 'Pause capture';
  pause.disabled = !v.enabled;
  $<HTMLButtonElement>('clip-clear').disabled = recent.length === 0 && v.items.every((i) => i.pinned);
  renderPhone(v.phone);
}

function renderPhone(p: PhoneTransferState): void {
  const box = $<HTMLElement>('clip-phonebox');
  box.hidden = !p.active && !p.error;
  $<HTMLElement>('clip-qr').innerHTML = p.qrSvg ?? '';
  $<HTMLElement>('clip-qr').hidden = !p.qrSvg;
  $<HTMLElement>('clip-phone-offer').textContent = p.offered ? `Offered to your phone: ${p.offered}` : 'Nothing offered yet: click Phone on an item to send it.';
  $<HTMLElement>('clip-phone-url').textContent = p.url ? `Or open ${p.url}` : '';
  $<HTMLElement>('clip-phone-status').textContent = say(p.error ?? p.status ?? '');
}

async function refresh(): Promise<void> {
  view = await api.view();
  render();
}

export function showClipboard(on: boolean): void {
  shown = on;
  if (on) void refresh();
  else void api.phoneStop();
}

export function initClipboard(): void {
  const driftBox = $<HTMLInputElement>('clip-drift');
  void settingsApi.get().then((v) => { driftOn = v.driftClipsEnabled === true; driftBox.checked = driftOn; if (shown) render(); });
  driftBox.addEventListener('change', async () => {
    const v = await settingsApi.update({ driftClipsEnabled: driftBox.checked });
    driftOn = v.driftClipsEnabled === true;
    render();
    if (driftOn) toast('Text and link items now have a "Send to Drift" button. Drift reads them through Connectors.');
  });
  $<HTMLInputElement>('clip-search').addEventListener('input', () => render());
  $<HTMLButtonElement>('clip-pause').addEventListener('click', async () => {
    view = await api.setPaused(!view?.paused);
    render();
  });
  $<HTMLButtonElement>('clip-clear').addEventListener('click', async () => {
    if (!(await confirmDialog('Clear your clipboard history? Pinned items are kept.', 'Clear history', 'Cancel'))) return;
    view = await api.clear();
    render();
    toast('Clipboard history cleared');
  });
  $<HTMLButtonElement>('clip-phone').addEventListener('click', async () => renderPhone(await api.phoneStart(null)));
  $<HTMLButtonElement>('clip-phone-close').addEventListener('click', async () => {
    await api.phoneStop();
    $<HTMLElement>('clip-phonebox').hidden = true;
  });
  api.onChanged(() => {
    if (shown) void refresh();
  });
  api.onPhoneState((p) => {
    if (shown) renderPhone(p);
  });
}
