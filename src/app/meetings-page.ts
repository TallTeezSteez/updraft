// The Meetings page: Record, Import and Phone upload; the Today card; Past notes (search) and Folders tabs;
// and a details side panel with Rename, Copy, Delete, a folder picker and the Notes / Transcript tabs.
// Recording, transcription, import and phone upload work exactly as before; only the page around them changed.
// Explicit .js: this runs as a browser ES module, which needs the real file name.
import { hotkeyText, say } from './platform.js';
import { meetingGroups, meetingStatusLabel, matchesMeeting, notesBody, transcriptNotes } from '../shared/meeting-text.js';
import type { MeetingListItem, MeetingsApi, MeetingsState, PhoneUploadState } from '../shared/meetings.js';
import type { SettingsView } from '../shared/settings.js';
import { ACCOUNT_MESSAGES, type AccountsApi, type MailSearchResult } from '../shared/accounts.js';
import { $, clock, confirmDialog, duration, errorText, formatDay, formatTime, promptDialog, toast } from './dom.js';
import { emptyCard as emptyDoc, renderMarkdown } from './markdown.js';
import { playControl, shownRows, stopIfNotShown } from './line-audio.js';
import { autoSpeakersNote, autoSpeakersOf, whoElement } from './speaker-menu.js';

const api = (window as unknown as { meetingsApi: MeetingsApi }).meetingsApi;

export interface MeetingsPageDeps {
  openSettings(): void;
  /** Opens the meeting note (My notes, Summary, Ask anything) for a meeting. */
  openNote(id: string): void;
}

type DocTab = 'notes' | 'transcript' | 'emails';

let els: ReturnType<typeof elements>;
let meetings: MeetingListItem[] = [];
let phoneActive = false;
let query = '';
let groupFilter: string | null = null;
let selectedId: string | null = null;
let docTab: DocTab = 'notes';
/** The text shown in the side panel, for Copy. */
let docText = '';
let meetingHotkey = hotkeyText('Ctrl+Alt+M');
let detectionOn = true;
let lastState: MeetingsState | null = null;

function elements() {
  return {
    page: document.querySelector<HTMLElement>('.page[data-page="meetings"]')!,
    grid: $<HTMLElement>('meetgrid'),
    toggle: $<HTMLButtonElement>('toggle'),
    recbar: $<HTMLElement>('meet-recbar'),
    status: $<HTMLElement>('rec-status'),
    warning: $<HTMLElement>('rec-warning'),
    job: $<HTMLElement>('job'),
    jobTitle: $<HTMLElement>('job-title'),
    jobBar: $<HTMLElement>('job-bar'),
    jobDetail: $<HTMLElement>('job-detail'),
    todayTitle: $<HTMLElement>('today-title'),
    todayText: $<HTMLElement>('today-text'),
    tabPast: $<HTMLButtonElement>('tab-past'),
    tabGroups: $<HTMLButtonElement>('tab-groups'),
    pastView: $<HTMLElement>('past-view'),
    groupsView: $<HTMLElement>('groups-view'),
    search: $<HTMLInputElement>('meetings-search'),
    groupFilter: $<HTMLElement>('group-filter'),
    groupFilterName: $<HTMLElement>('group-filter-name'),
    groupFilterClear: $<HTMLButtonElement>('group-filter-clear'),
    list: $<HTMLElement>('list'),
    empty: $<HTMLElement>('empty'),
    emptyText: $<HTMLElement>('empty-text'),
    groups: $<HTMLElement>('groups'),
    groupsEmpty: $<HTMLElement>('groups-empty'),
    folder: $<HTMLElement>('folder'),
    folderWarning: $<HTMLElement>('folder-warning'),
    openFolder: $<HTMLButtonElement>('open-folder'),
    settings: $<HTMLButtonElement>('settings'),
    importFile: $<HTMLButtonElement>('import-file'),
    phoneOpen: $<HTMLButtonElement>('phone-open'),
    phone: $<HTMLElement>('phone'),
    qr: $<HTMLElement>('qr'),
    phoneUrl: $<HTMLElement>('phone-url'),
    phoneOther: $<HTMLElement>('phone-other'),
    phoneStatus: $<HTMLElement>('phone-status'),
    phoneError: $<HTMLElement>('phone-error'),
    phoneClose: $<HTMLButtonElement>('phone-close'),
    phoneMessage: $<HTMLElement>('phone-message'),
    side: $<HTMLElement>('meetside'),
    sideTitle: $<HTMLElement>('side-title'),
    sideMeta: $<HTMLElement>('side-meta'),
    sideClose: $<HTMLButtonElement>('side-close'),
    sideStatus: $<HTMLElement>('side-status'),
    sideRename: $<HTMLButtonElement>('side-rename'),
    sideCopy: $<HTMLButtonElement>('side-copy'),
    sideDelete: $<HTMLButtonElement>('side-delete'),
    sideFolder: $<HTMLButtonElement>('side-folder'),
    sideGroup: $<HTMLSelectElement>('side-group'),
    sideTabNotes: $<HTMLButtonElement>('side-tab-notes'),
    sideTabTranscript: $<HTMLButtonElement>('side-tab-transcript'),
    sideTabEmails: $<HTMLButtonElement>('side-tab-emails'),
    sideDoc: $<HTMLElement>('side-doc'),
    mistake: $<HTMLElement>('mistake'),
    mistakeText: $<HTMLElement>('mistake-text'),
    mistakeKeep: $<HTMLButtonElement>('mistake-keep'),
    mistakeDiscard: $<HTMLButtonElement>('mistake-discard'),
  };
}

