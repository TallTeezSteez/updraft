// The quick clipboard picker window: small, frameless, over the app you're in, near the mouse. It remembers that
// app, and pastes back into it. Clicking elsewhere closes it.
import path from 'node:path';
import { app, BrowserWindow, ipcMain, screen } from 'electron';
import { ClipboardChannel, type ClipRow } from '../../shared/clipboard';
import type { AppTarget } from './platform';

const WIDTH = 460;
const HEIGHT = 500;
/** How long a Mac can take to settle which window has focus after Updraft becomes the active app. */
const MAC_FOCUS_SETTLE_MS = 500;

export interface PickerDeps {
  rows(): ClipRow[];
  theme(): string;
  foreground(): Promise<AppTarget | null>;
  /** Pastes `id` into `target` (the window is already hidden). */
  paste(id: string, plain: boolean, target: AppTarget | null): Promise<unknown>;
  /** Macs only: hiding a window doesn't bring the app behind it forward, so closing the picker asks for it. */
  returnFocus?(hwnd: number): void;
}

export class ClipboardPicker {
  private win: BrowserWindow | null = null;
  private target: AppTarget | null = null;
  private openedAt = 0;

  constructor(private readonly deps: PickerDeps) {
    ipcMain.on(ClipboardChannel.PickerPick, (_e, id: string, how: string) => {
      const target = this.target;
      this.hide();
      void this.deps.paste(String(id), how === 'plain', target).catch((err) => console.warn(`[clipboard] picker paste failed: ${err instanceof Error ? err.message : String(err)}`));
    });
    ipcMain.on(ClipboardChannel.PickerClose, () => this.closeBackToApp());
  }

  get isOpen(): boolean {
    return Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
  }

  get window(): BrowserWindow | null {
    return this.win && !this.win.isDestroyed() ? this.win : null;
  }

  private ensure(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const win = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      fullscreenable: false,
      title: 'Updraft clipboard',
      webPreferences: {
        preload: path.join(__dirname, '..', '..', 'preload', 'picker.js'),
        contextIsolation: true,
        sandbox: false,
        backgroundThrottling: false,
      },
    });
    win.setAlwaysOnTop(true, 'pop-up-menu');
    // Macs give each full-screen app its own space; this lets the picker appear over them too.
    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.on('blur', () => {
      if (process.platform === 'darwin' && Date.now() - this.openedAt < MAC_FOCUS_SETTLE_MS) {
        console.log('[clipboard] the picker lost focus as it opened; taking it back');
        win.focus();
        return;
      }
      this.hide();
    });
    void win.loadFile(path.join(app.getAppPath(), 'static', 'clipboard-picker.html'));
    this.win = win;
    return win;
  }

  /** Opens over the app you're in (remembered, to paste back into it). Pressing the shortcut again closes it. */
  async toggle(): Promise<void> {
    if (this.isOpen) return this.closeBackToApp();
    this.target = await this.deps.foreground();
    const win = this.ensure();
    const at = screen.getCursorScreenPoint();
    const area = screen.getDisplayNearestPoint(at).workArea;
    const x = Math.round(Math.min(Math.max(area.x + 8, at.x - WIDTH / 2), area.x + area.width - WIDTH - 8));
    const y = Math.round(Math.min(Math.max(area.y + 8, at.y - 40), area.y + area.height - HEIGHT - 8));
    win.setBounds({ x, y, width: WIDTH, height: HEIGHT });
    const send = () => win.webContents.send(ClipboardChannel.PickerShow, this.deps.rows(), this.deps.theme());
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', send);
    else send();
    // Updraft isn't the active app while you're in another one, and a Mac won't raise an inactive app's window. This
    // comes first: activating afterwards can hand focus to another Updraft window, which would close the picker.
    if (process.platform === 'darwin') app.focus({ steal: true });
    this.openedAt = Date.now();
    win.show();
    win.focus();
  }

  private closeBackToApp(): void {
    this.hide();
    if (this.target?.hwnd) this.deps.returnFocus?.(this.target.hwnd);
  }

  hide(): void {
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) this.win.hide();
  }

  destroy(): void {
    this.win?.destroy();
    this.win = null;
  }
}
