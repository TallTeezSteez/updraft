// Settings › Connectors › Your accounts › Obsidian: Pick folder, then "Saving to <folder>" with Change and Stop.
// Not tied to the Connectors switch. Work happens only when the section opens or a button is clicked.
// The row's rules live in shared/obsidian.ts, where they're tested. Explicit .js: this runs as a browser ES module.
import { OBSIDIAN_MESSAGES, obsidianRow, type ObsidianApi, type ObsidianView } from '../shared/obsidian.js';
import { errorText, toast } from './dom.js';
import { say } from './platform.js';

const api = () => (window as unknown as { obsidianApi?: ObsidianApi }).obsidianApi;

let view: ObsidianView | null = null;
let working = false;
let row: HTMLElement | null = null;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** True when this window can save to Obsidian (the preload exposes it). */
export function hasObsidian(): boolean {
  return Boolean(api());
}

function render(): void {
  if (!row) return;
  const v = view ?? { enabled: false, folder: null, lastError: null };
  const m = obsidianRow(v);
  const left = el('div', 'flabel');
  const status = el('span', m.failed ? 'hint status err' : 'hint', m.status);
  status.dataset.obsidianStatus = '';
  left.append(el('span', 'label', 'Obsidian'), status);
  const buttons = el('div', 'inline');
  for (const b of m.buttons) {
    const button = el('button', 'btn', b.label);
    button.type = 'button';
    button.disabled = working;
    button.dataset.action = b.action;
    button.addEventListener('click', () => void (b.action === 'pick' ? pick() : stop()));
    buttons.append(button);
  }
  row.replaceChildren(left, buttons);
}

async function run(fn: () => Promise<void>): Promise<void> {
  if (working) return;
  working = true;
  render();
  try {
    await fn();
  } catch (err) {
    toast(errorText(err));
  } finally {
    working = false;
    render();
  }
}

function pick(): Promise<void> {
  return run(async () => {
    const r = await api()!.pick();
    view = r.view;
    if (r.ok) toast(OBSIDIAN_MESSAGES.started);
    else if (r.reason === 'refused') toast(say(r.message));
  });
}

function stop(): Promise<void> {
  return run(async () => {
    view = await api()!.stop();
    toast(OBSIDIAN_MESSAGES.stopped);
  });
}

/** Asks main for the row's state (on opening the section, and when a save finished or failed). */
export async function refreshObsidian(): Promise<void> {
  const a = api();
  if (!a) return;
  try {
    view = await a.view();
    render();
  } catch (err) {
    toast(`Couldn't load Obsidian: ${errorText(err)}`);
  }
}

/** The Obsidian row in "Your accounts" (made once; it updates itself). */
export function obsidianRowElement(): HTMLElement {
  if (!row) {
    row = el('div', 'field row');
    row.dataset.account = 'obsidian';
    render();
    api()?.onChanged(() => {
      if (row?.isConnected) void refreshObsidian();
    });
  }
  return row;
}
