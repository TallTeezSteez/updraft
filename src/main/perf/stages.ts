// Stage timing for every dictation, for measuring only. On when UPDRAFT_STAGE_CSV=<file> is set at launch; then each
// finished dictation appends one CSV row (numbers only, never words) to that file.
//
// Off (the variable unset): `stages` below is null and every call site is `stages?.x(...)` or `if (stages ...)`, so the
// dictation path pays one null check per site: no timers, no extra IPC, no objects, no arguments evaluated.
//
// Clock: main-process stages use performance.now() and are written as ms since key_down. The pill's paint times come
// from its own process as performance.timeOrigin + performance.now() (epoch ms, sub-ms). They are converted with an
// offset measured by a ping/pong handshake with the pill after each dictation (offset = pill time - midpoint of main's
// send and receive; accuracy +/- half the round trip, written as clock_rtt_ms). If the pill doesn't answer within
// 250 ms, both processes' timeOrigins are assumed to share the wall clock (clock = timeOrigin): usually within about
// 1 ms, but off by any wall-clock change since either process started.
//
// The row is written asynchronously, FLUSH_GRACE_MS after the dictation finished (so the pill's last paint can arrive),
// never between key release and paste.
import { appendFile, stat } from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { STAGE_CSV_ENV } from '../../shared/perf-protocol.js';
import { WHISPER_COLUMNS, WhisperTimings, whisperCells, type EngineBlock } from './whisper-timings';

/** Every stage, in column order. Names are stable: scripts read them. */
export const STAGES = [
  'key_down',
  'overlay_show_listening',
  'recorder_start_called',
  'first_audio_chunk',
  'mic_open',
  'overlay_wave_open',
  'pill_paint_listening',
  'key_up',
  'recorder_stop_called',
  'recorder_stopped',
  'overlay_show_transcribing',
  'pill_paint_transcribing',
  'wav_ready',
  'stt_request_sent',
  'stt_response_received',
  'overlay_show_polishing',
  'pill_paint_polishing',
  'text_ready',
  'paste_start',
  'paste_done',
  'overlay_show_done',
  'pill_paint_done',
] as const;
/**
 * Stages added later, written at the end of the row (after EXTRA_COLUMNS) so the older columns keep their places.
 * Empty unless the GPU warm-up (gpuWarmOnKeyDown) ran: asked to start, and its first burst had run.
 */
export const LATE_STAGES = ['gpu_warm_sent', 'gpu_warm_done'] as const;
export type Stage = (typeof STAGES)[number] | (typeof LATE_STAGES)[number];

/** Pill states that get a show/paint pair. done, info and error all count as "done" (the end of the dictation). */
type PillKind = 'listening' | 'transcribing' | 'polishing' | 'done';
const PILL_KIND: Record<string, PillKind | undefined> = {
  listening: 'listening',
  transcribing: 'transcribing',
  polishing: 'polishing',
  done: 'done',
  info: 'done',
  error: 'done',
};

export const EXTRA_COLUMNS = [
  'audio_ms',
  'loop_delay_max_ms',
  'loop_delay_p99_ms',
  'ipc_main_to_pill',
  'ipc_pill_to_main',
  'clock',
  'clock_rtt_ms',
  ...WHISPER_COLUMNS,
  'exp_pill',
] as const;

export const CSV_HEADER = ['dictation_id', 'started_at', 'outcome', 'slim_pill', ...STAGES, ...EXTRA_COLUMNS, ...LATE_STAGES].join(',');

/** How long after a dictation finishes its row is written (lets the pill's "done" paint report arrive). */
export const FLUSH_GRACE_MS = 300;

/** The parts of an event-loop delay histogram used here (ns, like perf_hooks). */
export interface LoopMonitor {
  enable(): void;
  disable(): void;
  reset(): void;
  readonly max: number;
  percentile(p: number): number;
  readonly count?: number;
}

