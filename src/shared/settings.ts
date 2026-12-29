// User settings, persisted as JSON in the app's userData folder. Shared by the main process and the main window.
import type { Replacement, Snippet } from './dictionary';
import { DEFAULT_IGNORED_APPS, type ClipboardRetention } from './clipboard.js';
import { DEFAULT_STYLES, type Styles } from './style.js';
import { BUILTIN_TRANSFORMS, type Transform } from './transforms.js';
import type { ShortcutRow } from './shortcuts.js';

/**
 * Window looks: the shared theme's list (theme/themes.json, drawn by theme/tokens.css), dark ones first, Mocha first
 * of all. A test checks this copy against themes.json. "system" follows Windows: Latte by day, Mocha by night.
 */
export const LOOKS = [
  { id: 'drift', mode: 'dark' },
  { id: 'mocha', mode: 'dark' },
  { id: 'dark', mode: 'dark' },
  { id: 'black', mode: 'dark' },
  { id: 'wasatch', mode: 'dark' },
  { id: 'midnight', mode: 'dark' },
  { id: 'glacier', mode: 'dark' },
  { id: 'storm', mode: 'dark' },
  { id: 'alpenglow', mode: 'dark' },
  { id: 'redrock', mode: 'dark' },
  { id: 'ember', mode: 'dark' },
  { id: 'copper', mode: 'dark' },
  { id: 'basalt', mode: 'dark' },
  { id: 'spruce', mode: 'dark' },
  { id: 'sagebrush', mode: 'dark' },
  { id: 'latte', mode: 'light' },
  { id: 'powder', mode: 'light' },
  { id: 'bonneville', mode: 'light' },
  { id: 'aspen', mode: 'light' },
  { id: 'meadow', mode: 'light' },
] as const;
/** A look the shared theme can draw (what goes in data-theme). */
export type Look = (typeof LOOKS)[number]['id'];
export const THEMES: readonly (Look | 'system')[] = [...LOOKS.map((l) => l.id), 'system'];
export type Theme = Look | 'system';

/** Which engine makes the final text. 'whisper' is today's path and the fallback. */
export type SpeechEngine = 'whisper' | 'parakeet';
export const SPEECH_ENGINES: readonly SpeechEngine[] = ['whisper', 'parakeet'];

/** A look's mode (what goes in data-mode): light or dark. Unknown ids count as dark (they draw as Mocha). */
export function modeOf(look: string): 'dark' | 'light' {
  return LOOKS.find((l) => l.id === look)?.mode ?? 'dark';
}

/** The look to draw for a saved theme. */
export function lookFor(theme: Theme, systemDark: boolean): Look {
  if (theme === 'system') return systemDark ? 'mocha' : 'latte';
  return LOOKS.some((l) => l.id === theme) ? theme : 'mocha';
}

/** Looks that can be see-through: the dark ones. The shared theme turns glass off for light ones; Follow Windows stays solid. */
export function glassLook(theme: Theme): boolean {
  return theme !== 'system' && modeOf(theme) === 'dark';
}

/** Window transparency (dark looks): 0% (solid, the default) to 40%. Kept at 40% or less so text stays easy to read. */
export const TRANSPARENCY_MAX = 40;

/** A saved transparency as a whole percent from 0 to TRANSPARENCY_MAX; anything else is 0. */
export function cleanTransparency(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(TRANSPARENCY_MAX, Math.round(v))) : 0;
}

/** The window is see-through: a dark look and above 0%. Light looks and Follow Windows stay solid. */
export function transparencyActive(s: { theme: Theme; windowTransparency: number }): boolean {
  return glassLook(s.theme) && s.windowTransparency > 0;
}

/** "Keep history for" choices, in days; 0 means "Keep until I delete". */
export const HISTORY_RETENTION_OPTIONS = [1, 7, 30, 90, 365, 0] as const;

/**
 * "Keep meeting audio" choices: a number of days, "forever", or "never" (deleted as soon as the transcript is
 * saved). Kept audio makes the transcript's play buttons work. Transcripts are never deleted by this.
 */
export const MEETING_AUDIO_RETENTION_OPTIONS = [7, 30, 90, 'forever', 'never'] as const;
export type MeetingAudioRetention = (typeof MEETING_AUDIO_RETENTION_OPTIONS)[number];

export const CLEANUP_MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (best quality)' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (fastest, cheapest)' },
] as const;

