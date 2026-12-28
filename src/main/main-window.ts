import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, nativeTheme } from 'electron';
import { AppChannel, type NavigateRequest } from '../shared/app';
import { lookFor, modeOf, transparencyActive, type Look, type Theme } from '../shared/settings';
import { appIcon } from './tray';

const OVERLAY_HEIGHT = 48;
/**
 * The shared theme's colours as plain data (theme/tokens.json, the copy of tokens.css for native code). Windows
 * draws the title bar buttons itself, so their colours can't come from CSS; they are read from here, never typed in.
 */
let themeTokens: Record<Look, { ground: string; ink: string }> | null = null;
function tokens(): Record<Look, { ground: string; ink: string }> {
  themeTokens ??= JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'theme', 'tokens.json'), 'utf8')) as Record<Look, { ground: string; ink: string }>;
  return themeTokens;
}

/** Electron's own light/dark setting for a theme, from the look's mode (theme/themes.json). */
export function themeSourceFor(theme: Theme): 'system' | 'light' | 'dark' {
  if (theme === 'system') return 'system';
  return modeOf(theme);
}

/** Title-bar button colours for a theme: the look's window colour (--ground) and text colour (--ink). */
export function overlayFor(theme: Theme, systemDark: boolean): { color: string; symbolColor: string } {
  const look = tokens()[lookFor(theme, systemDark)];
  return { color: look.ground, symbolColor: look.ink };
}

/**
 * Transparency: Windows 11's acrylic material behind the window, with the page's panels more or less see-through on
 * top (the level is applied in the page). Windows shows it only while the window is in front (gap-report test 17).
 */
export function glassFor(percent: number, theme: Theme): { material: 'acrylic' | 'none'; transparent: boolean } {
  return transparencyActive({ theme, windowTransparency: percent }) ? { material: 'acrylic', transparent: true } : { material: 'none', transparent: false };
}

/**
 * How the title bar is drawn. Windows draws its buttons over the page and takes their colours. A Mac has no such
 * option (setTitleBarOverlay doesn't exist there): its red, yellow and green buttons sit at the top left instead.
 */
export function titleBarOptions(platform: NodeJS.Platform, overlay: { color: string; symbolColor: string }): Electron.BrowserWindowConstructorOptions {
  if (platform === 'darwin') return { titleBarStyle: 'hidden', trafficLightPosition: { x: 16, y: 16 } };
  return { titleBarStyle: 'hidden', titleBarOverlay: { ...overlay, height: OVERLAY_HEIGHT } };
}

/**
 * A Mac has no acrylic. Its blur is "vibrancy", set on the window below; the page's slider then sets how much of it shows
 * through, the same way as on Windows.
 */
export function glassOn(platform: NodeJS.Platform, percent: number, theme: Theme): ReturnType<typeof glassFor> {
  const glass = glassFor(percent, theme);
  return platform === 'darwin' ? { material: 'none', transparent: glass.transparent } : glass;
}

/** The Mac's blur of what's behind the window, or null for none. */
export function macVibrancy(transparent: boolean): 'under-window' | null {
  return transparent ? 'under-window' : null;
}

export declare interface MainWindow {
  /** The user closed or minimised the window (not a hide for Paste again). */
  on(event: 'closedByUser', listener: () => void): this;
}

/** The one main window: sidebar, Home, Meetings and the Settings pop-up. Closing it hides it to the tray. */
export class MainWindow extends EventEmitter {
  private window: BrowserWindow | null = null;
  private ready = false;
  private pending: NavigateRequest | null = null;
  private pageLoaded = false;
  private quitting = false;

  constructor(
    private readonly theme: () => Theme,
    private readonly transparency: () => number = () => 0,
  ) {
    super();
    nativeTheme.on('updated', () => {
      if (this.theme() === 'system') this.applyOverlay();
    });
  }

  /** Shows the window (creating it the first time) and, if asked, a page or a Settings section. */
  open(req?: NavigateRequest): void {
    const win = this.ensure();
    if (req) {
      if (this.pageLoaded) win.webContents.send(AppChannel.Navigate, req);
      else this.pending = req;
    }
    if (this.ready) {
      if (win.isMinimized()) win.restore();
      this.bringToFront(win);
    }
  }