export interface ClockSync {
  /** pill epoch ms - main performance.now() ms */
  offset: number;
  rttMs: number;
}

export interface StageDeps {
  file: string;
  /** Main's monotonic clock (performance.now()). */
  now(): number;
  /** Main's performance.timeOrigin (epoch ms), for the fallback clock. */
  timeOrigin: number;
  /** Wall clock for started_at. */
  wallClock(): number;
  append(file: string, text: string): Promise<void>;
  /** True when the file exists and isn't empty (then no header is written). */
  hasContent(file: string): Promise<boolean>;
  loopMonitor(): LoopMonitor;
  later(fn: () => void, ms: number): void;
  graceMs?: number;
}

interface Run {
  id: number;
  startedAt: string;
  t0: number;
  slim: boolean;
  marks: Map<Stage, number>;
  /** Pill paint times, in the pill's epoch ms (converted at flush). */
  paints: Map<PillKind, number>;
  outcome: string | null;
  audioMs: number | null;
  loop: LoopMonitor;
  loopOn: boolean;
  loopMax: number | null;
  loopP99: number | null;
  ipcAtKeyUp: [number, number] | null;
  ipc: [number, number] | null;
  finished: boolean;
  /** The speech engine's own timings for this dictation's request (whisper-timings.ts). */
  engine: EngineBlock | null;
  /** Test-only pill experiment in force (UPDRAFT_EXP_PILL), or ''. */
  exp: string;
}

const ms = (ns: number) => Math.round(ns / 1e4) / 100;
const fmt = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? '' : (Math.round(n * 10) / 10).toString());

export class StageRecorder {
  private readonly runs = new Map<number, Run>();
  private nextId = 1;
  /** The dictation now recording (or last recorded): the recorder's and the listening pill's stages go to it. */
  private recordingId = 0;
  /** The dictation now being transcribed and pasted (one at a time, the queue is serial). */
  private processingId = 0;
  private toPill = 0;
  private fromPill = 0;
  private readonly paintQueue: { id: number; kind: PillKind }[] = [];
  private slim: () => boolean = () => false;
  private clockSync: (() => Promise<ClockSync | null>) | null = null;
  private writing: Promise<void> = Promise.resolve();
  private readonly flushing = new Set<Promise<void>>();
  private headerChecked = false;
  private warned = false;
  private readonly whisper = new WhisperTimings();
  private experiment = '';

  constructor(private readonly deps: StageDeps) {}

  get file(): string {
    return this.deps.file;
  }

  /** Whether the slim pill is on (read at key_down). Default off. */
  setSlim(fn: () => boolean): void {
    this.slim = fn;
  }

  /** The test-only pill experiment in force (written in the exp_pill column). */
  setExperiment(name: string): void {
    this.experiment = name;
  }

  /** Dictation is about to send this many samples to the speech engine (just after stt_request_sent). */
  engineRequest(id: number, samples: number): void {
    const run = this.runs.get(id);
    if (run) run.engine = this.whisper.request(samples);
  }

  /** whisper-server's stderr, as it arrives (attached only when stage timing is on). */
  readonly engineOutput = (chunk: Buffer | string): void => {
    try {
      this.whisper.output(chunk);
    } catch {
      // measuring only
    }
  };

  /** How to measure the pill's clock offset (pill-probe.ts sets it once the pill window exists). */
  setClockSync(fn: () => Promise<ClockSync | null>): void {
    this.clockSync = fn;
  }

  /** Key down: a new dictation. Returns its id. */
  begin(): number {
    const id = this.nextId++;
    const t0 = this.deps.now();
    let slim = false;
    try {
      slim = this.slim();
    } catch {
      // measuring only
    }
    const run: Run = {
      id,
      startedAt: new Date(this.deps.wallClock()).toISOString(),
      t0,
      slim,
      marks: new Map([['key_down', t0]]),
      paints: new Map(),
      outcome: null,
      audioMs: null,
      loop: this.deps.loopMonitor(),
      loopOn: false,
      loopMax: null,
      loopP99: null,
      ipcAtKeyUp: null,
      ipc: null,
      finished: false,
      engine: null,
      exp: this.experiment,
    };
    this.runs.set(id, run);
    this.recordingId = id;
    return id;
  }