function when(m: MeetingListItem): string {
  const d = new Date(m.startedAt);
  return `${formatDay(d)}, ${formatTime(d)}`;
}

function renderToday(): void {
  if (detectionOn) {
    els.todayTitle.textContent = 'Updraft will ask when a meeting starts';
    els.todayText.textContent = `It watches for Teams and Zoom, and never records on its own. You can also press ${meetingHotkey}.`;
  } else {
    els.todayTitle.textContent = "Updraft won't ask when a meeting starts";
    els.todayText.textContent = `Turn on "Offer to record" in Settings, or press ${meetingHotkey} to record. It never records on its own.`;
  }
}

function renderState(state: MeetingsState): void {
  lastState = state;
  const rec = state.recording;
  els.page.classList.toggle('recording', rec !== null);
  els.toggle.textContent = rec ? 'Stop recording' : 'Record';
  els.recbar.hidden = !rec;
  els.status.textContent = rec ? `Recording · ${clock(rec.elapsedMs)}. Press ${meetingHotkey} to stop.` : '';
  els.warning.textContent = rec?.warning ?? '';
  els.warning.hidden = !rec?.warning;
  els.folder.textContent = state.folder;
  els.folderWarning.textContent = state.folderSyncedBy
    ? say(`This folder syncs to ${state.folderSyncedBy}, so meetings saved here leave this PC. Change it in Settings.`)
    : '';
  els.folderWarning.hidden = !state.folderSyncedBy;

  const job = state.job;
  els.job.hidden = !job;
  if (job) {
    els.jobTitle.textContent = `${job.stage === 'notes' ? 'Writing notes' : 'Transcribing'}: ${job.title}`;
    els.jobBar.style.width = `${Math.round(job.progress * 100)}%`;
    els.jobDetail.textContent = say(job.detail) + (state.queued ? ` · ${state.queued} more waiting` : '');
  }

  const m = state.mistake;
  els.mistake.hidden = !m;
  if (m) {
    const s = Math.round(m.durationMs / 1000);
    els.mistakeText.textContent = `Only ${s} second${s === 1 ? ' was' : 's were'} recorded. Keep this meeting, or throw it away.`;
  }
}

function selected(): MeetingListItem | null {
  return meetings.find((m) => m.id === selectedId) ?? null;
}

/** Busy meetings can't be renamed or deleted until they're done. */
function isBusy(m: MeetingListItem): boolean {
  if (m.status === 'recording' || m.status === 'transcribing' || m.status === 'notes' || m.status === 'recorded') return true;
  return lastState?.mistake?.id === m.id;
}

const accountsApi = () => (window as unknown as { accountsApi?: AccountsApi }).accountsApi;

