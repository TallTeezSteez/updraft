import type { LiveLine } from '../../shared/meetings';
import { encodeWav } from '../wav';
import type { MeetingEngine } from './controller';

/** Cut a piece once it's at least this long, at the next quiet moment... */
const MIN_PIECE_SECONDS = 4;
/** ...or at this length even if nobody pauses. */
const MAX_PIECE_SECONDS = 8;
/** A 100 ms chunk quieter than this counts as a pause (about -34 dBFS). */
const PAUSE_PEAK = 0.02;
/** Pieces quieter than this throughout (about -60 dBFS) have no speech and aren't sent. */
const SILENCE_PEAK = 0.001;
/** If this many pieces are waiting, the oldest is dropped so lines never fall far behind. */
const MAX_BACKLOG = 6;

type LiveTrack = 'you' | 'them';

interface Piece {
  track: LiveTrack;
  offset: number;
  pcm: Buffer;
  peak: number;
}

export interface LiveTranscriberDeps {
  /** A low-priority speech engine just for live lines (gap-report test 11: 2 threads keep up on this PC). */
  createEngine(): MeetingEngine;
  /** New lines for the meeting being recorded. */
  onLines(id: string, lines: LiveLine[]): void;
}

/**
 * Live preview of a meeting while it records: each track is cut into short pieces at natural pauses and
 * transcribed on this PC, one piece at a time. The saved transcript is still made after the meeting, at full
 * quality; these lines only show in the meeting note. Any failure here only stops the preview, never the recording.
 */
export class LiveTranscriber {
  private id: string | null = null;
  private sampleRate = 16_000;
  private engine: MeetingEngine | null = null;
  private buffers: Record<LiveTrack, { chunks: Buffer[]; bytes: number; peak: number; offset: number }> = this.emptyBuffers(0);
  private queue: Piece[] = [];
  private running = false;
  private failed = false;
  private lines: LiveLine[] = [];
  /** Pieces dropped because the engine fell behind (shown as a gap). */
  dropped = 0;

  constructor(private readonly deps: LiveTranscriberDeps) {}

  /** `offsetSeconds`: where this part of the meeting starts (after a Resume, the length so far). */
  start(id: string, sampleRate: number, offsetSeconds = 0): void {
    if (this.id !== id) this.lines = [];
    this.id = id;
    this.sampleRate = sampleRate;
    this.failed = false;
    this.buffers = this.emptyBuffers(offsetSeconds);
    try {
      this.engine ??= this.deps.createEngine();
    } catch (err) {
      this.fail(err);
    }
  }

  /** Called with every 100 ms chunk the recorder writes. */
  chunk(track: string, pcm: Buffer, peak: number): void {
    if (!this.id || this.failed || (track !== 'you' && track !== 'them')) return;
    const b = this.buffers[track];
    b.chunks.push(pcm);
    b.bytes += pcm.length;
    b.peak = Math.max(b.peak, peak);
    const seconds = b.bytes / 2 / this.sampleRate;
    if ((seconds >= MIN_PIECE_SECONDS && peak < PAUSE_PEAK) || seconds >= MAX_PIECE_SECONDS) this.cut(track);
  }

  /** Recording stopped (or paused): send what's left, then stop the engine once it's done. */
  async stop(): Promise<void> {
    if (!this.id) return;
    this.cut('you');
    this.cut('them');
    const id = this.id;
    await this.drain();
    if (this.id === id) this.id = null;
    const engine = this.engine;
    this.engine = null;
    await engine?.stop().catch(() => {});
  }

  /** Everything heard so far for a meeting (for a meeting note opened part way through). */
  linesFor(id: string): LiveLine[] {
    return this.id === id || this.lines.some((l) => l.id === id) ? this.lines.filter((l) => l.id === id) : [];
  }

  private emptyBuffers(offset: number) {
    return { you: { chunks: [], bytes: 0, peak: 0, offset }, them: { chunks: [], bytes: 0, peak: 0, offset } };
  }

  private cut(track: LiveTrack): void {
    const b = this.buffers[track];
    if (!b.bytes) return;
    const piece: Piece = { track, offset: b.offset, pcm: Buffer.concat(b.chunks, b.bytes), peak: b.peak };
    this.buffers[track] = { chunks: [], bytes: 0, peak: 0, offset: b.offset + b.bytes / 2 / this.sampleRate };
    if (piece.peak < SILENCE_PEAK || piece.pcm.length < this.sampleRate) return; // silent, or under half a second
    this.queue.push(piece);
    while (this.queue.length > MAX_BACKLOG) {
      this.queue.shift();
      this.dropped++;
    }
    void this.run();
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length && !this.failed && this.engine && this.id) {
        const piece = this.queue.shift()!;
        const id = this.id;
        const { segments } = await this.engine.transcribeSegments(encodeWav(piece.pcm, this.sampleRate));
        const lines = segments
          .map((s) => ({ id, track: piece.track, start: piece.offset + s.start, end: piece.offset + s.end, text: s.text.trim() }))
          .filter((l) => l.text && !/^\[.*\]$|^\(.*\)$/.test(l.text)); // drop "[BLANK_AUDIO]"-style markers
        if (!lines.length) continue;
        this.lines.push(...lines);
        this.deps.onLines(id, lines);
      }
    } catch (err) {
      this.fail(err);
    } finally {
      this.running = false;
    }
  }

  private async drain(): Promise<void> {
    for (let i = 0; i < 600 && (this.running || (this.queue.length && !this.failed)); i++) {
      if (!this.running) void this.run();
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  private fail(err: unknown): void {
    this.failed = true;
    this.queue = [];
    console.warn(`[meetings] live transcript stopped: ${err instanceof Error ? err.message : String(err)}`);
  }
}
