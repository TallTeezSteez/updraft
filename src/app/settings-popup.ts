// The Settings pop-up: the old Settings window's logic (src/settings/settings.ts), moved into the main
// window's dialog with the same controls, plus Theme, Clear log file, the privacy notes and About.
// Explicit .js: this runs as a browser ES module, which needs the real file name.
import { DEFAULT_SETTINGS_SECTION, SETTINGS_SECTIONS, settingsSectionFor, type AppApi, type LegacySettingsSection, type SettingsSection } from '../shared/app.js';
import { hotkeyText, isMac, say } from './platform.js';
import { languageNote, modelLabel } from '../shared/models.js';
import type { HistoryApi } from '../shared/history.js';
import { CLEANUP_MODELS, MEETING_APPS, glassLook, lookFor, type MeetingAudioRetention, type Settings, type SettingsApi, type SettingsView, type Theme } from '../shared/settings.js';
import type { MeetingsApi } from '../shared/meetings.js';
import type { ClipboardApi, ClipboardRetention } from '../shared/clipboard.js';
import { $, confirmDialog, errorText, toast } from './dom.js';
import { connectorsShown, initConnectorsPage } from './connectors-page.js';
import { focusShortcutsSearch, initShortcutsPage, showShortcutsPage } from './shortcuts-page.js';
import type { ModalElement } from './modal.js';

const api = (window as unknown as { settingsApi: SettingsApi }).settingsApi;
const appApi = (window as unknown as { appApi: AppApi }).appApi;
const historyApi = (window as unknown as { historyApi: HistoryApi }).historyApi;
const meetingsApi = (window as unknown as { meetingsApi: MeetingsApi }).meetingsApi;

export interface SettingsPopupDeps {
  goMeetings(): void;
  goDictionary(): void;
  goModels(): void;
  /** Close Settings and open one of the main window's pages. */
  goPage(page: string): void;
  /** Called with every new settings view, so Home and the theme stay in sync. */
  onView(view: SettingsView): void;
  /** The transparency slider moved: show it right away (it's saved a moment later). */
  previewTransparency?(percent: number): void;
}

const TITLES: Record<SettingsSection, string> = {
  appearance: 'Look',
  speaking: 'Speaking',
  writing: 'Writing',
  shortcuts: 'Shortcuts',
  meetings: 'Meetings',
  clipboard: 'Clipboard',
  privacy: 'Privacy',
  connectors: 'Connectors',
  about: 'About & updates',
};

let deps: SettingsPopupDeps;
let capturing = false;
/** The shortcutsPage setting, as last shown: the Shortcuts menu item and page exist only while it's on. */
let shortcutsOn = false;
let flashTimer = 0;
/** The section on show (the search goes back to it when it's cleared). */
let current: SettingsSection = DEFAULT_SETTINGS_SECTION;
let els: ReturnType<typeof elements>;

