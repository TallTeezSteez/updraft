// Home: hotkey heading, recording bar, your dictations (history), your words and latest meetings.
// Explicit .js: this runs as a browser ES module, which needs the real file name.
import { hotkeyText, say } from './platform.js';
import type { AppApi, AppStatus, SettingsSection } from '../shared/app.js';
import { displayAppName } from '../shared/app-identity.js';
import type { HistoryApi, HistoryRow, HistoryView } from '../shared/history.js';
import type { MeetingListItem, MeetingsApi } from '../shared/meetings.js';
import { computeReadiness, realMics, type ReadyTile } from '../shared/readiness.js';
import type { SettingsView } from '../shared/settings.js';
import type { VoiceApi } from '../shared/voice-test.js';
import { $, duration, errorText, formatDay, formatTime, promptDialog, toast } from './dom.js';
import { fillLabels } from './voicetest-page.js';
import type { ModalElement } from './modal.js';

const meetingsApi = (window as unknown as { meetingsApi: MeetingsApi }).meetingsApi;
const historyApi = (window as unknown as { historyApi: HistoryApi }).historyApi;
const appApi = (window as unknown as { appApi: AppApi }).appApi;
const voiceApi = (window as unknown as { voiceApi: VoiceApi }).voiceApi;

export interface HomeDeps {
  goMeetings(): void;
  openMeeting(id: string): void;
  openPrivacy(): void;
  openSettings(section: SettingsSection): void;
}

let deps: HomeDeps;
let history: HistoryView | null = null;
let hotkeyLabel = '';
let settingsView: SettingsView | null = null;
let status: AppStatus | null = null;

const STATE_TEXT: Record<ReadyTile['status'], string> = {
  ready: 'Ready',
  attention: 'Needs attention',
  starting: 'Starting',
  optional: 'Optional',
};

function tileButton(tile: ReadyTile): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = `check ${tile.status}`;
  b.setAttribute('aria-label', say(`${tile.name}: ${STATE_TEXT[tile.status]}, ${tile.value}. Open settings`));
  const state = document.createElement('span');
  state.className = 'state';
  state.textContent = STATE_TEXT[tile.status];
  const name = document.createElement('strong');
  name.textContent = tile.name;
  const value = document.createElement('small');
  value.textContent = say(tile.value);
  b.append(state, name, value);
  b.addEventListener('click', () => deps.openSettings(tile.fix));
  return b;
}

/** Recomputes the ready tiles and the sidebar's Finish setup card from the mic list and the app status. */
async function refreshReadiness(): Promise<void> {
  if (!settingsView) return;
  status ??= await appApi.status();
  const devices = realMics(await navigator.mediaDevices.enumerateDevices());
  const { tiles, setupNeeded } = computeReadiness({
    devices,
    savedMicId: settingsView.micDeviceId,
    status,
    hotkeyLabel: settingsView.hotkeyLabel,
    cleanupOn: settingsView.cleanupEnabled,
    notesOn: settingsView.meetingNotesEnabled,
  });
  const grid = $<HTMLElement>('home-tiles');
  grid.replaceChildren(...tiles.map(tileButton));
  grid.hidden = false;

  // The card lists only what can block dictation; the Claude key is optional.
  const card = $<HTMLElement>('setup-card');
  card.hidden = !setupNeeded;
  if (!setupNeeded) return card.replaceChildren();
  const items = tiles.filter((t) => t.id !== 'claude');
  const done = items.filter((t) => t.status !== 'attention').length;
  const title = document.createElement('h2');
  title.textContent = 'Finish setup';
  const bar = document.createElement('div');
  bar.className = 'progress';
  const fill = document.createElement('i');
  fill.style.width = `${Math.round((done / items.length) * 100)}%`;
  bar.append(fill);
  card.replaceChildren(
    title,
    bar,
    ...items.map((t) => {
      const b = document.createElement('button');
      b.className = 'setupitem';
      const dot = document.createElement('span');
      dot.className = t.status === 'attention' ? 'dot' : 'dot done';
      b.append(dot, say(t.status === 'attention' ? `${t.setup}: ${t.value}` : t.setup));
      b.addEventListener('click', () => deps.openSettings(t.fix));
      return b;
    }),
  );
}
let query = '';
const retrying = new Set<string>();

