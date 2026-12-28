// Style: pick a tone (Formal, Clear, Casual) for each kind of app. Saved in settings; used by Claude cleanup.
// Explicit .js: this runs as a browser ES module, which needs the real file name.
import type { SettingsApi, SettingsView } from '../shared/settings.js';
import { APP_KIND_INFO, APP_KINDS, TONE_INFO, TONES, type AppKind, type Tone } from '../shared/style.js';
import { $, errorText, toast } from './dom.js';

const api = (window as unknown as { settingsApi: SettingsApi }).settingsApi;

let view: SettingsView | null = null;
let kind: AppKind = 'personal';
let onSaved: (v: SettingsView) => void = () => {};

function render(): void {
  if (!view) return;
  const v = view;
  $<HTMLElement>('style-tabs').replaceChildren(
    ...APP_KINDS.map((k) => {
      const b = document.createElement('button');
      b.className = `tab${k === kind ? ' on' : ''}`;
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(k === kind));
      b.textContent = APP_KIND_INFO[k].label;
      b.addEventListener('click', () => {
        kind = k;
        render();
      });
      return b;
    }),
  );
  $<HTMLElement>('style-apps').textContent = APP_KIND_INFO[kind].apps;
  $<HTMLElement>('style-off').hidden = v.cleanupEnabled;
  $<HTMLElement>('style-tones').replaceChildren(
    ...TONES.map((t) => {
      const info = TONE_INFO[t];
      const on = v.styles[kind] === t;
      const b = document.createElement('button');
      b.className = `tone${on ? ' on' : ''}`;
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(on));
      const name = document.createElement('strong');
      name.textContent = info.name;
      const desc = document.createElement('span');
      desc.className = 'meta';
      desc.textContent = info.desc;
      const sample = document.createElement('span');
      sample.className = 'sample';
      sample.textContent = info.sample;
      b.append(name, desc, sample);
      b.addEventListener('click', () => void pick(t));
      return b;
    }),
  );
}

async function pick(tone: Tone): Promise<void> {
  if (!view || view.styles[kind] === tone) return;
  try {
    const next = await api.update({ styles: { ...view.styles, [kind]: tone } });
    onSaved(next);
    toast(`${APP_KIND_INFO[kind].label}: ${TONE_INFO[tone].name}`);
  } catch (err) {
    toast(`Not saved: ${errorText(err)}`);
  }
}

export function renderStyleSettings(next: SettingsView): void {
  view = next;
  render();
}

export function initStyle(deps: { onSaved(view: SettingsView): void; openAi(): void }, initial: SettingsView): void {
  onSaved = deps.onSaved;
  $<HTMLButtonElement>('style-ai').addEventListener('click', () => deps.openAi());
  renderStyleSettings(initial);
}
