// Entry point of the main window: sidebar navigation, keyboard shortcuts, theme and the pages.
// Explicit .js: this runs as a browser ES module, which needs the real file name.
import type { AppApi, AppPage, NavigateRequest } from '../shared/app.js';
import { isMac, localizePage, shortcutKeyHeld } from './platform.js';
import type { MeetingsApi } from '../shared/meetings.js';
import { lookFor, modeOf, transparencyActive, type SettingsView, type Theme } from '../shared/settings.js';
// Three levels up on purpose: this runs from dist/renderer/app/, and the theme folder sits at the top of the app.
import { installDialogKeys } from '../../../theme/dialog-keys.js';
import { modalOpen } from './modal.js';
import { initDictionary, renderDictionarySettings } from './dictionary-page.js';
import { $, initTips } from './dom.js';
import { initHome, renderHomeSettings } from './home.js';
import { initInsights, showInsights } from './insights-page.js';
import { initStyle, renderStyleSettings } from './style-page.js';
import { initScratchpad, setScratchpadHotkey, showScratchpad } from './scratchpad-page.js';
import { initTransforms, isCapturingTransformKey, renderTransformsSettings } from './transforms-page.js';
import { initNotePanel, openNote, setLiveTranscript, setNoteAutoOpen } from './note-panel.js';
import { closeMeetingViewer, initMeetings, isViewerOpen, leaveMeetings, openMeeting, renderMeetingsSettings } from './meetings-page.js';
import { initSettings, isCapturing, isSettingsOpen, openSettings, refreshSettings, saveTheme } from './settings-popup.js';
import { initVoiceTest, showVoiceTest } from './voicetest-page.js';
import { initClipboard, showClipboard } from './clipboard-page.js';
import { initImprovement, showImprovement } from './improvement-page.js';
import { initModels, showModels } from './models-page.js';
import { initUpdates } from './updates-panel.js';
import { initNavGroups, markPage, pageForButton } from './nav-groups.js';

const appApi = (window as unknown as { appApi: AppApi }).appApi;
const meetingsApi = (window as unknown as { meetingsApi: MeetingsApi }).meetingsApi;
/** Sidebar buttons; each names its page and its Ctrl+number key. */
const navButtons = () => [...document.querySelectorAll<HTMLButtonElement>('.navlist .nav')];
/** Every page, including the ones opened from Settings (Voice Test, Speech Models, Improvement). */
const PAGES: readonly AppPage[] = [...document.querySelectorAll<HTMLElement>('.content > .page')].map((p) => p.dataset.page as AppPage);
const LAST_PAGE_KEY = 'wisper.lastPage';
const COLLAPSED_KEY = 'wisper.sidebarCollapsed';

let current: AppPage | null = null;
let theme: Theme = 'mocha';

function remember(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage can be unavailable; the window still works without it.
  }
}

