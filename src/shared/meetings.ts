// Meeting recordings: types shared by the main process and the meeting windows.
import type { MeetingAudioRetention } from './settings.js';

/**
 * "you" is the microphone; "them" is everything the computer plays (the other people).
 * "room" is an imported recording (e.g. an in-person meeting on a phone): everyone on one microphone.
 */
export type TrackId = 'you' | 'them' | 'room';
export const TRACK_LABELS: Record<TrackId, string> = { you: 'You', them: 'Them', room: 'Room' };

/**
 * recording -> recorded -> transcribing -> notes -> done
 * A failure stops the pipeline at transcription-failed (audio kept) or notes-failed (transcript kept);
 * both can be retried from the Meetings window.
 */
type MeetingStatus =
  | 'recording'
  | 'recorded'
  | 'transcribing'
  | 'transcription-failed'
  | 'notes'
  | 'notes-failed'
  | 'done';

/** Saved as meeting.json in each meeting's folder. */
export interface MeetingMeta {
  version: 1;
  title: string;
  /** True until the title comes from the notes (or the user). */
  defaultTitle: boolean;
  /** Meeting app that triggered the recording ("Teams", "Zoom"), or null when started by hand. */
  app: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number;
  sampleRate: number;
  status: MeetingStatus;
  error: string | null;
  /** The app stopped unexpectedly while this meeting was recording; audio up to that point was kept. */
  recovered: boolean;
  audioDeleted: boolean;
  /** Which tracks were captured. "them" is false when the computer's audio couldn't be captured. */
  tracks: Partial<Record<TrackId, boolean>>;
  micLabel: string | null;
  /** Set for imported recordings: the original file, kept in audio/ until the transcript is saved. */
  importedFile?: string | null;
  /** The imported file has been turned into audio chunks. */
  converted?: boolean;
  /**
   * The group it's shown under on the Meetings page (a job, team or project), or null. Only a label:
   * the meeting's folder on disk never moves.
   */
  group?: string | null;
  /** Names typed for "You" and "Them" in the meeting note. Only shown in the app; the files keep You and Them. */
  speakers?: SpeakerNames;
  /**
   * Set when Settings → Meetings → Speaker labels split a track into Speaker 1, 2, 3...: which track, and when.
   * Only the labels on each line are kept (in transcript.json and transcript.md); no voice fingerprint is saved.
   */
  autoSpeakers?: { track: TrackId; at: string } | null;
  /**
   * Set when Calendar names (Settings › Connectors) named this meeting from a calendar event: which account, and the
   * invited people's names (names only, never emails).
   */
  calendar?: { source: 'google' | 'microsoft'; attendees: string[] } | null;
}

export interface SpeakerNames {
  you?: string;
  them?: string;
  /** Names typed for automatic speakers, by key ("S1" is Speaker 1). Only shown in the app. */
  others?: Record<string, string>;
}

/** "S2" -> "Speaker 2": how an automatic speaker is written in transcript.md. */
export function autoSpeakerLabel(key: string): string {
  const m = /^S(\d{1,2})$/.exec(key);
  return m ? `Speaker ${Number(m[1])}` : key;
}

/** "Speaker 2" (or "S2") -> "S2"; null for You, Them and anything else. */
export function autoSpeakerKey(label: string): string | null {
  const m = /^(?:Speaker |S)(\d{1,2})$/.exec(label.trim());
  return m && Number(m[1]) > 0 ? `S${Number(m[1])}` : null;
}

/** The label a line shows: the name you typed, or You / Them / Speaker 1... */
export function speakerLabel(track: string, names: SpeakerNames | undefined): string {
  if (track === 'you' || track === 'You') return names?.you?.trim() || 'You';
  if (track === 'them' || track === 'Them') return names?.them?.trim() || 'Them';
  const key = autoSpeakerKey(track);
  if (key) return names?.others?.[key]?.trim() || autoSpeakerLabel(key);
  return track;
}

/** A transcript line with its exact time on its own track (seconds from the start of the meeting). */
export interface TimedRow {
  track: TrackId;
  start: number;
  end: number;
  text: string;
  /**
   * The automatic speaker ("S1", "S2"...) when Speaker labels split this track; absent otherwise (the line is
   * You, Them, or an unlabeled in-person line). Play still uses `track`, so it plays the same audio either way.
   */
  speaker?: string;
}

