// The main window's own messages: which page to show, and app-level actions. Shared by main and the window.

export type AppPage = 'home' | 'meetings' | 'insights' | 'dictionary' | 'snippets' | 'style' | 'transforms' | 'scratchpad' | 'voicetest' | 'improvement' | 'clipboard' | 'models';
export type SettingsSection = 'appearance' | 'speaking' | 'writing' | 'shortcuts' | 'meetings' | 'clipboard' | 'privacy' | 'connectors' | 'about';
/** In menu order. "shortcuts" is shown only while the shortcutsPage setting is on. */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = ['appearance', 'speaking', 'writing', 'shortcuts', 'meetings', 'clipboard', 'privacy', 'connectors', 'about'];
/** Where Settings opens when no section is asked for. */
export const DEFAULT_SETTINGS_SECTION: SettingsSection = 'speaking';

/**
 * Section names from before the Nov 2026 regroup. Some callers still use them (main/index.ts: the tray, Cmd+, and
 * --settings), so they keep working and open the section that took their rows over.
 */
export type LegacySettingsSection = 'general' | 'dictation' | 'ai' | 'pasting' | 'app';
export const LEGACY_SETTINGS_SECTIONS: Readonly<Record<LegacySettingsSection, SettingsSection>> = {
  general: DEFAULT_SETTINGS_SECTION,
  dictation: 'speaking',
  ai: 'writing',
  pasting: 'writing',
  // Dec 1, 2026: App's rows moved into About & updates (settings match Drift's).
  app: 'about',
};

/** A section name (new or old) as one of today's sections; anything unknown opens the default. */
export function settingsSectionFor(name: string | undefined): SettingsSection {
  if (name && (SETTINGS_SECTIONS as readonly string[]).includes(name)) return name as SettingsSection;
  if (name && Object.hasOwn(LEGACY_SETTINGS_SECTIONS, name)) return LEGACY_SETTINGS_SECTIONS[name as LegacySettingsSection];
  return DEFAULT_SETTINGS_SECTION;
}

/** Open the window on a page, or with the Settings pop-up at a section. */
export interface NavigateRequest {
  page?: AppPage;
  settings?: SettingsSection | LegacySettingsSection;
}

/** Bundled license texts the About section can open. */
export type LicenseId = 'catppuccin' | 'ibm-plex';

/** What Home's ready tiles need from the main process. The mic list comes from the page itself. */
export interface AppStatus {
  engine: 'starting' | 'ready' | 'failed';
  modelName: string | null;
  helperRunning: boolean;
  /** The recorder's last microphone error, or null. */
  micError: string | null;
  /** Where a Claude key would come from: saved in Settings, the ANTHROPIC_API_KEY variable, or nowhere. */
  keySource: 'saved' | 'env' | 'none';
}

export const AppChannel = {
  TakeNavigate: 'app:takeNavigate',
  Navigate: 'app:navigate',
  Version: 'app:version',
  OpenLog: 'app:openLog',
  OpenFiles: 'app:openFiles',
  OpenLicense: 'app:openLicense',
  ClearLogs: 'app:clearLogs',
  Status: 'app:status',
  StatusChanged: 'app:statusChanged',
} as const;

/** Exposed to the main window by its preload script as `window.appApi`. */
export interface AppApi {
  /** The page request waiting since the window opened, if any. Calling it marks the page as loaded. */
  takeNavigate(): Promise<NavigateRequest | null>;
  onNavigate(callback: (req: NavigateRequest) => void): void;
  version(): Promise<string>;
  openLog(): Promise<void>;
  openFiles(): Promise<void>;
  openLicense(id: LicenseId): Promise<void>;
  /** Empties the log files. Only called after the user confirms. */
  clearLogs(): Promise<void>;
  status(): Promise<AppStatus>;
  onStatus(callback: (status: AppStatus) => void): void;
}
