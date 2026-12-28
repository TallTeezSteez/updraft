// Turns the Markdown files Updraft writes for each meeting into what the Meetings page shows, and the small
// list helpers behind its search and folders. Pure, so it's shared by the window and the tests.
import { autoSpeakerLabel, type MeetingListItem, type TimedRow, type TimedTranscript } from './meetings.js';

export interface TranscriptRow {
  /** "You", "Them", a speaker name, or null for an in-person recording (one microphone, no labels). */
  who: string | null;
  /** "00:01:05" */
  time: string;
  text: string;
}

const CALL_LINE = /^\*\*(.+?)\*\* \((\d\d:\d\d:\d\d)\): (.*)$/;
const ROOM_LINE = /^\*\*(\d\d:\d\d:\d\d)\*\* (.*)$/;

/** Undoes escapeLine() in markdown.ts, so text reads as it was said. */
function unescapeLine(text: string): string {
  return text.replace(/^\\(\d)/, '$1').replace(/\\([\\`*_[\]<>#|+\-.])/g, '$1');
}

/** The spoken lines of transcript.md, in order. Headings, the date line and notes are left out. */
export function parseTranscript(markdown: string): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const call = CALL_LINE.exec(line);
    if (call) {
      rows.push({ who: call[1], time: call[2], text: unescapeLine(call[3]) });
      continue;
    }
    const room = ROOM_LINE.exec(line);
    if (room) rows.push({ who: null, time: room[1], text: unescapeLine(room[2]) });
  }
  return rows;
}

/** A transcript row as shown, with its exact time on its track (and its automatic speaker) when it has one. */
export interface ShownRow extends TranscriptRow {
  timed: TimedRow | null;
  /** It has exact times and the meeting's audio is still kept: it gets a play button. */
  playable: boolean;
}

const LABEL: Record<TimedRow['track'], string | null> = { you: 'You', them: 'Them', room: null };

function clockOf(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}

/**
 * The rows to show for a saved transcript. With exact times (`timed`, from transcript.json) every row gets its time
 * range and automatic speaker, and is playable while the audio is kept (`audioKept`): when transcript.json and
 * transcript.md agree row for row, the Markdown's text is shown with the exact times; if they ever disagree,
 * transcript.json's rows are shown, so the play buttons never silently disappear. Without exact times (older
 * meetings) the rows come from transcript.md alone, with no timing, exactly as before.
 */
export function transcriptView(markdown: string, timed: TimedTranscript | null, audioKept = true): ShownRow[] {
  const rows = parseTranscript(markdown);
  if (!timed || !timed.rows.length) return rows.map((r) => ({ ...r, timed: null, playable: false }));
  if (timed.rows.length === rows.length) return rows.map((r, i) => ({ ...r, timed: timed.rows[i], playable: audioKept }));
  return timed.rows.map((t) => ({
    who: t.speaker ? autoSpeakerLabel(t.speaker) : LABEL[t.track],
    time: clockOf(t.start),
    text: t.text,
    timed: t,
    playable: audioKept,
  }));
}

/** The "> ..." notes at the top of transcript.md (who "You" and "Them" are, recovered recordings, ...). */
export function transcriptNotes(markdown: string): string[] {
  return markdown
    .split(/\r?\n/)
    .filter((l) => l.startsWith('> '))
    .map((l) => l.slice(2));
}

/** notes.md without its title and date line, which the page already shows above it. */
export function notesBody(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  let i = 0;
  if (lines[i]?.startsWith('# ')) i++;
  while (i < lines.length && (lines[i].trim() === '' || lines[i].startsWith('**Date:**'))) i++;
  return lines.slice(i).join('\n');
}

/** The short status shown on each row. */
export function meetingStatusLabel(m: Pick<MeetingListItem, 'status' | 'hasNotes' | 'recovered'>): string {
  const base: Record<MeetingListItem['status'], string> = {
    recording: 'Recording',
    recorded: 'Waiting to transcribe',
    transcribing: 'Transcribing',
    'transcription-failed': 'Transcription failed',
    notes: 'Writing notes',
    'notes-failed': 'Notes failed',
    done: m.hasNotes ? 'Notes ready' : 'Transcript only',
  };
  const text = base[m.status];
  return m.recovered && m.status !== 'done' ? `${text} (recovered)` : text;
}

/** Search over the title, app and folder, ignoring case. */
export function matchesMeeting(m: Pick<MeetingListItem, 'title' | 'app' | 'group'>, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [m.title, m.app ?? '', m.group ?? ''].join(' ').toLowerCase().includes(q);
}

export interface MeetingGroup {
  name: string;
  count: number;
  /** startedAt of its newest meeting. */
  latest: string;
}

/** Every folder in use, alphabetically (case-insensitive), with how many meetings each holds. */
export function meetingGroups(list: Pick<MeetingListItem, 'group' | 'startedAt'>[]): MeetingGroup[] {
  const byKey = new Map<string, MeetingGroup>();
  for (const m of list) {
    if (!m.group) continue;
    const key = m.group.toLowerCase();
    const g = byKey.get(key);
    if (!g) byKey.set(key, { name: m.group, count: 1, latest: m.startedAt });
    else {
      g.count++;
      if (m.startedAt > g.latest) g.latest = m.startedAt;
    }
  }
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}