  private bringToFront(win: BrowserWindow): void {
    // Started quietly at login there's no Dock icon yet. Opening the window brings it back.
    if (process.platform === 'darwin') {
      void app.dock?.show();
      // From the menu bar or Dock, Updraft isn't the active app yet, and a Mac won't raise an inactive app's window.
      app.focus({ steal: true });
    }
    win.show();
    win.focus();
  }

  /** Hides without counting as a user close, so phone upload keeps running (Paste again). */
  hideForPaste(): void {
    this.window?.hide();
  }

  markQuitting(): void {
    this.quitting = true;
  }

  /** The page asks once when it loads; from then on requests are sent to it directly. */
  takeNavigate(): NavigateRequest | null {
    this.pageLoaded = true;
    const req = this.pending;
    this.pending = null;
    return req;
  }

  applyTheme(theme: Theme): void {
    nativeTheme.themeSource = themeSourceFor(theme);
    // Transparency is for the dark looks only: switching themes turns it on or off.
    this.applyTransparency();
  }

  /** Turns the see-through background on or off (the page sets how see-through its panels are). */
  applyTransparency(): void {
    const win = this.parent();
    if (!win) return;
    const glass = glassOn(process.platform, this.transparency(), this.theme());
    try {
      if (process.platform === 'darwin') win.setVibrancy(macVibrancy(glass.transparent));
      else win.setBackgroundMaterial(glass.material);
    } catch (err) {
      console.warn(`[main] transparency unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
    win.setBackgroundColor(glass.transparent ? '#00000000' : overlayFor(this.theme(), nativeTheme.shouldUseDarkColors).color);
    this.applyOverlay();
  }

  send(channel: string, ...args: unknown[]): void {
    if (this.window && !this.window.isDestroyed()) this.window.webContents.send(channel, ...args);
  }

  /** For dialogs: the window, or null if it hasn't been created. */
  parent(): BrowserWindow | null {
    return this.window && !this.window.isDestroyed() ? this.window : null;
  }

  private applyOverlay(): void {
    const win = this.parent();
    if (!win || process.platform === 'darwin') return;
    const overlay = overlayFor(this.theme(), nativeTheme.shouldUseDarkColors);
    // With transparency on, the window buttons sit on the see-through title bar too.
    win.setTitleBarOverlay({ ...overlay, ...(glassFor(this.transparency(), this.theme()).transparent ? { color: '#00000000' } : {}), height: OVERLAY_HEIGHT });
  }

  private ensure(): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) return this.window;
    const overlay = overlayFor(this.theme(), nativeTheme.shouldUseDarkColors);
    const glass = glassOn(process.platform, this.transparency(), this.theme());
    const win = new BrowserWindow({
      width: 1100,
      height: 760,
      minWidth: 800,
      minHeight: 560,
      title: 'Updraft',
      icon: appIcon([[16, 1], [24, 1.5], [32, 2], [48, 3], [256, 16]]),
      show: false,
      backgroundColor: glass.transparent ? '#00000000' : overlay.color,
      backgroundMaterial: glass.material,
      // Keeps the blur while another app is in front, instead of macOS greying it out.
      ...(process.platform === 'darwin' ? { visualEffectState: 'active' as const } : {}),
      ...titleBarOptions(process.platform, overlay),
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'app.js'),
        contextIsolation: true,
        // The preload requires the shared modules, which sandboxed preloads can't do.
        sandbox: false,
      },
    });
    this.window = win;
    this.ready = false;
    this.pageLoaded = false;
    // No app menu: Ctrl+R would otherwise reload the page and lose its state.
    win.setMenu(null);
    this.applyTheme(this.theme());

    win.once('ready-to-show', () => {
      this.ready = true;
      this.bringToFront(win);
    });
    win.webContents.on('did-start-loading', () => (this.pageLoaded = false));
    win.on('close', (event) => {
      if (this.quitting) return;
      event.preventDefault();
      win.hide();
      this.emit('closedByUser');
    });
    win.on('minimize', () => this.emit('closedByUser'));
    // Windows sign-out or shutdown: let the window close so Windows isn't held up.
    win.on('session-end', () => (this.quitting = true));
    win.on('closed', () => {
      this.window = null;
      this.ready = false;
      this.pageLoaded = false;
    });
    void win.loadFile(path.join(app.getAppPath(), 'static', 'app.html'));
    return win;
  }
}
