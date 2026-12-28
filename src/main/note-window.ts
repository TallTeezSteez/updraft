import path from 'node:path';
import { app, BrowserWindow } from 'electron';
import type { Theme } from '../shared/settings';
import { overlayFor } from './main-window';

/**
 * The popped-out meeting note: the main window's page in "note" mode, showing only the meeting note.
 * One at a time; opening another meeting's note reuses it. It never comes up by itself during a call:
 * only Pop out (in the window) and Notes (on the meeting bar) open it.
 */
export class NoteWindow {
  private window: BrowserWindow | null = null;
  /** The meeting it shows (as asked for; the page follows a rename by itself). */
  private shownId: string | null = null;

  constructor(
    private readonly theme: () => Theme,
    private readonly systemDark: () => boolean,
  ) {}

  /**
   * Opens a meeting's note in the meeting note window: the same window that was open while you recorded. If it's
   * already showing this meeting it just comes to the front; if it shows another meeting, it switches to this one.
   */
  open(id: string): void {
    const existing = this.window;
    if (existing && !existing.isDestroyed()) {
      if (this.shownId !== id) {
        this.shownId = id;
        void existing.loadFile(path.join(app.getAppPath(), 'static', 'app.html'), { query: { note: id } });
      }
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      return;
    }
    this.shownId = id;
    const win = new BrowserWindow({
      width: 400,
      height: 700,
      minWidth: 340,
      minHeight: 420,
      title: 'Meeting note - Updraft',
      show: false,
      backgroundColor: overlayFor(this.theme(), this.systemDark()).color,
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'app.js'),
        contextIsolation: true,
        // The preload requires the shared modules, which sandboxed preloads can't do.
        sandbox: false,
      },
    });
    win.setMenu(null);
    this.window = win;
    win.once('ready-to-show', () => win.show());
    win.on('closed', () => {
      if (this.window === win) {
        this.window = null;
        this.shownId = null;
      }
    });
    void win.loadFile(path.join(app.getAppPath(), 'static', 'app.html'), { query: { note: id } });
  }

  /** For meetings events: the window, if it's open. */
  windows(): BrowserWindow[] {
    return this.window && !this.window.isDestroyed() ? [this.window] : [];
  }
}
