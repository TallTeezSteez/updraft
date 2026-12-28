import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type {
  JobState,
  MeetingMeta,
  MeetingRecorderOptions,
  MeetingRecorderStarted,
  MeetingsState,
  TrackId,
} from '../../shared/meetings';
import type { MeetingAudioRetention, Settings } from '../../shared/settings';
import type { ImportedAudio } from './audio-import';
import {
  AUDIO_DIR,
  createImportedMeeting,
  createMeeting,
  deleteAudio,
  deleteMeeting,
  isImportedFileName,
  listMeetings,
  META_FILE,
  NOTES_FILE,
  readMeta,
  renameMeeting,
  retitleMeeting,
  setMeetingGroup,
  TRANSCRIPT_FILE,
  updateMeta,
} from './library';
import { clock, isRoomRecording, notesMarkdown, transcriptMarkdown, transcriptRows } from './markdown';
import { countExpiredAudio, sweepMeetingAudio, writeTimedTranscript } from './playback';
import { describeNotesError, type NotesGenerator } from './notes';
import { chunkPcmBytes, listChunks, TrackWriter, trackSeconds } from './track-writer';
import { assignSpeakers, speakerCuts, splitTrack, type SpeakerSegment, type SpeakerSeparator } from './speakers';
import { clearProgress, type SegmentTranscriber, transcribeMeeting } from './transcriber';

const TRACKS: TrackId[] = ['you', 'them', 'room'];
const PROGRESS_EVERY_MS = 500;
const AUDIO_STOP_TIMEOUT_MS = 5000;

/** What the controller tells the live preview (LiveTranscriber). */
export interface LiveHooks {
  start(id: string, sampleRate: number, offsetSeconds: number): void;
  chunk(track: TrackId, pcm: Buffer, peak: number): void;
  stop(): Promise<void>;
}

/** Captures the mic and the computer's audio; implemented by the hidden meeting recorder window. */
export interface MeetingAudioSource {
  start(
    options: MeetingRecorderOptions,
    onChunk: (track: TrackId, pcm: Buffer, peak: number) => void,
    onWarning: (message: string) => void,
  ): Promise<MeetingRecorderStarted>;
  stop(): Promise<void>;
}

/** A speech engine for meetings, started on demand and stopped when the queue is empty. */
export interface MeetingEngine extends SegmentTranscriber {
  stop(): Promise<void>;
}

/** A calendar event that matched a recording: its name and the invited people's names (never emails). */
export interface CalendarMatch {
  title: string;
  attendees: string[];
  source: 'google' | 'microsoft';
}

/** Runs after a meeting is fully saved. The place to add cloud-folder sync, Tagged, etc. */
export interface MeetingSavedHook {
  name: string;
  onSaved(folder: string, meta: MeetingMeta): Promise<void>;
}

/** Turns an imported recording into the meeting's "room" audio chunks (ffmpeg in the app). */
export type ImportConverter = (
  input: string,
  audioDir: string,
  opts: { sampleRate: number; onProgress?: (fraction: number) => void },
) => Promise<ImportedAudio>;

export interface MeetingControllerDeps {
  audio: MeetingAudioSource;
  createEngine(): MeetingEngine;
  convertImport: ImportConverter;
  notes: NotesGenerator;
  settings(): Settings;
  /** The meetings folder. */
  root(): string;
  /** The cloud service that syncs a folder, or null; shown as a warning. */
  syncedBy?(dir: string): string | null;
  systemAudio: boolean;
  hooks?: MeetingSavedHook[];
  /** Speaker labels' engine (Settings → Meetings → Speaker labels), or null when its model isn't installed. */
  speakers?(): SpeakerSeparator | null;
  /**
   * "Started by mistake?": a recording shorter than this waits for Keep or Discard before it's transcribed.
   * Off when unset.
   */
  askIfShorterThanMs?: number;
  /** With no answer by then, a short recording is kept (default 2 minutes). */
  mistakeTimeoutMs?: number;
  /** After Stop in the meeting note, how long Resume stays possible before transcription starts (default 60 s). */
  resumeWindowMs?: number;
  /**
   * Calendar names (Settings › Connectors, off by default): the calendar event at the time of this recording, or null
   * (switch off, no account, nothing found). Called once, before transcription, only for a meeting still on its
   * automatic name. Must not throw for long: it has its own time limit.
   */
  calendarName?(meta: MeetingMeta): Promise<CalendarMatch | null>;
  /** The live preview, if it's on for this recording. It only ever reads the audio; it can't affect the recording. */
  live?(): LiveHooks | null;
  onState(state: MeetingsState): void;
  onListChanged(): void;
}

