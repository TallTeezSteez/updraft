import path from 'node:path';
import { app, BrowserWindow, ipcMain, screen, type BrowserWindowConstructorOptions } from 'electron';
import { currentPlatform } from './platform';
import { OverlayChannel, type OverlayAction, type OverlayState } from '../shared/overlay-protocol';
import { PILL_HEIGHT, onScreen, pillBounds, sameRect, slimLineRect, slimPillBounds, slimShapeFor, type Rect } from './pill-layout';
import { isBusyKind } from '../shared/pill-wave';
import { HOVER_OPEN_ZONE, PillHover, idleButtonRects, idlePillRect, type HoverChange } from '../shared/pill-hover';
import { attachPillProbe } from './perf/pill-probe';
import { stages } from './perf/stages';

/** How long terminal states stay on screen before the pill goes back to idle (or hides). */
const LINGER_MS: Partial<Record<OverlayState['kind'], number>> = { done: 1400, info: 2500, error: 4000 };
/** How often the idle pill checks which monitor the mouse is on. */
const FOLLOW_MS = 500;
const START_SIZE = { width: 96, height: 46 };
/**
 * Slim pill: how long after the hotkey press the wave opens. The key press only sets a timer; the window change and
 * the page's animation come after the mic has opened (usually 5-25 ms), so they never compete with it. The recorder
 * sends its pre-roll levels just before "started", so waiting for the first level would land right on it instead.
 */
export const SLIM_WAVE_DELAY_MS = 60;

/**
 * Slim pill, idle only: how often main reads where the mouse is (20 times a second) to open and close the hover pill.
 * No mouse hook: Electron's mouse-move forwarding is a system-wide low-level mouse hook on Windows, which would put
 * every mouse event on the PC (games too) through Updraft. A short poll of the cursor position costs nothing like that.
 */
export const HOVER_POLL_MS = 50;

/**
 * Slim pill, idle only: how often the idle line puts itself back on top (once a second, from the hover poll). The slim
 * pill stays shown between dictations, so it was made topmost only once; a tiling window manager (GlazeWM) or another
 * topmost window can push it under normal windows and nothing brought it back. Never runs while dictating.
 */
export const ON_TOP_EVERY_MS = 1000;

export interface OverlayOptions {
  /** The idle pill's buttons: shown between dictations when this returns non-null, hidden otherwise. */
  idle(): Extract<OverlayState, { kind: 'idle' }> | null;
  /** Slim pill on? Read only between dictations, so a dictation never changes shape halfway. Off when missing. */
  slim?(): boolean;
  /** Tests only: a shorter wait before the slim wave opens (default SLIM_WAVE_DELAY_MS). */
  slimWaveDelayMs?: number;
  /**
   * Test-only experiment (WISPER_EXP_PILL=hide with WISPER_STAGE_CSV, shared/pill-experiment.ts): the slim pill's
   * window hides at key release and shows again with the result. Off when missing.
   */
  experimentHide?: boolean;
}

/** The parts of the pill's window the overlay uses (a BrowserWindow; a fake one in tests). */
export interface PillWindow {
  setBounds(bounds: Rect): void;
  showInactive(): void;
  hide(): void;
  isVisible(): boolean;
  isDestroyed(): boolean;
  setAlwaysOnTop(flag: boolean, level: 'screen-saver'): void;
  /** Puts the window back at the top of its band (topmost for this window); does not focus it. */
  moveTop(): void;
  setVisibleOnAllWorkspaces(visible: boolean, options: { visibleOnFullScreen: boolean; skipTransformProcessType: boolean }): void;
  /** true: clicks go through to whatever is under it (and the page gets no mouse events). */
  setIgnoreMouseEvents(ignore: boolean): void;
  loadFile(file: string): Promise<void>;
  webContents: { send(channel: string, ...args: unknown[]): void };
}

/** What the overlay needs from Electron, so its rules can be tested without it. */
export interface OverlayDeps {
  createWindow(options: BrowserWindowConstructorOptions): PillWindow;
  /** The monitor under the mouse. */
  cursorDisplay(): { id: number; workArea: Rect };
  /** Where the mouse is on screen (the same pixels as the window's bounds). The idle slim pill polls it. */
  cursorPoint(): { x: number; y: number };
  /** Milliseconds for the hover timing; default Date.now. */
  now?(): number;
  /** Messages from the pill's page; `sender` is compared with the window's webContents. */
  on(channel: string, listener: (sender: unknown, ...args: unknown[]) => void): void;
  pagePath(): string;
}

