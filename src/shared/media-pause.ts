// "Pause music and videos while I dictate" (Settings › Speaking, off by default): who paused what, and when to play
// it again. Pure: the helper does the pausing (Windows media sessions, or Music and Spotify on a Mac); this decides
// which messages to send and in what order. Nothing here is awaited, so it can never hold up the mic.
//
// Rules:
// - Key down: pause what's playing, under a new id for this dictation.
// - Key up: stop pausing for that id (a slow query in the helper must never pause after you let go).
// - Done (pasted, copied, cancelled, too short, failed): play again what was paused, but only once no newer dictation
//   is still going. An older dictation finishing never brings the music back while you're talking again.
// - Only what Updraft paused is played again; the helper remembers exactly which players those were.

/** The helper's side. Each call only sends a message; none of them waits for an answer. */
export interface MediaControl {
  pause(id: string): void;
  stop(id: string): void;
  resume(ids: string[]): void;
}

/** What the dictation controller calls. `null` ids (the setting was off at key down) are ignored. */
export interface MediaHooks {
  keyDown(): string | null;
  keyUp(id: string | null): void;
  done(id: string | null): void;
}

export class MediaPauser implements MediaHooks {
  private seq = 0;
  /** Dictations that started with the setting on and aren't done yet. */
  private readonly open = new Set<string>();
  /** Done dictations whose media waits for the newer ones to finish. */
  private waiting: string[] = [];

  constructor(
    private readonly control: MediaControl,
    private readonly enabled: () => boolean,
  ) {}

  keyDown(): string | null {
    if (!this.enabled()) return null;
    const id = `m${++this.seq}`;
    this.open.add(id);
    this.safely(() => this.control.pause(id));
    return id;
  }

  keyUp(id: string | null): void {
    if (id === null || !this.open.has(id)) return;
    this.safely(() => this.control.stop(id));
  }

  done(id: string | null): void {
    if (id === null || !this.open.delete(id)) return;
    this.waiting.push(id);
    if (this.open.size > 0) {
      // A newer dictation is still going: keep everything paused until it's done too.
      this.safely(() => this.control.stop(id));
      return;
    }
    const ids = this.waiting;
    this.waiting = [];
    this.safely(() => this.control.resume(ids));
  }

  /** Dictations still holding media paused (for tests and the log). */
  get active(): number {
    return this.open.size;
  }

  /** Media control must never break a dictation. */
  private safely(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      console.warn(`[media] ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
