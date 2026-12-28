// Settings › Connectors › Your accounts: the calendar, mail and Drive switches and the Google and Microsoft rows
// (Choose client file / Set up, Sign in, Sign out). Not tied to the Connectors switch. Work happens only when the
// section opens or a button is clicked. The rules live in shared/accounts.ts, where they're tested.
// Explicit .js: this runs as a browser ES module.
import {
  ACCOUNT_MESSAGES,
  ACCOUNT_NAMES,
  accountRow,
  wantedFeatures,
  type AccountId,
  type AccountResult,
  type AccountsApi,
  type AccountsView,
  type AccountSwitch,
} from '../shared/accounts.js';
import { errorText, toast } from './dom.js';

const api = () => (window as unknown as { accountsApi?: AccountsApi }).accountsApi;

let view: AccountsView | null = null;
let working = false;
let editingIds = false;
let box: HTMLElement | null = null;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** True when this window can sign in to accounts (the preload exposes it). */
export function hasAccounts(): boolean {
  return Boolean(api());
}

function switchRow(which: AccountSwitch, text: string, hint: string, checked: boolean, error: string | null = null): HTMLElement {
  const row = el('div', 'row');
  const left = el('div');
  const label = el('label', undefined, text);
  label.htmlFor = `acct-${which}`;
  left.append(label, el('span', 'hint', hint));
  if (error) left.append(el('span', 'hint status err', `Last save failed: ${error}`));
  const sw = el('input', 'switch');
  sw.type = 'checkbox';
  sw.id = `acct-${which}`;
  sw.checked = checked;
  sw.disabled = working;
  sw.addEventListener('change', () => void run(async () => (view = await api()!.setSwitch(which, sw.checked))));
  row.append(left, sw);
  return row;
}

function idsForm(v: AccountsView): HTMLElement {
  const form = el('div', 'row cxsub');
  const fields = el('div');
  const input = (id: string, label: string, value: string | null) => {
    const wrap = el('label', 'hint', label);
    const i = el('input');
    i.id = id;
    i.type = 'text';
    i.spellcheck = false;
    i.placeholder = '00000000-0000-0000-0000-000000000000';
    i.value = value ?? '';
    wrap.append(el('br'), i);
    return { wrap, i };
  };
  const c = input('acct-ms-client', 'Application (client) ID', v.microsoftClientId);
  const t = input('acct-ms-tenant', 'Directory (tenant) ID', v.microsoftTenantId);
  fields.append(c.wrap, t.wrap);
  const buttons = el('div', 'inline');
  const save = el('button', undefined, 'Save');
  save.type = 'button';
  save.addEventListener('click', () =>
    void run(async () => {
      const r = await api()!.setMicrosoftIds(c.i.value, t.i.value);
      if (r.ok) editingIds = false;
      after(r);
    }),
  );
  const cancel = el('button', undefined, 'Cancel');
  cancel.type = 'button';
  cancel.addEventListener('click', () => {
    editingIds = false;
    render();
  });
  buttons.append(save, cancel);
  form.append(fields, buttons);
  return form;
}

function after(r: AccountResult): void {
  view = r.view;
  if (!r.ok && r.message) toast(r.message);
}

function act(id: AccountId, action: string): void {
  const a = api()!;
  if (action === 'set-up') {
    editingIds = true;
    render();
    return;
  }
  // Cancel must work while a sign-in waits, so it doesn't go through run().
  if (action === 'cancel') {
    void a.cancel(id).then((v) => {
      view = v;
      render();
    });
    return;
  }
  void run(async () => {
    if (action === 'choose-file') after(await a.chooseGoogleFile());
    else if (action === 'sign-in') {
      // The row shows "Finish signing in in your browser..." (with Cancel) from main's change notice while this waits.
      after(await a.signIn(id));
    } else if (action === 'sign-out') {
      view = await a.signOut(id);
      toast(ACCOUNT_MESSAGES.signedOut);
    }
  });
}

function render(): void {
  if (!box) return;
  const v = view;
  if (!v) {
    box.replaceChildren();
    return;
  }
  const rows: HTMLElement[] = [
    switchRow('calendarNames', 'Name meetings from my calendar', ACCOUNT_MESSAGES.calendarHint, v.calendarNames),
    switchRow('mailSearch', 'Find emails about a meeting', ACCOUNT_MESSAGES.mailHint, v.mailSearch),
    switchRow('driveSave', 'Save meeting notes to Google Drive', ACCOUNT_MESSAGES.driveHint, v.driveSave, v.driveError),
  ];
  for (const a of v.accounts) {
    const m = accountRow(a, wantedFeatures(v, a.id));
    const row = el('div', 'row');
    row.dataset.account = a.id;
    const left = el('div');
    left.append(el('span', 'label', ACCOUNT_NAMES[a.id]), el('span', m.failed ? 'hint status err' : 'hint', m.status));
    const buttons = el('div', 'inline');
    for (const b of m.buttons) {
      const button = el('button', undefined, b.label);
      button.type = 'button';
      button.disabled = working && b.action !== 'cancel';
      button.dataset.action = b.action;
      button.addEventListener('click', () => act(a.id, b.action));
      buttons.append(button);
    }
    row.append(left, buttons);
    rows.push(row);
    if (a.id === 'microsoft' && editingIds) rows.push(idsForm(v));
  }
  box.replaceChildren(...rows);
}

async function run(fn: () => Promise<unknown>): Promise<void> {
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

/** Asks main for the rows' state (on opening the section, and when a sign-in started, finished or failed). */
export async function refreshAccounts(): Promise<void> {
  const a = api();
  if (!a) return;
  try {
    view = await a.view();
    render();
  } catch (err) {
    toast(`Couldn't load your accounts: ${errorText(err)}`);
  }
}

/** The Google and Microsoft rows plus the calendar switch (made once; they update themselves). */
export function accountRowsElement(): HTMLElement {
  if (!box) {
    box = el('div', 'cxrows');
    box.dataset.accounts = '';
    render();
    api()?.onChanged(() => {
      if (box?.isConnected) void refreshAccounts();
    });
  }
  return box;
}
