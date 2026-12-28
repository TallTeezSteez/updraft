// Voice Capture's brain: when to listen, whether a clip is the owner, what to keep. No Electron here (the window
// driver is passed in), so it's tested in Node.
//
// Rules:
// - Listens only when switched on, the speaker model is installed and a voice print exists.
// - Pauses itself while dictating, recording a meeting or recording the Voice Test (checked 4 times a second), so
//   the mic, CPU and GPU are theirs. A clip that was being collected when one started is dropped.
// - A clip is kept only if its voice print matches the enrolled one at least as closely as the strictness setting.
//   Anything else is gone the moment it's checked: nothing about it is written or logged.
// - Stops when the clips folder reaches the size cap.
import os from 'node:os';
import { readFile } from 'node:fs/promises';
import {
  ENROLL_PROMPTS,
  MIN_ENROLL_TAKES,
  STRICTNESS,
  type Strictness,
  type VoiceCaptureState,
  type VoiceCaptureTake,
  type VoiceCaptureView,
} from '../../shared/voice-capture';
import { cosine, mergeEnrollment } from '../../shared/voiceprint';
import { CaptureStore, localDay, SPEAKER_MODEL, type IndexRow } from './store';


export interface CaptureWindow {
  start(options: { micDeviceId: string | null; modelPath: string }): Promise<{ micLabel: string }>;
  stop(): Promise<void>;
  setPaused(paused: boolean): void;
  /** Records `seconds` straight from the mic and returns its voice print (opens the mic if capture is off). */
  enroll(options: { micDeviceId: string | null; modelPath: string }, seconds: number): Promise<VoiceCaptureTake>;
  onClip(callback: (pcm: Int16Array, embedding: number[]) => void): void;
  onError(callback: (message: string) => void): void;
}

export interface VoiceCaptureDeps {
  store: CaptureStore;
  window: CaptureWindow;
  /** True while dictating, recording a meeting or recording the Voice Test. */
  busy(): boolean;
  micDeviceId(): string | null;
  downloadModel(): Promise<void>;
  onChanged(): void;
  now?(): Date;
  /** Shown as "place" in the clip index (which computer recorded it). */
  place?: string;
  pollMs?: number;
}

export class VoiceCaptureService {
  private running = false;
  private starting: Promise<void> | null = null;
  private paused = false;
  private error: string | null = null;
  private micLabel: string | null = null;
  /** Clip counts kept in memory: read from index.jsonl once (off the main path), then updated per clip. */
  private stats: { byDay: Map<string, { clips: number; seconds: number }>; clips: number; seconds: number } | null = null;
  private rejectedToday = { day: '', n: 0 };
  private takes: number[][] = [];
  private enrolling = false;
  private timer: NodeJS.Timeout | null = null;
  private retryAt = 0;

  constructor(private readonly deps: VoiceCaptureDeps) {
    deps.window.onClip((pcm, embedding) => this.onClip(pcm, embedding));
    deps.window.onError((message) => {
      console.warn(`[voice-capture] ${message}`);
      this.error = message;
      this.running = false;
      this.retryAt = this.now().getTime() + 60_000;
      // A fresh window on retry: the old one may hold a dead mic track.
      void deps.window.stop();
      deps.onChanged();
    });
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** Starts the busy check. Call once, after startup has settled. */
  begin(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.deps.pollMs ?? 250);
    this.timer.unref?.();
    void this.refresh();
  }

  private addStats(day: string, seconds: number): void {
    const st = this.stats!;
    const d = st.byDay.get(day) ?? { clips: 0, seconds: 0 };
    d.clips++;
    d.seconds += seconds;
    st.byDay.set(day, d);
    st.clips++;
    st.seconds += seconds;
  }