interface ActiveRecording {
  folder: string;
  startedAt: Date;
  sampleRate: number;
  writers: Partial<Record<TrackId, TrackWriter>>;
  levels: Record<'you' | 'them', number>;
  warning: string | null;
  stopping: boolean;
  /** Carries on a meeting stopped from the meeting note. */
  resumed: boolean;
  live: LiveHooks | null;
}

interface Paused {
  folder: string;
  title: string;
  durationMs: number;
  until: number;
  timer: NodeJS.Timeout;
}

interface PendingMistake {
  folder: string;
  title: string;
  durationMs: number;
  timer: NodeJS.Timeout;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Meeting recording, start to finish:
 *   start -> audio streams to disk in chunks -> stop -> queued -> transcribed (local Whisper)
 *   -> transcript.md + transcript.json (exact line times) -> raw audio kept for "Keep meeting audio" (deleted now
 *   if Never; sweepAudio() deletes it once it expires) -> notes.md (Claude) -> done
 * Jobs run one at a time in the background. Dictation is separate and keeps working throughout.
 */
export class MeetingController {
  private recording: ActiveRecording | null = null;
  private starting = false;
  private queue: Promise<void> = Promise.resolve();
  private queued = new Set<string>();
  private job: JobState | null = null;
  private engine: MeetingEngine | null = null;
  private ticker: NodeJS.Timeout | null = null;
  private mistake: PendingMistake | null = null;
  private paused: Paused | null = null;
  /** Folder renames (old name -> new), so the meeting note can keep saving after a meeting is retitled. */
  private readonly renames = new Map<string, string>();

  constructor(private readonly deps: MeetingControllerDeps) {}

  /** Meetings the pipeline is using right now (folder names): their audio is never swept. */
  private busyIds(): Set<string> {
    const busy = new Set<string>([...this.queued].map((f) => path.basename(f)));
    for (const f of [this.recording?.folder, this.mistake?.folder, this.paused?.folder]) if (f) busy.add(path.basename(f));
    return busy;
  }

  /** Deletes meeting audio past "Keep meeting audio" (transcripts stay). Returns how many meetings lost theirs. */
  sweepAudio(now = Date.now()): number {
    const removed = sweepMeetingAudio(this.deps.root(), this.deps.settings().meetingAudioRetention, now, this.busyIds());
    if (removed) this.deps.onListChanged();
    return removed;
  }

  /** How many meetings would lose their audio right now with this choice (asked before the setting changes). */
  countExpiredAudio(retention: MeetingAudioRetention, now = Date.now()): number {
    return countExpiredAudio(this.deps.root(), retention, now, this.busyIds());
  }

  get isRecording(): boolean {
    return this.recording !== null || this.starting;
  }

  /** Stopped from the meeting note and can still be resumed (isRecording is false meanwhile). */
  get isPaused(): boolean {
    return this.paused !== null;
  }

  get state(): MeetingsState {
    const r = this.recording;
    return {
      recording: r
        ? {
            id: path.basename(r.folder),
            title: readMetaSafe(r.folder)?.title ?? 'Meeting',
            startedAt: r.startedAt.toISOString(),
            elapsedMs: Date.now() - r.startedAt.getTime(),
            levels: { ...r.levels },
            warning: r.warning,
          }
        : null,
      job: this.job,
      queued: Math.max(0, this.queued.size - (this.job ? 1 : 0)),
      folder: this.deps.root(),
      folderSyncedBy: this.deps.syncedBy?.(this.deps.root()) ?? null,
      mistake: this.mistake
        ? { id: path.basename(this.mistake.folder), title: this.mistake.title, durationMs: this.mistake.durationMs }
        : null,
      paused: this.paused
        ? { id: path.basename(this.paused.folder), title: this.paused.title, durationMs: this.paused.durationMs, resumeUntil: this.paused.until }
        : null,
    };
  }