/** Mail search (Settings › Connectors › Your accounts, off by default): shows the Emails tab when it's on. */
async function refreshEmailsTab(): Promise<void> {
  const a = accountsApi();
  const on = a ? await a.view().then((v) => v.mailSearch).catch(() => false) : false;
  els.sideTabEmails.hidden = !on;
  if (!on && docTab === 'emails') {
    docTab = 'notes';
    void renderDoc();
  }
}

let lastEmails: { id: string; at: number; result: MailSearchResult } | null = null;

/** The Emails tab: emails about this meeting, found only when the tab is opened. Read-only. */
async function renderEmails(id: string): Promise<void> {
  const a = accountsApi();
  if (!a) return;
  // A list refresh re-draws the panel; the same meeting's answer is reused for a minute instead of searching again.
  let r: MailSearchResult;
  if (lastEmails && lastEmails.id === id && Date.now() - lastEmails.at < 60_000) r = lastEmails.result;
  else {
    els.sideDoc.replaceChildren(emptyDoc('Looking for emails...', 'Searching your mail for this meeting\'s name, a week either side.'));
    r = await a.searchMail(id).catch((err: unknown) => ({ ok: false as const, message: errorText(err) }));
    lastEmails = { id, at: Date.now(), result: r };
  }
  if (selectedId !== id || docTab !== 'emails') return;
  if (!r.ok) {
    els.sideDoc.replaceChildren(emptyDoc('No emails', r.message));
    return;
  }
  const parts: HTMLElement[] = [];
  if (r.failed.length) {
    const p = document.createElement('p');
    p.className = 'meta';
    p.textContent = `Couldn't search ${r.failed.map((f) => (f === 'google' ? 'Gmail' : 'Outlook')).join(' and ')} this time.`;
    parts.push(p);
  }
  if (!r.hits.length) parts.push(emptyDoc('No emails', ACCOUNT_MESSAGES.mailNone));
  const lines: string[] = [];
  for (const h of r.hits) {
    const item = document.createElement('div');
    item.className = 'line mailhit';
    const top = document.createElement('div');
    const subject = document.createElement('strong');
    subject.textContent = h.subject;
    const meta = document.createElement('span');
    meta.className = 'meta';
    const when = new Date(h.at);
    meta.textContent = ` ${h.from} · ${formatDay(when)} ${formatTime(when)} · ${h.source === 'google' ? 'Gmail' : 'Outlook'}`;
    top.append(subject, meta);
    const preview = document.createElement('p');
    preview.textContent = h.preview;
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'btn small';
    open.textContent = 'Open';
    open.addEventListener('click', () => void a.openMail(h.link).catch((err: unknown) => toast(errorText(err))));
    item.append(top, preview, open);
    parts.push(item);
    lines.push(`- ${h.subject} (${h.from}, ${when.toLocaleDateString()})`);
  }
  docText = lines.join('\n');
  els.sideDoc.replaceChildren(...parts);
}