  /** Reads index.jsonl once, without blocking (a file of tens of thousands of lines after weeks of capture). */
  async loadStats(): Promise<void> {
    if (this.stats) return;
    let text = '';
    try {
      text = await readFile(this.deps.store.indexPath, 'utf8');
    } catch {
      // no clips yet
    }
    if (this.stats) return;
    this.stats = { byDay: new Map(), clips: 0, seconds: 0 };
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as IndexRow;
        this.addStats(r.started_at.slice(0, 10), r.seconds);
      } catch {
        // a half-written last line after a crash
      }
    }
  }

  async end(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.stopWindow();
  }

  private wanted(): boolean {
    const c = this.deps.store.config();
    return c.enabled && !this.enrolling && this.deps.store.modelInstalled() && this.deps.store.enrollment() !== null && !this.isFull();
  }

  /** Folder size worked out from the index (no folder walk). Stats must be loaded. */
  private bytesUsed(): number {
    return this.stats ? this.stats.clips * 44 + this.stats.seconds * 32_000 : 0;
  }

  private isFull(): boolean {
    return this.bytesUsed() >= this.deps.store.config().maxGb * 1e9;
  }

  private tick(): void {
    // Nothing at all happens here unless capture is listening (or waiting to retry): with the switch off, a
    // dictation causes no work, no message and no file read.
    if (this.running) {
      const busy = this.deps.busy();
      if (busy !== this.paused) {
        this.paused = busy;
        this.deps.window.setPaused(busy);
        this.deps.onChanged();
      }
    } else if (!this.starting && this.error && this.now().getTime() >= this.retryAt) {
      void this.refresh();
    }
  }

  /** Starts or stops listening to match the settings. */
  async refresh(): Promise<void> {
    if (this.starting) await this.starting;
    // The clip list is only read when capture is on (or the page asks); switched off, startup reads nothing.
    if (this.deps.store.config().enabled) await this.loadStats();
    if (this.wanted() && !this.running) {
      this.starting = (async () => {
        try {
          const info = await this.deps.window.start({ micDeviceId: this.deps.micDeviceId(), modelPath: this.deps.store.modelPath });
          this.micLabel = info.micLabel;
          this.running = true;
          this.error = null;
          this.paused = this.deps.busy();
          this.deps.window.setPaused(this.paused);
        } catch (err) {
          this.error = err instanceof Error ? err.message : String(err);
          this.retryAt = this.now().getTime() + 60_000;
          await this.deps.window.stop();
        }
      })();
      await this.starting;
      this.starting = null;
    } else if (!this.wanted() && this.running) {
      await this.stopWindow();
    }
    this.deps.onChanged();
  }

  /** Closes the window (and the mic) whatever state it's in; cheap when there's none. */
  private async stopWindow(): Promise<void> {
    this.running = false;
    await this.deps.window.stop();
  }

  private cachedPrint: { embedding: number[] } | null | undefined = undefined;
  /** The saved voice print, read once and kept until it changes (not a file read per clip). */
  private print(): { embedding: number[] } | null {
    if (this.cachedPrint === undefined) this.cachedPrint = this.deps.store.enrollment();
    return this.cachedPrint;
  }

  /** What happened to a clip (returned for the tests). */
  onClip(pcm: Int16Array, embedding: number[]): 'kept' | 'not-you' | 'paused' | 'full' | 'off' {
    if (!this.running) return 'off';
    if (this.paused || this.deps.busy()) return 'paused';
    const print = this.print();
    if (!print) return 'off';
    if (this.isFull()) {
      void this.refresh();
      return 'full';
    }
    const score = cosine(embedding, print.embedding);
    if (score < STRICTNESS[this.deps.store.config().strictness]) {
      const day = localDay(this.now());
      if (this.rejectedToday.day !== day) this.rejectedToday = { day, n: 0 };
      this.rejectedToday.n++;
      this.deps.onChanged();
      return 'not-you';
    }
    const row = this.deps.store.saveClip(pcm, { at: this.now(), mic: this.micLabel ?? 'Microphone', place: this.deps.place ?? os.hostname(), score });
    if (this.stats) this.addStats(row.started_at.slice(0, 10), row.seconds);
    this.deps.onChanged();
    return 'kept';
  }

  async setEnabled(on: boolean): Promise<void> {
    this.deps.store.saveConfig({ ...this.deps.store.config(), enabled: on });
    this.error = null;
    await this.refresh();
  }

  async setStrictness(s: Strictness): Promise<void> {
    if (!(s in STRICTNESS)) return;
    this.deps.store.saveConfig({ ...this.deps.store.config(), strictness: s });
    this.deps.onChanged();
  }

  async installModel(): Promise<void> {
    if (!this.deps.store.modelInstalled()) await this.deps.downloadModel();
    await this.refresh();
  }

  /** One read-aloud take for the voice print. Capture pauses until the takes are saved or cancelled. */
  async enrollTake(seconds: number): Promise<{ peak: number; takes: number }> {
    if (!this.deps.store.modelInstalled()) throw new Error('Download the voice check first.');
    if (this.deps.busy()) throw new Error('Finish dictating or recording first, then record this line.');
    if (!this.enrolling) {
      this.enrolling = true;
      this.takes = [];
      if (this.starting) await this.starting;
      await this.stopWindow();
    }
    const take = await this.deps.window.enroll({ micDeviceId: this.deps.micDeviceId(), modelPath: this.deps.store.modelPath }, seconds);
    if (take.peak >= 0.01) this.takes.push(take.embedding);
    return { peak: take.peak, takes: this.takes.length };
  }

  async enrollSave(): Promise<void> {
    if (this.takes.length < MIN_ENROLL_TAKES) throw new Error(`Need at least ${MIN_ENROLL_TAKES} clear takes; there are ${this.takes.length}. Check the mic and read a few more.`);
    const merged = mergeEnrollment(this.deps.store.enrollment(), this.takes, `${this.takes.length} takes on ${os.hostname()}, ${this.now().toISOString().slice(0, 10)}`);
    this.deps.store.saveEnrollment(merged);
    this.cachedPrint = undefined;
    this.takes = [];
    this.enrolling = false;
    await this.refresh();
  }

  async enrollCancel(): Promise<void> {
    this.takes = [];
    this.enrolling = false;
    await this.refresh();
  }

  async resetEnrollment(): Promise<void> {
    this.deps.store.forgetEnrollment();
    this.cachedPrint = undefined;
    await this.refresh();
  }

  async deleteClips(): Promise<void> {
    this.deps.store.deleteClips();
    this.stats = { byDay: new Map(), clips: 0, seconds: 0 };
    await this.refresh();
  }

  private state(): { state: VoiceCaptureState; status: string } {
    const c = this.deps.store.config();
    if (!this.deps.store.modelInstalled()) return { state: c.enabled ? 'needs-model' : 'off', status: 'Needs the voice check download (29 MB).' };
    if (!this.deps.store.enrollment()) return { state: c.enabled ? 'needs-enrollment' : 'off', status: 'Teach Updraft your voice first (about a minute).' };
    if (!c.enabled) return { state: 'off', status: 'Off.' };
    if (this.enrolling) return { state: 'paused', status: 'Paused while you teach it your voice.' };
    if (this.isFull()) return { state: 'full', status: `Stopped: the clips folder reached ${c.maxGb} GB. Train on them, then delete them to start again.` };
    if (this.error) return { state: 'error', status: `Not listening: ${this.error}. Trying again in a minute.` };
    if (!this.running) return { state: 'starting', status: 'Starting…' };
    if (this.paused) return { state: 'paused', status: 'Paused while you dictate or record.' };
    return { state: 'listening', status: `Listening on ${this.micLabel ?? 'the microphone'}. Only your voice is kept.` };
  }

  async view(): Promise<VoiceCaptureView> {
    await this.loadStats();
    return this.viewNow();
  }

  private viewNow(): VoiceCaptureView {
    const today = localDay(this.now());
    const t = this.stats?.byDay.get(today) ?? { clips: 0, seconds: 0 };
    const mins = (sec: number) => Math.round((sec / 60) * 10) / 10;
    const e = this.deps.store.enrollment();
    return {
      config: this.deps.store.config(),
      ...this.state(),
      modelInstalled: this.deps.store.modelInstalled(),
      modelMb: Math.round(SPEAKER_MODEL.bytes / 1e6),
      enrolled: e !== null,
      enrollTakes: e?.takes.length ?? 0,
      micLabel: this.micLabel,
      today: { clips: t.clips, minutes: mins(t.seconds), rejected: this.rejectedToday.day === today ? this.rejectedToday.n : 0 },
      total: { clips: this.stats?.clips ?? 0, minutes: mins(this.stats?.seconds ?? 0), gb: Math.round((this.bytesUsed() / 1e9) * 100) / 100 },
      folder: this.deps.store.root,
      prompts: ENROLL_PROMPTS,
    };
  }
}