/** A change to the automatic speaker labels of one meeting. */
export type SpeakerEdit =
  | { kind: 'rename'; speaker: string; name: string }
  /** Every line of `from` becomes `into`. */
  | { kind: 'merge'; from: string; into: string }
  /** One line (its index in transcript.json) moves to another speaker, or to a new one ("new"). */
  | { kind: 'move'; index: number; to: string };

/** Shown wherever automatic speaker labels appear. */
export const AUTO_SPEAKERS_NOTE = 'Speaker labels are automatic and can be wrong. Click a name to rename it, merge it with another, or move a line.';

/** transcript.json: the rows of transcript.md, in the same order, with exact times. */
export interface TimedTranscript {
  version: 1;
  rows: TimedRow[];
}

export interface MeetingListItem {
  /** Folder name; unique within the meetings folder. */
  id: string;
  title: string;
  app: string | null;
  startedAt: string;
  durationMs: number;
  status: MeetingStatus;
  error: string | null;
  recovered: boolean;
  hasTranscript: boolean;
  hasNotes: boolean;
  hasAudio: boolean;
  /** Lines have exact times (transcript.json). Older meetings don't, and show no play buttons. */
  hasTimedTranscript: boolean;
  /** When the kept audio is due to be deleted (ISO), or null when there's none or it's kept with no end date. */
  audioExpiresAt: string | null;
  /** The group it's filed under on the Meetings page, or null. */
  group: string | null;
  speakers: SpeakerNames;
  /** Imported or phone recording: one microphone, so no You / Them. */
  inPerson: boolean;
  /** Its transcript has automatic Speaker 1, 2, 3... labels (which can be wrong, and can be fixed). */
  autoSpeakers: boolean;
}

/** A line of the live preview, heard while the meeting records. */
export interface LiveLine {
  /** The meeting it belongs to. */
  id: string;
  track: 'you' | 'them';
  /** Seconds from the start of the meeting. */
  start: number;
  end: number;
  text: string;
}

/** The recorder writes audio to disk about once a second; a live line is playable once this far behind. */
const LIVE_SAVE_LAG_SECONDS = 1.5;

/**
 * Whether a live line's audio is already on disk. `recordedSeconds`: how long the meeting has been recording, or
 * null when it isn't recording any more (paused or stopped: everything is saved).
 */
export function liveLineReady(line: Pick<LiveLine, 'end'>, recordedSeconds: number | null): boolean {
  return recordedSeconds === null || line.end + 0.25 + LIVE_SAVE_LAG_SECONDS <= recordedSeconds;
}

export type AskResult = { ok: true; answer: string } | { ok: false; error: string };

/** Stopped from the meeting note: it can be resumed until `resumeUntil`, then it's transcribed. */
interface PausedState {
  id: string;
  title: string;
  durationMs: number;
  /** Epoch ms. */
  resumeUntil: number;
}

/** A recording so short it may have been started by mistake: Keep or Discard before it's transcribed. */
interface MistakeState {
  id: string;
  title: string;
  durationMs: number;
}

interface RecordingState {
  id: string;
  title: string;
  startedAt: string;
  elapsedMs: number;
  /** Peak levels in [0, 1] over the last second. */
  levels: Record<'you' | 'them', number>;
  /** Shown under the indicator, e.g. "Computer audio unavailable". */
  warning: string | null;
}

export interface JobState {
  id: string;
  title: string;
  stage: 'transcribing' | 'notes';
  /** 0..1 */
  progress: number;
  detail: string;
}

export interface MeetingsState {
  recording: RecordingState | null;
  job: JobState | null;
  /** Meetings waiting behind the current job. */
  queued: number;
  folder: string;
  /** The cloud service that syncs `folder` (e.g. OneDrive), or null if it stays on this PC. */
  folderSyncedBy: string | null;
  /** A very short recording waiting for Keep or Discard, or null. */
  mistake: MistakeState | null;
  /** Stopped from the meeting note and waiting a moment in case you resume, or null. */
  paused: PausedState | null;
}