function recall(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function show(page: AppPage): void {
  if (current === 'meetings' && page !== 'meetings') leaveMeetings();
  current = page;
  showInsights(page === 'insights');
  showScratchpad(page === 'scratchpad');
  showVoiceTest(page === 'voicetest');
  showClipboard(page === 'clipboard');
  showImprovement(page === 'improvement');
  if (page === 'models') void showModels();
  for (const p of document.querySelectorAll<HTMLElement>('.content > .page')) p.hidden = p.dataset.page !== page;
  markPage(page);
  document.querySelector<HTMLElement>('.content')!.scrollTop = 0;
  remember(LAST_PAGE_KEY, page);
}

function navigate(req: NavigateRequest): void {
  if (req.page) show(req.page);
  if (req.settings) openSettings(req.settings);
}

const systemDark = window.matchMedia('(prefers-color-scheme: dark)');

/** Puts the look on the page: data-theme and data-mode from the shared theme (theme/themes.json). Follow Windows picks Latte or Mocha. */
function applyLook(): void {
  const look = lookFor(theme, systemDark.matches);
  document.documentElement.dataset.theme = look;
  document.documentElement.dataset.mode = modeOf(look);
}

function isDarkLook(): boolean {
  return modeOf(lookFor(theme, systemDark.matches)) === 'dark';
}

function onView(view: SettingsView): void {
  theme = view.theme;
  applyLook();
  // The pop-out meeting note keeps a solid background (only the main window gets Windows' see-through material).
  applyGlass(view.theme, view.windowTransparency);
  renderHomeSettings(view);
  renderMeetingsSettings(view);
  renderDictionarySettings(view);
  renderStyleSettings(view);
  renderTransformsSettings(view);
  setScratchpadHotkey(view.hotkeyLabel);
  // Scratchpad moved to Drift: its tab hides (the notes are in Drift's Inbox; Updraft's copy is kept).
  $<HTMLButtonElement>('nav-scratchpad').hidden = view.scratchpadMovedToDrift === true;
  if (view.scratchpadMovedToDrift && current === 'scratchpad') show('home');
  setNoteAutoOpen(view.meetingNoteAuto);
  setLiveTranscript(view.meetingLiveTranscript);
}

/**
 * Window transparency, applied to the page right away (also while you drag the slider). Dark looks only; the popped-out
 * meeting note keeps a solid background (only the main window gets Windows' see-through material).
 */
function applyGlass(t: Theme, percent: number): void {
  const on = !noteMode && transparencyActive({ theme: t, windowTransparency: percent });
  document.documentElement.dataset.glass = on ? 'on' : 'off';
  document.documentElement.style.setProperty('--t', `${on ? percent : 0}%`);
}

/** The popped-out meeting note window loads this page with ?note=<meeting id>: it shows only the note. */
const noteMode = new URLSearchParams(location.search).get('note');
localizePage();

void (async () => {
  if (noteMode) document.body.classList.add('note-mode');
  initTips();
  const view = await initSettings({
    goMeetings: () => show('meetings'),
    goDictionary: () => show('dictionary'), goModels: () => show('models'),
    goPage: (page) => {
      if ((PAGES as readonly string[]).includes(page)) show(page as AppPage);
    },
    onView,
    previewTransparency: (percent) => applyGlass(theme, percent),
  });
  initDictionary({ onSaved: refreshSettings }, view);
  initStyle({ onSaved: refreshSettings, openAi: () => openSettings('writing') }, view);
  initTransforms({ onSaved: refreshSettings }, view);
  initScratchpad();
  initInsights({ openPrivacy: () => openSettings('privacy') });
  if (!noteMode) {
    initClipboard();
    initVoiceTest();
    initModels();
    initUpdates();
    initImprovement({ goImprovement: () => show('improvement'), goVoiceTest: () => show('voicetest') });
  }
  initHome(
    {
      goMeetings: () => show('meetings'),
      openMeeting: (id) => {
        show('meetings');
        void openMeeting(id);
      },
      openPrivacy: () => openSettings('privacy'),
      openSettings: (section) => openSettings(section),
    },
    view,
  );
  initMeetings({
    openSettings: () => openSettings('meetings'),
    openNote: (id) => void openNote(id),
  });
  initNotePanel({ popout: Boolean(noteMode) });
  onView(view);
  const noteForRecording = async () => {
    const id = (await meetingsApi.getState()).recording?.id;
    if (id) void openNote(id);
  };
  $<HTMLButtonElement>('home-rec-note').addEventListener('click', () => void noteForRecording());
  $<HTMLButtonElement>('meet-rec-note').addEventListener('click', () => void noteForRecording());
  if (noteMode) {
    // Only the note: no pages, and never take the main window's waiting navigation request.
    await openNote(noteMode);
    return;
  }

  for (const b of document.querySelectorAll<HTMLButtonElement>('.navlist .nav')) {
    b.addEventListener('click', () => {
      const page = pageForButton(b);
      if (page) show(page);
    });
  }
  initNavGroups(show);
  $<HTMLButtonElement>('open-settings').addEventListener('click', () => openSettings());
  if (recall(COLLAPSED_KEY) === '1') document.body.classList.add('collapsed');
  $<HTMLButtonElement>('toggle-side').addEventListener('click', () => {
    const collapsed = document.body.classList.toggle('collapsed');
    remember(COLLAPSED_KEY, collapsed ? '1' : '0');
  });
  // From a dark look go to Latte (the light one); otherwise go to Mocha.
  $<HTMLButtonElement>('flip-theme').addEventListener('click', () => void saveTheme(isDarkLook() ? 'latte' : 'mocha'));
  // Follow Windows: switch with it, right away.
  systemDark.addEventListener('change', applyLook);
  // The shared theme's dialog keys: Escape always closes the top pop-up, Tab moves into it.
  installDialogKeys();

  document.addEventListener('keydown', (e) => {
    if (isCapturing() || isCapturingTransformKey()) return;
    if (e.key === 'Escape' && !isSettingsOpen() && !modalOpen() && current === 'meetings' && isViewerOpen()) {
      closeMeetingViewer();
      return;
    }
    if (!shortcutKeyHeld(e) || e.altKey || e.shiftKey || (!isMac && e.metaKey)) return;
    // A hidden menu button (Scratchpad once its notes moved to Drift) has no shortcut.
    const target = navButtons().find((b) => b.dataset.key === e.key && !b.hidden);
    const targetPage = target ? pageForButton(target) : null;
    if (targetPage) show(targetPage);
    else if (e.key === '9') openSettings();
    else return;
    e.preventDefault();
  });

  // A request from the tray, a shortcut or a start option wins over the last page used.
  const request = await appApi.takeNavigate();
  const last = recall(LAST_PAGE_KEY) as AppPage | null;
  // Scratchpad's page only while its menu item shows.
  const usable = (p: AppPage | null | undefined) => !!p && PAGES.includes(p) && (p !== 'scratchpad' || !$<HTMLElement>('nav-scratchpad').hidden);
  show(usable(request?.page) ? request!.page! : usable(last) ? last! : 'home');
  if (request?.settings) openSettings(request.settings);
  appApi.onNavigate(navigate);
})();