  /** Records a stage for a dictation; the first time wins. Unknown or already-written dictations are ignored. */
  mark(id: number, stage: Stage): void {
    const run = this.runs.get(id);
    if (!run || run.marks.has(stage)) return;
    run.marks.set(stage, this.deps.now());
    if (stage === 'stt_response_received' && run.engine) this.whisper.answered(run.engine);
    if (stage === 'key_up') this.openWindow(run);
    else if (stage === 'paste_done') this.closeWindow(run);
  }

  /** A stage of the dictation now recording (recorder events, the slim pill's wave). */
  markRecording(stage: Stage): void {
    this.mark(this.recordingId, stage);
  }

  /** The dictation now being transcribed and pasted (0 when none). */
  processing(id: number): void {
    this.processingId = id;
  }

  /** The pill was told to show `kind`. Marks overlay_show_<kind> and waits for its paint report. */
  shown(kind: string): void {
    const pill = PILL_KIND[kind];
    if (!pill) return;
    const id = pill === 'listening' || pill === 'transcribing' ? this.recordingId : this.processingId || this.recordingId;
    const run = this.runs.get(id);
    if (!run || run.marks.has(`overlay_show_${pill}`)) return;
    this.mark(id, `overlay_show_${pill}`);
    this.paintQueue.push({ id, kind: pill });
    if (this.paintQueue.length > 64) this.paintQueue.shift();
  }

  /** Wraps the pill so each state shown is marked. Only used when stage timing is on. */
  wrapUi<S extends { kind: string }>(ui: { show(state: S): void; hide(): void }): { show(state: S): void; hide(): void } {
    return {
      show: (state: S) => {
        try {
          this.shown(state.kind);
        } catch {
          // measuring only
        }
        ui.show(state);
      },
      hide: () => ui.hide(),
    };
  }

  /** The pill reported its first animation frame after showing `kind`, at `epochMs` on its own clock. */
  painted(kind: string, epochMs: number): void {
    const pill = PILL_KIND[kind];
    if (!pill || !Number.isFinite(epochMs)) return;
    const at = this.paintQueue.findIndex((p) => p.kind === pill);
    if (at < 0) return;
    const [{ id }] = this.paintQueue.splice(at, 1);
    const run = this.runs.get(id);
    if (run && !run.paints.has(pill)) run.paints.set(pill, epochMs);
  }

  /** A message main sent to the pill. */
  countToPill(): void {
    this.toPill++;
  }

  /** A message the pill sent to main. */
  countFromPill(): void {
    this.fromPill++;
  }

  /** The dictation ended (pasted, shown, copied, failed, cancelled). Its row is written FLUSH_GRACE_MS later. */
  finish(id: number, outcome: string, audioMs?: number): void {
    const run = this.runs.get(id);
    if (!run || run.finished) return;
    run.finished = true;
    run.outcome = outcome;
    if (audioMs !== undefined && Number.isFinite(audioMs)) run.audioMs = Math.round(audioMs);
    this.closeWindow(run);
    if (this.processingId === id) this.processingId = 0;
    this.deps.later(() => {
      const done = this.flush(run);
      this.flushing.add(done);
      void done.finally(() => this.flushing.delete(done));
    }, this.deps.graceMs ?? FLUSH_GRACE_MS);
  }

  /** Tests: every row whose grace time has passed has been written. */
  async idle(): Promise<void> {
    await Promise.all([...this.flushing]);
    await this.writing;
  }

  private openWindow(run: Run): void {
    run.ipcAtKeyUp = [this.toPill, this.fromPill];
    try {
      run.loop.reset();
      run.loop.enable();
      run.loopOn = true;
    } catch {
      // measuring only
    }
  }