/** The "From iPhone" page served on the local network while the user has it open. */
export interface PhoneUploadState {
  active: boolean;
  /** Address to open on the phone, e.g. http://192.168.1.20:51234/u/<token>. */
  url: string | null;
  /** QR code for `url`, as SVG markup. */
  qrSvg: string | null;
  /** Other addresses of this PC, in case the phone is on a different network adapter's subnet. */
  otherUrls: string[];
  /** Latest thing that happened, e.g. "Receiving New Recording 3.m4a: 40%". */
  status: string | null;
  error: string | null;
}

export type MeetingFile = 'notes' | 'transcript' | 'folder';

export const MeetingsChannel = {
  GetState: 'meetings:getState',
  List: 'meetings:list',
  Toggle: 'meetings:toggle',
  Open: 'meetings:open',
  Read: 'meetings:read',
  Retry: 'meetings:retry',
  OpenFolder: 'meetings:openFolder',
  ImportFile: 'meetings:importFile',
  PhoneStart: 'meetings:phoneStart',
  PhoneStop: 'meetings:phoneStop',
  Rename: 'meetings:rename',
  Delete: 'meetings:delete',
  SetGroup: 'meetings:setGroup',
  Keep: 'meetings:keep',
  Discard: 'meetings:discard',
  Pause: 'meetings:pause',
  Resume: 'meetings:resume',
  FinishPaused: 'meetings:finishPaused',
  ResolveId: 'meetings:resolveId',
  ReadMyNotes: 'meetings:readMyNotes',
  SaveMyNotes: 'meetings:saveMyNotes',
  PopOutNote: 'meetings:popOutNote',
  Ask: 'meetings:ask',
  LiveLines: 'meetings:liveLines',
  ReadTimed: 'meetings:readTimed',
  LineAudio: 'meetings:lineAudio',
  LiveLineAudio: 'meetings:liveLineAudio',
  CountExpiredAudio: 'meetings:countExpiredAudio',
  SetSpeakers: 'meetings:setSpeakers',
  EditSpeakers: 'meetings:editSpeakers',
  Live: 'meetings:live',
  State: 'meetings:state',
  ListChanged: 'meetings:listChanged',
  PhoneState: 'meetings:phoneState',
} as const;

/** Exposed to the main window by its preload script as `window.meetingsApi`. */
export interface MeetingsApi {
  getState(): Promise<MeetingsState>;
  list(): Promise<MeetingListItem[]>;
  /** Start recording, or stop the current recording. */
  toggle(): Promise<void>;
  open(id: string, what: MeetingFile): Promise<void>;
  /** The text of a meeting's transcript.md or notes.md, shown inside the window. */
  read(id: string, what: 'notes' | 'transcript'): Promise<string>;
  retry(id: string): Promise<void>;
  openFolder(): Promise<void>;
  /** Shows a file picker and imports the chosen recordings; resolves with how many were added. */
  importFile(): Promise<number>;
  /** Starts the local upload page for the phone. */
  phoneStart(): Promise<PhoneUploadState>;
  phoneStop(): Promise<void>;
  /** Renames a finished meeting (its folder too); resolves with its new id. */
  rename(id: string, title: string): Promise<string>;
  /** Deletes a finished meeting's folder from this PC. Only called after the user confirms. */
  remove(id: string): Promise<void>;
  /** Files a meeting under a group on the Meetings page (null: no group). */
  setGroup(id: string, group: string | null): Promise<void>;
  /** "Started by mistake?": keep the short recording (it's transcribed) or throw it away. */
  keep(id: string): Promise<void>;
  discard(id: string): Promise<void>;
  /** Stop from the meeting note: saved, and can be resumed for a minute before it's transcribed. */
  pause(): Promise<void>;
  resume(): Promise<void>;
  /** Transcribe a paused meeting now. */
  finishPaused(): Promise<void>;
  /** A meeting's id now (meetings are renamed when their notes are written). */
  resolveId(id: string): Promise<string>;
  /** Your own notes for a meeting (my-notes.md, kept on this PC and never sent anywhere). */
  readMyNotes(id: string): Promise<string>;
  /** Saves them; resolves with the meeting's current id. */
  saveMyNotes(id: string, text: string): Promise<string>;
  /** Opens the meeting note in its own small window. */
  popOutNote(id: string): Promise<void>;
  /**
   * Ask anything: sends this meeting's transcript (and its notes) to Anthropic with your question.
   * `history` is the conversation so far in this window; nothing is saved.
   */
  ask(id: string, question: string, history: { question: string; answer: string }[]): Promise<AskResult>;
  /** The live preview so far for a meeting (empty when live transcript is off or it's an older meeting). */
  liveLines(id: string): Promise<LiveLine[]>;
  /** The transcript's lines with exact times, or null for an older meeting without them. */
  readTimed(id: string): Promise<TimedTranscript | null>;
  /** One line's audio (that line's track and time range only) as a WAV file, or null if the audio is gone. */
  lineAudio(id: string, index: number): Promise<ArrayBuffer | null>;
  /**
   * A live line's audio (its track and time range only), from what the recording has saved to disk so far.
   * Null while a very recent line isn't on disk yet (try again in a moment).
   */
  liveLineAudio(id: string, track: 'you' | 'them', start: number, end: number): Promise<ArrayBuffer | null>;
  /** How many meetings' kept audio a "Keep meeting audio" choice would delete right now. */
  countExpiredAudio(retention: MeetingAudioRetention): Promise<number>;
  /** Names "You" and "Them" for a meeting; every line shows them. */
  setSpeakers(id: string, names: SpeakerNames): Promise<void>;
  /** Renames, merges, or moves a line between automatic speakers (Speaker 1, 2, 3...). */
  editSpeakers(id: string, edit: SpeakerEdit): Promise<void>;
  /** New live lines as they're heard. */
  onLive(callback: (lines: LiveLine[]) => void): void;
  onState(callback: (state: MeetingsState) => void): void;
  onListChanged(callback: () => void): void;
  onPhoneState(callback: (state: PhoneUploadState) => void): void;
}

