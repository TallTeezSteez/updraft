// One player for every transcript line's play button. Pure (the audio itself is behind ClipBackend), so the rules
// are tested without a sound card: one line at a time, starting another stops the current one, pause resumes
// where it stopped, and a slow load never starts a line you have since moved away from.

export interface Clip {
  /** Seconds. */
  readonly duration: number;
  /** Plays from `offset` seconds; `onEnded` when it reaches the end (not when stopped). */
  play(offset: number, onEnded: () => void): void;
  /** Stops and returns where it was, in seconds. */
  stop(): number;
  /** Where it is now, in seconds. */
  position(): number;
}

export interface ClipBackend {
  /** Loads a line's audio, or null if it's no longer there. */
  load(key: string): Promise<Clip | null>;
}

export type PlayerStatus = 'idle' | 'loading' | 'playing' | 'paused';

export interface PlayerView {
  /** The line this is about, or null when nothing is loaded. */
  key: string | null;
  status: PlayerStatus;
  /** 0..1 through the line. */
  progress: number;
  /** Set when the last play failed (e.g. the audio was deleted). */
  error: string | null;
}

export class LinePlayer {
  private key: string | null = null;
  private status: PlayerStatus = 'idle';
  private clip: Clip | null = null;
  private pausedAt = 0;
  private error: string | null = null;
  /** Bumped by every play or stop, so a load that finishes late is ignored. */
  private seq = 0;
  private readonly listeners = new Set<(view: PlayerView) => void>();

  constructor(private readonly backend: ClipBackend) {}

  get view(): PlayerView {
    const d = this.clip?.duration ?? 0;
    const at = this.status === 'playing' ? (this.clip?.position() ?? 0) : this.pausedAt;
    return { key: this.key, status: this.status, progress: d > 0 ? Math.min(1, Math.max(0, at / d)) : 0, error: this.error };
  }

  onChange(listener: (view: PlayerView) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The play/pause button of line `key`: pause it if it's playing, resume it if paused, otherwise play it. */
  async toggle(key: string): Promise<void> {
    if (this.key === key && this.status === 'playing') return this.pause();
    if (this.key === key && this.status === 'paused' && this.clip) return this.resume();
    if (this.key === key && this.status === 'loading') return;
    await this.play(key);
  }

  pause(): void {
    if (this.status !== 'playing' || !this.clip) return;
    this.pausedAt = this.clip.stop();
    this.status = 'paused';
    this.emit();
  }

  /** Stops whatever is playing or loading (another meeting opened, the panel closed). */
  stop(): void {
    this.seq++;
    this.clip?.stop();
    this.clip = null;
    this.key = null;
    this.status = 'idle';
    this.pausedAt = 0;
    this.error = null;
    this.emit();
  }

  private resume(): void {
    const clip = this.clip!;
    const seq = this.seq;
    this.status = 'playing';
    clip.play(this.pausedAt, () => this.ended(seq));
    this.emit();
  }

  private async play(key: string): Promise<void> {
    this.stop();
    const seq = this.seq;
    this.key = key;
    this.status = 'loading';
    this.emit();
    let clip: Clip | null;
    try {
      clip = await this.backend.load(key);
    } catch (err) {
      clip = null;
      if (seq === this.seq) this.error = err instanceof Error ? err.message : String(err);
    }
    if (seq !== this.seq) {
      clip?.stop();
      return;
    }
    if (!clip) {
      this.key = key;
      this.status = 'idle';
      this.error ??= 'This line\'s audio is no longer on this PC.';
      this.emit();
      return;
    }
    this.clip = clip;
    this.pausedAt = 0;
    this.status = 'playing';
    clip.play(0, () => this.ended(seq));
    this.emit();
  }

  private ended(seq: number): void {
    if (seq !== this.seq || this.status !== 'playing') return;
    // Finished: back to stopped, so the next click plays the line from the start.
    this.status = 'idle';
    this.clip = null;
    this.key = null;
    this.pausedAt = 0;
    this.emit();
  }

  private emit(): void {
    const v = this.view;
    for (const l of this.listeners) l(v);
  }
}