function elements() {
  return {
    dialog: $<ModalElement>('settings-dialog'),
    title: $<HTMLElement>('settings-title'),
    close: $<HTMLButtonElement>('settings-close'),
    launchAtLogin: $<HTMLInputElement>('launch-at-login'),
    autoUpdate: $<HTMLInputElement>('auto-update'),
    shortcutsPage: $<HTMLInputElement>('shortcuts-page'),
    shortcutsNav: $<HTMLButtonElement>('settings-nav-shortcuts'),
    pillIdle: $<HTMLInputElement>('pill-idle'),
    slimPill: $<HTMLInputElement>('slim-pill'),
    slimPillRow: $<HTMLElement>('slim-pill-row'),
    search: $<HTMLInputElement>('settings-search'),
    searchStatus: $<HTMLElement>('settings-search-status'),
    createShortcuts: $<HTMLButtonElement>('create-shortcuts'),
    shortcutsStatus: $<HTMLElement>('shortcuts-status'),
    themePicker: $<HTMLDivElement>('theme-picker'),
    themeName: $<HTMLSpanElement>('theme-name'),
    themeFollow: $<HTMLInputElement>('theme-follow'),
    transparency: $<HTMLInputElement>('transparency'),
    transparencyValue: $<HTMLOutputElement>('transparency-value'),
    transparencyReset: $<HTMLButtonElement>('transparency-reset'),
    hotkey: $<HTMLElement>('hotkey'),
    hotkeyChange: $<HTMLButtonElement>('hotkey-change'),
    doubleTap: $<HTMLInputElement>('double-tap'),
    tapToggle: $<HTMLInputElement>('tap-toggle'),
    avoidBt: $<HTMLInputElement>('avoid-bt'),
    avoidBtRow: $<HTMLElement>('avoid-bt-row'),
    macKeyRow: $<HTMLElement>('mac-dictation-key-row'),
    macKey: $<HTMLInputElement>('mac-dictation-key'),
    liveDictation: $<HTMLInputElement>('live-dictation'),
    liveOtherLanguages: $<HTMLInputElement>('live-other-languages'),
    whisperMode: $<HTMLInputElement>('whisper-mode'),
    holdSpaceMute: $<HTMLInputElement>('hold-space-mute'),
    pauseMedia: $<HTMLInputElement>('pause-media'),
    airpodsGestures: $<HTMLInputElement>('airpods-gestures'),
    airpodsRow: $<HTMLElement>('airpods-row'),
    liveStatus: $<HTMLElement>('live-status'),
    mic: $<HTMLSelectElement>('mic'),
    warm: $<HTMLInputElement>('warm'),
    language: $<HTMLSelectElement>('language'),
    languageNote: $('language-note'),
    model: $<HTMLSelectElement>('model'),
    speechEngine: $<HTMLSelectElement>('speech-engine'),
    openDictionary: $<HTMLButtonElement>('open-dictionary'),
    dictSummary: $<HTMLElement>('dict-summary'),
    cleanup: $<HTMLInputElement>('cleanup'),
    cleanupModel: $<HTMLSelectElement>('cleanup-model'),
    apiKey: $<HTMLInputElement>('api-key'),
    apiKeySave: $<HTMLButtonElement>('api-key-save'),
    apiKeyClear: $<HTMLButtonElement>('api-key-clear'),
    apiKeyStatus: $<HTMLElement>('api-key-status'),
    testText: $<HTMLInputElement>('test-text'),
    testRun: $<HTMLButtonElement>('test-run'),
    testStatus: $<HTMLElement>('test-status'),
    paste: $<HTMLInputElement>('paste'),
    sendIt: $<HTMLInputElement>('send-it'),
    pasteHint: $<HTMLElement>('paste-hint'),
    numbersDigits: $<HTMLInputElement>('numbers-digits'),
    restore: $<HTMLInputElement>('restore'),
    historyEnabled: $<HTMLInputElement>('history-enabled'),
    historyDays: $<HTMLSelectElement>('history-days'),
    saveRecordings: $<HTMLInputElement>('save-recordings'),
    meetingHotkey: $<HTMLElement>('meeting-hotkey'),
    meetingHotkeyChange: $<HTMLButtonElement>('meeting-hotkey-change'),
    meetingsFolder: $<HTMLInputElement>('meetings-folder'),
    meetingsFolderChoose: $<HTMLButtonElement>('meetings-folder-choose'),
    meetingsFolderWarning: $<HTMLElement>('meetings-folder-warning'),
    meetingDetection: $<HTMLInputElement>('meeting-detection'),
    ignoredRow: $<HTMLElement>('ignored-row'),
    ignoredApps: $<HTMLElement>('ignored-apps'),
    meetingNotes: $<HTMLInputElement>('meeting-notes'),
    meetingNotesModel: $<HTMLSelectElement>('meeting-notes-model'),
    meetingAudioRetention: $<HTMLSelectElement>('meeting-audio-retention'),
    meetingNoteAuto: $<HTMLInputElement>('meeting-note-auto'),
    meetingLive: $<HTMLInputElement>('meeting-live'),
    meetingSpeakers: $<HTMLInputElement>('meeting-speakers'),
    meetingSpeakersStatus: $<HTMLElement>('meeting-speakers-status'),
    openMeetings: $<HTMLButtonElement>('open-meetings'),
    clearLog: $<HTMLButtonElement>('clear-log'),
    version: $<HTMLElement>('version'),
    openLog: $<HTMLButtonElement>('open-log'),
    openFiles: $<HTMLButtonElement>('open-files'),
    licenseCatppuccin: $<HTMLButtonElement>('license-catppuccin'),
    licensePlex: $<HTMLButtonElement>('license-plex'),
  };
}

function setStatus(el: HTMLElement, message: string, kind: '' | 'ok' | 'err' = ''): void {
  el.textContent = message;
  el.className = `status ${kind}`;
}

function option(value: string, label: string): HTMLOptionElement {
  const o = document.createElement('option');
  o.value = value;
  o.textContent = label;
  return o;
}

async function save(patch: Partial<Settings>): Promise<void> {
  try {
    render(await api.update(patch));
    toast('Saved');
  } catch (err) {
    toast(`Not saved: ${errorText(err)}`);
  }
}

async function fillMics(selected: string | null): Promise<void> {
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  els.mic.replaceChildren(option('', say('Windows default')));
  for (const d of devices) {
    if (d.deviceId === 'default' || d.deviceId === 'communications') continue; // aliases of real devices
    els.mic.append(option(d.deviceId, d.label || 'Microphone'));
  }
  els.mic.value = selected ?? '';
  if (els.mic.value !== (selected ?? '')) els.mic.value = ''; // saved device is unplugged
}

function markEnv(el: HTMLElement, key: keyof Settings, view: SettingsView): void {
  const label = el.closest('.row')?.querySelector('label, .label');
  label?.querySelector('.env')?.remove();
  if (label && view.envOverrides.includes(key)) {
    const note = document.createElement('span');
    note.className = 'env';
    note.textContent = ' (set by env var this run)';
    label.append(note);
  }
}