  async toggle(app: string | null = null): Promise<void> {
    if (this.recording) await this.stop();
    else await this.start(app);
  }

  async start(app: string | null, resume?: Paused): Promise<void> {
    if (this.isRecording) return;
    // A new recording means the last short one was wanted after all, and a paused one is finished.
    if (this.mistake) this.keep(path.basename(this.mistake.folder));
    if (this.paused && !resume) this.finishPaused();
    this.starting = true;
    // A resumed meeting's clock carries on from where it stopped.
    const startedAt = resume ? new Date(Date.now() - resume.durationMs) : new Date();
    let folder: string | null = resume?.folder ?? null;
    try {
      folder ??= createMeeting(this.deps.root(), { title: app ? `${app} meeting` : 'Meeting', app, startedAt, sampleRate: 16_000 });
      const rec: ActiveRecording = {
        folder,
        startedAt,
        sampleRate: 16_000,
        writers: {},
        levels: { you: 0, them: 0 },
        warning: null,
        stopping: false,
        resumed: Boolean(resume),
        live: null,
      };
      const audioDir = path.join(folder, AUDIO_DIR);
      const info = await this.deps.audio.start(
        { micDeviceId: this.deps.settings().micDeviceId, systemAudio: this.deps.systemAudio },
        (track, pcm, peak) => {
          const w = rec.writers[track];
          if (!w) return;
          try {
            w.write(pcm);
          } catch (err) {
            // Disk full or the folder vanished: say so on the indicator; keep trying with later chunks.
            rec.warning = `Can't save audio: ${message(err)}`;
          }
          if (track !== 'room' && peak > rec.levels[track]) rec.levels[track] = peak;
          if (rec.live) {
            try {
              rec.live.chunk(track, pcm, peak);
            } catch {
              rec.live = null; // the preview stops; the recording carries on
            }
          }
        },
        (warning) => {
          rec.warning = warning;
          console.warn(`[meetings] ${warning}`);
        },
      );
      rec.sampleRate = info.sampleRate;
      if (resume) {
        const before = readMeta(folder);
        if (before.sampleRate !== info.sampleRate) throw new Error('the microphone changed, so this meeting can\'t be resumed');
        // Carry on after the chunks already saved, and line both tracks up first so You and Them stay in step.
        const bytes = { you: 0, them: 0 };
        for (const t of ['you', 'them'] as const) bytes[t] = listChunks(audioDir, t).reduce((n, f) => n + chunkPcmBytes(f), 0);
        const longest = Math.max(bytes.you, bytes.them);
        const tracks: ('you' | 'them')[] = info.systemAudio || bytes.them > 0 ? ['you', 'them'] : ['you'];
        for (const t of tracks) {
          rec.writers[t] = new TrackWriter(audioDir, t, info.sampleRate, 300, listChunks(audioDir, t).length);
          if (longest > bytes[t]) rec.writers[t]!.write(Buffer.alloc(longest - bytes[t]));
        }
        updateMeta(folder, { status: 'recording', endedAt: null, tracks: { you: true, them: Boolean(before.tracks.them) || info.systemAudio } });
      } else {
        rec.writers.you = new TrackWriter(audioDir, 'you', info.sampleRate);
        if (info.systemAudio) rec.writers.them = new TrackWriter(audioDir, 'them', info.sampleRate);
        updateMeta(folder, { sampleRate: info.sampleRate, tracks: { you: true, them: info.systemAudio }, micLabel: info.micLabel });
      }
      rec.warning = info.warning;
      this.recording = rec;
      try {
        rec.live = this.deps.live?.() ?? null;
        rec.live?.start(path.basename(folder), info.sampleRate, resume ? resume.durationMs / 1000 : 0);
      } catch (err) {
        rec.live = null;
        console.warn(`[meetings] live transcript unavailable: ${message(err)}`);
      }
      console.log(
        `[meetings] recording to ${folder} (mic: ${info.micLabel}; computer audio: ${info.systemAudio ? 'yes' : `no - ${info.warning}`})`,
      );
      this.ticker = setInterval(() => this.emitRecording(), 1000);
    } catch (err) {
      console.error(`[meetings] could not ${resume ? 'resume' : 'start'} recording: ${message(err)}`);
      if (resume) {
        // Never lose the part already recorded: transcribe it as it is.
        updateMeta(resume.folder, { status: 'recorded' });
        this.enqueue(resume.folder);
      } else if (folder) rmSync(folder, { recursive: true, force: true }); // nothing was recorded into it
      throw err;
    } finally {
      this.starting = false;
      this.emit();
      this.deps.onListChanged();
    }
  }

