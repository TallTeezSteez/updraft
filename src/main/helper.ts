import { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import type { ClipboardMessage, HelperToMain, KeyMessage, MainToHelper, PasteResultMessage, PasteTarget } from '../shared/helper-protocol';

const EXE_SUFFIX = process.platform === 'win32' ? '.exe' : '';
const EXE_NAME = `updraft-helper${EXE_SUFFIX}`;
/** What cargo named it up to 0.7.7; a development copy built before then still works until the next build:helper. */
const OLD_EXE_NAME = `wisper-helper${EXE_SUFFIX}`;
/** The installed app ships the same program under its visible name (it shows in Task Manager). */
const PACKAGED_EXE_NAME = `updraft-helper${EXE_SUFFIX}`;
const MAX_RESTART_DELAY_MS = 10_000;
/** Modifier wait (1 s) + restore delay + clipboard retries, with headroom. */
const PASTE_TIMEOUT_MS = 5000;
/** Enter: the modifier wait (1 s) and two key presses, with headroom. A helper too old to know it never answers. */
const ENTER_TIMEOUT_MS = 2000;

export function resolveHelperPath(): string {
  // Packaged builds ship the helper next to the app resources; dev builds use cargo's output.
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, PACKAGED_EXE_NAME)]
    : [
        path.join(app.getAppPath(), 'helper', 'target', 'release', EXE_NAME),
        path.join(app.getAppPath(), 'helper', 'target', 'debug', EXE_NAME),
        path.join(app.getAppPath(), 'helper', 'target', 'release', OLD_EXE_NAME),
      ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new Error(`Helper not found. Run "npm run build:helper". Looked in:\n  ${candidates.join('\n  ')}`);
  }
  return found;
}

export declare interface Helper {
  on(event: 'key', listener: (msg: KeyMessage) => void): this;
  on(event: 'ready', listener: (version: string, elevated: boolean) => void): this;
  on(event: 'exit', listener: (code: number | null) => void): this;
  on(event: 'clipboard', listener: (msg: ClipboardMessage) => void): this;
  on(event: 'headGesture', listener: (gesture: 'jaw' | 'nod' | 'shake') => void): this;
  on(event: 'headStatus', listener: (status: string) => void): this;
}

/** Owns the helper process: spawns it, parses its JSON lines, and restarts it if it dies. */
export class Helper extends EventEmitter {
  private proc: ChildProcess | null = null;
  private buffer = '';
  private stopping = false;
  private restartDelayMs = 500;
  private nextRequestId = 1;
  private readonly pendingPastes = new Map<string, (result: PasteResultMessage) => void>();
  private readonly pendingForeground = new Map<string, (target: PasteTarget | null) => void>();

  constructor(private readonly exePath: string) {
    super();
  }