export interface Settings {
  /** Hold-to-talk combo, e.g. "RCtrl+F13". */
  hotkey: string;
  /** Double-tap the hotkey to dictate hands-free until the next tap. */
  doubleTapHandsFree: boolean;
  /**
   * Like Apple's dictation key: one quick tap starts hands-free dictation and the next tap stops it; holding still
   * works as push-to-talk. When on, it replaces double-tap. On by default on a Mac.
   */
  tapToToggle: boolean;
  /**
   * Live dictation: your words appear in a small box while you talk (made on this PC). What's pasted still comes
   * from Whisper when you let go. Off by default until it's proven.
   */
  liveDictation: boolean;
  /**
   * Live preview in other languages: with Language set to anything but English, the live box uses NVIDIA Nemotron 3.5
   * multilingual (once downloaded) instead of Whisper pieces. Off by default; English always uses the English model.
   */
  livePreviewOtherLanguages: boolean;
  /** Microphone deviceId from enumerateDevices(); null = Windows default input. */
  micDeviceId: string | null;
  /** Keep the mic open between dictations so the first word is never clipped (mic indicator stays on). Off by default on a Mac. */
  keepMicWarm: boolean;
  /**
   * Macs: when the mic is "Mac default" and that's AirPods (or another Bluetooth headset), record with the Mac's own
   * mic instead. Using a Bluetooth mic drops the headphones into low-quality call audio, so music sounds muffled.
   */
  avoidBluetoothMic: boolean;
  /** Spoken language code, or "auto". */
  language: string;
  /** Whisper model name ("large-v3-turbo-q5_0", ...); null = best installed. */
  whisperModel: string | null;
  /**
   * If the speech engine dies during a dictation, restart it and send the same audio once more instead of failing.
   * On by default: kept in experiment R1-R2 (see docs/optimization/scoreboard.md). Set it to false in settings.json
   * for the old path. No switch in Settings yet.
   */
  whisperRetryOnCrash: boolean;
  /**
   * Speed experiment (round 1): when you press the hotkey after the speech engine has been idle a while, keep the
   * graphics card busy with a small throwaway workload until you let go, so it's at full speed when your words
   * arrive. Windows only. On by default: kept in speed round 1 (release to text p50 346 -> 128 ms). Never runs
   * with live dictation on. No switch in Settings yet: set it to false in settings.json for the old path.
   */
  gpuWarmOnKeyDown: boolean;
  /**
   * Speed experiment E1: callers asking for the meetings list at the same time share one scan (read without
   * blocking the app), and bursts of "list changed" events are folded into one or two. On by default: kept in
   * experiment R2-E1 (see docs/optimization/scoreboard.md). Set it to false in settings.json for the old path. No
   * switch in Settings.
   */
  meetingsListSingleFlight: boolean;
  /** Names and jargon to help recognition and cleanup spell correctly (Dictionary → Words). */
  vocabulary: string[];
  /** Dictionary → Replacements: applied to every dictation on this PC, after cleanup. */
  replacements: Replacement[];
  /** Snippets: say the trigger, get the text. Applied after replacements. */
  snippets: Snippet[];
  pasteEnabled: boolean;
  /**
   * Say "send it" to press Enter (Settings › Writing): when a dictation ends with "send it", the phrase is taken off,
   * the rest is pasted, then Enter is pressed in the same app (rules: shared/send-it.ts). Off by default.
   */
  sendItEnter: boolean;
  pasteRestoreDelayMs: number;
  saveRecordings: boolean;
  cleanupEnabled: boolean;
  cleanupModel: string;
  /** Style: the tone cleanup writes in for each kind of app. */
  styles: Styles;
  /** Transforms: Claude rewrites selected text (with each transform's hotkey) or each dictation. Off by default. */
  transformsEnabled: boolean;
  transforms: Transform[];
  /** Run one transform on every dictation before it's pasted. */
  transformAuto: boolean;
  transformAutoId: string;
  /** Start in the tray when the user signs in to Windows. */
  launchAtLogin: boolean;
  /** Update automatically: check weekly, download quietly when idle, say "Update ready". On by default (step 3, Nov 13, 2026). */
  autoUpdate: boolean;
  /** Press to start or stop recording a meeting, e.g. "Ctrl+Alt+M". */
  meetingHotkey: string;
  /** Where meeting folders are saved; null = "Updraft Meetings" in your home folder (or in Documents, if a meetings folder already exists there). */
  meetingsFolder: string | null;
  /** Offer to record when Teams or Zoom has been using the mic for a while. Never records on its own. */
  meetingDetection: boolean;
  /** Meeting apps (ids from MEETING_APPS) the user chose "Ignore for this app" for. */
  meetingIgnoredApps: string[];
  /** Write a summary, decisions and action items with Claude after each meeting. */
  meetingNotesEnabled: boolean;
  meetingNotesModel: string;
  /**
   * How long a meeting's audio is kept after its transcript is saved (for the play buttons). Expired audio is
   * deleted; the transcript stays. Kept audio is stored unencrypted on this PC.
   */
  meetingAudioRetention: MeetingAudioRetention;
  /** Open the meeting note beside the window when a recording starts (if the window is open). */
  meetingNoteAuto: boolean;
  /** Show lines in the meeting note while recording (a preview, made on this PC). */
  meetingLiveTranscript: boolean;
  /**
   * After each meeting, split the other people into Speaker 1, 2, 3... on this PC (calls: the computer's audio;
   * in-person recordings: the one microphone). You stays You. Off by default; labels can be wrong.
   */
  meetingSpeakerLabels: boolean;
  /** Clipboard history: keep what you copy or cut (on this PC only, apart from dictation history). */
  clipboardEnabled: boolean;
  /** Clipboard history on, but not keeping anything new for now (also in the tray menu). */
  clipboardPaused: boolean;
  /** Days unpinned items are kept (pinned items never expire). */
  clipboardRetention: ClipboardRetention;
  /** Copies from these apps (exe names) are never kept. */
  clipboardIgnoredApps: string[];
  /** Opens the quick clipboard picker over the app you're in. */
  clipboardPickerHotkey: string;
  /**
   * Connectors: lets Claude Code on this PC search your meeting transcripts and AI notes (read-only, 127.0.0.1 only,
   * never my-notes.md). Off by default; turned on from the tray.
   */
  connectorsEnabled: boolean;
  /**
   * Connectors › dictation history: also lets those AI apps search your dictation history (read-only, local server
   * only). Only works while Connectors is on, and gives nothing while History is off. Off by default.
   */
  connectorsHistoryEnabled: boolean;
  /**
   * Connectors › clipboard history: also lets AI apps on this PC search your clipboard history (read-only, local server
   * only, secret-looking items hidden). Only works while Connectors is on. Off by default.
   */
  connectorsClipboardEnabled: boolean;
  /**
   * Clipboard › "Send to Drift": a button on text and link items that queues them for Drift's Reading (as highlights).
   * Drift picks them up through the local connector (list_drift_clips). Off by default.
   */
  driftClipsEnabled: boolean;
  /**
   * Send to Drift (Nov 15, 2026): when Drift is on this computer, finished meeting notes go to Drift's Notes/Meetings
   * (with their to-dos in Drift's Inbox). On by
   * default; does nothing without Drift. Only ever adds new files there.
   */
  sendToDrift: boolean;
  /** Scratchpad's notes were copied into Drift's Inbox once (then the Scratchpad tab hides; Drift's Quick note replaces it). */
  scratchpadMovedToDrift: boolean;
  /**
   * Connectors web access (step 6): claude.ai, the Claude phone app and ChatGPT reach your meetings through a web
   * address, with OAuth sign-in you approve on this PC. Off by default; only works while connectorsEnabled is on.
   */
  connectorsRemoteEnabled: boolean;
  /** The web address for web access (https only, e.g. https://pc.tailnet.ts.net), or null until it's set up. */
  connectorsRemoteBaseUrl: string | null;
  /**
   * Obsidian: after each meeting is done, save its AI notes (notes.md, never my-notes.md) as a Markdown file in
   * obsidianFolder. Off by default; turned on by picking a folder in Settings › Connectors. Not tied to Connectors.
   */
  obsidianExportEnabled: boolean;
  /** The folder (your vault, or a folder in it) Obsidian notes are saved in: a full path, or null. */
  obsidianFolder: string | null;
  /**
   * Calendar names for recordings: when a meeting recording stops, use the name of the calendar event at that time
   * (Google and/or Outlook, read-only) and save the invited people's names (never emails). Off by default; needs a
   * signed-in account in Settings › Connectors › Your accounts.
   */
  calendarNamesEnabled: boolean;
  /**
   * Mail search: an Emails tab on a meeting lists emails about it (Gmail and/or Outlook, read-only, found by the
   * meeting's name around its day). Off by default; needs an account that allowed mail.
   */
  mailSearchEnabled: boolean;
  /** Google Drive save: after each meeting is done, its AI notes go to "Updraft Meetings" in Drive. Off by default. */
  driveSaveEnabled: boolean;
  /** Outlook (work): IT's Application (client) ID for Updraft's app registration, or null until it's typed in. */
  microsoftClientId: string | null;
  /** Outlook (work): IT's Directory (tenant) ID (or tenant domain), or null until it's typed in. */
  microsoftTenantId: string | null;
  /**
   * Whisper Mode (Settings › Speaking): dictate by whispering. Quiet recordings are made louder before speech-to-text
   * and voice detection accepts softer speech. Off by default; the old path runs when it's off.
   */
  whisperMode: boolean;
  /**
   * Speech engine for the text that's pasted (Settings › Speaking): 'whisper' (whisper.cpp, the default) or
   * 'parakeet' (Fluid Speech Pro, a Parakeet TDT model, through live-engine --final). With 'parakeet', any dictation
   * it can't do (not installed, not started yet, failed, longer than 30 s) uses Whisper instead.
   */
  speechEngine: SpeechEngine;
  /**
   * Hold Space to mute (Settings › Speaking): during a hands-free dictation, holding Space mutes the mic until it's let
   * go (a quick tap still types a space). Rules: shared/space-mute.ts. Off by default.
   */
  holdSpaceMute: boolean;
  /**
   * Pause music and videos while I dictate (Settings › Speaking): whatever is playing is paused when you press the
   * hotkey, and only that is played again once the text is in. Windows: any app in Windows' media controls. Mac:
   * Music and Spotify. Off by default; nothing is sent to the helper when it's off.
   */
  pauseMediaWhileDictating: boolean;
  /**
   * Write numbers as digits (Settings › Writing): "seventy two degrees" becomes "72 degrees", "R thirty two" becomes
   * "R-32". English only; small words like "one of the guys" stay. Off by default; nothing changes when it's off.
   */
  writeNumbersAsDigits: boolean;
  /**
   * AirPods gestures (Mac only, macOS 14+): with AirPods in, moving your jaw to talk starts hands-free dictation, a
   * nod pastes, a head shake scraps it. Off by default.
   */
  airpodsGestures: boolean;
  /** Main window colour theme. */
  theme: Theme;
  /**
   * Window transparency with a dark look (Mocha, Dark, Black), 0 to 40 (percent; 0 = solid, the default). The desktop shows through
   * the main window's background (Windows 11 acrylic); text, buttons and cards stay solid. Never the pill, the live
   * box, the meeting bar or the meeting note window.
   */
  windowTransparency: number;
  /** Keep the pill on screen between dictations, with its hands-free and meeting buttons. */
  pillIdle: boolean;
  /**
   * Slim pill: between dictations the pill is a thin line that grows into buttons when you point at it, and opens
   * into a small wave while you talk. Off by default; today's pill when off.
   */
  slimPill: boolean;
  /** Keep a history of dictations on this PC (encrypted), shown on Home. */
  historyEnabled: boolean;
  /** Days of history to keep; 0 = until deleted. One of HISTORY_RETENTION_OPTIONS. */
  historyRetentionDays: number;
  /** Settings › Shortcuts: a searchable list of every key combo in Updraft. Off by default (feature studio). */
  shortcutsPage: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  hotkey: 'RCtrl+F13',
  doubleTapHandsFree: true,
  tapToToggle: false,
  liveDictation: false,
  livePreviewOtherLanguages: false,
  micDeviceId: null,
  keepMicWarm: true,
  avoidBluetoothMic: true,
  language: 'en',
  whisperModel: null,
  whisperRetryOnCrash: true,
  gpuWarmOnKeyDown: true,
  meetingsListSingleFlight: true,
  vocabulary: [],
  replacements: [],
  snippets: [],
  pasteEnabled: true,
  sendItEnter: false,
  pasteRestoreDelayMs: 250,
  saveRecordings: false,
  cleanupEnabled: false,
  cleanupModel: 'claude-opus-5-5',
  styles: { ...DEFAULT_STYLES },
  transformsEnabled: false,
  transforms: BUILTIN_TRANSFORMS.map((t) => ({ ...t })),
  transformAuto: false,
  transformAutoId: 'clean',
  launchAtLogin: false,
  autoUpdate: true,
  meetingHotkey: 'Ctrl+Alt+M',
  meetingsFolder: null,
  meetingDetection: true,
  meetingIgnoredApps: [],
  meetingNotesEnabled: true,
  meetingNotesModel: 'claude-haiku-5-5',
  meetingAudioRetention: 30,
  meetingNoteAuto: true,
  meetingLiveTranscript: true,
  meetingSpeakerLabels: false,
  clipboardEnabled: true,
  clipboardPaused: false,
  clipboardRetention: 90,
  clipboardIgnoredApps: [...DEFAULT_IGNORED_APPS],
  clipboardPickerHotkey: 'Ctrl+Alt+C',
  connectorsEnabled: false,
  connectorsHistoryEnabled: false,
  connectorsClipboardEnabled: false,
  driftClipsEnabled: false,
  sendToDrift: true,
  scratchpadMovedToDrift: false,
  connectorsRemoteEnabled: false,
  connectorsRemoteBaseUrl: null,
  obsidianExportEnabled: false,
  obsidianFolder: null,
  calendarNamesEnabled: false,
  mailSearchEnabled: false,
  driveSaveEnabled: false,
  microsoftClientId: null,
  microsoftTenantId: null,
  whisperMode: false,
  speechEngine: 'whisper',
  holdSpaceMute: false,
  pauseMediaWhileDictating: false,
  writeNumbersAsDigits: false,
  airpodsGestures: false,
  theme: 'mocha',
  windowTransparency: 0,
  pillIdle: true,
  slimPill: false,
  historyEnabled: true,
  historyRetentionDays: 30,
  shortcutsPage: false,
};