function meetingRow(m: MeetingListItem): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = 'rowbtn';
  const title = document.createElement('span');
  title.className = 'rowtitle';
  title.textContent = m.title;
  const meta = document.createElement('span');
  meta.className = 'meta';
  const started = new Date(m.startedAt);
  meta.textContent = `${formatDay(started)}, ${formatTime(started)} · ${duration(m.durationMs)}`;
  b.append(title, meta);
  b.addEventListener('click', () => deps.openMeeting(m.id));
  return b;
}

async function refreshMeetings(): Promise<void> {
  const list = await meetingsApi.list();
  $<HTMLElement>('home-meetings').replaceChildren(...list.slice(0, 3).map(meetingRow));
  $<HTMLElement>('home-meetings-empty').hidden = list.length > 0;
}

function appName(exe: string | null): string {
  // Dictations into this app's own window from before the rename say "Wisper"; they show as Updraft.
  return exe ? (displayAppName(exe) ?? exe).replace(/\.exe$/i, '') : 'Unknown app';
}

function small(label: string, onClick: () => Promise<void> | void, ariaLabel: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = 'btn small';
  b.textContent = label;
  b.setAttribute('aria-label', ariaLabel);
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await onClick();
    } catch (err) {
      toast(errorText(err));
    } finally {
      b.disabled = false;
    }
  });
  return b;
}

/** One dictation, with the buttons its outcome allows (see the design's outcome table). */
function historyRow(h: HistoryRow): HTMLElement {
  const row = document.createElement('div');
  row.className = 'hrow';
  const body = document.createElement('div');
  body.className = 'grow';
  const text = document.createElement('div');
  text.className = 'text';
  text.textContent = h.outcome === 'transcription-failed' ? 'No text: the speech engine failed on this one.' : h.text;
  const meta = document.createElement('span');
  meta.className = 'meta';
  meta.textContent = `${formatTime(new Date(h.at))} · ${appName(h.app)}`;
  body.append(text, meta);
  if (h.outcome === 'not-pasted' || h.outcome === 'transcription-failed') {
    const label = document.createElement('span');
    label.className = 'pill warn';
    label.textContent = h.outcome === 'not-pasted' ? "Didn't paste" : 'Transcription failed';
    body.append(' ', label);
  }

  const actions = document.createElement('div');
  actions.className = 'actions';
  const short = h.text.length > 40 ? `${h.text.slice(0, 40)}…` : h.text;
  if (h.outcome === 'transcription-failed') {
    if (retrying.has(h.id)) {
      const b = small('Retrying…', () => {}, 'Retrying');
      b.disabled = true;
      actions.append(b);
    } else if (h.canRetry) {
      actions.append(small('Retry', () => retry(h.id), 'Retry this dictation'));
    }
  } else {
    actions.append(
      small('Copy', async () => {
        await historyApi.copy(h.id);
        toast('Copied');
      }, `Copy "${short}"`),
      small('Paste again', async () => void (await historyApi.pasteAgain(h.id)), `Paste again "${short}"`),
      small('Fix text', () => fixText(h), `Fix the text of "${short}"`),
    );
    if (h.canSaveMistake) actions.append(small('Save mistake', () => saveMistake(h), `Save "${short}" as a Voice Test sample`));
  }
  actions.append(small('Delete', async () => render(await historyApi.remove(h.id)), 'Delete this dictation'));
  row.append(body, actions);
  return row;
}

/** Fix text: you type what you meant; only the changed words are kept, for Dictionary suggestions. */
async function fixText(h: HistoryRow): Promise<void> {
  const corrected = await promptDialog('What you meant (only the words you change are kept, for Dictionary suggestions)', h.text, 'Save');
  if (corrected === null || corrected === h.text) return;
  await voiceApi.fixText(h.id, corrected);
  toast('Thanks. Repeated fixes show up as suggestions on the Improvement page.');
}

/** Save This Mistake: after you confirm, this dictation's audio and your text become a Voice Test sample. */
async function saveMistake(h: HistoryRow): Promise<void> {
  const dialog = $<ModalElement>('mistake-dialog');
  const text = $<HTMLTextAreaElement>('mk-text');
  const v = await voiceApi.view();
  $<HTMLElement>('mk-heard').textContent = h.text;
  text.value = h.text;
  fillLabels($<HTMLSelectElement>('mk-mic'), $<HTMLSelectElement>('mk-place'), v);
  dialog.returnValue = '';
  dialog.showModal();
  text.focus();
  const answer = await new Promise<string>((resolve) => dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true }));
  if (answer !== 'ok') return;
  await voiceApi.saveMistake(h.id, text.value, $<HTMLSelectElement>('mk-mic').value, $<HTMLSelectElement>('mk-place').value);
  toast('Saved to your Voice Test library');
  await refreshHistory();
}

