import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
import type { PasteResultMessage, PasteTarget } from '../shared/helper-protocol';
import type { HistoryEntry, HistoryOutcome, RetryResult } from '../shared/history';
import type { OverlayState } from '../shared/overlay-protocol';
import { applyDictionary } from '../shared/dictionary';
import { parseSendIt } from '../shared/send-it.js';
import { numbersForDictation } from '../shared/spoken-numbers';
import { APP_NAME } from '../shared/app-identity';
import { fillersRemoved } from '../shared/insights';
import { toneFor } from '../shared/style';
import type { Settings } from '../shared/settings';
import { formatTimingLine, type DictationTiming, type TimingOutcome } from '../shared/bench-timings.js';
import { type Cleaner, describeCleanupError } from './cleanup';
import { config } from './config';
import type { GpuWarmHooks } from './gpu-warm';
import type { HandsFreeHooks } from './space-mute';
import type { MediaHooks } from '../shared/media-pause';
import { type Hotkey, matchHotkey, parseHotkey } from './keys';
import { stages } from './perf/stages';
import type { Recorder, Recording } from './recorder';
import type { SttProvider } from './stt/provider';
import { decodeWav, encodeWav, peakOf } from './wav';
import { whisperModeWav } from './stt/whisper-mode';

/**
 * recording: hotkey held (hold-to-talk). tapPending: released after a short tap; still recording
 * while we wait to see if a second press makes it a double tap. handsFree: locked on by a double tap.
 */
type State = 'idle' | 'recording' | 'tapPending' | 'handsFree' | 'finishing';

/** Native operations the dictation flow needs; implemented by the helper process. */
export interface TextInserter {
  paste(text: string, restoreDelayMs: number): Promise<PasteResultMessage>;
  foreground(): Promise<PasteTarget | null>;
  maskWinKey(): void;
  /**
   * Say "send it" (sendItEnter): presses Enter, only if window `hwnd` (when given) is still in front. Optional:
   * without it the setting does nothing.
   */
  sendEnter?(hwnd?: number): Promise<PasteResultMessage>;
}

/** Visual feedback; implemented by the overlay window. */
export interface DictationUi {
  show(state: OverlayState): void;
  hide(): void;
}

/** Where finished dictations are recorded (HistoryService). */
export interface HistoryRecorder {
  record(entry: HistoryEntry): void;
}

export interface DictationDeps {
  recorder: Recorder;
  stt: SttProvider;
  inserter: TextInserter;
  ui: DictationUi;
  cleaner: Cleaner;
  settings: () => Settings;
  /** Optional: without it nothing is recorded and no audio is held. */
  history?: HistoryRecorder;
  /** Clock for the held failed audio only (tests move it); hotkey timing always uses Date.now(). */
  now?: () => number;
  /** The app's own process id (default process.pid): a paste into its own window is recorded as "Updraft". */
  ownPid?: number;
  /** The paste shortcut named in messages; Ctrl+V unless given. */
  pasteKey?: string;
  /**
   * Puts text on the clipboard. When given, the app in front is remembered when dictation starts, and if a
   * different app is in front when the text is ready, it's copied instead of pasted (and the pill says so).
   */
  copyText?: (text: string) => void;
  /** Transforms "Run after every dictation" (Claude). Optional: without it, that setting does nothing. */
  transformer?: { run(instructions: string, text: string, app?: string): Promise<string> };
  /**
   * Live dictation's preview (LiveDictation). It only shows words while you talk; what's pasted still comes from
   * `stt` below, exactly as without it.
   */
  live?: LiveHooks;
  /** Voice Test is recording with the microphone: dictation waits instead of starting. */
  micInUse?: () => boolean;
  /**
   * Speed experiment (gpuWarmOnKeyDown, gpu-warm.ts): warms the graphics card while the hotkey is held. Optional;
   * without it, or with the setting off, dictation runs exactly as before.
   */
  gpuWarm?: GpuWarmHooks;
  /**
   * Hold Space to mute (holdSpaceMute, space-mute.ts): told when a hands-free dictation starts and when its recording
   * ends. Optional; with the setting off it does nothing.
   */
  handsFree?: HandsFreeHooks;
  /**
   * Pause music and videos while I dictate (pauseMediaWhileDictating, MediaPauser). Optional; only sends messages to
   * the helper and is never awaited, so it can't delay the mic. Without it, or with the setting off, nothing changes.
   */
  media?: MediaHooks;
}

/** Recent dictations' audio, held in memory only for Save This Mistake. Never written to disk unless you save it. */
export const RECENT_AUDIO_MAX_COUNT = 20;
export const RECENT_AUDIO_MAX_AGE_MS = 2 * 3_600_000;

/** What the dictation tells live dictation's preview. */
export interface LiveHooks {
  /** Recording started. */
  begin(): void;
  /** Recording ended: `save` when it goes on to be transcribed, false when cancelled or too short. */
  end(save: boolean): void;
  /** The dictation is done (pasted, copied, or failed). */
  finished(): void;
}