async function renderDoc(): Promise<void> {
  const m = selected();
  if (!m) return;
  els.sideTabNotes.classList.toggle('on', docTab === 'notes');
  els.sideTabTranscript.classList.toggle('on', docTab === 'transcript');
  els.sideTabNotes.setAttribute('aria-selected', String(docTab === 'notes'));
  els.sideTabTranscript.setAttribute('aria-selected', String(docTab === 'transcript'));
  els.sideTabEmails.classList.toggle('on', docTab === 'emails');
  els.sideTabEmails.setAttribute('aria-selected', String(docTab === 'emails'));
  docText = '';
  const id = m.id;
  if (docTab === 'emails') {
    await renderEmails(id);
    return;
  }
  if (docTab === 'notes') {
    const [text, mine] = await Promise.all([m.hasNotes ? api.read(id, 'notes') : Promise.resolve(''), api.readMyNotes(id).catch(() => '')]);
    if (selectedId !== id || docTab !== 'notes') return;
    const parts: HTMLElement[] = [];
    if (m.hasNotes) {
      const wrap = document.createElement('div');
      wrap.className = 'notes';
      wrap.append(renderMarkdown(notesBody(text)));
      parts.push(wrap);
    } else {
      const why =
        m.status === 'notes-failed'
          ? 'Claude notes weren\'t written for this one. The transcript is ready.'
          : m.hasTranscript
            ? 'No AI notes for this one. The transcript is ready.'
            : 'Notes appear here once the meeting has been transcribed.';
      parts.push(emptyDoc('No notes yet', why));
    }
    // What you typed in the meeting note, kept on this PC.
    if (mine.trim()) {
      const wrap = document.createElement('div');
      wrap.className = 'notes mine';
      const h = document.createElement('h3');
      h.textContent = 'Your notes';
      const body = document.createElement('div');
      body.className = 'mytext';
      body.textContent = mine;
      wrap.append(h, body);
      parts.push(wrap);
    }
    docText = [text, mine.trim() ? `## Your notes\n\n${mine}` : ''].filter(Boolean).join('\n\n');
    els.sideDoc.replaceChildren(...parts);
    stopIfNotShown();
  } else {
    if (!m.hasTranscript) {
      els.sideDoc.replaceChildren(emptyDoc('No transcript yet', say('The transcript appears here once the meeting has been transcribed on this PC.')));
      return;
    }
    const text = await api.read(id, 'transcript');
    if (selectedId !== id || docTab !== 'transcript') return;
    docText = text;
    const frag = document.createDocumentFragment();
    for (const note of transcriptNotes(text)) {
      const p = document.createElement('p');
      p.className = 'meta';
      p.textContent = note;
      frag.append(p);
    }
    // Lines play only when they have exact times and the audio is still kept; older meetings show none.
    const rows = await shownRows(m, text);
    if (selectedId !== id || docTab !== 'transcript') return;
    const speakers = autoSpeakersOf(rows);
    if (speakers.length) frag.append(autoSpeakersNote());
    if (rows.some((r) => r.playable) && m.audioExpiresAt) {
      const p = document.createElement('p');
      p.className = 'meta';
      p.textContent = say(`Audio is kept until ${formatDay(new Date(m.audioExpiresAt))}, unencrypted on this PC. The transcript stays after that.`);
      frag.append(p);
    }
    if (!rows.length) frag.append(emptyDoc('Nothing was said', 'No speech was recognized in this recording.'));
    rows.forEach((r, i) => {
      const line = document.createElement('div');
      line.className = 'line';
      const who = whoElement({
        tag: 'span',
        className: 'who',
        meetingId: id,
        index: i,
        row: r,
        names: m.speakers,
        speakers,
        onChanged: () => void refreshAfterSpeakerEdit(id),
      });
      const said = document.createElement('span');
      said.className = 'said';
      said.textContent = r.text;
      line.append(who, said);
      if (r.timed && r.playable) {
        line.classList.add('playable');
        line.prepend(playControl(id, i, `${who.textContent} at ${r.time}`, r.timed));
      }
      frag.append(line);
    });
    els.sideDoc.replaceChildren(frag);
    stopIfNotShown();
  }
}

function renderGroupPicker(m: MeetingListItem): void {
  const options: HTMLOptionElement[] = [];
  const add = (value: string, label: string) => {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    options.push(o);
  };
  add('', 'None');
  for (const g of meetingGroups(meetings)) add(`g:${g.name}`, g.name);
  add('new', 'New folder…');
  els.sideGroup.replaceChildren(...options);
  els.sideGroup.value = m.group ? `g:${m.group}` : '';
}

function renderSide(): void {
  const m = selected();
  els.side.hidden = !m;
  els.grid.classList.toggle('open', Boolean(m));
  if (!m) {
    stopIfNotShown();
    return;
  }
  els.sideTitle.textContent = m.title;
  els.sideMeta.textContent = [when(m), duration(m.durationMs), m.app].filter(Boolean).join(' · ');
  const busy = isBusy(m);
  els.sideRename.disabled = busy;
  els.sideDelete.disabled = busy;
  els.sideRename.title = busy ? 'Available once it has finished processing' : '';
  els.sideDelete.title = els.sideRename.title;

  const status = document.createDocumentFragment();
  const badge = document.createElement('span');
  badge.className = `pill ${m.status}`;
  badge.textContent = meetingStatusLabel(m);
  status.append(badge);
  if (m.error) {
    const err = document.createElement('div');
    err.className = 'error';
    err.textContent = say(m.error);
    status.append(err);
  }
  if (m.status === 'transcription-failed' || m.status === 'notes-failed') {
    const retry = document.createElement('button');
    retry.className = 'btn small primary';
    retry.textContent = m.status === 'transcription-failed' ? 'Retry transcription' : 'Retry notes';
    retry.addEventListener('click', () => void api.retry(m.id).catch((err) => toast(errorText(err))));
    status.append(retry);
  }
  els.sideStatus.replaceChildren(status);
  els.sideStatus.hidden = m.status === 'done' && !m.error;
  renderGroupPicker(m);
  void renderDoc().catch((err) => staleOr(err));
}

