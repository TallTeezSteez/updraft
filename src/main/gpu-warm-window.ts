// The GPU warm-up's hidden window (gpuWarmOnKeyDown, Windows only). See gpu-warm.ts for when it runs and
// src/gpu-warm/gpu-warm.ts for the workload. Created only while the setting is on.
import path from 'node:path';
import { app, BrowserWindow } from 'electron';
import type { GpuNudge } from './gpu-warm';

const CALL = 'globalThis.updraftGpuWarm';

export class WebGpuNudge implements GpuNudge {
  private window: BrowserWindow | null = null;
  /** True once the page has compiled and run its workload once. */
  private ready = false;

  /** Opens the hidden window and compiles the workload (in the background). Idempotent. */
  prepare(): void {
    if (this.window) return;
    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        // Hidden windows are throttled by default, which would delay the pulses.
        backgroundThrottling: false,
      },
    });
    this.window = win;
    win.on('closed', () => {
      if (this.window === win) {
        this.window = null;
        this.ready = false;
      }
    });
    win.webContents.on('render-process-gone', () => {
      this.ready = false;
    });
    void win
      .loadFile(path.join(app.getAppPath(), 'static', 'gpu-warm.html'))
      .then(() => win.webContents.executeJavaScript(`${CALL}.init()`) as Promise<boolean>)
      .then(
        (ok) => {
          if (this.window !== win) return;
          this.ready = ok === true;
          console.log(`[gpu-warm] ${this.ready ? 'ready' : 'WebGPU not available; the warm-up does nothing'}`);
        },
        (err: unknown) => console.warn(`[gpu-warm] could not start: ${err instanceof Error ? err.message : String(err)}`),
      );
  }

  start(): Promise<boolean> {
    const win = this.window;
    if (!win || !this.ready || win.isDestroyed()) return Promise.resolve(false);
    return (win.webContents.executeJavaScript(`${CALL}.start()`) as Promise<boolean>).then(
      (ok) => ok === true,
      () => false,
    );
  }

  stop(): void {
    const win = this.window;
    if (!win || !this.ready || win.isDestroyed()) return;
    win.webContents.executeJavaScript(`${CALL}.stop()`).catch(() => undefined);
  }

  /** Setting turned off: close the window (frees its GPU memory). */
  dispose(): void {
    const win = this.window;
    this.window = null;
    this.ready = false;
    if (win && !win.isDestroyed()) win.destroy();
  }
}
