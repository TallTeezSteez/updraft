// Settings › Connectors › Your accounts: the Drift row (Nov 15, 2026). One switch: Send to Drift. While it's on and
// Drift is on this computer, finished meeting notes go to
// Drift, and Scratchpad's notes move to Drift's Inbox once.
// Explicit .js: this runs as a browser ES module, which needs the real file name.
import type { SettingsApi } from '../shared/settings.js';

const settingsApi = () => (window as unknown as { settingsApi?: SettingsApi }).settingsApi;
let row: HTMLElement | null = null;

export function driftRowElement(): HTMLElement {
  if (row) return row;
  row = document.createElement('div');
  row.className = 'field row';
  row.dataset.account = 'drift';
  const left = document.createElement('div');
  left.className = 'flabel';
  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = 'Drift';
  const hint = document.createElement('span');
  hint.className = 'hint';
  hint.textContent = 'Meeting notes (to-dos in the Inbox) go to your Drift notes. Only adds new files.';
  left.append(label, hint);
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.className = 'switch';
  box.setAttribute('aria-label', 'Send to Drift');
  const s = settingsApi();
  void s?.get().then((v) => (box.checked = v.sendToDrift !== false));
  box.addEventListener('change', () => void s?.update({ sendToDrift: box.checked }));
  row.append(left, box);
  return row;
}