  async stop(): Promise<void> {
    const rec = this.recording;
    if (!rec || rec.stopping) return;
    rec.stopping = true;
    const durationMs = await this.finishRecording(rec);
    this.recording = null;
    this.afterStop(rec.folder, durationMs, rec.resumed);
    this.emit();
    this.deps.onListChanged();
  }

  /**
   * Stop from the meeting note: the recording is saved, and for a short while (default 60 s) it can be resumed
   * into the same meeting. Then, or on Finish now, it's transcribed as usual. Other ways of stopping (hotkey,
   * meeting bar, tray) don't pause.
   */
  async pause(): Promise<void> {
    const rec = this.recording;
    if (!rec || rec.stopping) return;
    rec.stopping = true;
    const durationMs = await this.finishRecording(rec);
    this.recording = null;
    const until = Date.now() + (this.deps.resumeWindowMs ?? 60_000);
    const timer = setTimeout(() => this.finishPaused(), until - Date.now());
    this.paused = { folder: rec.folder, title: readMetaSafe(rec.folder)?.title ?? 'Meeting', durationMs, until, timer };
    console.log(`[meetings] paused after ${clock(durationMs / 1000)}; can be resumed for ${Math.round((until - Date.now()) / 1000)} s`);
    this.emit();
    this.deps.onListChanged();
  }

  /** Carries on recording a paused meeting into the same folder. */
  async resume(): Promise<void> {
    const p = this.paused;
    if (!p) throw new Error('This meeting has already gone to be transcribed, so it can\'t be resumed.');
    clearTimeout(p.timer);
    this.paused = null;
    console.log('[meetings] resuming');
    await this.start(readMetaSafe(p.folder)?.app ?? null, p);
  }

  /** Ends the pause: the meeting is transcribed now. */
  finishPaused(): void {
    const p = this.paused;
    if (!p) return;
    clearTimeout(p.timer);
    this.paused = null;
    this.afterStop(p.folder, p.durationMs, false);
    this.emit();
    this.deps.onListChanged();
  }

  /** The id a meeting has now, after any renames since `id` was handed out. */
  currentId(id: string): string {
    let current = id;
    for (let i = 0; i < 10 && this.renames.has(current); i++) current = this.renames.get(current)!;
    return current;
  }

  /** After a recording stops: ask about a very short one, otherwise queue it for transcription. */
  private afterStop(folder: string, durationMs: number, resumed: boolean): void {
    const askBelow = this.deps.askIfShorterThanMs;
    if (askBelow && durationMs < askBelow && !resumed) {
      // Hold it back from transcription until the user says Keep or Discard (or doesn't answer).
      const timer = setTimeout(() => this.keep(path.basename(folder)), this.deps.mistakeTimeoutMs ?? 120_000);
      this.mistake = { folder, title: readMetaSafe(folder)?.title ?? 'Meeting', durationMs, timer };
      console.log(`[meetings] short recording (${clock(durationMs / 1000)}); asking whether it was started by mistake`);
    } else {
      this.enqueue(folder);
    }
  }

  /** "Started by mistake?" answered Keep (or not answered in time): transcribe it as usual. */
  keep(id: string): void {
    const m = this.mistake;
    if (!m || path.basename(m.folder) !== id) return;
    clearTimeout(m.timer);
    this.mistake = null;
    this.enqueue(m.folder);
    this.emit();
    this.deps.onListChanged();
  }