  start(): void {
    this.stopping = false;
    const proc = spawn(this.exePath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc = proc;

    proc.stdout!.setEncoding('utf8');
    proc.stdout!.on('data', (chunk: string) => this.onData(chunk));
    proc.stderr!.setEncoding('utf8');
    proc.stderr!.on('data', (chunk: string) => console.error(`[helper stderr] ${chunk.trimEnd()}`));

    proc.on('error', (err) => console.error('[helper] failed to start:', err));
    proc.on('exit', (code) => {
      this.proc = null;
      this.buffer = '';
      for (const [id, resolve] of this.pendingPastes) {
        resolve({ type: 'pasteResult', id, ok: false, error: 'helper exited', target: null });
      }
      this.pendingPastes.clear();
      for (const resolve of this.pendingForeground.values()) resolve(null);
      this.pendingForeground.clear();
      this.emit('exit', code);
      if (this.stopping) return;
      console.warn(`[helper] exited with code ${code}; restarting in ${this.restartDelayMs} ms`);
      setTimeout(() => this.start(), this.restartDelayMs);
      this.restartDelayMs = Math.min(this.restartDelayMs * 2, MAX_RESTART_DELAY_MS);
    });
  }

  send(msg: MainToHelper): boolean {
    if (!this.proc?.stdin?.writable) return false;
    this.proc.stdin.write(JSON.stringify(msg) + '\n');
    return true;
  }

  /** Paste `text` into the foreground app. Never rejects; failures come back as `ok: false`. */
  paste(text: string, restoreDelayMs: number): Promise<PasteResultMessage> {
    const id = `p${this.nextRequestId++}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPastes.delete(id);
        resolve({ type: 'pasteResult', id, ok: false, error: `no reply from helper in ${PASTE_TIMEOUT_MS} ms`, target: null });
      }, PASTE_TIMEOUT_MS);
      this.pendingPastes.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      if (!this.send({ type: 'paste', id, text, restoreDelayMs })) {
        this.pendingPastes.get(id)?.({ type: 'pasteResult', id, ok: false, error: 'helper not running', target: null });
        this.pendingPastes.delete(id);
      }
    });
  }

  /** The app in the foreground right now, or null if unknown within 500 ms. */
  foreground(): Promise<PasteTarget | null> {
    const id = `f${this.nextRequestId++}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingForeground.delete(id);
        resolve(null);
      }, 500);
      this.pendingForeground.set(id, (target) => {
        clearTimeout(timer);
        resolve(target);
      });
      if (!this.send({ type: 'getForeground', id })) this.pendingForeground.get(id)?.(null);
    });
  }

  maskWinKey(): void {
    this.send({ type: 'maskWinKey' });
  }

  /** Keys other apps shouldn't see, per owner; the helper gets them all. */
  private readonly swallowed = new Map<string, number[]>();

  /**
   * Keys other apps shouldn't see: the remapped microphone key (Mac, owner "mic-key"), Space while Hold Space to mute
   * is on in a hands-free dictation (owner "space"). Empty turns that owner's keys off.
   */
  swallowKeys(vks: number[], owner = 'mic-key'): void {
    if (vks.length) this.swallowed.set(owner, vks);
    else this.swallowed.delete(owner);
    this.send({ type: 'swallowKeys', vks: [...new Set([...this.swallowed.values()].flat())] });
  }

  /** Hold Space to mute: types one space in the app in front (a tap of a kept Space). */
  tapSpace(): void {
    this.send({ type: 'tapSpace' });
  }

  /** Pause music and videos (MediaPauser): each only sends a message; nothing waits for the helper. */
  mediaPause(id: string): void {
    this.send({ type: 'mediaPause', id });
  }

  mediaStop(id: string): void {
    this.send({ type: 'mediaStop', id });
  }

  mediaResume(ids: string[]): void {
    this.send({ type: 'mediaResume', ids });
  }

  /** Mac only: starts clipboard change reports. */
  /** Mac only: AirPods head gestures on or off. */
  headMotion(on: boolean): void {
    this.send({ type: 'headMotion', on });
  }

  watchClipboard(): void {
    this.send({ type: 'watchClipboard' });
  }

  /** Mac only: brings forward the app you were in before Updraft. Resolves false if there isn't one. */
  activatePrevious(): Promise<boolean> {
    return this.request({ type: 'activatePrevious', id: `w${this.nextRequestId++}` }, 500);
  }

  /** Mac only: presses Command+C in the app in front. */
  sendCopy(): Promise<PasteResultMessage> {
    return this.sendKeys({ type: 'sendCopy', id: `k${this.nextRequestId++}` });
  }

  /** Clipboard picker: brings a window back to the front. Resolves false if it couldn't (within 500 ms). */
  focus(hwnd: number): Promise<boolean> {
    return this.request({ type: 'focus', id: `w${this.nextRequestId++}`, hwnd }, 500);
  }

  /** Clipboard page: puts files on the clipboard (as Explorer's Copy does). */
  setFiles(paths: string[]): Promise<boolean> {
    return this.request({ type: 'setFiles', id: `s${this.nextRequestId++}`, paths }, 2000);
  }

  /** Clipboard page: presses Ctrl+V in the app in front (the clipboard is already set; nothing is restored). */
  sendPaste(): Promise<PasteResultMessage> {
    return this.sendKeys({ type: 'sendPaste', id: `k${this.nextRequestId++}` });
  }

  /**
   * Say "send it": presses Enter in the app in front, only if `hwnd` (when given) is still the window in front.
   * Sent after the paste's reply, which comes once the app has had the restore wait to take the text in.
   */
  sendEnter(hwnd?: number): Promise<PasteResultMessage> {
    return this.sendKeys({ type: 'sendEnter', id: `k${this.nextRequestId++}`, ...(hwnd === undefined ? {} : { hwnd }) }, ENTER_TIMEOUT_MS);
  }

  private sendKeys(msg: MainToHelper & { id: string }, timeoutMs = PASTE_TIMEOUT_MS): Promise<PasteResultMessage> {
    const { id } = msg;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPastes.delete(id);
        resolve({ type: 'pasteResult', id, ok: false, error: 'no reply from helper', target: null });
      }, timeoutMs);
      this.pendingPastes.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      if (!this.send(msg)) this.pendingPastes.get(id)?.({ type: 'pasteResult', id, ok: false, error: 'helper not running', target: null });
    });
  }

  private readonly pendingOther = new Map<string, (ok: boolean) => void>();

  /** A request answered with ok true/false; false when there's no reply in time. */
  private request(msg: MainToHelper & { id: string }, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingOther.delete(msg.id);
        resolve(false);
      }, timeoutMs);
      this.pendingOther.set(msg.id, (ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
      if (!this.send(msg)) this.pendingOther.get(msg.id)?.(false);
    });
  }

  async stop(timeoutMs = 1000): Promise<void> {
    this.stopping = true;
    const proc = this.proc;
    if (!proc) return;
    this.send({ type: 'shutdown' });
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        proc.kill();
        resolve();
      }, timeoutMs);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    let msg: HelperToMain;
    try {
      msg = JSON.parse(line);
    } catch {
      console.error('[helper] unparseable line:', line);
      return;
    }
    switch (msg.type) {
      case 'ready':
        this.restartDelayMs = 500;
        this.emit('ready', msg.version, msg.elevated);
        break;
      case 'pasteResult': {
        const resolve = this.pendingPastes.get(msg.id);
        this.pendingPastes.delete(msg.id);
        resolve?.(msg);
        break;
      }
      case 'foreground': {
        const resolve = this.pendingForeground.get(msg.id);
        this.pendingForeground.delete(msg.id);
        resolve?.(msg.target);
        break;
      }
      case 'key':
        this.emit('key', msg);
        break;
      case 'clipboard':
        this.emit('clipboard', msg);
        break;
      case 'focused':
      case 'filesSet': {
        const resolve = this.pendingOther.get(msg.id);
        this.pendingOther.delete(msg.id);
        resolve?.(msg.ok);
        break;
      }
      case 'mediaPaused':
        if (msg.count) console.log(`[media] paused ${msg.count} player(s)`);
        break;
      case 'mediaResumed':
        if (msg.count) console.log(`[media] played ${msg.count} player(s) again`);
        break;
      case 'log':
        console[msg.level === 'info' ? 'log' : msg.level](`[helper] ${msg.message}`);
        break;
      case 'pong':
        break;
      case 'headGesture':
        this.emit('headGesture', msg.gesture);
        break;
      case 'headStatus':
        console.log(`[airpods] ${msg.status}`);
        this.emit('headStatus', msg.status);
        break;
    }
  }
}
