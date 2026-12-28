import path from 'node:path';
import { app, BrowserWindow, ipcMain, screen } from 'electron';
import { MeetingBarChannel, type MeetingBarState, type MistakeAnswer, type PromptAnswer } from '../../shared/meetings';
import { currentPlatform } from '../platform';

const WIDTH = 360;
const PROMPT_HEIGHT = 132;
const RECORDING_HEIGHT = 56;
const MISTAKE_HEIGHT = 118;
const MARGIN = 16;
const INFO_LINGER_MS = 5000;
/** "Meeting saved · Open meeting" stays a little longer, so there's time to click it. */
const SAVED_LINGER_MS = 12_000;

/**
 * A small always-on-top window in the bottom-right corner. Shows either the "meeting started, record it?"
 * prompt or, while recording, the red recording indicator with a Stop button. It never takes focus,
 * so it doesn't interrupt the call.
 */
export class MeetingBar {
  private window: BrowserWindow | null = null;
  private current: MeetingBarState | null = null;
  private hideTimer: NodeJS.Timeout | null = null;
  onAnswer: ((appId: string, answer: PromptAnswer) => void) | null = null;
  onStop: (() => void) | null = null;
  onMistake: ((id: string, answer: MistakeAnswer) => void) | null = null;
  onNotes: (() => void) | null = null;
  /** "Open meeting" after a recording, with that meeting's id. */
  onOpen: ((id: string) => void) | null = null;

  async init(): Promise<void> {
    ipcMain.on(MeetingBarChannel.Answer, (_e, answer: PromptAnswer) => {
      const state = this.current;
      if (state?.kind !== 'prompt') return;
      this.hide();
      this.onAnswer?.(state.appId, answer);
    });
    ipcMain.on(MeetingBarChannel.Stop, () => this.onStop?.());
    ipcMain.on(MeetingBarChannel.Notes, () => this.onNotes?.());
    ipcMain.on(MeetingBarChannel.Open, () => {
      const state = this.current;
      if (state?.kind !== 'saved') return;
      this.hide();
      this.onOpen?.(state.id);
    });
    ipcMain.on(MeetingBarChannel.Mistake, (_e, answer: MistakeAnswer) => {
      const state = this.current;
      if (state?.kind !== 'mistake') return;
      this.hide();
      this.onMistake?.(state.id, answer === 'discard' ? 'discard' : 'keep');
    });

    this.window = new BrowserWindow({
      width: WIDTH,
      height: PROMPT_HEIGHT,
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
        preload: path.join(__dirname, '..', '..', 'preload', 'meeting-bar.js'),
        contextIsolation: true,
        sandbox: false,
      },
    });
    this.window.setAlwaysOnTop(true, 'screen-saver');
    // Macs give each full-screen app its own space, and a call is often in one.
    if (process.platform === 'darwin') this.window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    await this.window.loadFile(path.join(app.getAppPath(), 'static', 'meeting-bar.html'));
  }

  /** The prompt currently on screen, if any. */
  get promptFor(): string | null {
    return this.current?.kind === 'prompt' ? this.current.appId : null;
  }

  /** What's on screen now, if anything. */
  get kind(): MeetingBarState['kind'] | null {
    return this.current?.kind ?? null;
  }

  show(state: MeetingBarState): void {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
    const kindChanged = this.current?.kind !== state.kind;
    this.current = state;
    win.webContents.send(MeetingBarChannel.State, state);
    if (kindChanged || !win.isVisible()) {
      const height = state.kind === 'prompt' ? PROMPT_HEIGHT : state.kind === 'mistake' ? MISTAKE_HEIGHT : RECORDING_HEIGHT;
      const { workArea } = screen.getPrimaryDisplay();
      win.setBounds({
        x: workArea.x + workArea.width - WIDTH - MARGIN,
        y: workArea.y + workArea.height - height - MARGIN,
        width: WIDTH,
        height,
      });
    }
    if (!win.isVisible()) win.showInactive();
    if (state.kind === 'info') this.hideTimer = setTimeout(() => this.hide(), INFO_LINGER_MS);
    if (state.kind === 'saved') this.hideTimer = setTimeout(() => this.hide(), SAVED_LINGER_MS);
  }

  hide(): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
    this.current = null;
    this.window?.hide();
  }
}