  /** "Started by mistake?" answered Discard: the short recording's folder is removed. */
  discard(id: string): void {
    const m = this.mistake;
    if (!m || path.basename(m.folder) !== id) return;
    clearTimeout(m.timer);
    this.mistake = null;
    deleteMeeting(m.folder);
    console.log('[meetings] short recording discarded');
    this.emit();
    this.deps.onListChanged();
  }

  /** Recording, waiting, being processed, or waiting for Keep or Discard: not safe to rename or delete. */
  isBusy(id: string): boolean {
    const folder = path.join(this.deps.root(), id);
    if (this.recording && path.basename(this.recording.folder) === id) return true;
    if (this.mistake && path.basename(this.mistake.folder) === id) return true;
    if (this.paused && path.basename(this.paused.folder) === id) return true;
    return this.queued.has(folder);
  }

  /** Renames a meeting that isn't busy; returns its new id (folder name). */
  rename(id: string, title: string): string {
    if (this.isBusy(id)) throw new Error('Wait until this meeting has finished processing, then rename it.');
    const folder = renameMeeting(path.join(this.deps.root(), id), title);
    if (path.basename(folder) !== id) this.renames.set(id, path.basename(folder));
    this.deps.onListChanged();
    return path.basename(folder);
  }

  /**
   * Deletes a meeting that isn't busy, folder and all. If its folder is already gone (deleted in File Explorer),
   * there's nothing left to delete: the list just refreshes, with no error.
   */
  remove(id: string): void {
    if (this.isBusy(id)) throw new Error("This meeting is still being recorded or processed, so it can't be deleted yet.");
    const folder = path.join(this.deps.root(), this.currentId(id));
    if (!existsSync(folder) || !existsSync(path.join(folder, META_FILE))) {
      console.log('[meetings] meeting was already gone from the meetings folder; removed from the list');
    } else {
      deleteMeeting(folder);
      console.log('[meetings] meeting deleted');
    }
    this.deps.onListChanged();
  }

  /** Files a meeting under a group. Only meeting.json changes, so it's safe at any time. */
  setGroup(id: string, group: string | null): void {
    setMeetingGroup(path.join(this.deps.root(), id), group);
    this.deps.onListChanged();
  }

  /**
   * Adds a recording made elsewhere (e.g. an in-person meeting on a phone) and queues it for
   * transcription. `move` takes the file (a phone upload); otherwise it's copied and left alone.
   */
  importRecording(file: string, opts: { move: boolean; recordedAt?: Date | null; title?: string }): string {
    const folder = createImportedMeeting(this.deps.root(), {
      file,
      move: opts.move,
      title: opts.title?.trim() || 'In-person meeting',
      startedAt: opts.recordedAt ?? new Date(),
      sampleRate: 16_000,
    });
    console.log(`[meetings] imported ${path.basename(file)} as ${path.basename(folder)}`);
    this.enqueue(folder);
    this.deps.onListChanged();
    return folder;
  }

  /** Re-run whatever failed: transcription (audio was kept) or notes (transcript was kept). */
  retry(id: string): void {
    const folder = path.join(this.deps.root(), id);
    const meta = readMeta(folder);
    if (meta.status === 'transcription-failed' || meta.status === 'notes-failed' || meta.status === 'recorded') this.enqueue(folder);
  }

  /**
   * At startup: finish meetings interrupted by a crash or a quit. A meeting still marked "recording"
   * keeps everything written up to the crash and is transcribed; half-done jobs resume.
   */
  recover(): void {
    for (const item of listMeetings(this.deps.root())) {
      const folder = path.join(this.deps.root(), item.id);
      if (item.status === 'recording') {
        const meta = readMeta(folder);
        const tracks = { you: listChunks(path.join(folder, AUDIO_DIR), 'you').length > 0, them: listChunks(path.join(folder, AUDIO_DIR), 'them').length > 0 };
        const seconds = Math.max(...TRACKS.map((t) => trackSeconds(path.join(folder, AUDIO_DIR), t, meta.sampleRate)));
        updateMeta(folder, { status: 'recorded', recovered: true, endedAt: new Date().toISOString(), durationMs: Math.round(seconds * 1000), tracks });
        console.log(`[meetings] recovered "${item.title}" (${clock(seconds)} of audio) after an unexpected stop`);
        this.enqueue(folder);
      } else if (item.status === 'recorded' || item.status === 'transcribing' || item.status === 'notes') {
        this.enqueue(folder);
      }
    }
    this.deps.onListChanged();
  }