/** Settings → Clipboard. */
function renderClipboardSettings(view: SettingsView): void {
  ($('clip-enabled') as HTMLInputElement).checked = view.clipboardEnabled;
  const paused = $('clip-paused') as HTMLInputElement;
  paused.checked = view.clipboardPaused;
  paused.disabled = !view.clipboardEnabled;
  ($('clip-retention') as HTMLSelectElement).value = String(view.clipboardRetention);
  $('clip-picker-key').textContent = hotkeyText(view.clipboardPickerHotkey);
  $('clip-ignored').replaceChildren(
    ...view.clipboardIgnoredApps.map((app) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'namechip';
      b.textContent = `${app} ×`;
      b.setAttribute('aria-label', `Stop ignoring ${app}`);
      b.addEventListener('click', () => void save({ clipboardIgnoredApps: view.clipboardIgnoredApps.filter((a) => a !== app) }));
      return b;
    }),
  );
}

function initClipboardSettings(): void {
  const clip = (window as unknown as { clipboardApi: ClipboardApi }).clipboardApi;
  ($('clip-enabled') as HTMLInputElement).addEventListener('change', (e) => void save({ clipboardEnabled: (e.target as HTMLInputElement).checked }));
  ($('clip-paused') as HTMLInputElement).addEventListener('change', (e) => void save({ clipboardPaused: (e.target as HTMLInputElement).checked }));
  ($('clip-retention') as HTMLSelectElement).addEventListener('change', async (e) => {
    const raw = (e.target as HTMLSelectElement).value;
    const retention = (raw === 'forever' ? 'forever' : Number(raw)) as ClipboardRetention;
    const current = await api.get();
    const shorter = retention !== 'forever' && (current.clipboardRetention === 'forever' || retention < current.clipboardRetention);
    if (shorter && !(await confirmDialog(`Keep clipboard history for ${raw === '365' ? '1 year' : `${raw} days`}? Older unpinned items are deleted now. Pinned items stay.`, 'Change', 'Cancel'))) {
      (e.target as HTMLSelectElement).value = String(current.clipboardRetention);
      return;
    }
    void save({ clipboardRetention: retention });
  });
  $('clip-picker-change').addEventListener('click', async () => {
    toast('Press the new shortcut (Esc to cancel)');
    const spec = await api.captureHotkey();
    if (!spec) return;
    const check = await clip.checkShortcut('', spec);
    if (!check.ok) return toast(`Not changed: ${check.conflict}`);
    if (check.warning && !(await confirmDialog(`${check.warning} Use ${hotkeyText(spec)} anyway?`, 'Use it', 'Cancel'))) return;
    void save({ clipboardPickerHotkey: spec });
  });
  $('clip-ignore-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('clip-ignore-app') as HTMLInputElement;
    const app = input.value.trim();
    if (!app) return;
    const current = await api.get();
    input.value = '';
    void save({ clipboardIgnoredApps: [...current.clipboardIgnoredApps, isMac || /\.exe$/i.test(app) ? app : `${app}.exe`] });
  });
}

let transparencyTimer = 0;
/** The shared theme picker (theme/themes.js), drawn once; set() marks the picked card. */
let themePicker: { set(id: string): void } | null = null;
let shownTheme = '';

/** Theme row, picker and Follow Windows switch. Follow Windows marks the look it's showing. */
function renderTheme(view: SettingsView): void {
  const look = lookFor(view.theme, window.matchMedia('(prefers-color-scheme: dark)').matches);
  els.themeFollow.checked = view.theme === 'system';
  els.themeName.textContent = window.Themes?.find(look).name ?? look;
  if (look !== shownTheme) {
    shownTheme = look;
    themePicker?.set(look);
  }
}


/** The slider and its value; it works with the dark themes. Light themes and Follow Windows stay solid. */
function renderTransparency(view: SettingsView): void {
  if (document.activeElement !== els.transparency) els.transparency.value = String(view.windowTransparency);
  els.transparencyValue.textContent = `${els.transparency.value}%`;
  const glass = glassLook(view.theme);
  els.transparency.disabled = !glass;
  els.transparencyReset.disabled = !glass || view.windowTransparency === 0;
  els.transparency.title = glass ? '' : 'Window transparency works with the dark themes';
}

let liveTimer = 0;
/** Which engine live dictation uses on this PC, and why. Re-checks every second while it's starting. */
function renderLiveStatus(view: SettingsView): void {
  const s = view.liveStatus;
  const why = s.state === 'ready' ? s.why : '';
  const text =
    !view.liveDictation || s.state === 'off'
      ? ''
      : s.state === 'starting'
        ? 'Starting the live engine…'
        : s.state === 'ready'
          ? `Using ${s.label}. ${why.charAt(0).toUpperCase()}${why.slice(1)}.`
          : `Couldn't start: ${s.error}. Dictation still works as before.`;
  els.liveStatus.textContent = text;
  els.liveStatus.hidden = !text;
  clearTimeout(liveTimer);
  if (view.liveDictation && s.state === 'starting' && els.dialog.open) {
    liveTimer = window.setTimeout(async () => renderLiveStatus(await api.get()), 1000);
  }
}