function electronDeps(): OverlayDeps {
  return {
    createWindow: (options) => new BrowserWindow(options),
    cursorDisplay: () => screen.getDisplayNearestPoint(screen.getCursorScreenPoint()),
    cursorPoint: () => screen.getCursorScreenPoint(),
    on: (channel, listener) => void ipcMain.on(channel, (e, ...args: unknown[]) => listener(e.sender, ...args)),
    pagePath: () => path.join(app.getAppPath(), 'static', 'overlay.html'),
  };
}

/**
 * How the slim pill's window takes the mouse. `catch`: clicks land on it (the wave, the open hover pill). `through`:
 * clicks go to whatever is under it (the closed idle line and the text states).
 */
export type PillMouse = 'catch' | 'through';

/** The slim pill's mouse rule for a state (idle depends on whether the hover pill is open). */
export function slimMouseFor(kind: OverlayState['kind'] | null, hovered: boolean): PillMouse {
  if (kind === null || kind === 'idle') return hovered ? 'catch' : 'through';
  if (kind === 'listening') return 'catch';
  return 'through';
}

/** What `__wisperTest.pill.bounds()` returns: where the pill is on screen (screen pixels), for recording scripts. */
export interface PillTestBounds {
  /** The pill's window, or null if it isn't on screen. */
  window: Rect | null;
  /** Slim pill only (null otherwise): the line, where pointing opens it, the open pill, and its buttons. */
  line: Rect | null;
  openZone: Rect | null;
  pill: Rect | null;
  buttons: { dictate: Rect; meeting: Rect } | null;
}

/** What `__wisperTest.pill.state()` returns. */
export interface PillTestState {
  slim: boolean;
  kind: OverlayState['kind'] | null;
  hovered: boolean;
  mouse: PillMouse;
  visible: boolean;
}

/**
 * The floating pill. It never takes focus (Windows "no activate"), so clicking it leaves the cursor and selection
 * where they were (gap-report test 7). Its window is exactly the size of what it shows, so nothing around it
 * catches clicks. Between dictations it shows two buttons (hands-free dictation, start a meeting) if that's on.
 *
 * Slim pill (a setting, off by default): the page no longer sizes the window. Each state has one fixed size
 * (`SLIM_SIZES`) with the line on the same screen pixels in all of them. Between dictations one window holds the line
 * and the hover pill: it never resizes on hover. It lets clicks through; main polls the mouse position (HOVER_POLL_MS,
 * only while the idle line shows), opens the pill near the line and catches clicks only while it's open. From key release until the text is in (transcribing, polishing) it keeps
 * the wave's window and doesn't move or animate at all.
 */
export class Overlay {
  private window: PillWindow | null = null;
  private hideTimer: NodeJS.Timeout | null = null;
  private followTimer: NodeJS.Timeout | null = null;
  private size = { ...START_SIZE };
  private displayId: number | null = null;
  private placed: Rect | null = null;
  private current: OverlayState['kind'] | null = null;
  /** Slim pill mode, as last applied between dictations. */
  private slim = false;
  /** Slim pill: the mouse is on it, so it has its buttons. */
  private hovered = false;
  /** Slim pill: opens and closes the hover pill from the polled mouse position. */
  private readonly hover = new PillHover();
  /** Slim pill, idle and on screen only: the mouse position poll, and the hover pill's close timer. */
  private pollTimer: NodeJS.Timeout | null = null;
  private lastOnTop = 0;
  private closeTimer: NodeJS.Timeout | null = null;
  /** How the window takes the mouse now (today's pill: always `catch`). */
  private mouse: PillMouse = 'catch';
  private reportedHeight = PILL_HEIGHT;
  private heightQueued = false;
  /** Window resizes since this dictation started (listening) until it ended; for the Dictation Guard. */
  private dictationResizes: number | null = null;
  /** Slim pill: the monitor a dictation started on; it stays there until it's done, even if the mouse moves. */
  private dictationWork: Rect | null = null;
  /** Slim pill: the wave waiting to open after the key press, and the state it will show. */
  private waveTimer: NodeJS.Timeout | null = null;
  private waveState: OverlayState | null = null;
  /** Slim pill: the wave is open (a hands-free re-show then just updates it). */
  private waveOpen = false;
  /** Resizes during the last finished dictation (test hooks and the log, slim pill only). */
  lastDictationResizes: number | null = null;
  onAction: ((action: OverlayAction) => void) | null = null;
  /**
   * The pill's window changed height (slim pill), so the live box above it can keep its gap. Called on the next turn,
   * never inside show(): moving the live box must not add a second window move at the hotkey press.
   */
  onHeight: ((height: number) => void) | null = null;

