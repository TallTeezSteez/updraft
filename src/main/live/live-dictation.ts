// Live dictation: words appear in a small floating box while you talk, and can still correct themselves.
// Off by default (Settings → Dictation). It only reads the microphone audio the dictation is already recording;
// when you let go, the usual Whisper → cleanup → paste flow makes the text that's pasted, exactly as before.
// If the engine is missing, slow or fails, dictation carries on without a preview.
import type { LiveStatusView } from '../../shared/settings';
import type { Choice } from './choose';
import type { LiveEngine, LiveSession } from './engines';

export interface LiveView {
  /** `finishing`: you've let go and the final text is being made; the box shows the last words, dimmed. */
  show(text: string, finishing: boolean): void;
  hide(): void;
}

export type LiveStatus = LiveStatusView;

export interface LiveDictationDeps {
  enabled(): boolean;
  choose(): Promise<Choice>;
  view: LiveView;
  onStatus?(status: LiveStatus): void;
  /** How long the last words stay up after you let go if the dictation never reports back (default 8 s). */
  finishTimeoutMs?: number;
  /**
   * Your Dictionary on the live text, on this PC: Nemotron can't take a word list, so Dictionary words get your
   * spelling and replacements run, as on the final text. (The Whisper fallback also gets the words as its prompt.)
   */
  polish?(text: string): string;
}

export class LiveDictation {
  private engine: LiveEngine | null = null;
  private starting: Promise<void> | null = null;
  private session: LiveSession | null = null;
  /** Bumped per dictation, so late text from an earlier one is ignored. */
  private seq = 0;
  private phase: 'idle' | 'live' | 'finishing' = 'idle';
  private text = '';
  private finishTimer: NodeJS.Timeout | null = null;
  private _status: LiveStatus = { state: 'off' };

  constructor(private readonly deps: LiveDictationDeps) {}

  get status(): LiveStatus {
    return this._status;
  }

  /** Call at start and whenever the setting changes: starts the engine (warm) or closes it. */
  async apply(): Promise<void> {
    if (this.deps.enabled()) await this.ensureStarted();
    else await this.close();
  }

  /** A dictation started. Shows the box straight away, if the engine is ready. */
  begin(): void {
    if (!this.deps.enabled()) return;
    if (!this.engine) {
      void this.ensureStarted();
      return;
    }
    this.clearFinish();
    this.session?.cancel();
    const seq = ++this.seq;
    this.phase = 'live';
    this.text = '';
    this.session = this.engine.begin((text) => {
      if (seq !== this.seq || this.phase === 'idle') return;
      try {
        if (this.deps.polish) text = this.deps.polish(text);
      } catch {
        // The preview never fails because of the Dictionary.
      }
      this.text = text;
      this.deps.view.show(text, this.phase === 'finishing');
    });
    this.deps.view.show('', false);
  }

  /** Microphone audio of the dictation in progress (16 kHz mono 16-bit). */
  audio(pcm: Buffer): void {
    if (this.phase === 'live') this.session?.push(pcm);
  }

  /** You let go (`save`), or it was cancelled or too short. */
  end(save: boolean): void {
    if (!this.session) return;
    if (save && this.phase === 'live') {
      this.session.stop();
      this.phase = 'finishing';
      this.deps.view.show(this.text, true);
      this.finishTimer = setTimeout(() => this.finished(), this.deps.finishTimeoutMs ?? 8000);
    } else {
      this.session.cancel();
      this.finished();
    }
    this.session = null;
  }

  /** The dictation is done (pasted, copied, or it failed): the box goes away. */
  finished(): void {
    this.clearFinish();
    this.seq++;
    this.phase = 'idle';
    this.text = '';
    this.deps.view.hide();
  }

  /** Dictionary words changed: a running engine restarts so the Whisper fallback gets them (Nemotron is unaffected). */
  /** Restarts the Whisper fallback so it picks up new settings; `anyEngine` restarts Nemotron too (a new language). */
  async restart(anyEngine = false): Promise<void> {
    if (!this.engine || (!anyEngine && this.engine.kind !== 'whisper-pieces') || this.phase !== 'idle') return;
    await this.close();
    await this.apply();
  }

  async close(): Promise<void> {
    this.finished();
    this.session = null;
    // A start in progress finishes first (and closes itself if the setting is now off).
    await this.starting?.catch(() => {});
    const engine = this.engine;
    this.engine = null;
    await engine?.close().catch(() => {});
    this.setStatus({ state: 'off' });
  }

  private ensureStarted(): Promise<void> {
    if (this.engine) return Promise.resolve();
    this.starting ??= (async () => {
      this.setStatus({ state: 'starting' });
      try {
        const choice = await this.deps.choose();
        if (!this.deps.enabled()) {
          await choice.engine.close();
          this.setStatus({ state: 'off' });
          return;
        }
        this.engine = choice.engine;
        console.log(`[live] ${choice.engine.label} (${choice.why})`);
        this.setStatus({ state: 'ready', label: choice.engine.label, why: choice.why });
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        console.error(`[live] could not start: ${error}`);
        this.setStatus({ state: 'failed', error });
      }
    })().finally(() => (this.starting = null));
    return this.starting;
  }

  private clearFinish(): void {
    if (this.finishTimer) clearTimeout(this.finishTimer);
    this.finishTimer = null;
  }

  private setStatus(s: LiveStatus): void {
    this._status = s;
    this.deps.onStatus?.(s);
  }
}