/** Audio of a failed transcription, held in memory only so Retry can run. Never written to disk. */
interface HeldAudio {
  wav: Buffer;
  app: string | null;
  at: number;
}

export type RetryOutcome = RetryResult & { text?: string; words?: number };

/** A finished recording, with the app that was in front when it started (when that is tracked). */
type Captured = Recording & { startTarget?: Promise<PasteTarget | null>; stageId?: number };

/** The stage times of one dictation, filled in as it goes and logged once at the end ([timing] line; numbers only). */
interface StageTimes {
  releasedAt: number;
  keyDownToMicMs: number | null;
  recorderStopMs: number | null;
  wavEncodeMs: number | null;
  transcribeMs: number | null;
  cleanupMs: number | null;
  transformMs: number | null;
  pasteMs: number | null;
  pasteRestoreDelayMs: number | null;
  outcome: TimingOutcome;
  words: number;
  /** Stage timing's id for this dictation (0 when UPDRAFT_STAGE_CSV is unset). */
  stageId: number;
}

/** What came out of speech-to-text, cleanup and the dictionary. */
interface Finished {
  text: string;
  words: number;
  cleaned: boolean;
  replaced: number;
  snippets: number;
  fillers: number;
}

const WIN_KEYS = [0x5b, 0x5c];
const VK_ESCAPE = 0x1b;