  private closeWindow(run: Run): void {
    if (run.ipcAtKeyUp && !run.ipc) run.ipc = [this.toPill - run.ipcAtKeyUp[0], this.fromPill - run.ipcAtKeyUp[1]];
    if (!run.loopOn) return;
    run.loopOn = false;
    try {
      run.loop.disable();
      // No samples (a very short window) leaves the cells empty rather than a made-up 0.
      if (run.loop.count === undefined || run.loop.count > 0) {
        run.loopMax = ms(run.loop.max);
        run.loopP99 = ms(run.loop.percentile(99));
      }
    } catch {
      // measuring only
    }
  }

  /** The CSV row for a finished dictation. */
  row(run: Run, clock: ClockSync | null): string {
    const offset = clock ? clock.offset : this.deps.timeOrigin;
    const paint = new Map<Stage, number>();
    for (const [kind, epoch] of run.paints) paint.set(`pill_paint_${kind}`, epoch - offset);
    const cell = (s: Stage) => {
      const at = run.marks.get(s) ?? paint.get(s);
      return at === undefined ? '' : fmt(at - run.t0);
    };
    const cells = [
      String(run.id),
      run.startedAt,
      run.outcome ?? '',
      run.slim ? 'on' : 'off',
      ...STAGES.map(cell),
      fmt(run.audioMs),
      fmt(run.loopMax),
      fmt(run.loopP99),
      run.ipc ? String(run.ipc[0]) : '',
      run.ipc ? String(run.ipc[1]) : '',
      run.paints.size === 0 ? '' : clock ? 'handshake' : 'timeOrigin',
      run.paints.size === 0 || !clock ? '' : fmt(clock.rttMs),
      ...whisperCells(run.engine, (n) => (n === undefined ? '' : String(n))),
      run.exp,
      ...LATE_STAGES.map(cell),
    ];
    return cells.join(',');
  }

  private async flush(run: Run): Promise<void> {
    this.runs.delete(run.id);
    if (run.engine) this.whisper.close(run.engine);
    for (let i = this.paintQueue.length - 1; i >= 0; i--) if (this.paintQueue[i].id === run.id) this.paintQueue.splice(i, 1);
    let clock: ClockSync | null = null;
    if (run.paints.size > 0 && this.clockSync) {
      try {
        clock = await this.clockSync();
      } catch {
        clock = null;
      }
    }
    const line = this.row(run, clock);
    this.writing = this.writing.then(async () => {
      try {
        if (!this.headerChecked) {
          this.headerChecked = true;
          if (!(await this.deps.hasContent(this.deps.file))) await this.deps.append(this.deps.file, `${CSV_HEADER}\n`);
        }
        await this.deps.append(this.deps.file, `${line}\n`);
      } catch (err) {
        if (!this.warned) console.warn(`[stages] could not write ${this.deps.file}: ${err instanceof Error ? err.message : String(err)}`);
        this.warned = true;
      }
    });
    await this.writing;
  }
}

/** The real recorder, made only when UPDRAFT_STAGE_CSV is set. */
export function createStageRecorder(file: string): StageRecorder {
  return new StageRecorder({
    file,
    now: () => performance.now(),
    timeOrigin: performance.timeOrigin,
    wallClock: () => Date.now(),
    append: (f, text) => appendFile(f, text, 'utf8'),
    hasContent: (f) => stat(f).then((s) => s.size > 0, () => false),
    loopMonitor: () => monitorEventLoopDelay({ resolution: 1 }),
    later: (fn, wait) => void setTimeout(fn, wait).unref(),
  });
}

const csvFile = process.env[STAGE_CSV_ENV];
/** Null unless UPDRAFT_STAGE_CSV is set: then every `stages?.` call is a single null check. */
export const stages: StageRecorder | null = csvFile ? createStageRecorder(csvFile) : null;
if (stages) console.log(`[stages] stage timing on: appending to ${stages.file}`);
