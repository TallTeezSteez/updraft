import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { app, safeStorage } from 'electron';
import { normalizeReplacements, normalizeSnippets, normalizeWords } from '../shared/dictionary';
import { normalizeStyles } from '../shared/style';
import { normalizeTransforms } from '../shared/transforms';
import { cleanMicrosoftId } from '../shared/accounts';
import { CLIPBOARD_RETENTION_OPTIONS } from '../shared/clipboard';
import { DEFAULT_SETTINGS, HISTORY_RETENTION_OPTIONS, MEETING_AUDIO_RETENTION_OPTIONS, SPEECH_ENGINES, THEMES, cleanTransparency, type Settings } from '../shared/settings';
import { cleanRemoteBaseUrl } from './connectors/protocol';
import { writeFileAtomic } from './fs-atomic';
import { parseHotkey } from './keys';
import { currentPlatform } from './platform';

interface StoredFile extends Partial<Settings> {
  /** Anthropic API key, encrypted with Windows DPAPI via safeStorage (base64). Macs use the Keychain instead. */
  apiKeyEncrypted?: string;
  /** Before "Keep meeting audio" had a time limit: true kept it, false deleted it after the transcript. */
  keepMeetingAudio?: boolean;
  /** Before the 0-40% slider: 0 off, 1 light, 2 medium, 3 strong. */
  transparency?: number;
}

/**
 * Settings saved by older versions, in today's terms. Someone who turned "keep meeting audio" on keeps it
 * forever, as they chose; everyone else gets the new default (30 days). Pure, for tests.
 */
export function migrateStored(saved: StoredFile): Partial<Settings> {
  const { apiKeyEncrypted: _key, keepMeetingAudio, transparency, ...rest } = saved;
  if (rest.meetingAudioRetention === undefined && keepMeetingAudio === true) rest.meetingAudioRetention = 'forever';
  // The old Light / Medium / Strong become the slider's 12% / 24% / 38% (about the see-through they were).
  if (rest.windowTransparency === undefined && typeof transparency === 'number') rest.windowTransparency = [0, 12, 24, 38][transparency] ?? 0;
  return rest;
}

/** Env vars win over the saved file, for testing and one-off runs. They are never written to disk. */
function envOverrides(): Partial<Settings> {
  const e = process.env;
  const o: Partial<Settings> = {};
  if (e.UPDRAFT_HOTKEY) o.hotkey = e.UPDRAFT_HOTKEY;
  if (e.UPDRAFT_LANGUAGE) o.language = e.UPDRAFT_LANGUAGE;
  if (e.UPDRAFT_MODEL) o.whisperModel = e.UPDRAFT_MODEL;
  if (e.UPDRAFT_PASTE) o.pasteEnabled = e.UPDRAFT_PASTE !== '0';
  if (e.UPDRAFT_PASTE_RESTORE_MS) o.pasteRestoreDelayMs = Number(e.UPDRAFT_PASTE_RESTORE_MS);
  if (e.UPDRAFT_SAVE_RECORDINGS) o.saveRecordings = e.UPDRAFT_SAVE_RECORDINGS === '1';
  if (e.UPDRAFT_KEEP_MIC_WARM) o.keepMicWarm = e.UPDRAFT_KEEP_MIC_WARM !== '0';
  return o;
}

function sameCombo(a: string, b: string): boolean {
  const norm = (s: string) => s.split('+').map((p) => p.trim().toLowerCase()).sort().join('+');
  return norm(a) === norm(b);
}

/** A full folder path, or null (a hand-edited settings.json may hold anything). */
export function cleanFolder(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (!t || t.length > 1000 || t.includes('\0') || !path.isAbsolute(t)) return null;
  return t;
}