/** Desktop meeting apps the detector watches. Names are shown in the prompt and in Settings. */
export const MEETING_APPS = [
  { id: 'teams', name: 'Teams' },
  { id: 'zoom', name: 'Zoom' },
] as const;

/** What the settings window sees: never the API key itself. */
export interface SettingsView extends Settings {
  hasApiKey: boolean;
  /** Whisper models installed by setup:whisper. */
  installedModels: string[];
  /** Settings currently forced by UPDRAFT_* environment variables. */
  envOverrides: (keyof Settings)[];
  /** The folder meetings are saved in (meetingsFolder, or the default). */
  meetingsFolderResolved: string;
  /** The cloud service that syncs that folder (e.g. OneDrive), or null if it stays on this PC. */
  meetingsFolderSyncedBy: string | null;
  /** The dictation hotkey formatted for display, e.g. "RCtrl+F13". */
  hotkeyLabel: string;
  /** Live dictation's engine right now: off, starting, which one and why, or what went wrong. */
  liveStatus: LiveStatusView;
  /** Speaker labels' model (setup:live --speakers) and where it runs, or null when it isn't installed. */
  speakerEngine: { label: string } | null;
  /** The optional microphone-key hotkey on Macs; null everywhere else (the setting isn't shown). */
  macDictationKey: { on: boolean } | null;
  /** What this computer can't do because its system is too old, in plain words. Usually empty. */
  systemLimits: string[];
  /** The slim pill works on this computer (the setting is hidden where it doesn't). */
  slimPillSupported: boolean;
  /** An installed copy, not a development one: there's no project folder to run setup commands in. */
  installedApp: boolean;
}

