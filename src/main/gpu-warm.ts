// Speed experiment (round 1): warm the graphics card while the dictation hotkey is held.
//
// Between dictations the card drops to low clocks. The speech engine's request then starts slow while the card climbs
// back up. With `gpuWarmOnKeyDown` on, key-down starts a small throwaway GPU workload (gpu-warm-window.ts) when the
// engine has been idle at least GPU_WARM_IDLE_MS, and key-up stops it before the audio is sent.
//
// It never goes through the speech engine, so it can never make the real request wait in the engine's queue. It also
// never runs while a dictation is being transcribed: it isn't started then, and it stops if one starts.
//
// Off (the default): keyDown() returns null after one settings check; no window, no GPU work.

/** The engine counts as idle (clocks likely dropped) this long after its last request finished. */
export const GPU_WARM_IDLE_MS = 1500;

/**
 * Whether the warm-up may run (read at each key-down). Never with live dictation on: its preview sends speech requests
 * (or runs its own GPU engine) while the key is held, and the warm-up would compete with them.
 */
export function gpuWarmAllowed(s: { gpuWarmOnKeyDown: boolean; liveDictation: boolean }): boolean {
  return s.gpuWarmOnKeyDown && !s.liveDictation;
}

/** The workload itself (a hidden window running WebGPU on Windows). */
export interface GpuNudge {
  /** Starts the workload. Resolves true once the first burst has run, false if it couldn't run. Never rejects. */
  start(): Promise<boolean>;
  /** Stops it. Safe to call when it isn't running. */
  stop(): void;
}

export interface GpuWarmDeps {
  /** The gpuWarmOnKeyDown setting, read at each key-down. */
  enabled(): boolean;
  /** The workload, or null when there's none (not Windows, or not set up). */
  nudge(): GpuNudge | null;
  now?(): number;
}

/** What dictation calls. */
export interface GpuWarmHooks {
  /** Key down. Returns the started workload's promise (true once the first burst ran), or null when not started. */
  keyDown(): Promise<boolean> | null;
  /** Key up or cancel: stop before anything is sent to the engine. */
  keyUp(): void;
  /** A speech request is about to be sent. */
  engineStarted(): void;
  /** That request finished (answer or error). */
  engineFinished(): void;
}

export class GpuWarmer implements GpuWarmHooks {
  /** When the engine's last request finished; -Infinity until the first one, so the first dictation is warmed. */
  private lastDone = -Infinity;
  private inFlight = 0;
  private running: GpuNudge | null = null;

  constructor(private readonly deps: GpuWarmDeps) {}

  private now(): number {
    return this.deps.now?.() ?? performance.now();
  }

  keyDown(): Promise<boolean> | null {
    try {
      if (!this.deps.enabled()) return null;
      // Busy or recently busy: the card is still fast, and work now would compete with a real request.
      if (this.inFlight > 0 || this.now() - this.lastDone < GPU_WARM_IDLE_MS) return null;
      const nudge = this.deps.nudge();
      if (!nudge) return null;
      this.stopRunning();
      this.running = nudge;
      return nudge.start().catch(() => false);
    } catch {
      // A warm-up must never get in the way of dictating.
      return null;
    }
  }

  keyUp(): void {
    this.stopRunning();
  }

  engineStarted(): void {
    this.inFlight++;
    this.stopRunning();
  }

  engineFinished(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.lastDone = this.now();
  }

  private stopRunning(): void {
    const nudge = this.running;
    this.running = null;
    if (!nudge) return;
    try {
      nudge.stop();
    } catch {
      // ignore
    }
  }
}