/** Repairs values a hand-edited or older settings.json may hold. Pure, so tests can call it without Electron. */
export function normalizeSettings(merged: Settings, fallbackHotkey = DEFAULT_SETTINGS.hotkey): Settings {
  const s = { ...merged };
  try {
    parseHotkey(s.hotkey);
  } catch (err) {
    console.error(`[settings] ${String(err instanceof Error ? err.message : err)}; using ${fallbackHotkey}`);
    s.hotkey = fallbackHotkey;
  }
  try {
    parseHotkey(s.meetingHotkey);
    if (sameCombo(s.hotkey, s.meetingHotkey)) throw new Error('meeting hotkey matches the dictation hotkey');
  } catch (err) {
    console.error(`[settings] meeting hotkey: ${String(err instanceof Error ? err.message : err)}; using ${DEFAULT_SETTINGS.meetingHotkey}`);
    s.meetingHotkey = DEFAULT_SETTINGS.meetingHotkey;
  }
  // Before the shared theme (Nov 2026) the light look was saved as "light"; it is Latte now.
  if ((s.theme as string) === 'light') s.theme = 'latte';
  if (!(THEMES as readonly string[]).includes(s.theme)) s.theme = DEFAULT_SETTINGS.theme;
  if (!(HISTORY_RETENTION_OPTIONS as readonly number[]).includes(s.historyRetentionDays)) {
    s.historyRetentionDays = DEFAULT_SETTINGS.historyRetentionDays;
  }
  if (typeof s.historyEnabled !== 'boolean') s.historyEnabled = DEFAULT_SETTINGS.historyEnabled;
  if (typeof s.pillIdle !== 'boolean') s.pillIdle = DEFAULT_SETTINGS.pillIdle;
  // Slim pill: only a real true turns it on.
  if (typeof s.slimPill !== 'boolean') s.slimPill = DEFAULT_SETTINGS.slimPill;
  // Update automatically: on by default; only a real false (someone switched it off) keeps it off.
  if (typeof s.autoUpdate !== 'boolean') s.autoUpdate = DEFAULT_SETTINGS.autoUpdate;
  if (typeof s.tapToToggle !== 'boolean') s.tapToToggle = DEFAULT_SETTINGS.tapToToggle;
  if (typeof s.avoidBluetoothMic !== 'boolean') s.avoidBluetoothMic = DEFAULT_SETTINGS.avoidBluetoothMic;
  if (typeof s.liveDictation !== 'boolean') s.liveDictation = DEFAULT_SETTINGS.liveDictation;
  // Live preview in other languages: only a real true turns it on.
  s.livePreviewOtherLanguages = s.livePreviewOtherLanguages === true;
  if (typeof s.whisperRetryOnCrash !== 'boolean') s.whisperRetryOnCrash = DEFAULT_SETTINGS.whisperRetryOnCrash;
  if (typeof s.gpuWarmOnKeyDown !== 'boolean') s.gpuWarmOnKeyDown = DEFAULT_SETTINGS.gpuWarmOnKeyDown;
  if (typeof s.meetingsListSingleFlight !== 'boolean') s.meetingsListSingleFlight = DEFAULT_SETTINGS.meetingsListSingleFlight;
  s.windowTransparency = cleanTransparency(s.windowTransparency);
  if (typeof s.meetingNoteAuto !== 'boolean') s.meetingNoteAuto = DEFAULT_SETTINGS.meetingNoteAuto;
  if (typeof s.meetingLiveTranscript !== 'boolean') s.meetingLiveTranscript = DEFAULT_SETTINGS.meetingLiveTranscript;
  if (typeof s.meetingSpeakerLabels !== 'boolean') s.meetingSpeakerLabels = DEFAULT_SETTINGS.meetingSpeakerLabels;
  if (!(MEETING_AUDIO_RETENTION_OPTIONS as readonly unknown[]).includes(s.meetingAudioRetention)) {
    s.meetingAudioRetention = DEFAULT_SETTINGS.meetingAudioRetention;
  }
  s.vocabulary = normalizeWords(s.vocabulary);
  s.replacements = normalizeReplacements(s.replacements);
  s.snippets = normalizeSnippets(s.snippets);
  s.styles = normalizeStyles(s.styles);
  // Transform hotkeys must parse and must not clash with the dictation or meeting hotkey (or each other).
  s.transforms = normalizeTransforms(s.transforms, (spec) => {
    try {
      parseHotkey(spec);
    } catch {
      return false;
    }
    return !sameCombo(spec, s.hotkey) && !sameCombo(spec, s.meetingHotkey);
  });
  if (typeof s.transformsEnabled !== 'boolean') s.transformsEnabled = DEFAULT_SETTINGS.transformsEnabled;
  if (typeof s.transformAuto !== 'boolean') s.transformAuto = DEFAULT_SETTINGS.transformAuto;
  if (!s.transforms.some((t) => t.id === s.transformAutoId)) s.transformAutoId = DEFAULT_SETTINGS.transformAutoId;
  // Clipboard history.
  if (typeof s.clipboardEnabled !== 'boolean') s.clipboardEnabled = DEFAULT_SETTINGS.clipboardEnabled;
  if (typeof s.clipboardPaused !== 'boolean') s.clipboardPaused = DEFAULT_SETTINGS.clipboardPaused;
  if (!(CLIPBOARD_RETENTION_OPTIONS as readonly unknown[]).includes(s.clipboardRetention)) s.clipboardRetention = DEFAULT_SETTINGS.clipboardRetention;
  s.clipboardIgnoredApps = Array.isArray(s.clipboardIgnoredApps)
    ? [...new Set(s.clipboardIgnoredApps.filter((a): a is string => typeof a === 'string').map((a) => a.trim()).filter((a) => /^[^\\/:*?"<>|]{1,120}$/.test(a)))].slice(0, 200)
    : [...DEFAULT_SETTINGS.clipboardIgnoredApps];
  try {
    parseHotkey(s.clipboardPickerHotkey);
    if (sameCombo(s.clipboardPickerHotkey, s.hotkey) || sameCombo(s.clipboardPickerHotkey, s.meetingHotkey)) throw new Error('it matches the dictation or meeting hotkey');
  } catch (err) {
    console.error(`[settings] clipboard picker hotkey: ${String(err instanceof Error ? err.message : err)}; using ${DEFAULT_SETTINGS.clipboardPickerHotkey}`);
    s.clipboardPickerHotkey = DEFAULT_SETTINGS.clipboardPickerHotkey;
  }
  // Connectors: only a real true turns it on.
  if (typeof s.connectorsEnabled !== 'boolean') s.connectorsEnabled = DEFAULT_SETTINGS.connectorsEnabled;
  s.connectorsHistoryEnabled = s.connectorsHistoryEnabled === true;
  s.connectorsClipboardEnabled = s.connectorsClipboardEnabled === true;
  s.driftClipsEnabled = s.driftClipsEnabled === true;
  // Send to Drift: on unless switched off.
  s.sendToDrift = s.sendToDrift !== false;
  s.scratchpadMovedToDrift = s.scratchpadMovedToDrift === true;
  // Web access: only a real true; the web address must be a plain https origin.
  s.connectorsRemoteEnabled = s.connectorsRemoteEnabled === true;
  s.connectorsRemoteBaseUrl = cleanRemoteBaseUrl(s.connectorsRemoteBaseUrl);
  // Obsidian: only a real true turns it on; the folder must be a full path.
  if (typeof s.obsidianExportEnabled !== 'boolean') s.obsidianExportEnabled = DEFAULT_SETTINGS.obsidianExportEnabled;
  s.obsidianFolder = cleanFolder(s.obsidianFolder);
  // Calendar names: only a real true; the Microsoft IDs must look like IDs (anything else is dropped).
  s.calendarNamesEnabled = s.calendarNamesEnabled === true;
  s.mailSearchEnabled = s.mailSearchEnabled === true;
  s.driveSaveEnabled = s.driveSaveEnabled === true;
  s.microsoftClientId = cleanMicrosoftId(s.microsoftClientId, 'client');
  s.microsoftTenantId = cleanMicrosoftId(s.microsoftTenantId, 'tenant');
  // Whisper Mode: only a real true turns it on.
  s.whisperMode = s.whisperMode === true;
  // Speech engine: only a known name; anything else is Whisper, today's engine.
  s.speechEngine = SPEECH_ENGINES.includes(s.speechEngine) ? s.speechEngine : 'whisper';
  // Hold Space to mute: only a real true turns it on.
  s.holdSpaceMute = s.holdSpaceMute === true;
  // Say "send it" to press Enter: only a real true turns it on.
  s.sendItEnter = s.sendItEnter === true;
  // Pause music and videos while I dictate: only a real true turns it on.
  s.pauseMediaWhileDictating = s.pauseMediaWhileDictating === true;
  // Write numbers as digits: only a real true turns it on.
  s.writeNumbersAsDigits = s.writeNumbersAsDigits === true;
  // AirPods gestures: only a real true turns it on.
  s.airpodsGestures = s.airpodsGestures === true;
  // Shortcuts page: only a real true turns it on.
  s.shortcutsPage = s.shortcutsPage === true;
  return s;
}

/** Where the Claude key lives when it isn't encrypted into settings.json (the macOS Keychain). */
interface SecretStore {
  get(): Promise<string | null>;
  set(key: string | null): Promise<void>;
}

export declare interface SettingsStore {
  on(event: 'change', listener: (current: Settings, previous: Settings) => void): this;
}

export class SettingsStore extends EventEmitter {
  private readonly file = path.join(app.getPath('userData'), 'settings.json');
  private stored: StoredFile = {};
  private readonly overrides = envOverrides();
  private current: Settings;
  private secrets: SecretStore | null = null;
  /** The key from the secret store, kept in memory while Updraft runs. */
  private secretKey: string | null = null;

  constructor() {
    super();
    if (existsSync(this.file)) {
      try {
        this.stored = JSON.parse(readFileSync(this.file, 'utf8')) as StoredFile;
      } catch (err) {
        console.error(`[settings] ${this.file} is unreadable, using defaults: ${String(err)}`);
      }
    }
    this.current = this.compute();
  }

  get isFirstRun(): boolean {
    return !existsSync(this.file);
  }

  get(): Settings {
    return this.current;
  }

  get envOverrideKeys(): (keyof Settings)[] {
    return Object.keys(this.overrides) as (keyof Settings)[];
  }

  update(patch: Partial<Settings>): Settings {
    if (patch.hotkey !== undefined) parseHotkey(patch.hotkey); // throws on an invalid combo
    if (patch.meetingHotkey !== undefined) parseHotkey(patch.meetingHotkey);
    const nextHotkey = patch.hotkey ?? this.current.hotkey;
    const nextMeetingHotkey = patch.meetingHotkey ?? this.current.meetingHotkey;
    if (sameCombo(nextHotkey, nextMeetingHotkey)) {
      throw new Error('Dictation and meeting recording need different hotkeys');
    }
    const previous = this.current;
    const { apiKeyEncrypted } = this.stored;
    this.stored = { ...this.stored, ...patch, apiKeyEncrypted };
    // A setting changed in the UI takes effect even if an env var set it at startup.
    for (const key of Object.keys(patch) as (keyof Settings)[]) delete this.overrides[key];
    this.save();
    this.current = this.compute();
    this.emit('change', this.current, previous);
    return this.current;
  }

  /**
   * Keep the key in `secrets` from now on. If one was saved in settings.json before, it moves over, and leaves the
   * file only once it's safely stored. Windows never calls this, so its saved key is untouched.
   */
  async useSecretStore(secrets: SecretStore): Promise<void> {
    this.secrets = secrets;
    this.secretKey = await secrets.get();
    if (!this.stored.apiKeyEncrypted) return;
    const old = this.decryptStoredKey();
    if (old) {
      await secrets.set(old);
      this.secretKey = old;
    }
    delete this.stored.apiKeyEncrypted;
    this.save();
  }

  hasApiKey(): boolean {
    return this.secrets ? this.secretKey !== null : Boolean(this.stored.apiKeyEncrypted);
  }

  getApiKey(): string | null {
    return this.secrets ? this.secretKey : this.decryptStoredKey();
  }

  private decryptStoredKey(): string | null {
    if (!this.stored.apiKeyEncrypted) return null;
    try {
      return safeStorage.decryptString(Buffer.from(this.stored.apiKeyEncrypted, 'base64'));
    } catch {
      console.error('[settings] could not decrypt the saved API key; enter it again in Settings');
      return null;
    }
  }

  async setApiKey(key: string | null): Promise<void> {
    const trimmed = key?.trim();
    if (this.secrets) {
      await this.secrets.set(trimmed || null);
      this.secretKey = trimmed || null;
      return;
    }
    if (trimmed) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure storage is unavailable; the key was not saved');
      this.stored.apiKeyEncrypted = safeStorage.encryptString(trimmed).toString('base64');
    } else {
      delete this.stored.apiKeyEncrypted;
    }
    this.save();
  }

  private compute(): Settings {
    const platform = currentPlatform();
    const hotkey = platform.defaultHotkey ?? DEFAULT_SETTINGS.hotkey;
    const clipboardIgnoredApps = platform.defaultIgnoredApps ?? DEFAULT_SETTINGS.clipboardIgnoredApps;
    return normalizeSettings({ ...DEFAULT_SETTINGS, ...platform.settingsDefaults, hotkey, clipboardIgnoredApps, ...migrateStored(this.stored), ...this.overrides }, hotkey);
  }

  private save(): void {
    writeFileAtomic(this.file, JSON.stringify(this.stored, null, 2));
  }
}
