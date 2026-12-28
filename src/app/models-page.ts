// The Speech Models page. Downloads, progress and removal happen in the main process; this only shows them.
// Explicit .js: this runs as a browser ES module.
import type { ModelsApi, ModelsView, ModelView } from '../shared/models.js';
import { $, button, confirmDialog, errorText, toast } from './dom.js';
import { say } from './platform.js';

const api = (window as unknown as { modelsApi: ModelsApi }).modelsApi;
let view: ModelsView | null = null;

const HEADINGS: Record<ModelView['group'], string> = {
  dictation: 'Dictation',
  extras: 'Live preview and meetings',
  nvidia: 'NVIDIA graphics card',
};

function sizeText(mb: number): string {
  return mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${mb} MB`;
}

const act = (fn: () => Promise<ModelsView>) => async () => {
  try {
    render(await fn());
  } catch (err) {
    toast(errorText(err));
  }
};

function modelCard(m: ModelView, busy: boolean): HTMLElement {
  const card = document.createElement('div');
  card.className = 'card modelcard';
  card.dataset.model = m.id;

  const head = document.createElement('div');
  head.className = 'modelhead';
  const name = document.createElement('strong');
  name.textContent = m.name;
  head.append(name);
  for (const [show, text, cls] of [
    [m.inUse, 'In use', 'on'],
    [m.recommended, 'Best for this computer', 'best'],
    [m.status === 'included', 'Included', ''],
    [m.status === 'installed' && !m.inUse, 'Downloaded', ''],
  ] as const) {
    if (!show) continue;
    const badge = document.createElement('span');
    badge.className = `pill ${cls}`;
    badge.textContent = text;
    head.append(badge);
  }
  const technical = document.createElement('div');
  technical.className = 'modeltech';
  technical.textContent = m.technical;
  const description = document.createElement('p');
  description.className = 'hint';
  description.textContent = say(m.description);

  const actions = document.createElement('div');
  actions.className = 'modelactions';
  if (m.status === 'downloading') {
    const bar = document.createElement('progress');
    bar.max = 100;
    bar.value = m.percent ?? 0;
    bar.setAttribute('aria-label', `Downloading ${m.name}`);
    const pct = document.createElement('span');
    pct.className = 'meta';
    pct.textContent = `${m.percent ?? 0}%`;
    actions.append(bar, pct, button('Cancel', act(() => api.cancel())));
  } else {
    if (m.status === 'available') {
      const get = button(`Download (${sizeText(m.sizeMb)})`, act(() => api.download(m.id)));
      get.disabled = busy || m.unavailable !== null;
      actions.append(get);
    }
    if (m.selectable && !m.inUse && m.status !== 'available') actions.append(button('Use this', act(() => api.use(m.id))));
    if (m.removable) {
      actions.append(button('Remove', async () => {
        if (!(await confirmDialog(say(`Remove ${m.name} (${sizeText(m.sizeMb)}) from this PC? You can download it again later.`), 'Remove', 'Cancel'))) return;
        await act(() => api.remove(m.id))();
      }));
    }
  }
  card.append(head, technical, description);
  if (m.unavailable && m.status === 'available') {
    const note = document.createElement('p');
    note.className = 'hint';
    note.textContent = say(m.unavailable);
    card.append(note);
  }
  if (m.error) {
    const err = document.createElement('p');
    err.className = 'status err';
    err.textContent = say(m.error);
    card.append(err);
  }
  card.append(actions);
  return card;
}

function firstRunCard(v: ModelsView): HTMLElement | null {
  if (!v.firstRun) return null;
  const best = v.items.find((m) => m.id === v.recommendedId);
  const card = document.createElement('div');
  card.className = 'card reminder';
  card.id = 'models-first-run';
  const title = document.createElement('h2');
  title.className = 'section';
  title.textContent = 'Welcome to Updraft';
  const text = document.createElement('p');
  text.className = 'hint';
  const needsDownload = best && best.status === 'available';
  text.textContent = say(
    needsDownload
      ? `You can dictate right now with the included model. For better accuracy, we suggest ${best.name}. ${v.recommendedWhy} You can keep dictating while it downloads.`
      : `You can dictate right now. ${best?.name ?? 'The included model'} is the best fit for this computer. ${v.recommendedWhy}`,
  );
  const actions = document.createElement('div');
  actions.className = 'modelactions';
  if (needsDownload && best) {
    const get = button(`Download ${best.name} (${sizeText(best.sizeMb)})`, async () => {
      try {
        await api.download(best.id);
        render(await api.finishFirstRun());
      } catch (err) {
        toast(errorText(err));
      }
    });
    get.disabled = v.downloading;
    actions.append(get);
  }
  actions.append(button(needsDownload ? 'Not now' : 'Got it', act(() => api.finishFirstRun())));
  card.append(title, text, actions);
  return card;
}

function render(next: ModelsView): void {
  view = next;
  const list = $<HTMLElement>('models-list');
  const parts: HTMLElement[] = [];
  const welcome = firstRunCard(next);
  if (welcome) parts.push(welcome);
  for (const group of ['dictation', 'extras', 'nvidia'] as const) {
    const items = next.items.filter((m) => m.group === group);
    if (!items.length) continue;
    const heading = document.createElement('h2');
    heading.className = 'section';
    heading.textContent = HEADINGS[group];
    parts.push(heading);
    if (group === 'nvidia' && next.gpuNote) {
      const note = document.createElement('p');
      note.className = 'hint';
      note.textContent = next.gpuNote;
      parts.push(note);
    }
    parts.push(...items.map((m) => modelCard(m, next.downloading)));
  }
  list.replaceChildren(...parts);
}

export function initModels(): void {
  api.onChanged((next) => {
    if (document.querySelector('.page[data-page="models"]:not([hidden])') || view?.firstRun !== next.firstRun) render(next);
    else view = next;
  });
}

export async function showModels(): Promise<void> {
  try {
    render(await api.view());
  } catch (err) {
    toast(errorText(err));
  }
}