/**
 * An action on a meeting failed. If its folder was deleted outside Updraft, refresh quietly (it drops out of the
 * list); otherwise say what went wrong.
 */
async function staleOr(err: unknown): Promise<void> {
  const before = meetings.length;
  await refreshList().catch(() => {});
  if (meetings.length < before) toast('That meeting was deleted from the meetings folder.');
  else toast(errorText(err));
}

const NOTE_WINDOW_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="3.5" width="14" height="17" rx="2"></rect><path d="M8.5 8h7M8.5 11.5h7M8.5 15h4"></path></svg>';

/** "Open in note window": the meeting note window used while recording, for this meeting. */
function openInNoteWindow(id: string): void {
  void api.popOutNote(id).catch((err) => staleOr(err));
}

/** A past meeting in the list: the row (side panel) and its "Open in note window" button. */
function meetingItem(m: MeetingListItem): HTMLElement {
  const item = document.createElement('div');
  item.className = 'meetitem';
  if (m.id === selectedId) item.classList.add('on');
  const open = document.createElement('button');
  open.className = 'iconbtn notewin';
  open.innerHTML = NOTE_WINDOW_ICON;
  open.title = 'Open in note window';
  open.setAttribute('aria-label', `Open ${m.title} in the note window`);
  open.addEventListener('click', () => openInNoteWindow(m.id));
  item.append(meetingRow(m), open);
  return item;
}

function meetingRow(m: MeetingListItem): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = 'rowbtn meetrow';
  b.dataset.id = m.id;
  if (m.id === selectedId) b.classList.add('on');
  const body = document.createElement('span');
  body.className = 'grow';
  const title = document.createElement('span');
  title.className = 'rowtitle';
  title.textContent = m.title;
  const meta = document.createElement('span');
  meta.className = 'meta';
  meta.textContent = [when(m), duration(m.durationMs), m.group].filter(Boolean).join(' · ');
  body.append(title, meta);
  const state = document.createElement('span');
  state.className = `meta state ${m.status}`;
  state.textContent = meetingStatusLabel(m);
  b.append(body, state);
  b.setAttribute('aria-label', `${m.title}, ${when(m)}, ${duration(m.durationMs)}, ${meetingStatusLabel(m)}`);
  b.addEventListener('click', () => select(m.id));
  return b;
}

function renderList(): void {
  const rows = meetings.filter((m) => matchesMeeting(m, query) && (!groupFilter || m.group?.toLowerCase() === groupFilter.toLowerCase()));
  els.list.replaceChildren(...rows.map(meetingItem));
  els.empty.hidden = rows.length > 0;
  els.emptyText.textContent = meetings.length === 0 ? 'Record one, or import a recording.' : 'Nothing matches. Try another search.';
  els.groupFilter.hidden = !groupFilter;
  els.groupFilterName.textContent = groupFilter ? `Folder: ${groupFilter}` : '';

  const groups = meetingGroups(meetings);
  els.groups.replaceChildren(
    ...groups.map((g) => {
      const b = document.createElement('button');
      b.className = 'rowbtn';
      const title = document.createElement('span');
      title.className = 'rowtitle';
      title.textContent = g.name;
      const meta = document.createElement('span');
      meta.className = 'meta';
      meta.textContent = `${g.count} meeting${g.count === 1 ? '' : 's'} · latest ${formatDay(new Date(g.latest))}`;
      b.append(title, meta);
      b.addEventListener('click', () => {
        groupFilter = g.name;
        showTab('past');
      });
      return b;
    }),
  );
  els.groupsEmpty.hidden = groups.length > 0;
}