  /** On quit: save the recording in progress (it's transcribed at next start) and stop the engine. */
  async shutdown(): Promise<void> {
    // A short recording nobody answered for stays "recorded" and is transcribed at the next start.
    if (this.mistake) clearTimeout(this.mistake.timer);
    this.mistake = null;
    // A paused meeting is already saved as "recorded" and is transcribed at the next start.
    if (this.paused) clearTimeout(this.paused.timer);
    this.paused = null;
    const rec = this.recording;
    if (rec && !rec.stopping) {
      rec.stopping = true;
      await this.finishRecording(rec);
      this.recording = null;
    }
    await this.engine?.stop().catch(() => {});
  }

  private async finishRecording(rec: ActiveRecording): Promise<number> {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    // The preview finishes its last lines in the background; stopping never waits for it.
    const live = rec.live;
    rec.live = null;
    void live?.stop().catch(() => {});
    await Promise.race([
      this.deps.audio.stop().catch((err) => console.warn(`[meetings] recorder stop: ${message(err)}`)),
      new Promise((r) => setTimeout(r, AUDIO_STOP_TIMEOUT_MS)),
    ]);
    let bytes = 0;
    for (const w of Object.values(rec.writers)) {
      try {
        w.close();
      } catch (err) {
        console.error(`[meetings] closing audio: ${message(err)}`);
      }
      bytes = Math.max(bytes, w.bytes);
    }
    // A resumed meeting's length is everything on disk, before and after the pause.
    const durationMs = rec.resumed
      ? Math.round(Math.max(...TRACKS.map((t) => trackSeconds(path.join(rec.folder, AUDIO_DIR), t, rec.sampleRate))) * 1000)
      : Math.round((bytes / 2 / rec.sampleRate) * 1000);
    updateMeta(rec.folder, { status: 'recorded', endedAt: new Date().toISOString(), durationMs });
    console.log(`[meetings] stopped: ${clock(durationMs / 1000)} recorded`);
    return durationMs;
  }

  private enqueue(folder: string): void {
    if (this.queued.has(folder)) return;
    this.queued.add(folder);
    this.queue = this.queue
      .then(() => this.process(folder))
      .catch((err) => console.error(`[meetings] ${path.basename(folder)}: ${message(err)}`))
      .finally(() => {
        this.queued.delete(folder);
        this.job = null;
        if (this.queued.size === 0) void this.releaseEngine();
        this.emit();
        this.deps.onListChanged();
      });
    this.emit();
  }

  /**
   * Finds who speaks when on the other people's track (calls: the computer's audio; in-person: the one microphone).
   * Null, and a line in the log, when it can't: no model, or an engine error. You always stays You.
   */
  private async separateSpeakers(folder: string, meta: MeetingMeta, tracks: TrackId[]): Promise<{ track: TrackId; segments: SpeakerSegment[] } | null> {
    const track = splitTrack(meta, tracks);
    if (!track) return null;
    const separator = this.deps.speakers?.() ?? null;
    if (!separator) {
      console.warn('[speakers] speaker labels are on but the speaker model is not installed; kept You and Them');
      return null;
    }
    this.setJob({ id: path.basename(folder), title: meta.title, stage: 'transcribing', progress: 0, detail: 'Telling speakers apart on this PC...' });
    try {
      const started = Date.now();
      const segments = await separator.separate(folder, track, meta.sampleRate);
      console.log(`[speakers] ${track}: separated in ${clock((Date.now() - started) / 1000)}`);
      return { track, segments };
    } catch (err) {
      console.warn(`[speakers] speaker labels failed; kept You and Them: ${message(err)}`);
      return null;
    }
  }

  private async releaseEngine(): Promise<void> {
    const engine = this.engine;
    this.engine = null;
    await engine?.stop().catch(() => {});
  }

  private setJob(job: JobState): void {
    this.job = job;
    this.emit();
  }