function render(view: SettingsView): void {
  els.launchAtLogin.checked = view.launchAtLogin;
  shortcutsOn = view.shortcutsPage;
  els.shortcutsPage.checked = view.shortcutsPage;
  els.shortcutsNav.hidden = !view.shortcutsPage;
  els.autoUpdate.checked = view.autoUpdate;
  els.pillIdle.checked = view.pillIdle;
  els.slimPill.checked = view.slimPill;
  els.slimPillRow.hidden = !view.slimPillSupported;
  renderTheme(view);
  renderTransparency(view);
  renderClipboardSettings(view);
  els.hotkey.textContent = hotkeyText(view.hotkey).split('+').join(' + ');
  els.doubleTap.checked = view.doubleTapHandsFree;
  els.tapToggle.checked = view.tapToToggle;
  // A single tap already starts hands-free, so double-tap has nothing to do.
  els.doubleTap.disabled = view.tapToToggle;
  els.avoidBtRow.hidden = !isMac;
  els.avoidBt.checked = view.avoidBluetoothMic;
  for (const box of document.querySelectorAll<HTMLElement>('.system-limits')) {
    box.hidden = view.systemLimits.length === 0;
    box.textContent = view.systemLimits.join(' ');
  }
  els.macKeyRow.hidden = view.macDictationKey === null;
  els.macKey.checked = view.macDictationKey?.on ?? false;
  els.liveDictation.checked = view.liveDictation;
  els.liveOtherLanguages.checked = view.livePreviewOtherLanguages;
  els.whisperMode.checked = view.whisperMode;
  els.holdSpaceMute.checked = view.holdSpaceMute;
  els.pauseMedia.checked = view.pauseMediaWhileDictating;
  els.airpodsGestures.checked = view.airpodsGestures;
  els.airpodsRow.hidden = !isMac;
  renderLiveStatus(view);
  els.warm.checked = view.keepMicWarm;
  els.language.value = view.language;
  if (els.language.value !== view.language) {
    els.language.append(option(view.language, view.language));
    els.language.value = view.language;
  }

  els.model.replaceChildren(option('', 'Best installed'), ...view.installedModels.map((m) => option(m, modelLabel(m))));
  els.model.value = view.whisperModel ?? '';
  els.speechEngine.value = view.speechEngine;
  // English-only models can't understand other languages; say which model is used instead, or what to download.
  const note = languageNote(view.language, view.whisperModel, view.installedModels);
  els.languageNote.textContent = note;
  els.languageNote.hidden = note === '';

  const n = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;
  els.dictSummary.textContent = `You have ${n(view.vocabulary.length, 'word')}, ${n(view.replacements.length, 'replacement')} and ${n(view.snippets.length, 'snippet')}.`;
  els.cleanup.checked = view.cleanupEnabled;
  els.cleanupModel.replaceChildren(...CLEANUP_MODELS.map((m) => option(m.id, m.label)));
  els.cleanupModel.value = view.cleanupModel;
  setStatus(els.apiKeyStatus, view.hasApiKey ? 'A key is saved.' : 'No key saved.', view.hasApiKey ? 'ok' : '');
  els.apiKeyClear.disabled = !view.hasApiKey;

  els.paste.checked = view.pasteEnabled;
  els.sendIt.checked = view.sendItEnter;
  // Nothing is pasted with paste off, so there's nothing to send.
  els.sendIt.disabled = !view.pasteEnabled;
  els.numbersDigits.checked = view.writeNumbersAsDigits;
  els.pasteHint.textContent = view.historyEnabled ? "Off: the text isn't pasted. Find it on Home." : "Off: the text isn't pasted.";
  els.restore.value = String(view.pasteRestoreDelayMs);
  els.saveRecordings.checked = view.saveRecordings;
  els.historyEnabled.checked = view.historyEnabled;
  els.historyDays.value = String(view.historyRetentionDays);
  els.historyDays.disabled = !view.historyEnabled;

  els.meetingHotkey.textContent = hotkeyText(view.meetingHotkey).split('+').join(' + ');
  els.meetingsFolder.value = view.meetingsFolderResolved;
  els.meetingsFolderWarning.textContent = view.meetingsFolderSyncedBy
    ? say(`This folder syncs to ${view.meetingsFolderSyncedBy}, so meetings saved here leave this PC. Choose a folder outside it to keep them local.`)
    : '';
  els.meetingsFolderWarning.hidden = !view.meetingsFolderSyncedBy;
  els.meetingDetection.checked = view.meetingDetection;
  const ignored = MEETING_APPS.filter((a) => view.meetingIgnoredApps.includes(a.id));
  els.ignoredRow.hidden = ignored.length === 0;
  els.ignoredApps.replaceChildren(
    ...ignored.map((a) => {
      const b = document.createElement('button');
      b.className = 'btn small';
      b.textContent = `Stop ignoring ${a.name}`;
      b.addEventListener('click', () => void save({ meetingIgnoredApps: view.meetingIgnoredApps.filter((id) => id !== a.id) }));
      return b;
    }),
  );
  els.meetingNotes.checked = view.meetingNotesEnabled;
  els.meetingNotesModel.replaceChildren(...CLEANUP_MODELS.map((m) => option(m.id, m.label)));
  els.meetingNotesModel.value = view.meetingNotesModel;
  els.meetingAudioRetention.value = String(view.meetingAudioRetention);
  els.meetingNoteAuto.checked = view.meetingNoteAuto;
  els.meetingLive.checked = view.meetingLiveTranscript;
  els.meetingSpeakers.checked = view.meetingSpeakerLabels;
  els.meetingSpeakersStatus.textContent = view.speakerEngine
    ? `Runs with ${view.speakerEngine.label}.`
    : 'Download Speaker Labels on the Speech Models page. Until then, meetings keep You and Them.';

  // Privacy › Kept elsewhere: how long the clipboard and meeting audio are kept, as their own choices say it.
  $('privacy-clip-kept').textContent = $<HTMLSelectElement>('clip-retention').selectedOptions[0]?.textContent ?? '';
  $('privacy-meet-kept').textContent = els.meetingAudioRetention.selectedOptions[0]?.textContent ?? '';

  markEnv(els.hotkey, 'hotkey', view);
  markEnv(els.language, 'language', view);
  markEnv(els.model, 'whisperModel', view);
  markEnv(els.paste, 'pasteEnabled', view);
  markEnv(els.restore, 'pasteRestoreDelayMs', view);
  markEnv(els.saveRecordings, 'saveRecordings', view);
  deps.onView(view);
}