export type LiveStatusView =
  | { state: 'off' }
  | { state: 'starting' }
  | { state: 'ready'; label: string; why: string }
  | { state: 'failed'; error: string };

export const SettingsChannel = {
  Get: 'settings:get',
  Update: 'settings:update',
  SetApiKey: 'settings:setApiKey',
  CaptureHotkey: 'settings:captureHotkey',
  TestCleanup: 'settings:testCleanup',
  CreateShortcuts: 'settings:createShortcuts',
  ChooseMeetingsFolder: 'settings:chooseMeetingsFolder',
  SetMacDictationKey: 'settings:setMacDictationKey',
  ListShortcuts: 'settings:listShortcuts',
} as const;

export interface CleanupTestResult {
  ok: boolean;
  text: string;
  elapsedMs: number;
  error?: string;
}

/** Exposed to the main window by its preload script as `window.settingsApi`. */
export interface SettingsApi {
  get(): Promise<SettingsView>;
  update(patch: Partial<Settings>): Promise<SettingsView>;
  setApiKey(key: string | null): Promise<SettingsView>;
  /** Resolves with the combo the user pressed next, or null if cancelled/timed out. */
  captureHotkey(): Promise<string | null>;
  testCleanup(text: string): Promise<CleanupTestResult>;
  /** Creates Start Menu and Desktop shortcuts; resolves with the paths written. */
  createShortcuts(): Promise<string[]>;
  /** Shows a folder picker; saves and resolves with the new view, or null if cancelled. */
  chooseMeetingsFolder(): Promise<SettingsView | null>;
  /** Macs only: turns the microphone-key hotkey on (after asking) or off. Resolves with the view as it now stands. */
  setMacDictationKey(on: boolean): Promise<SettingsView>;
  /** Settings › Shortcuts: every key combo in Updraft, with clashes. Read-only; fetched each time the page opens. */
  listShortcuts(): Promise<ShortcutRow[]>;
}