  private async process(startFolder: string): Promise<void> {
    let folder = startFolder;
    let meta = readMeta(folder);
    const id = () => path.basename(folder);
    const settings = this.deps.settings();

    // Calendar names: once, right after the recording stops, and never over a name you typed.
    if (meta.status === 'recorded' && meta.defaultTitle && meta.calendar === undefined && this.deps.calendarName) {
      this.setJob({ id: id(), title: meta.title, stage: 'transcribing', progress: 0, detail: 'Looking in your calendar...' });
      const match = await this.deps.calendarName(meta).catch((err: unknown) => {
        console.warn(`[calendar] lookup failed; kept "${meta.title}": ${message(err)}`);
        return null;
      });
      const title = match?.title.replace(/\s+/g, ' ').trim().slice(0, 120);
      if (match && title) {
        const oldId = id();
        folder = retitleMeeting(folder, title);
        if (id() !== oldId) this.renames.set(oldId, id());
        meta = updateMeta(folder, { calendar: { source: match.source, attendees: match.attendees.slice(0, 20) } });
        console.log(`[calendar] named a meeting from ${match.source} (${match.attendees.length} invited)`);
        this.deps.onListChanged();
      }
    }

    if (meta.status === 'recorded' || meta.status === 'transcribing' || meta.status === 'transcription-failed') {
      meta = updateMeta(folder, { status: 'transcribing', error: null });
      this.deps.onListChanged();
      this.setJob({ id: id(), title: meta.title, stage: 'transcribing', progress: 0, detail: 'Starting speech engine...' });
      const audioDir = path.join(folder, AUDIO_DIR);
      const started = Date.now();
      try {
        if (meta.importedFile && !meta.converted) meta = await this.convertImported(folder, meta);
        const tracks = TRACKS.filter((t) => listChunks(audioDir, t).length > 0);
        // Speaker labels (off by default): who speaks when on the other people's track, found first so speech is
        // cut where the speaker changes and every line is one person's. Any failure keeps You and Them.
        const voices = settings.meetingSpeakerLabels ? await this.separateSpeakers(folder, meta, tracks) : null;
        this.engine ??= this.deps.createEngine();
        const lines = await transcribeMeeting(folder, {
          sampleRate: meta.sampleRate,
          tracks,
          engine: this.engine,
          cuts: voices ? { [voices.track]: speakerCuts(voices.segments) } : undefined,
          onProgress: (p) =>
            this.setJob({
              id: id(),
              title: meta.title,
              stage: 'transcribing',
              progress: p.total ? p.done / p.total : 1,
              detail: `Transcribing: ${Math.round((p.total ? p.done / p.total : 1) * 100)}%`,
            }),
        });
        // Speaker 1, 2, 3... for the other people; null (You and Them) when fewer than two were found.
        const labeled = voices ? assignSpeakers(lines, voices.track, voices.segments) : null;
        if (voices) console.log(`[speakers] ${voices.track}: ${labeled ? new Set(labeled.map((l) => l.speaker).filter(Boolean)).size : 1} speaker(s)${labeled ? '' : '; kept the usual label'}`);
        meta = updateMeta(folder, { autoSpeakers: labeled && voices ? { track: voices.track, at: new Date().toISOString() } : null });
        const shown = labeled ?? lines;
        writeFileSync(path.join(folder, TRANSCRIPT_FILE), transcriptMarkdown(meta, shown));
        // The same rows with exact times, for the play buttons.
        writeTimedTranscript(folder, transcriptRows(meta, shown));
        clearProgress(folder);
        console.log(`[meetings] transcribed "${meta.title}": ${lines.length} lines in ${clock((Date.now() - started) / 1000)}`);
        if (lines.length === 0) {
          // Keep the audio: an empty result may mean the wrong mic, so nothing is thrown away.
          updateMeta(folder, { status: 'done', error: 'No speech was recognized. The audio was kept.' });
          return;
        }
        // Kept for the play buttons unless "Keep meeting audio" is Never; sweepAudio() deletes it when it expires.
        if (settings.meetingAudioRetention === 'never') deleteAudio(folder);
        meta = updateMeta(folder, { status: 'notes' });
      } catch (err) {
        // Never delete audio here: it's the only copy of the meeting.
        updateMeta(folder, { status: 'transcription-failed', error: `Transcription failed: ${message(err)}` });
        console.error(`[meetings] transcription failed for "${meta.title}"; audio kept: ${message(err)}`);
        return;
      }
    }

    if (meta.status === 'notes' || meta.status === 'notes-failed') {
      if (!settings.meetingNotesEnabled) {
        meta = updateMeta(folder, { status: 'done', error: null });
      } else {
        this.setJob({ id: id(), title: meta.title, stage: 'notes', progress: 0.5, detail: 'Writing notes with Claude...' });
        try {
          const transcript = readFileSync(path.join(folder, TRANSCRIPT_FILE), 'utf8');
          const notes = await this.deps.notes.generate(transcript, {
            title: meta.title,
            startedAt: meta.startedAt,
            app: meta.app,
            vocabulary: settings.vocabulary,
            inPerson: isRoomRecording(meta),
          });
          if (meta.defaultTitle && notes.title) {
            const oldTitle = meta.title;
            const oldId = path.basename(folder);
            folder = retitleMeeting(folder, notes.title);
            if (path.basename(folder) !== oldId) this.renames.set(oldId, path.basename(folder));
            meta = readMeta(folder);
            const transcriptFile = path.join(folder, TRANSCRIPT_FILE);
            writeFileSync(transcriptFile, readFileSync(transcriptFile, 'utf8').replace(`# ${oldTitle}\n`, `# ${meta.title}\n`));
          }
          writeFileSync(path.join(folder, NOTES_FILE), notesMarkdown(meta, notes, this.deps.notes.model));
          meta = updateMeta(folder, { status: 'done', error: null });
          console.log(`[meetings] notes saved for "${meta.title}"`);
        } catch (err) {
          // The transcript is already saved; notes can be retried from the Meetings window.
          const reason = describeNotesError(err, this.deps.notes.model);
          meta = updateMeta(folder, { status: 'notes-failed', error: `Notes not written. ${reason}` });
          console.warn(`[meetings] notes failed for "${meta.title}": ${reason} (${err instanceof Error ? err.message : String(err)})`);
          return;
        }
      }
    }

    if (meta.status === 'done') {
      for (const hook of this.deps.hooks ?? []) {
        await hook.onSaved(folder, meta).catch((err) => console.warn(`[meetings] ${hook.name}: ${message(err)}`));
      }
    }
  }