  constructor(
    private readonly opts: OverlayOptions = { idle: () => null },
    private readonly deps: OverlayDeps = electronDeps(),
  ) {}

  async init(): Promise<void> {
    const win = this.deps.createWindow({
      ...START_SIZE,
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
        preload: path.join(__dirname, '..', 'preload', 'overlay.js'),
        contextIsolation: true,
        sandbox: false,
      },
    });
    this.window = win;
    win.setAlwaysOnTop(true, 'screen-saver');
    // Stage timing (WISPER_STAGE_CSV only): counts pill messages and takes its paint reports. Off: nothing.
    if (stages) attachPillProbe(win.webContents, stages);
    // Macs give each full-screen app its own space; without this the pill would stay behind on the desktop.
    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    this.deps.on(OverlayChannel.Click, (sender, action) => {
      if (sender !== this.window?.webContents) return;
      if (action === 'handsFree' || action === 'meeting' || action === 'stop') this.onAction?.(action);
    });
    this.deps.on(OverlayChannel.Size, (sender, width, height) => {
      if (sender !== this.window?.webContents || typeof width !== 'number' || typeof height !== 'number') return;
      if (!Number.isFinite(width) || !Number.isFinite(height)) return;
      this.size = { width, height };
      // The slim pill's sizes are fixed; a late message from before the switch must not move it.
      if (this.slim) return;
      if (this.window?.isVisible()) this.place();
    });
    await win.loadFile(this.deps.pagePath());
    this.syncMode();
    this.refreshIdle();
  }

  /**
   * Shows a state. Called at the hotkey press before the recorder starts, so it does no waiting: today's pill sends one
   * message to the page and moves its window at most once; the slim pill only sets a timer (see SLIM_WAVE_DELAY_MS).
   */
  show(state: OverlayState): void {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
    if (state.kind === 'listening' && this.current !== 'listening') {
      this.dictationResizes = 0;
      this.dictationWork = null;
    }
    this.current = state.kind;
    // Any other state ends the hover poll (clearing a timer only: nothing is sent and the window isn't touched).
    if (state.kind !== 'idle') this.stopPoll();
    if (this.slim && state.kind === 'listening') {
      this.follow(false);
      if (this.waveOpen) {
        win.webContents.send(OverlayChannel.State, state);
        return;
      }
      this.waveState = state;
      if (!this.waveTimer) this.waveTimer = setTimeout(() => this.openWave(), this.opts.slimWaveDelayMs ?? SLIM_WAVE_DELAY_MS);
      return;
    }
    this.cancelWave();
    if (this.slim && isBusyKind(state.kind)) {
      // Key release until the text is in: speech-to-text is running. One message to the page and nothing else: no
      // window move or resize, no click-through change, no shape change (the page holds the wave still; only its bars pulse). The window changes
      // to the text pill only at done/info/error, after the paste (Dictation Guard).
      this.follow(false);
      win.webContents.send(OverlayChannel.State, state);
      // Test-only experiment (WISPER_EXP_PILL=hide): no pill window at all until the result shows it again below.
      if (this.opts.experimentHide && state.kind === 'transcribing' && win.isVisible()) win.hide();
      return;
    }

    // Update content before showing so the previous state never flashes.
    win.webContents.send(OverlayChannel.State, state);
    if (this.slim) this.setMouse(slimMouseFor(state.kind, this.hovered));
    if (!win.isVisible()) {
      // Follow the user to whichever monitor they're working on.
      this.displayId = null;
      this.place();
      win.showInactive();
    } else if (this.slim) {
      // Each slim state has its own fixed size (no-op when it's the same as now).
      this.place();
    }
    const linger = LINGER_MS[state.kind];
    if (linger) this.hideTimer = setTimeout(() => this.hide(), linger);
    this.follow(state.kind === 'idle');
    this.syncPoll();
  }

  /** Slim pill: the delayed half of show(listening). Window first, then the page, so it never animates mid-resize. */
  private openWave(): void {
    this.waveTimer = null;
    const win = this.window;
    const state = this.waveState;
    this.waveState = null;
    if (!win || win.isDestroyed() || !state || !this.slim || this.current !== 'listening') return;
    this.waveOpen = true;
    stages?.markRecording('overlay_wave_open');
    // The wave takes clicks (a click stops a hands-free dictation). From the closed idle line (clicks go through)
    // this is one setIgnoreMouseEvents call, here with the window move, 60 ms after the key press.
    this.setMouse('catch');
    const hidden = !win.isVisible();
    if (hidden) this.displayId = null;
    this.place();
    win.webContents.send(OverlayChannel.State, state);
    if (hidden) win.showInactive();
  }

  private cancelWave(): void {
    if (this.waveTimer) clearTimeout(this.waveTimer);
    this.waveTimer = null;
    this.waveState = null;
    this.waveOpen = false;
  }

  level(peak: number): void {
    // Slim pill: the wave only moves while listening; after the key release nothing more is sent to the page.
    if (this.slim && this.current !== 'listening') return;
    if (this.window?.isVisible()) this.window.webContents.send(OverlayChannel.Level, peak);
  }

  /** Ends whatever the pill was showing: back to the idle buttons, or hidden if those are off. */
  hide(): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
    this.cancelWave();
    this.dictationWork = null;
    if (this.dictationResizes !== null) {
      this.lastDictationResizes = this.dictationResizes;
      if (this.slim) console.log(`[overlay] slim pill: ${this.dictationResizes} window resizes this dictation`);
      this.dictationResizes = null;
    }
    this.syncMode();
    const idle = this.opts.idle();
    if (idle) return this.show(idle);
    this.current = null;
    // The page closes the hover pill too, so it doesn't show open the next time the line appears.
    if (this.hovered) this.window?.webContents.send(OverlayChannel.Hover, false);
    this.stopPoll();
    this.follow(false);
    this.window?.hide();
  }

  /** Stops every timer (the app is quitting). */
  dispose(): void {
    this.stopPoll();
    this.follow(false);
    this.cancelWave();
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
  }

  /** Call when what the idle pill shows changed (the setting, a meeting starting or stopping, a hotkey). */
  refreshIdle(): void {
    if (this.current === null || this.current === 'idle') this.hide();
  }

  /** Slim pill on or off, applied only between dictations. Tells the page first so it draws the right pill. */
  private syncMode(): void {
    const slim = this.opts.slim?.() === true;
    if (slim === this.slim) return;
    this.slim = slim;
    this.stopPoll();
    this.window?.webContents.send(OverlayChannel.Mode, slim);
    if (!slim) {
      this.setMouse('catch');
    }
  }

  private setMouse(mode: PillMouse): void {
    if (mode === this.mouse) return;
    this.mouse = mode;
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    win.setIgnoreMouseEvents(mode !== 'catch');
  }

  /** The hover poll runs only while the slim pill's idle line is on screen. */
  private pollWanted(): boolean {
    const win = this.window;
    return this.slim && this.current === 'idle' && this.placed !== null && !!win && !win.isDestroyed() && win.isVisible();
  }

  private syncPoll(): void {
    if (!this.pollWanted()) return this.stopPoll();
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => this.pollMouse(), HOVER_POLL_MS);
    this.pollTimer.unref?.();
  }

  /** Stops the poll and forgets the hover. Only clears timers: no window or page calls. */
  private stopPoll(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = null;
    this.hover.reset();
    this.hovered = false;
  }

  /** Idle slim pill only (called from the hover poll): back on top once a second, and at once when the hover opens. */
  private keepOnTop(now: boolean): void {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    const t = this.now();
    if (!now && t - this.lastOnTop < ON_TOP_EVERY_MS) return;
    this.lastOnTop = t;
    win.setAlwaysOnTop(true, 'screen-saver');
    win.moveTop();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** One poll: the mouse in window pixels through the same hit test (open within 8 px; close after 80 ms > 6 px off). */
  private pollMouse(): void {
    if (!this.pollWanted()) return this.stopPoll();
    this.keepOnTop(false);
    const c = this.deps.cursorPoint();
    const at = this.placed!;
    this.applyHover(this.hover.move({ x: c.x - at.x, y: c.y - at.y }, this.now()));
  }

  /** Opens or closes the hover pill: clicks caught only while it's open; the page morphs it. Never moves the window. */
  private applyHover(change: HoverChange): void {
    const win = this.window;
    if (change && win && !win.isDestroyed()) {
      const open = change === 'open';
      if (open) this.keepOnTop(true);
      this.hovered = open;
      this.setMouse(slimMouseFor('idle', open));
      win.webContents.send(OverlayChannel.Hover, open);
    }
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = null;
    if (!this.pollTimer) return;
    const due = this.hover.closeDueIn(this.now());
    if (due !== null) {
      this.closeTimer = setTimeout(() => {
        this.closeTimer = null;
        if (this.pollWanted()) this.applyHover(this.hover.check(this.now()));
      }, due);
      this.closeTimer.unref?.();
    }
  }

  /** Test hook (`__wisperTest.pill.bounds()`): where the pill is on screen, so a recording script can find it. */
  testBounds(): PillTestBounds {
    const win = this.window;
    const shown = !!win && !win.isDestroyed() && win.isVisible() && this.placed !== null;
    const window = shown ? { ...this.placed! } : null;
    if (!window || !this.slim) return { window, line: null, openZone: null, pill: null, buttons: null };
    const shape = slimShapeFor(this.current);
    const line = slimLineRect(window, shape);
    if (shape !== 'idle') return { window, line, openZone: null, pill: null, buttons: null };
    const rects = idleButtonRects().map((r) => onScreen(window, r));
    return {
      window,
      line,
      openZone: onScreen(window, HOVER_OPEN_ZONE),
      pill: onScreen(window, idlePillRect()),
      buttons: { dictate: rects[0], meeting: rects[1] },
    };
  }

  /** Test hook (`__wisperTest.pill.state()`). */
  testState(): PillTestState {
    const win = this.window;
    return {
      slim: this.slim,
      kind: this.current,
      hovered: this.hovered,
      mouse: this.mouse,
      visible: !!win && !win.isDestroyed() && win.isVisible(),
    };
  }

  /** Bottom centre of the monitor under the mouse, sized to the pill. */
  private place(): void {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    // Slim pill: a dictation stays on the monitor it started on. Moving the mouse to another monitor between
    // "Transcribing" and "Done" used to move the window, a third window change in one dictation.
    const pinned = this.slim && this.dictationResizes !== null;
    let workArea: Rect;
    if (pinned && this.dictationWork) {
      workArea = this.dictationWork;
    } else {
      const display = this.deps.cursorDisplay();
      this.displayId = display.id;
      workArea = display.workArea;
      if (pinned) this.dictationWork = workArea;
    }
    const shape = slimShapeFor(this.current);
    const bounds = this.slim ? slimPillBounds(workArea, shape) : pillBounds(workArea, this.size);
    if (sameRect(this.placed, bounds) && win.isVisible()) return;
    this.placed = bounds;
    win.setBounds(bounds);
    if (this.dictationResizes !== null) this.dictationResizes++;
    // The live box keeps its gap above the pill: the height that counts is from the line's bottom edge up (the idle
    // window also reaches below the line, which doesn't matter to the box above it).
    const line = this.slim ? slimLineRect(bounds, shape) : null;
    const height = line ? line.y + line.height - bounds.y : bounds.height;
    if (height !== this.reportedHeight) {
      this.reportedHeight = height;
      if (!this.heightQueued) {
        this.heightQueued = true;
        // Only the latest height matters, so changes in the same turn are sent once.
        setImmediate(() => {
          this.heightQueued = false;
          this.onHeight?.(this.reportedHeight);
        });
      }
    }
  }

  /** While idle, move to the monitor the mouse is on. */
  private follow(on: boolean): void {
    if (!on) {
      if (this.followTimer) clearInterval(this.followTimer);
      this.followTimer = null;
      return;
    }
    if (this.followTimer) return;
    this.followTimer = setInterval(() => {
      const id = this.deps.cursorDisplay().id;
      if (id !== this.displayId) this.place();
    }, FOLLOW_MS);
    this.followTimer.unref();
  }
}