async function captureInto(el: HTMLElement, buttonEl: HTMLButtonElement, key: 'hotkey' | 'meetingHotkey'): Promise<void> {
  buttonEl.disabled = true;
  capturing = true;
  const previous = el.textContent;
  el.textContent = 'Press your combo, then release...';
  try {
    const combo = await api.captureHotkey();
    if (combo) await save({ [key]: combo });
    else el.textContent = previous;
  } finally {
    capturing = false;
    buttonEl.disabled = false;
  }
}

function showSection(section: SettingsSection): void {
  current = section;
  for (const s of els.dialog.querySelectorAll<HTMLElement>('.setgroup')) s.hidden = s.dataset.section !== section;
  for (const b of els.dialog.querySelectorAll<HTMLButtonElement>('.setnav .nav')) {
    const on = b.dataset.section === section;
    b.classList.toggle('on', on);
    if (on) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  els.title.textContent = TITLES[section];
  connectorsShown(section === 'connectors');
  els.dialog.querySelector('.setmain')!.scrollTop = 0;
  if (section === 'shortcuts') {
    void showShortcutsPage();
    if (els.dialog.open) focusShortcutsSearch();
  }
}

/** The Settings section an element sits in (found from the page, so it stays right when rows move). */
function sectionOf(el: Element | null): SettingsSection | null {
  const section = el?.closest<HTMLElement>('.setgroup')?.dataset.section as SettingsSection | undefined;
  return section && SETTINGS_SECTIONS.includes(section) ? section : null;
}

/** Scrolls a row into view and lights it up for a moment (Shortcuts › Go to setting). */
function highlightRow(el: HTMLElement): void {
  const row = el.closest<HTMLElement>('.row') ?? el;
  for (const old of els.dialog.querySelectorAll('.flash')) old.classList.remove('flash');
  clearTimeout(flashTimer);
  row.classList.add('flash');
  row.scrollIntoView({ block: 'center' });
  el.focus({ preventScroll: true });
  flashTimer = window.setTimeout(() => row.classList.remove('flash'), 2400);
}

/** Ends a search, if one is on: every section and row is back as it was. */
function clearSearch(): void {
  if (!els.search.value && !els.dialog.classList.contains('searching')) return;
  els.search.value = '';
  searchSettings('');
}

/** Ends a search and shows the row's section with the row lit up (a search result's section name was clicked). */
function jumpToRow(row: HTMLElement): void {
  clearSearch();
  showSection(sectionOf(row) ?? current);
  highlightRow(row);
}

/**
 * Search over all of Settings: every row whose name or hint has all the words typed, from every section at once, each
 * with its section's name to click. Rows that are hidden (not on this system, or switched off) stay hidden.
 */
function searchSettings(query: string): void {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  for (const w of els.dialog.querySelectorAll('.setwhere')) w.remove();
  for (const r of els.dialog.querySelectorAll('.nohit')) r.classList.remove('nohit');
  els.dialog.classList.toggle('searching', words.length > 0);
  if (words.length === 0) {
    els.searchStatus.hidden = true;
    showSection(current);
    return;
  }
  let hits = 0;
  for (const group of els.dialog.querySelectorAll<HTMLElement>('.setgroup')) {
    const section = sectionOf(group);
    let found = 0;
    for (const row of group.querySelectorAll<HTMLElement>(':scope > .row')) {
      const text = row.firstElementChild?.textContent?.toLowerCase() ?? '';
      // Rows not shown here stay out: hidden ones, and ones the page hides on this system (win-only rows on a Mac).
      const shown = getComputedStyle(row).display !== 'none';
      const hit = section !== null && section !== 'shortcuts' && shown && words.every((w) => text.includes(w));
      row.classList.toggle('nohit', !hit);
      if (!hit || !section) continue;
      found++;
      const where = document.createElement('button');
      where.type = 'button';
      where.className = 'btn link setwhere';
      where.textContent = `${TITLES[section]} ›`;
      where.addEventListener('click', () => jumpToRow(row));
      row.firstElementChild?.prepend(where);
    }
    group.hidden = found === 0;
    hits += found;
  }
  for (const b of els.dialog.querySelectorAll<HTMLButtonElement>('.setnav .nav')) {
    b.classList.remove('on');
    b.removeAttribute('aria-current');
  }
  const q = query.trim();
  els.title.textContent = 'Search';
  els.searchStatus.textContent = hits
    ? `${hits} ${hits === 1 ? 'setting matches' : 'settings match'} "${q}". Click the section name to go there.`
    : `No setting matches "${q}".`;
  els.searchStatus.hidden = false;
  els.dialog.querySelector('.setmain')!.scrollTop = 0;
}

/** True while a hotkey is being recorded: keyboard shortcuts must not act on those keys. */
export function isCapturing(): boolean {
  return capturing;
}

/**
 * Opens Settings at a section (an old name from before the regroup opens the section that took its rows). With rowId
 * (the id of an element in a row), at that row's section instead, scrolled to the row and highlighted for a moment.
 */
export function openSettings(section: SettingsSection | LegacySettingsSection = DEFAULT_SETTINGS_SECTION, rowId?: string): void {
  const row = rowId ? document.getElementById(rowId) : null;
  let target = sectionOf(row) ?? settingsSectionFor(section);
  if (target === 'shortcuts' && !shortcutsOn) target = DEFAULT_SETTINGS_SECTION;
  clearSearch();
  showSection(target);
  if (!els.dialog.open) els.dialog.showModal();
  if (row) highlightRow(row);
  else if (target === 'shortcuts') focusShortcutsSearch();
}

function closeSettings(): void {
  if (els.dialog.open) els.dialog.close();
}

export function isSettingsOpen(): boolean {
  return els.dialog.open;
}

/** Shows a settings view saved elsewhere (e.g. the Dictionary page), and passes it on to the other pages. */
export function refreshSettings(view: SettingsView): void {
  render(view);
}

/** Saves a new theme (from the title-bar button) and updates the pop-up. */
export async function saveTheme(theme: Theme): Promise<void> {
  try {
    render(await api.update({ theme }));
  } catch (err) {
    toast(`Not saved: ${errorText(err)}`);
  }
}

export async function initSettings(d: SettingsPopupDeps): Promise<SettingsView> {
  deps = d;
  initClipboardSettings();
  initConnectorsPage();
  els = elements();
  initShortcutsPage({
    go: (place) => {
      if ('elementId' in place) return openSettings(DEFAULT_SETTINGS_SECTION, place.elementId);
      closeSettings();
      deps.goPage(place.page);
    },
    placeName: (place) => ('page' in place ? place.name : TITLES[sectionOf(document.getElementById(place.elementId)) ?? DEFAULT_SETTINGS_SECTION]),
  });

  for (const b of els.dialog.querySelectorAll<HTMLButtonElement>('.setnav .nav')) {
    b.addEventListener('click', () => {
      clearSearch();
      showSection(b.dataset.section as SettingsSection);
    });
  }
  els.close.addEventListener('click', closeSettings);
  els.dialog.addEventListener('close', () => {
    connectorsShown(false);
    clearSearch();
  });
  els.search.addEventListener('input', () => searchSettings(els.search.value));
  // Privacy › Kept elsewhere: opens the choice in its own section.
  for (const b of els.dialog.querySelectorAll<HTMLButtonElement>('[data-go-row]')) {
    b.addEventListener('click', () => openSettings(DEFAULT_SETTINGS_SECTION, b.dataset.goRow));
  }
  // Esc closes the pop-up, except while a hotkey is being recorded (Esc cancels the recording then).
  els.dialog.addEventListener('cancel', (e) => {
    if (capturing) e.preventDefault();
  });
  // A click on the dark area around the pop-up closes it too: <ud-modal> (modal.ts) does that for every pop-up.

  els.hotkeyChange.addEventListener('click', () => void captureInto(els.hotkey, els.hotkeyChange, 'hotkey'));
  els.meetingHotkeyChange.addEventListener('click', () => void captureInto(els.meetingHotkey, els.meetingHotkeyChange, 'meetingHotkey'));
  els.meetingsFolderChoose.addEventListener('click', async () => {
    const view = await api.chooseMeetingsFolder();
    if (view) {
      render(view);
      toast('Saved');
    }
  });
  els.meetingDetection.addEventListener('change', () => void save({ meetingDetection: els.meetingDetection.checked }));
  els.meetingNotes.addEventListener('change', () => void save({ meetingNotesEnabled: els.meetingNotes.checked }));
  els.meetingNotesModel.addEventListener('change', () => void save({ meetingNotesModel: els.meetingNotesModel.value }));
  // Keep meeting audio: a choice that would delete audio already kept asks first, and says how much.
  els.meetingAudioRetention.addEventListener('change', async () => {
    const raw = els.meetingAudioRetention.value;
    const retention = (/^\d+$/.test(raw) ? Number(raw) : raw) as MeetingAudioRetention;
    const previous = (await api.get()).meetingAudioRetention;
    const count = await meetingsApi.countExpiredAudio(retention).catch(() => 0);
    if (count > 0) {
      const what = retention === 'never' ? 'all kept meeting audio' : `meeting audio older than ${retention} days`;
      const ok = await confirmDialog(
        `This deletes ${what} now (${count} meeting${count === 1 ? '' : 's'}). Their transcripts and notes stay, but their lines can't be played any more.`,
        'Delete audio',
        'Cancel',
      );
      if (!ok) {
        els.meetingAudioRetention.value = String(previous);
        return;
      }
    }
    void save({ meetingAudioRetention: retention });
  });
  els.meetingNoteAuto.addEventListener('change', () => void save({ meetingNoteAuto: els.meetingNoteAuto.checked }));
  els.meetingLive.addEventListener('change', () => void save({ meetingLiveTranscript: els.meetingLive.checked }));
  els.openMeetings.addEventListener('click', () => {
    closeSettings();
    deps.goMeetings();
  });

  themePicker = window.Themes?.picker(els.themePicker, { value: 'mocha', onPick: (id) => void save({ theme: id as Theme }) }) ?? null;
  els.themeFollow.addEventListener('change', () => {
    // Off: keep the look that's showing now, as a picked theme.
    const showing = document.documentElement.dataset.theme ?? 'mocha';
    void save({ theme: els.themeFollow.checked ? 'system' : (showing as Theme) });
  });
  // The window changes as you drag; the setting is saved once you stop for a moment (and on release).
  const saveTransparency = (percent: number) => {
    clearTimeout(transparencyTimer);
    transparencyTimer = window.setTimeout(() => void save({ windowTransparency: percent }), 250);
  };
  els.transparency.addEventListener('input', () => {
    const percent = Number(els.transparency.value);
    els.transparencyValue.textContent = `${percent}%`;
    deps.previewTransparency?.(percent);
    saveTransparency(percent);
  });
  els.transparencyReset.addEventListener('click', () => {
    els.transparency.value = '0';
    els.transparencyValue.textContent = '0%';
    deps.previewTransparency?.(0);
    saveTransparency(0);
  });
  els.launchAtLogin.addEventListener('change', () => void save({ launchAtLogin: els.launchAtLogin.checked }));
  els.autoUpdate.addEventListener('change', () => void save({ autoUpdate: els.autoUpdate.checked }));
  els.shortcutsPage.addEventListener('change', () => void save({ shortcutsPage: els.shortcutsPage.checked }));
  els.pillIdle.addEventListener('change', () => void save({ pillIdle: els.pillIdle.checked }));
  els.slimPill.addEventListener('change', () => void save({ slimPill: els.slimPill.checked }));
  els.doubleTap.addEventListener('change', () => void save({ doubleTapHandsFree: els.doubleTap.checked }));
  els.tapToggle.addEventListener('change', () => void save({ tapToToggle: els.tapToggle.checked }));
  els.avoidBt.addEventListener('change', () => void save({ avoidBluetoothMic: els.avoidBt.checked }));
  els.macKey.addEventListener('change', async () => {
    const on = els.macKey.checked;
    try {
      render(await api.setMacDictationKey(on));
    } catch (err) {
      els.macKey.checked = !on;
      toast(`Not changed: ${errorText(err)}`);
    }
  });
  els.liveDictation.addEventListener('change', () => void save({ liveDictation: els.liveDictation.checked }));
  els.liveOtherLanguages.addEventListener('change', () => void save({ livePreviewOtherLanguages: els.liveOtherLanguages.checked }));
  els.whisperMode.addEventListener('change', () => void save({ whisperMode: els.whisperMode.checked }));
  els.holdSpaceMute.addEventListener('change', () => void save({ holdSpaceMute: els.holdSpaceMute.checked }));
  els.pauseMedia.addEventListener('change', () => void save({ pauseMediaWhileDictating: els.pauseMedia.checked }));
  els.airpodsGestures.addEventListener('change', () => void save({ airpodsGestures: els.airpodsGestures.checked }));
  els.meetingSpeakers.addEventListener('change', () => void save({ meetingSpeakerLabels: els.meetingSpeakers.checked }));
  els.createShortcuts.addEventListener('click', async () => {
    els.createShortcuts.disabled = true;
    try {
      const written = await api.createShortcuts();
      if (written.length) setStatus(els.shortcutsStatus, `Created: ${written.map((p) => p.split('\\').slice(-2).join('\\')).join(', ')}`, 'ok');
      else setStatus(els.shortcutsStatus, say('Could not create shortcuts; see the log file (tray menu).'), 'err');
    } finally {
      els.createShortcuts.disabled = false;
    }
  });
  els.mic.addEventListener('change', () => void save({ micDeviceId: els.mic.value || null }));
  els.warm.addEventListener('change', () => void save({ keepMicWarm: els.warm.checked }));
  els.language.addEventListener('change', () => void save({ language: els.language.value }));
  $('open-models').addEventListener('click', () => {
    els.dialog.close();
    deps.goModels();
  });
  els.model.addEventListener('change', () => void save({ whisperModel: els.model.value || null }));
  els.speechEngine.addEventListener('change', () => void save({ speechEngine: els.speechEngine.value === 'parakeet' ? 'parakeet' : 'whisper' }));
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-go-page]')) {
    b.addEventListener('click', () => {
      closeSettings();
      deps.goPage(b.dataset.goPage ?? 'home');
    });
  }
  els.openDictionary.addEventListener('click', () => {
    closeSettings();
    deps.goDictionary();
  });
  els.cleanup.addEventListener('change', () => void save({ cleanupEnabled: els.cleanup.checked }));
  els.cleanupModel.addEventListener('change', () => void save({ cleanupModel: els.cleanupModel.value }));
  els.paste.addEventListener('change', () => void save({ pasteEnabled: els.paste.checked }));
  els.sendIt.addEventListener('change', () => void save({ sendItEnter: els.sendIt.checked }));
  els.numbersDigits.addEventListener('change', () => void save({ writeNumbersAsDigits: els.numbersDigits.checked }));
  els.restore.addEventListener('change', () => {
    const ms = Math.max(50, Math.min(3000, Math.round(Number(els.restore.value) || 250)));
    void save({ pasteRestoreDelayMs: ms });
  });
  els.saveRecordings.addEventListener('change', () => void save({ saveRecordings: els.saveRecordings.checked }));

  els.apiKeySave.addEventListener('click', async () => {
    const key = els.apiKey.value.trim();
    if (!key) return setStatus(els.apiKeyStatus, 'Paste a key first.', 'err');
    try {
      render(await api.setApiKey(key));
      els.apiKey.value = '';
      toast('API key saved');
    } catch (err) {
      setStatus(els.apiKeyStatus, errorText(err), 'err');
    }
  });
  els.apiKeyClear.addEventListener('click', async () => {
    render(await api.setApiKey(null));
    toast('API key removed');
  });

  els.testRun.addEventListener('click', async () => {
    els.testRun.disabled = true;
    setStatus(els.testStatus, 'Asking Claude...');
    try {
      const result = await api.testCleanup(els.testText.value);
      if (result.ok) setStatus(els.testStatus, `${result.text}  (${result.elapsedMs} ms)`, 'ok');
      else setStatus(els.testStatus, result.error ?? 'Failed', 'err');
    } finally {
      els.testRun.disabled = false;
    }
  });

  // Privacy: turning history off asks about existing history. Esc or closing counts as Keep.
  els.historyEnabled.addEventListener('change', async () => {
    if (els.historyEnabled.checked) return save({ historyEnabled: true });
    const remove = await confirmDialog('Also delete the history you already have?', 'Delete', 'Keep');
    await save({ historyEnabled: false });
    if (remove) {
      try {
        await historyApi.clearAll();
        toast('History deleted');
      } catch (err) {
        toast(`Couldn't delete history: ${errorText(err)}`);
      }
    }
  });
  // Shortening it takes effect straight away, without asking.
  els.historyDays.addEventListener('change', () => void save({ historyRetentionDays: Number(els.historyDays.value) }));

  // Privacy: clearing the log only ever happens after this confirmation.
  els.clearLog.addEventListener('click', async () => {
    if (!(await confirmDialog("Clear the log file? This can't be undone.", 'Clear', 'Cancel'))) return;
    try {
      await appApi.clearLogs();
      toast('Log file cleared');
    } catch (err) {
      toast(`Couldn't clear the log: ${errorText(err)}`);
    }
  });

  // About
  els.openLog.addEventListener('click', () => void appApi.openLog().catch((err) => toast(errorText(err))));
  els.openFiles.addEventListener('click', () => void appApi.openFiles().catch((err) => toast(errorText(err))));
  els.licenseCatppuccin.addEventListener('click', () => void appApi.openLicense('catppuccin').catch((err) => toast(errorText(err))));
  els.licensePlex.addEventListener('click', () => void appApi.openLicense('ibm-plex').catch((err) => toast(errorText(err))));
  void appApi.version().then((v) => (els.version.textContent = v));

  navigator.mediaDevices.addEventListener('devicechange', async () => fillMics((await api.get()).micDeviceId));

  const view = await api.get();
  render(view);
  await fillMics(view.micDeviceId);
  return view;
}