  /** Turns an imported file into "room" chunks. Partial chunks from an earlier failed try are replaced. */
  private async convertImported(folder: string, meta: MeetingMeta): Promise<MeetingMeta> {
    if (!isImportedFileName(meta.importedFile!)) throw new Error("This meeting's details point to a file outside its folder, so it wasn't read.");
    const audioDir = path.join(folder, AUDIO_DIR);
    for (const f of listChunks(audioDir, 'room')) rmSync(f, { force: true });
    let last = 0;
    const result = await this.deps.convertImport(path.join(audioDir, meta.importedFile!), audioDir, {
      sampleRate: meta.sampleRate,
      onProgress: (fraction) => {
        if (Date.now() - last < PROGRESS_EVERY_MS) return;
        last = Date.now();
        this.setJob({ id: path.basename(folder), title: meta.title, stage: 'transcribing', progress: 0, detail: `Reading audio file: ${Math.round(fraction * 100)}%` });
      },
    });
    console.log(`[meetings] read ${meta.importedFile}: ${clock(result.seconds)} of audio`);
    return updateMeta(folder, {
      converted: true,
      durationMs: Math.round(result.seconds * 1000),
      endedAt: new Date((result.recordedAt ?? new Date(meta.startedAt)).getTime() + result.seconds * 1000).toISOString(),
      ...(result.recordedAt ? { startedAt: result.recordedAt.toISOString() } : {}),
    });
  }

  private emitRecording(): void {
    this.emit();
    if (this.recording) this.recording.levels = { you: 0, them: 0 };
  }

  private emit(): void {
    this.deps.onState(this.state);
  }
}

function readMetaSafe(folder: string): MeetingMeta | null {
  try {
    return readMeta(folder);
  } catch {
    return null;
  }
}