function showTab(tab: 'past' | 'groups'): void {
  els.tabPast.classList.toggle('on', tab === 'past');
  els.tabGroups.classList.toggle('on', tab === 'groups');
  els.tabPast.setAttribute('aria-selected', String(tab === 'past'));
  els.tabGroups.setAttribute('aria-selected', String(tab === 'groups'));
  els.pastView.hidden = tab !== 'past';
  els.groupsView.hidden = tab !== 'groups';
  renderList();
}

async function refreshList(): Promise<void> {
  meetings = await api.list();
  if (selectedId && !meetings.some((m) => m.id === selectedId)) selectedId = null;
  renderList();
  renderSide();
}

/** A speaker label was fixed: show the new names, keeping the transcript where it was scrolled to. */
async function refreshAfterSpeakerEdit(id: string): Promise<void> {
  if (selectedId !== id) return;
  const top = els.sideDoc.scrollTop;
  await refreshList();
  requestAnimationFrame(() => (els.sideDoc.scrollTop = top));
}

function select(id: string | null): void {
  if (id !== selectedId) docTab = 'notes';
  selectedId = id;
  const m = selected();
  if (m && !m.hasNotes && m.hasTranscript) docTab = 'transcript';
  for (const row of els.list.querySelectorAll<HTMLElement>('.meetrow')) {
    row.classList.toggle('on', row.dataset.id === id);
    row.parentElement?.classList.toggle('on', row.dataset.id === id);
  }
  renderSide();
}

function renderPhone(state: PhoneUploadState): void {
  phoneActive = state.active;
  els.phone.hidden = !state.active;
  els.phoneOpen.disabled = state.active;
  // The SVG comes from the qrcode library in the main process, never from the network.
  if (state.active && state.qrSvg) els.qr.innerHTML = state.qrSvg;
  els.phoneUrl.textContent = state.url ?? '';
  els.phoneOther.textContent = state.otherUrls.length ? `If the code doesn't work, try: ${state.otherUrls.join('  or  ')}` : '';
  els.phoneStatus.textContent = state.status ?? '';
  els.phoneError.textContent = say(state.error ?? '');
  // When it isn't open, show why it closed (timed out, or no network) under the buttons.
  const message = state.active ? '' : (state.error ?? state.status ?? '');
  els.phoneMessage.textContent = message;
  els.phoneMessage.hidden = !message;
}

/** Opens a meeting's details (from Home's Latest meetings). */
export async function openMeeting(id: string): Promise<void> {
  if (!meetings.some((m) => m.id === id)) await refreshList();
  if (!meetings.some((m) => m.id === id)) return;
  groupFilter = null;
  query = '';
  els.search.value = '';
  showTab('past');
  select(id);
  els.list.querySelector<HTMLElement>(`.meetrow.on`)?.scrollIntoView({ block: 'nearest' });
}

/** Called when the user switches to another page: the phone page only stays open while its QR code is visible. */
export function leaveMeetings(): void {
  if (phoneActive) void api.phoneStop();
}

export function isViewerOpen(): boolean {
  return selectedId !== null;
}

export function closeMeetingViewer(): void {
  select(null);
}

/** Settings the page shows: the meeting hotkey and whether Updraft offers to record. */
export function renderMeetingsSettings(view: SettingsView): void {
  meetingHotkey = hotkeyText(view.meetingHotkey);
  detectionOn = view.meetingDetection;
  if (els) {
    renderToday();
    if (lastState) renderState(lastState);
  }
}

async function guarded(el: HTMLButtonElement, fn: () => Promise<void>): Promise<void> {
  el.disabled = true;
  try {
    await fn();
  } catch (err) {
    toast(errorText(err));
  } finally {
    el.disabled = false;
    renderSide();
  }
}

