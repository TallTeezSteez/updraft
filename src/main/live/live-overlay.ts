import path from 'node:path';
import { app, BrowserWindow, ipcMain, screen } from 'electron';
import { LiveChannel, tailOf } from '../../shared/live-protocol';
import { PILL_HEIGHT, liveBounds, sameRect, type Rect } from '../pill-layout';
import type { LiveView } from './live-dictation';
import { currentPlatform } from '../platform';

/**
 * The live dictation box: a small window above the pill. Like the pill it never activates, and unlike the pill
 * it has nothing to click, so it ignores the mouse entirely: clicks go to whatever is underneath.
 */
export class LiveOverlay implements LiveView {
  private window: BrowserWindow | null = null;
  private size = { width: 120, height: 44 };
  private placed: Rect | null = null;
  private visible = false;
  /** The pill's window height below the box (the slim pill is shorter while you talk). */
  private pillHeight = PILL_HEIGHT;

  async init(): Promise<void> {
    const win = new BrowserWindow({
      ...this.size,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      skipTaskbar: true,
      focusable: false,
      hasShadow: false,
      alwaysOnTop: true,
      ...currentPlatform().pillWindowOptions,
      webPreferences: {
        preload: path.join(__dirname, '..', '..', 'preload', 'live.js'),
        contextIsolation: true,
        sandbox: false,
      },
    });
    this.window = win;
    win.setAlwaysOnTop(true, 'screen-saver');
    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.setIgnoreMouseEvents(true);
    ipcMain.on(LiveChannel.Size, (e, width: number, height: number) => {
      if (e.sender !== this.window?.webContents || !Number.isFinite(width) || !Number.isFinite(height)) return;
      this.size = { width, height };
      if (this.visible) this.place();
    });
    await win.loadFile(path.join(app.getAppPath(), 'static', 'live.html'));
  }

  show(text: string, finishing: boolean): void {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    win.webContents.send(LiveChannel.Text, { text: tailOf(text), finishing });
    if (!this.visible) {
      this.visible = true;
      this.place();
      win.showInactive();
    }
  }

  /** The pill below changed height: keep the same gap above it. */
  setPillHeight(height: number): void {
    if (!Number.isFinite(height) || height === this.pillHeight) return;
    this.pillHeight = height;
    if (this.visible) this.place();
  }

  hide(): void {
    this.visible = false;
    this.window?.hide();
  }

  /** On the monitor the mouse is on, like the pill. */
  private place(): void {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const bounds = liveBounds(display.workArea, this.size, this.pillHeight);
    if (sameRect(this.placed, bounds) && win.isVisible()) return;
    this.placed = bounds;
    win.setBounds(bounds);
  }
}