/** The small always-on-top bar: the "meeting started" prompt, or the recording indicator. */
export type MeetingBarState =
  | { kind: 'prompt'; appId: string; appName: string }
  | { kind: 'recording'; elapsedMs: number; level: number; warning: string | null }
  | { kind: 'info'; text: string }
  /** A recording just stopped: it's being transcribed; "Open meeting" opens its meeting note window. */
  | { kind: 'saved'; id: string; text: string }
  | { kind: 'mistake'; id: string; seconds: number };

export type MistakeAnswer = 'keep' | 'discard';

export type PromptAnswer = 'record' | 'ignore' | 'ignoreApp';

export const MeetingBarChannel = {
  State: 'meetingBar:state',
  Notes: 'meetingBar:notes',
  Answer: 'meetingBar:answer',
  Stop: 'meetingBar:stop',
  Mistake: 'meetingBar:mistake',
  Open: 'meetingBar:open',
} as const;

/** Exposed to the meeting bar by its preload script as `window.meetingBarApi`. */
export interface MeetingBarApi {
  onState(callback: (state: MeetingBarState) => void): void;
  answer(answer: PromptAnswer): void;
  stop(): void;
  mistake(answer: MistakeAnswer): void;
  /** Opens the meeting note for the recording in progress. */
  notes(): void;
  /** After a recording: opens that meeting's note window. */
  open(): void;
}

// Hidden meeting recorder window. Main -> recorder: start(options), stop. Recorder -> main: started, chunk*, stopped | error.
export const MeetingRecorderChannel = {
  Start: 'meetingRecorder:start',
  Stop: 'meetingRecorder:stop',
  Started: 'meetingRecorder:started',
  Chunk: 'meetingRecorder:chunk',
  Stopped: 'meetingRecorder:stopped',
  Error: 'meetingRecorder:error',
} as const;

export interface MeetingRecorderOptions {
  micDeviceId: string | null;
  /** Capture the computer's audio as the "them" track. */
  systemAudio: boolean;
}

export interface MeetingRecorderStarted {
  sampleRate: number;
  micLabel: string;
  /** Whether the "them" track is being captured. */
  systemAudio: boolean;
  /** Why the computer's audio isn't being captured, if it isn't. */
  warning: string | null;
}

/** Exposed to the hidden meeting recorder window as `window.meetingRecorderApi`. */
export interface MeetingRecorderApi {
  onStart(callback: (options: MeetingRecorderOptions) => void): void;
  onStop(callback: () => void): void;
  started(info: MeetingRecorderStarted): void;
  /** Mono 16-bit little-endian PCM, 100 ms per chunk, both tracks sample-aligned. */
  chunk(track: TrackId, pcm: ArrayBuffer, peak: number): void;
  stopped(): void;
  error(message: string): void;
}