function recordingsDir(): string {
  // Dev: keep WAVs next to the project so they're easy to find. Packaged: per-user app data.
  return app.isPackaged ? path.join(app.getPath('userData'), 'recordings') : path.join(app.getAppPath(), 'recordings');
}

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}.${ms}`;
}

function dbfs(peak: number): string {
  return peak > 0 ? `${(20 * Math.log10(peak)).toFixed(1)} dBFS` : '-inf dBFS';
}

/** Words in a dictation, for logs, history and word counts. */
export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function preview(text: string, max = 60): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Two ways to dictate with the same hotkey:
 *   hold:       idle --press--> recording --release--> finishing --> idle
 *   double tap: idle --press--> recording --quick release--> tapPending --press--> handsFree
 *               --press--> finishing --> idle            (Esc in handsFree cancels)
 *   tap to toggle (setting, like Apple's dictation key): idle --press--> recording --quick release--> handsFree
 *               --press--> finishing --> idle            (replaces double tap)
 * Recording starts on the first press either way, so nothing is lost while we work out which
 * one the user meant. A single quick tap with no second press is discarded.
 * Pressing another key while holding cancels (the user meant a different shortcut); in
 * hands-free mode other keys are ignored so the user can keep typing.
 * Finished recordings are transcribed one at a time, so a quick second dictation can start
 * while the first is still being processed.
 */
export class DictationController {
  private state: State = 'idle';
  private startedAt = 0;
  /** Key down until the mic opened, for this recording; null until it has. */
  private micOpenMs: number | null = null;
  /** After a stop or cancel, the combo must be fully released before it can start again. */
  private awaitingRelease = false;
  /** Whether the full combo was held at the previous key transition (for press edges). */
  private comboDown = false;
  private maxTimer: NodeJS.Timeout | null = null;
  private tapTimer: NodeJS.Timeout | null = null;
  private queue: Promise<void> = Promise.resolve();
  private pending = 0;
  private hotkey: Hotkey;
  private readonly failedAudio = new Map<string, HeldAudio>();
  /** Finished dictations' audio and text, newest last (see RECENT_AUDIO_MAX_*). Memory only. */
  private readonly recentAudio = new Map<string, HeldAudio & { text: string }>();
  /** The app in front when the current recording started (only looked up when copyText is set). */
  private startTarget: Promise<PasteTarget | null> = Promise.resolve(null);
  /** Stage timing's id for the current recording (perf/stages.ts; stays 0 when UPDRAFT_STAGE_CSV is unset). */
  private stageId = 0;
  /** Pause music and videos: this recording's id (null when the setting is off or there's no media hook). */
  private mediaId: string | null = null;

  constructor(private readonly deps: DictationDeps) {
    this.hotkey = parseHotkey(deps.settings().hotkey);
  }

  get hotkeyLabel(): string {
    return this.hotkey.label;
  }

  setHotkey(spec: string): void {
    this.hotkey = parseHotkey(spec);
    this.reset('hotkey changed');
  }

  /** Call after every (non-repeat) key transition with the current set of held keys. */
  onKeysChanged(held: ReadonlySet<number>): void {
    const { satisfied, extra } = matchHotkey(this.hotkey, held);
    const pressed = satisfied && !this.comboDown;
    this.comboDown = satisfied;

    if (this.awaitingRelease) {
      if (!satisfied) this.awaitingRelease = false;
      return;
    }
    switch (this.state) {
      case 'idle':
        if (satisfied && !extra) {
          if (this.deps.micInUse?.()) {
            // Voice Test has the mic: say so, and wait for the keys to be let go.
            this.awaitingRelease = true;
            this.deps.ui.show({ kind: 'info', text: 'Voice Test is recording' });
          } else this.start();
        }
        break;
      case 'recording':
        if (extra) void this.finish('cancel', 'another key was pressed', true);
        else if (!satisfied) {
          const tap = Date.now() - this.startedAt < config.minRecordingMs;
          if (tap && this.deps.settings().tapToToggle) this.lockHandsFree();
          else if (tap && this.deps.settings().doubleTapHandsFree) this.awaitSecondTap();
          else void this.finish('save', 'hotkey released', false);
        }
        break;
      case 'tapPending':
        if (extra) void this.finish('cancel', 'another key was pressed', satisfied);
        else if (pressed) this.lockHandsFree();
        break;
      case 'handsFree':
        if (held.has(VK_ESCAPE)) void this.finish('cancel', 'Escape pressed', satisfied);
        else if (pressed && !extra) void this.finish('save', 'tapped to stop', true);
        break;
    }
  }

  /**
   * The pill's mic button: starts hands-free dictation (as a double tap does), or stops the one in progress.
   * The pill never takes focus, so the text still goes to the app you were in.
   */
  toggleHandsFree(): void {
    if (this.isCapturing) {
      void this.finish('save', 'pill clicked', false);
      return;
    }
    if (this.state !== 'idle') return;
    if (this.deps.micInUse?.()) {
      this.deps.ui.show({ kind: 'info', text: 'Voice Test is recording' });
      return;
    }
    this.start();
    this.lockHandsFree();
  }

  /** AirPods gestures (Mac): true while recording (not while transcribing). */
  get capturing(): boolean {
    return this.isCapturing;
  }

  /** AirPods gestures (Mac): a head shake scraps the recording in progress, as Esc does in hands-free. */
  cancelFromGesture(): void {
    if (this.isCapturing) void this.finish('cancel', 'head shake', this.comboDown);
  }

  /** The pill's stop: ends the recording in progress, as releasing the hotkey would. */
  stopFromPill(): void {
    if (this.isCapturing) void this.finish('save', 'pill clicked', this.comboDown);
  }

  /** True while a failed dictation's audio is still held for Retry (drops it first if over 24 hours old). */
  hasAudio(id: string): boolean {
    this.dropExpiredAudio();
    return this.failedAudio.has(id);
  }

  dropAudio(id: string): void {
    this.failedAudio.delete(id);
    this.recentAudio.delete(id);
  }

  clearFailedAudio(): void {
    this.failedAudio.clear();
    this.recentAudio.clear();
  }

  dropExpiredAudio(): void {
    const now = this.now();
    for (const [id, held] of this.failedAudio) if (now - held.at > config.failedAudioMaxAgeMs) this.failedAudio.delete(id);
    for (const [id, held] of this.recentAudio) if (now - held.at > RECENT_AUDIO_MAX_AGE_MS) this.recentAudio.delete(id);
  }

  /** A recent dictation's audio and text, for Save This Mistake (null once it's over 2 hours old or dropped). */
  recent(id: string): { wav: Buffer; text: string } | null {
    this.dropExpiredAudio();
    const held = this.recentAudio.get(id);
    return held ? { wav: held.wav, text: held.text } : null;
  }

  hasRecent(id: string): boolean {
    return this.recent(id) !== null;
  }

  /** Recording, or a dictation is still being transcribed. */
  get busy(): boolean {
    return this.state !== 'idle' || this.pending > 0;
  }

  /**
   * Transcribes a failed dictation's held audio again. Runs in the same queue as live dictations, so it
   * waits for one in progress. Never pastes and doesn't use the pill: the window shows the result.
   */
  retry(id: string): Promise<RetryOutcome> {
    const run = async (): Promise<RetryOutcome> => {
      this.dropExpiredAudio();
      const held = this.failedAudio.get(id);
      if (!held) return { ok: false, error: 'Audio no longer available' };
      try {
        const result = await this.transcribeAndClean(held.wav, this.deps.settings(), Promise.resolve(held.app), false);
        this.failedAudio.delete(id);
        if (!result) return { ok: false, error: 'No speech recognized' };
        console.log(`[dictation] retry worked (${result.words} words)`);
        return { ok: true, text: result.text, words: result.words };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[dictation] retry failed: ${message}`);
        return { ok: false, error: message };
      }
    };
    const result = this.queue.then(run);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Abandon any recording, e.g. when the helper restarts and key state is unknown. */
  reset(reason: string): void {
    if (this.isCapturing) void this.finish('cancel', reason, false);
    this.awaitingRelease = false;
    this.comboDown = false;
  }

  private get isCapturing(): boolean {
    return this.state === 'recording' || this.state === 'tapPending' || this.state === 'handsFree';
  }

  /** A quick tap: keep recording briefly in case a second press turns it into a double tap. */
  private awaitSecondTap(): void {
    this.state = 'tapPending';
    this.tapTimer = setTimeout(() => {
      this.tapTimer = null;
      void this.finish('cancel', 'single tap (double-tap for hands-free)', false);
    }, config.doubleTapWindowMs);
  }

  private lockHandsFree(): void {
    if (this.tapTimer) clearTimeout(this.tapTimer);
    this.tapTimer = null;
    this.state = 'handsFree';
    this.deps.ui.show({ kind: 'listening', handsFree: true });
    this.handsFreeHook('begin');
    console.log(`[dictation] hands-free: tap ${this.hotkey.label} to stop, Esc to cancel`);
  }

  private start(): void {
    if (stages) this.stageId = stages.begin();
    this.state = 'recording';
    this.startedAt = Date.now();
    this.micOpenMs = null;
    if (this.deps.copyText) this.startTarget = this.deps.inserter.foreground().catch(() => null);
    if (this.hotkey.groups.some((group) => group.some((vk) => WIN_KEYS.includes(vk)))) {
      // Win is held right now; without this, releasing it can open the Start menu.
      this.deps.inserter.maskWinKey();
    }
    this.deps.ui.show({ kind: 'listening' });
    this.live('begin');
    console.log(`[dictation] recording... (release ${this.hotkey.label} to stop, or double-tap for hands-free)`);
    this.maxTimer = setTimeout(() => void this.finish('save', 'maximum length reached', this.comboDown), config.maxRecordingMs);
    const startedAt = this.startedAt;
    stages?.mark(this.stageId, 'recorder_start_called');
    this.deps.recorder.start().then(
      (info) => {
        const opened = Date.now() - startedAt;
        if (startedAt === this.startedAt) this.micOpenMs = opened;
        console.log(`[dictation] mic: ${info.deviceLabel} @ ${info.sampleRate} Hz (+${opened} ms)`);
      },
      (err: Error) => {
        console.error(`[dictation] could not open microphone: ${err.message}`);
        this.deps.ui.show({ kind: 'error', text: 'Microphone unavailable' });
        if (this.isCapturing) void this.finish('cancel', 'microphone error', this.comboDown, true);
      },
    );
    // After the mic is asked to open, so it never waits on this. Null when off or not needed, and never while an
    // earlier dictation is still waiting for or using the speech engine.
    const warm = this.pending === 0 ? (this.deps.gpuWarm?.keyDown() ?? null) : null;
    if (stages && warm) this.markGpuWarm(this.stageId, warm);
    // Also after the mic is asked to open: one message to the helper, never awaited.
    this.mediaId = this.media((m) => m.keyDown()) ?? null;
  }

  /** Media pausing never affects the dictation: anything it throws is logged and ignored. */
  private media<T>(fn: (m: MediaHooks) => T): T | undefined {
    const media = this.deps.media;
    if (!media) return undefined;
    try {
      return fn(media);
    } catch (err) {
      console.warn(`[media] ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** Stage timing only: when the GPU warm-up was asked to start, and when its first burst had run. */
  private markGpuWarm(stageId: number, warm: Promise<boolean>): void {
    stages?.mark(stageId, 'gpu_warm_sent');
    void warm.then((ran) => {
      if (ran) stages?.mark(stageId, 'gpu_warm_done');
    });
  }

  /** `comboStillHeld`: the hotkey is still down, so it must be released before the next start. */
  private async finish(mode: 'save' | 'cancel', reason: string, comboStillHeld: boolean, keepUi = false): Promise<void> {
    if (!this.isCapturing) return;
    const releasedAt = Date.now();
    // Stop the GPU warm-up (if running) before anything is sent to the speech engine.
    this.deps.gpuWarm?.keyUp();
    // Pause music and videos: no more pausing for this recording, and play it again once this dictation is done.
    const mediaId = this.mediaId;
    this.mediaId = null;
    this.media((m) => m.keyUp(mediaId));
    const mediaDone = () => this.media((m) => m.done(mediaId));
    const stageId = this.stageId;
    stages?.mark(stageId, 'key_up');
    const keyDownToMicMs = this.micOpenMs;
    this.state = 'finishing';
    this.awaitingRelease = comboStillHeld;
    if (this.maxTimer) clearTimeout(this.maxTimer);
    this.maxTimer = null;
    if (this.tapTimer) clearTimeout(this.tapTimer);
    this.tapTimer = null;

    const heldMs = releasedAt - this.startedAt;
    const noWork = (outcome: TimingOutcome) => {
      stages?.finish(stageId, outcome);
      this.logTiming({
        outcome,
        keyDownToMicMs,
        recordMs: heldMs,
        recorderStopMs,
        wavEncodeMs: null,
        transcribeMs: null,
        cleanupMs: null,
        transformMs: null,
        pasteMs: null,
        pasteRestoreDelayMs: null,
        releaseToDoneMs: null,
        releaseToTextMsEstimate: null,
        words: 0,
      });
    };
    stages?.mark(stageId, 'recorder_stop_called');
    let recording: Captured | null = await this.deps.recorder.stop();
    stages?.mark(stageId, 'recorder_stopped');
    this.handsFreeHook('end');
    const recorderStopMs = Date.now() - releasedAt;
    this.state = 'idle';
    if (recording) recording = { ...recording, startTarget: this.startTarget, stageId };
    this.startTarget = Promise.resolve(null);
    if (recording && config.testAudioFile) {
      const { pcm, sampleRate } = decodeWav(readFileSync(config.testAudioFile));
      recording = { ...recording, pcm, sampleRate, peak: peakOf(pcm), durationMs: (pcm.length / 2 / sampleRate) * 1000 };
    }

    const quiet = () => {
      if (!keepUi && this.pending === 0) this.deps.ui.hide();
    };
    if (mode === 'cancel') {
      console.log(`[dictation] cancelled: ${reason}`);
      noWork(reason === 'microphone error' ? 'error' : 'cancelled');
      this.live('end', false);
      mediaDone();
      quiet();
    } else if (heldMs < config.minRecordingMs) {
      console.log(`[dictation] discarded: held only ${heldMs} ms (minimum ${config.minRecordingMs} ms)`);
      noWork('cancelled');
      this.live('end', false);
      mediaDone();
      quiet();
    } else if (!recording || recording.pcm.length === 0) {
      console.warn('[dictation] no audio was captured');
      noWork('empty');
      this.live('end', false);
      mediaDone();
      this.deps.ui.show({ kind: 'error', text: 'No audio captured' });
    } else {
      this.pending++;
      this.live('end', true);
      this.deps.ui.show({ kind: 'transcribing' });
      this.queue = this.queue
        .then(() => this.process(recording, reason, releasedAt, keyDownToMicMs, recorderStopMs))
        .finally(() => {
          this.pending--;
          this.live('finished');
          // After the paste (or the failure): play again what was paused, unless a newer dictation is going.
          mediaDone();
        });
    }
  }

  /** Runs one dictation and logs its [timing] line when it ends, however it ends. */
  private async process(rec: Captured, reason: string, releasedAt: number, keyDownToMicMs: number | null, recorderStopMs: number): Promise<void> {
    const t: StageTimes = {
      releasedAt,
      keyDownToMicMs,
      recorderStopMs,
      wavEncodeMs: null,
      transcribeMs: null,
      cleanupMs: null,
      transformMs: null,
      pasteMs: null,
      pasteRestoreDelayMs: null,
      outcome: 'error',
      words: 0,
      stageId: rec.stageId ?? 0,
    };
    stages?.processing(t.stageId);
    try {
      await this.processInner(rec, reason, t);
    } finally {
      stages?.finish(t.stageId, t.outcome, rec.durationMs);
      const done = t.outcome === 'pasted' || t.outcome === 'copied' || t.outcome === 'shown' ? Date.now() - t.releasedAt : null;
      this.logTiming({
        outcome: t.outcome,
        keyDownToMicMs: t.keyDownToMicMs,
        recordMs: Math.round(rec.durationMs),
        recorderStopMs: t.recorderStopMs,
        wavEncodeMs: t.wavEncodeMs,
        transcribeMs: t.transcribeMs,
        cleanupMs: t.cleanupMs,
        transformMs: t.transformMs,
        pasteMs: t.pasteMs,
        pasteRestoreDelayMs: t.pasteRestoreDelayMs,
        releaseToDoneMs: done,
        // The helper answers only after the clipboard-restore wait; the text itself appeared before it.
        releaseToTextMsEstimate: done !== null && t.outcome === 'pasted' && t.pasteRestoreDelayMs !== null ? Math.max(0, done - t.pasteRestoreDelayMs) : null,
        words: t.words,
      });
    }
  }

  /** One `[timing] {json}` line: numbers and the engine's name only, never the words. Can't affect the dictation. */
  private logTiming(t: Omit<DictationTiming, 'engine'>): void {
    try {
      console.log(formatTimingLine({ ...t, engine: this.deps.stt.name }));
    } catch {
      // Timing is for measuring only; a problem here must never reach the dictation.
    }
  }

  private async processInner(rec: Captured, reason: string, t: StageTimes): Promise<void> {
    const settings = this.deps.settings();
    const seconds = (rec.durationMs / 1000).toFixed(2);
    const wavStarted = Date.now();
    const wav = encodeWav(rec.pcm, rec.sampleRate);
    t.wavEncodeMs = Date.now() - wavStarted;
    stages?.mark(t.stageId, 'wav_ready');
    console.log(`[dictation] ${reason}: ${seconds}s of audio, peak ${dbfs(rec.peak)}`);

    if (settings.saveRecordings) {
      const dir = recordingsDir();
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, `${timestamp()}.wav`);
      await writeFile(file, wav);
      console.log(`[dictation] saved ${file}`);
    }

    if (rec.peak === 0) {
      console.warn('[dictation] recording is digital silence; check the mic and Windows microphone privacy settings');
      this.deps.ui.show({ kind: 'error', text: 'Mic is silent - check privacy settings' });
      t.outcome = 'empty';
      return;
    }
    if (rec.peak < config.silencePeak) {
      // Whisper tends to hallucinate ("Thank you.") on near-silence, so don't even ask it.
      console.warn('[dictation] recording is too quiet to contain speech (below -60 dBFS); skipped');
      this.deps.ui.show({ kind: 'info', text: 'Didn’t hear anything' });
      t.outcome = 'empty';
      return;
    }

    // Whisper Mode (perf/whisper-mode, off by default): a quiet recording is made louder before speech-to-text.
    // Off: `wav` goes out exactly as before.
    const sttWav = settings.whisperMode ? whisperModeWav(rec.pcm, rec.sampleRate, rec.peak, wav) : wav;

    const historyOn = Boolean(this.deps.history) && settings.historyEnabled;
    // Ask for the foreground app now, in parallel: cleanup uses it to match the app's style, and history
    // records it when there's no paste result to name the app.
    const foreground: Promise<string | null> =
      settings.cleanupEnabled || historyOn
        ? this.deps.inserter.foreground().then((t) => this.appName(t), () => null)
        : Promise.resolve(null);
    const entry = (outcome: HistoryOutcome, app: string | null, text = '', done?: Finished): HistoryEntry => ({
      id: randomUUID(),
      at: new Date(this.now()).toISOString(),
      app,
      text,
      words: countWords(text),
      audioMs: Math.round(rec.durationMs),
      outcome,
      ...(done ? { cleaned: done.cleaned, replaced: done.replaced, snippets: done.snippets, fillers: done.fillers } : {}),
    });

    let result: Finished | null;
    try {
      result = await this.transcribeAndClean(sttWav, settings, foreground, true, t);
    } catch (err) {
      console.error(`[dictation] transcription failed: ${err instanceof Error ? err.message : String(err)}`);
      this.deps.ui.show({ kind: 'error', text: 'Transcription failed' });
      if (historyOn) {
        const failed = entry('transcription-failed', await foreground);
        this.holdAudio(failed.id, wav, failed.app);
        this.record(failed);
      }
      return;
    }
    if (!result) {
      this.deps.ui.show({ kind: 'info', text: 'No speech recognized' });
      t.outcome = 'empty';
      return;
    }
    const { text } = result;
    t.words = result.words;

    if (!settings.pasteEnabled) {
      // Stage timing: with paste off, the text "arrives" when it's shown.
      stages?.mark(t.stageId, 'paste_done');
      this.deps.ui.show({ kind: 'done', text: preview(text) });
      t.outcome = 'shown';
      if (historyOn) this.recordWithAudio(entry('paste-off', await foreground, text, result), wav);
      return;
    }
    // Say "send it" to press Enter (sendItEnter, off by default). Off, or not said: pasted exactly as before.
    const sendIt = settings.sendItEnter && this.deps.inserter.sendEnter ? parseSendIt(text) : null;
    if (sendIt) {
      await this.pasteAndSend(sendIt.text, result, rec, settings, t, historyOn ? (o, app, done) => this.recordWithAudio(entry(o, app, done.text, done), wav) : null, foreground);
      return;
    }
    const pasted = (await this.copyIfAppChanged(text, rec)) ?? (await this.insert(text, settings, t));
    // Stage timing: copied instead of pasted (app changed) ends here; a paste already marked it in insert().
    stages?.mark(t.stageId, 'paste_done');
    // Not pasted but on the clipboard (app changed, admin app, no permission) counts as copied; anything else failed.
    t.outcome = pasted.ok ? 'pasted' : pasted.id === 'app-changed' || pasted.blocked ? 'copied' : 'error';
    if (historyOn) this.recordWithAudio(entry(pasted.ok ? 'pasted' : 'not-pasted', this.appName(pasted.target) ?? (await foreground), text, result), wav);
  }

  /**
   * "send it" was said: paste what came before it (no trailing space: Enter follows), then press Enter in the same
   * window. Enter is never pressed when the paste failed or the app in front changed. Only "send it" said: just
   * Enter, in the window you started in (not recorded in history: there's no text).
   */
  private async pasteAndSend(
    rest: string,
    result: Finished,
    rec: Captured,
    settings: Settings,
    t: StageTimes,
    record: ((outcome: HistoryOutcome, app: string | null, done: Finished) => void) | null,
    foreground: Promise<string | null>,
  ): Promise<void> {
    if (!rest) {
      const [started, now] = await Promise.all([rec.startTarget ?? Promise.resolve(null), this.deps.inserter.foreground().catch(() => null)]);
      stages?.mark(t.stageId, 'paste_done');
      if (started && now && started.pid !== now.pid) {
        console.warn(`[dictation] send it: the app in front changed (${started.exe} -> ${now.exe}); Enter not pressed`);
        this.deps.ui.show({ kind: 'info', text: 'You switched apps: Enter not pressed' });
        t.outcome = 'cancelled';
        return;
      }
      const entered = await this.pressEnter(started ?? now);
      if (entered) this.deps.ui.show({ kind: 'done', text: 'Enter pressed' });
      t.outcome = entered ? 'pasted' : 'error';
      return;
    }
    const done: Finished = { ...result, text: rest, words: countWords(rest) };
    t.words = done.words;
    const pasted = (await this.copyIfAppChanged(rest, rec)) ?? (await this.insert(rest, settings, t, ''));
    stages?.mark(t.stageId, 'paste_done');
    t.outcome = pasted.ok ? 'pasted' : pasted.id === 'app-changed' || pasted.blocked ? 'copied' : 'error';
    // The paste's reply comes after the restore wait, so the app has taken the text in: Enter can follow at once.
    if (pasted.ok) await this.pressEnter(pasted.target);
    record?.(pasted.ok ? 'pasted' : 'not-pasted', this.appName(pasted.target) ?? (await foreground), done);
  }

  /** Presses Enter for "send it". Only in `target`'s window when it's known. Never throws. */
  private async pressEnter(target: PasteTarget | null): Promise<boolean> {
    const inserter = this.deps.inserter;
    if (!inserter.sendEnter) return false;
    const where = target ? target.exe : 'unknown app';
    const r = await inserter.sendEnter(target?.hwnd).catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    if (r.ok) {
      console.log(`[dictation] send it: pressed Enter in ${where}`);
      return true;
    }
    console.warn(`[dictation] send it: Enter not pressed in ${where}: ${r.error ?? 'unknown error'}`);
    this.deps.ui.show({ kind: 'info', text: 'Enter not pressed' });
    return false;
  }

  /** Records it in history and holds its audio in memory for a while, so Save This Mistake can keep it. */
  private recordWithAudio(e: HistoryEntry, wav: Buffer): void {
    this.record(e);
    this.recentAudio.set(e.id, { wav, app: e.app, at: this.now(), text: e.text });
    while (this.recentAudio.size > RECENT_AUDIO_MAX_COUNT) this.recentAudio.delete(this.recentAudio.keys().next().value as string);
  }

  /** The app a dictation went into, for history. This app's own window (electron.exe in development) shows as "Updraft". */
  private appName(target: PasteTarget | null): string | null {
    if (!target) return null;
    if (target.pid === (this.deps.ownPid ?? process.pid)) return APP_NAME;
    return target.exe;
  }

  /**
   * Speech to text, then optional Claude cleanup. Returns null when no speech was recognized; throws on a
   * speech-engine error. A cleanup failure still returns the raw text. Never logs the words themselves.
   */
  private async transcribeAndClean(
    wav: Buffer,
    settings: Settings,
    app: Promise<string | null>,
    showPill: boolean,
    t?: StageTimes,
  ): Promise<Finished | null> {
    const transcribeStarted = Date.now();
    if (stages && t) {
      stages.mark(t.stageId, 'stt_request_sent');
      // The engine logs the sample count it got; matching it ties its timings to this request (perf/whisper-timings.ts).
      stages.engineRequest(t.stageId, (wav.length - 44) / 2);
    }
    // The GPU warm-up (when on) stops for, and times its idle wait from, every speech request.
    this.deps.gpuWarm?.engineStarted();
    let transcript: Awaited<ReturnType<SttProvider['transcribe']>>;
    try {
      transcript = await this.deps.stt.transcribe(wav);
    } finally {
      this.deps.gpuWarm?.engineFinished();
    }
    if (stages && t) stages.mark(t.stageId, 'stt_response_received');
    if (t) t.transcribeMs = Date.now() - transcribeStarted;
    if (!transcript.text) {
      console.log(`[dictation] no speech recognized (${transcript.elapsedMs} ms)`);
      return null;
    }
    // Never log the words themselves: the log is plain text with no retention.
    console.log(`[dictation] transcript (${transcript.elapsedMs} ms, ${countWords(transcript.text)} words)`);
    let text = transcript.text;
    let cleaned = false;
    let fillers = 0;

    // Write numbers as digits (off by default; English only): straight after speech-to-text, so cleanup and the
    // Dictionary both see "72 degrees", and a Dictionary entry still has the last word. Off: `text` is untouched.
    if (settings.writeNumbersAsDigits) {
      const numbers = numbersForDictation(text, settings);
      if (numbers.count) console.log(`[dictation] numbers: ${numbers.count} written as digits`);
      text = numbers.text;
    }

    if (settings.cleanupEnabled) {
      if (showPill) this.deps.ui.show({ kind: 'polishing' });
      try {
        const cleanupStarted = Date.now();
        const exe = (await app) ?? undefined;
        const result = await this.deps.cleaner.clean(text, {
          app: exe,
          vocabulary: settings.vocabulary,
          tone: settings.styles ? toneFor(exe, settings.styles) : undefined,
        });
        if (t) t.cleanupMs = Date.now() - cleanupStarted;
        console.log(`[dictation] cleaned (${result.elapsedMs} ms, ${countWords(result.text)} words)`);
        cleaned = result.text !== text;
        fillers = fillersRemoved(text, result.text);
        text = result.text;
      } catch (err) {
        // Raw text is still useful; never lose a dictation because cleanup failed.
        console.warn(`[dictation] cleanup failed, pasting raw transcript: ${describeCleanupError(err)}`);
      }
    }
    // Transforms: "Run after every dictation" rewrites it with Claude before the dictionary runs.
    const auto = settings.transformsEnabled && settings.transformAuto ? settings.transforms?.find((t) => t.id === settings.transformAutoId) : undefined;
    if (auto && this.deps.transformer) {
      if (showPill) this.deps.ui.show({ kind: 'polishing' });
      try {
        const started = Date.now();
        text = await this.deps.transformer.run(auto.instructions, text, (await app) ?? undefined);
        if (t) t.transformMs = Date.now() - started;
        console.log(`[dictation] transform "${auto.id}" (${Date.now() - started} ms, ${countWords(text)} words)`);
      } catch (err) {
        console.warn(`[dictation] transform failed, pasting it as it was: ${describeCleanupError(err)}`);
      }
    }

    // Dictionary replacements and snippets, on this PC. Counts only are logged, never the words.
    const dict = applyDictionary(text, { replacements: settings.replacements ?? [], snippets: settings.snippets ?? [] });
    if (dict.replaced || dict.snippets) console.log(`[dictation] dictionary: ${dict.replaced} replaced, ${dict.snippets} snippets`);
    text = dict.text;
    if (stages && t) stages.mark(t.stageId, 'text_ready');
    return { text, words: countWords(text), cleaned, replaced: dict.replaced, snippets: dict.snippets, fillers };
  }

  /** The live preview never affects the dictation: anything it throws is logged and ignored. */
  private live(what: 'begin' | 'finished'): void;
  private live(what: 'end', save: boolean): void;
  private live(what: 'begin' | 'end' | 'finished', save = false): void {
    const live = this.deps.live;
    if (!live) return;
    try {
      if (what === 'begin') live.begin();
      else if (what === 'end') live.end(save);
      else live.finished();
    } catch (err) {
      console.warn(`[live] ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Hold Space to mute's hooks never affect the dictation: anything they throw is logged and ignored. */
  private handsFreeHook(what: 'begin' | 'end'): void {
    try {
      this.deps.handsFree?.[what]();
    } catch (err) {
      console.warn(`[dictation] hold Space: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** History problems are logged and never affect the dictation. */
  private record(entry: HistoryEntry): void {
    try {
      this.deps.history?.record(entry);
    } catch (err) {
      console.error(`[history] could not record a dictation: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private holdAudio(id: string, wav: Buffer, app: string | null): void {
    this.failedAudio.set(id, { wav, app, at: this.now() });
    // Bounded memory: drop the oldest first.
    while (this.failedAudio.size > config.failedAudioMaxCount) {
      const oldest = this.failedAudio.keys().next().value as string;
      this.failedAudio.delete(oldest);
    }
  }

  /**
   * If you switched apps while dictating, don't guess where the text should go: copy it and say so.
   * Returns null when the app in front is still the one you started in (or either is unknown), so it pastes.
   */
  private async copyIfAppChanged(text: string, rec: Captured): Promise<PasteResultMessage | null> {
    const copy = this.deps.copyText;
    if (!copy) return null;
    const [started, now] = await Promise.all([rec.startTarget ?? Promise.resolve(null), this.deps.inserter.foreground().catch(() => null)]);
    if (!started || !now || started.pid === now.pid) return null;
    copy(`${text} `);
    console.warn(`[dictation] the app in front changed (${started.exe} -> ${now.exe}); copied instead of pasting`);
    this.deps.ui.show({ kind: 'info', text: `You switched apps: press ${this.deps.pasteKey ?? 'Ctrl+V'} to paste` });
    return { type: 'pasteResult', id: 'app-changed', ok: false, error: 'the app in front changed', target: started };
  }

  /** `after`: added to the pasted text (a space, so the next dictation doesn't run into this one). */
  private async insert(text: string, settings: Settings, t?: StageTimes, after = ' '): Promise<PasteResultMessage> {
    const started = Date.now();
    if (stages && t) stages.mark(t.stageId, 'paste_start');
    const result = await this.deps.inserter.paste(`${text}${after}`, settings.pasteRestoreDelayMs);
    if (stages && t) stages.mark(t.stageId, 'paste_done');
    if (t) {
      t.pasteMs = Date.now() - started;
      t.pasteRestoreDelayMs = settings.pasteRestoreDelayMs;
    }
    const where = result.target ? result.target.exe : 'unknown app';
    if (result.ok) {
      const notes = [
        result.restored ? 'clipboard restored' : 'clipboard not restored',
        ...(result.forcedRelease?.length ? [`force-released ${result.forcedRelease.join('+')}`] : []),
      ];
      console.log(`[dictation] pasted into ${where} (${Date.now() - started} ms; ${notes.join(', ')})`);
      this.deps.ui.show({ kind: 'done', text: preview(text) });
    } else if (result.blocked === 'elevated') {
      console.warn(`[dictation] ${where} runs as administrator, so Windows blocks pasting into it. The text is on your clipboard: press Ctrl+V.`);
      this.deps.ui.show({ kind: 'info', text: 'Admin app: press Ctrl+V to paste' });
    } else if (result.blocked === 'permission') {
      console.warn(`[dictation] Accessibility is off, so the text wasn't pasted into ${where}. It's on your clipboard.`);
      this.deps.ui.show({ kind: 'info', text: `Turn on Accessibility, then press ${this.deps.pasteKey ?? 'Ctrl+V'}` });
    } else {
      console.error(`[dictation] paste into ${where} failed: ${result.error}`);
      this.deps.ui.show({ kind: 'error', text: 'Paste failed' });
    }
    return result;
  }
}