export function initMeetings(deps: MeetingsPageDeps): void {
  els = elements();
  renderToday();
  els.toggle.addEventListener('click', async () => {
    els.toggle.disabled = true;
    try {
      await api.toggle();
    } catch (err) {
      toast(`Couldn't start recording: ${errorText(err)}`);
    } finally {
      els.toggle.disabled = false;
    }
  });
  els.importFile.addEventListener('click', async () => {
    els.importFile.disabled = true;
    try {
      const count = await api.importFile();
      if (count) toast(`Added ${count} recording${count === 1 ? '' : 's'}. Transcribing...`);
    } catch (err) {
      toast(`Couldn't import: ${errorText(err)}`);
    } finally {
      els.importFile.disabled = false;
    }
  });
  els.phoneOpen.addEventListener('click', async () => {
    try {
      renderPhone(await api.phoneStart());
    } catch (err) {
      toast(`Couldn't open the phone page: ${errorText(err)}`);
    }
  });
  els.phoneClose.addEventListener('click', () => void api.phoneStop());
  api.onPhoneState(renderPhone);
  els.openFolder.addEventListener('click', () => void api.openFolder().catch((err) => toast(errorText(err))));
  els.settings.addEventListener('click', () => deps.openSettings());

  els.tabPast.addEventListener('click', () => showTab('past'));
  els.tabGroups.addEventListener('click', () => showTab('groups'));
  els.search.addEventListener('input', () => {
    query = els.search.value;
    renderList();
  });
  els.groupFilterClear.addEventListener('click', () => {
    groupFilter = null;
    renderList();
  });

  els.sideClose.addEventListener('click', () => select(null));
  els.sideTabNotes.addEventListener('click', () => {
    docTab = 'notes';
    void renderDoc();
  });
  els.sideTabTranscript.addEventListener('click', () => {
    docTab = 'transcript';
    void renderDoc();
  });
  els.sideTabEmails.addEventListener('click', () => {
    docTab = 'emails';
    void renderDoc();
  });
  void refreshEmailsTab();
  accountsApi()?.onChanged(() => void refreshEmailsTab());
  els.sideCopy.addEventListener('click', async () => {
    if (!docText) return toast('Nothing to copy yet');
    await navigator.clipboard.writeText(docText);
    toast('Copied');
  });
  $<HTMLButtonElement>('side-note').addEventListener('click', () => {
    if (selectedId) deps.openNote(selectedId);
  });
  $<HTMLButtonElement>('side-notewin').addEventListener('click', () => {
    if (selectedId) openInNoteWindow(selectedId);
  });
  els.sideFolder.addEventListener('click', () => {
    if (selectedId) void api.open(selectedId, 'folder').catch((err) => toast(errorText(err)));
  });
  els.sideRename.addEventListener('click', () =>
    void guarded(els.sideRename, async () => {
      const m = selected();
      if (!m) return;
      const title = await promptDialog('Rename this meeting', m.title, 'Rename');
      if (!title || title === m.title) return;
      selectedId = await api.rename(m.id, title);
      await refreshList();
      toast('Renamed');
    }),
  );
  els.sideDelete.addEventListener('click', () =>
    void guarded(els.sideDelete, async () => {
      const m = selected();
      if (!m) return;
      const ok = await confirmDialog(say(`Delete "${m.title}"? Its recording, transcript and notes are removed from this PC.`), 'Delete', 'Cancel');
      if (!ok) return;
      await api.remove(m.id);
      selectedId = null;
      await refreshList();
      toast('Meeting deleted');
    }),
  );
  els.sideGroup.addEventListener('change', async () => {
    const m = selected();
    if (!m) return;
    let group: string | null = null;
    if (els.sideGroup.value === 'new') {
      group = await promptDialog('Name the folder (a job, team, or project)', '', 'Add');
      if (!group) return renderGroupPicker(m);
    } else if (els.sideGroup.value.startsWith('g:')) group = els.sideGroup.value.slice(2);
    try {
      await api.setGroup(m.id, group);
      await refreshList();
      toast(group ? `Filed under ${group}` : 'Removed from its folder');
    } catch (err) {
      toast(errorText(err));
    }
  });

  els.mistakeKeep.addEventListener('click', () => {
    const id = lastState?.mistake?.id;
    if (id) void api.keep(id).catch((err) => toast(errorText(err)));
  });
  els.mistakeDiscard.addEventListener('click', () => {
    const id = lastState?.mistake?.id;
    if (id) void api.discard(id).then(() => toast('Recording discarded'), (err) => toast(errorText(err)));
  });

  api.onState(renderState);
  api.onListChanged(() => void refreshList());
  void (async () => {
    renderState(await api.getState());
    await refreshList();
  })();
}
