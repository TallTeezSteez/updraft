// What Windows and you see the app as, and the names that must never change because your data lives under them.

/** The visible name: window, tray, pill, shortcuts, installer, Settings. */
export const APP_NAME = 'Updraft';
/** Windows' id for the app (taskbar grouping, notifications, the installer's shortcuts). Same as the installer's appId. */
export const APP_USER_MODEL_ID = 'com.tallteezsteez.updraft';
/** %APPDATA%\updraft (Mac: ~/Library/Application Support/updraft): settings, the Claude key, history, logs, insights. */
export const DATA_FOLDER = 'updraft';
/** ~/.updraft: speech engines and models, live dictation, voice capture, training. */
export const DOT_FOLDER = '.updraft';
/** Where meetings go when no folder is chosen (in your home folder, or Documents for older installs). */
export const MEETINGS_FOLDER = 'Updraft Meetings';
/**
 * The names these folders had before the app was called Updraft (up to 0.7.7). The app moves each one to its new
 * name once, at start (main/data-folders.ts). If a move can't happen (a file is open), the old folder keeps being used.
 */
export const LEGACY_DATA_FOLDER = 'wisper-clone';
export const LEGACY_DOT_FOLDER = '.wisper-clone';
export const LEGACY_MEETINGS_FOLDER = 'Wisper Clone Meetings';
/** Older versions named the app "Wisper"; history kept from then still says so. */
const LEGACY_NAMES = ['Wisper', 'Wisper Clone'];

/** How an app name in history is shown: dictations into this app's own window always show as Updraft. */
export function displayAppName(app: string | null): string | null {
  return app && LEGACY_NAMES.includes(app) ? APP_NAME : app;
}