async function retry(id: string): Promise<void> {
  retrying.add(id);
  render(history);
  try {
    const result = await historyApi.retry(id);
    if (!result.ok) toast(result.error === 'No speech recognized' ? 'No speech recognized' : `Retry failed: ${result.error}`);
  } finally {
    retrying.delete(id);
    await refreshHistory();
  }
}

function render(view: HistoryView | null): void {
  if (!view) return;
  history = view;
  const section = $<HTMLElement>('home-history');
  section.hidden = false;
  $<HTMLElement>('home-words').hidden = !view.enabled || !view.available;
  $<HTMLElement>('words-today').textContent = view.wordsToday.toLocaleString();
  $<HTMLElement>('words-week').textContent = view.wordsThisWeek.toLocaleString();

  const off = !view.enabled;
  const unavailable = view.enabled && !view.available;
  $<HTMLElement>('history-off').hidden = !off;
  $<HTMLElement>('history-unavailable').hidden = !unavailable;
  const searchBox = section.querySelector<HTMLElement>('.searchbox')!;
  searchBox.hidden = off || unavailable;
  const unreadable = $<HTMLElement>('history-unreadable');
  unreadable.hidden = off || unavailable || view.unreadableDays.length === 0;
  unreadable.textContent = `${view.unreadableDays.length} day${view.unreadableDays.length === 1 ? '' : 's'} of history couldn't be read and ${view.unreadableDays.length === 1 ? 'is' : 'are'} not shown. The files are kept.`;

  const list = $<HTMLElement>('history-list');
  if (off || unavailable) {
    list.replaceChildren();
    $<HTMLElement>('history-empty').hidden = true;
    return;
  }
  const q = query.trim().toLowerCase();
  const rows = view.entries.filter((h) => !q || `${h.text} ${h.app ?? ''}`.toLowerCase().includes(q));
  const children: HTMLElement[] = [];
  let lastDay = '';
  for (const h of rows) {
    const day = formatDay(new Date(h.at));
    if (day !== lastDay) {
      const heading = document.createElement('div');
      heading.className = 'day';
      heading.textContent = day;
      children.push(heading);
      lastDay = day;
    }
    children.push(historyRow(h));
  }
  list.replaceChildren(...children);
  $<HTMLElement>('history-empty').hidden = rows.length > 0;
  $<HTMLElement>('history-empty-text').textContent = q
    ? 'No dictations match your search.'
    : say(`Hold ${hotkeyLabel} and talk. Your dictations will land here, kept only on this PC.`);
}

async function refreshHistory(): Promise<void> {
  render(await historyApi.list());
}

/** Updates everything on Home that comes from settings (the hotkey names, history on/off). */
export function renderHomeSettings(view: SettingsView): void {
  settingsView = view;
  hotkeyLabel = view.hotkeyLabel;
  void refreshReadiness();
  $<HTMLElement>('home-hotkey').textContent = view.hotkeyLabel;
  $<HTMLElement>('home-meetings-empty-text').textContent = `Press ${hotkeyText(view.meetingHotkey)} to record one.`;
  if (history && history.enabled !== view.historyEnabled) void refreshHistory();
  else render(history);
}

export function initHome(d: HomeDeps, view: SettingsView): void {
  deps = d;
  renderHomeSettings(view);
  $<HTMLButtonElement>('home-see-all').addEventListener('click', () => deps.goMeetings());
  $<HTMLButtonElement>('home-rec-stop').addEventListener('click', () => void meetingsApi.toggle().catch((err) => toast(errorText(err))));
  $<HTMLButtonElement>('history-off-settings').addEventListener('click', () => deps.openPrivacy());
  $<HTMLInputElement>('history-search').addEventListener('input', (e) => {
    query = (e.target as HTMLInputElement).value;
    render(history);
  });
  meetingsApi.onState((state) => ($<HTMLElement>('home-recbar').hidden = state.recording === null));
  meetingsApi.onListChanged(() => void refreshMeetings());
  historyApi.onChanged(() => void refreshHistory());
  appApi.onStatus((s) => {
    status = s;
    void refreshReadiness();
  });
  navigator.mediaDevices.addEventListener('devicechange', () => void refreshReadiness());
  void meetingsApi.getState().then((state) => ($<HTMLElement>('home-recbar').hidden = state.recording === null));
  void refreshMeetings();
  void refreshHistory();
}
