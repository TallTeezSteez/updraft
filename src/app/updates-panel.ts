// Check for updates, in Settings → About. It contacts GitHub when you click, or (Update automatically, off by default)
// on its own about a minute after start and weekly. Nothing installs without your click, or on Windows your quitting.
// Explicit .js: this runs as a browser ES module.
import type { UpdatesApi, UpdateState } from '../shared/updates.js';
import { $, confirmDialog, errorText, toast } from './dom.js';
import { isMac, say } from './platform.js';

const api = (window as unknown as { updatesApi: UpdatesApi }).updatesApi;

const MAC_STEPS = [
  'Click Quit Updraft below.',
  'In the Updraft window that opened, drag the Updraft icon onto the Applications folder.',
  'Choose Replace.',
  'Eject the Updraft disk, then open Updraft from Applications.',
];

function actionButton(label: string, run: () => Promise<unknown>, primary = false): HTMLButtonElement {
  const b = document.createElement('button');
  b.textContent = label;
  b.className = primary ? 'btn primary' : 'btn';
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await run();
    } catch (err) {
      toast(errorText(err));
    } finally {
      b.disabled = false;
    }
  });
  return b;
}

function render(s: UpdateState): void {
  const status = $<HTMLElement>('update-status');
  const notes = $<HTMLElement>('update-notes');
  const bar = $<HTMLProgressElement>('update-progress');
  const steps = $<HTMLElement>('update-steps');
  const actions = $<HTMLElement>('update-actions');
  const check = $<HTMLButtonElement>('update-check');
  status.className = s.stage === 'error' ? 'status err' : 'status';
  check.disabled = s.stage === 'checking' || s.stage === 'downloading' || s.stage === 'installing';
  bar.hidden = s.stage !== 'downloading';
  steps.hidden = s.stage !== 'disk-open';
  actions.replaceChildren();
  const noteText = 'notes' in s ? (s.notes ?? '') : '';
  notes.hidden = !noteText;
  notes.textContent = noteText;
  switch (s.stage) {
    case 'idle':
      status.textContent = '';
      break;
    case 'checking':
      status.textContent = 'Checking...';
      break;
    case 'up-to-date':
      status.textContent = `You're up to date (version ${s.version}).`;
      break;
    case 'available':
      status.textContent = `Version ${s.version} is available (${s.sizeMb} MB).`;
      actions.append(actionButton(isMac ? 'Download' : 'Download and install', () => api.download(), true));
      break;
    case 'downloading':
      status.textContent = `Downloading version ${s.version}... ${s.percent}%`;
      bar.value = s.percent;
      actions.append(actionButton('Cancel', () => api.cancel()));
      break;
    case 'ready-to-install':
      if (s.automatic) {
        // Downloaded by Update automatically: one click. On a Mac that opens the disk and shows today's steps.
        status.textContent = `Updraft ${s.version} is ready. ${isMac ? 'Install it when you like.' : 'Restart to update.'}${s.message ? ` ${say(s.message)}` : ''}`;
        actions.append(actionButton(isMac ? 'Install update' : 'Restart to update', () => api.install(), true));
        break;
      }
      status.textContent = `Version ${s.version} is downloaded and checked.`;
      actions.append(actionButton('Install and restart', async () => {
        if (await confirmDialog('Updraft will close, install the new version, and open again. Your settings, Claude key, history and models stay as they are.', 'Install and restart', 'Not now')) await api.install();
      }, true));
      break;
    case 'disk-open':
      status.textContent = `Version ${s.version} is downloaded and checked. Now:`;
      steps.replaceChildren(...MAC_STEPS.map((text) => {
        const li = document.createElement('li');
        li.textContent = text;
        return li;
      }));
      actions.append(actionButton('Quit Updraft', () => api.quitForUpdate(), true), actionButton('Open the disk again', () => api.openDisk()));
      break;
    case 'installing':
      status.textContent = `Installing version ${s.version}. Updraft will open again by itself.`;
      break;
    case 'error':
      status.textContent = say(s.message);
      break;
  }
}

export function initUpdates(): void {
  api.onChanged(render);
  void api.state().then(render);
  $<HTMLButtonElement>('update-check').addEventListener('click', async () => {
    try {
      render(await api.check());
    } catch (err) {
      toast(errorText(err));
    }
  });
}
