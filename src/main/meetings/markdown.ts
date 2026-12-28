import { autoSpeakerLabel, TRACK_LABELS, type MeetingMeta, type TimedRow } from '../../shared/meetings';
import type { MeetingNotes } from './notes';
import type { TranscriptLine } from './transcriber';

/** Lines from the same side closer together than this join one paragraph. */
const JOIN_GAP_SECONDS = 4;
/** Start a new paragraph after this long even if the same side keeps talking. */
const MAX_PARAGRAPH_SECONDS = 90;

export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}

function durationLabel(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;
}

function dateLine(meta: MeetingMeta): string {
  const date = new Date(meta.startedAt).toLocaleString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  const parts = [`**Date:** ${date}`, `**Length:** ${durationLabel(meta.durationMs)}`];
  if (meta.app) parts.push(`**App:** ${meta.app}`);
  return parts.join(' · ');
}

/** Keeps Markdown from reading transcript text as formatting (headings, lists, bold...). */
function escapeLine(text: string): string {
  return text.replace(/([\\`*_[\]<>#|])/g, '\\$1').replace(/^(\s*)([-+]|\d+\.)(\s)/, '$1\\$2$3');
}

interface Paragraph {
  track: TranscriptLine['track'];
  speaker?: string;
  start: number;
  end: number;
  texts: string[];
}

/** Joins lines into paragraphs: same track, same automatic speaker (if any), close together. */
export function paragraphs(lines: TranscriptLine[], joinGapSeconds = JOIN_GAP_SECONDS): Paragraph[] {
  const out: Paragraph[] = [];
  for (const line of lines) {
    const last = out[out.length - 1];
    if (
      last &&
      last.track === line.track &&
      last.speaker === line.speaker &&
      line.start - last.end <= joinGapSeconds &&
      line.start - last.start < MAX_PARAGRAPH_SECONDS
    ) {
      last.texts.push(line.text);
      last.end = Math.max(last.end, line.end);
    } else {
      out.push({ track: line.track, ...(line.speaker ? { speaker: line.speaker } : {}), start: line.start, end: Math.max(line.start, line.end), texts: [line.text] });
    }
  }
  return out;
}

/** An imported recording: everyone on one microphone, so lines carry times but no speaker labels. */
export function isRoomRecording(meta: MeetingMeta): boolean {
  return Boolean(meta.tracks.room);
}

/**
 * The transcript's rows as shown (and as transcript.md writes them), each with its track and exact start and end.
 * Room recordings: a new line at each pause, since that is usually a new speaker.
 */
export function transcriptRows(meta: MeetingMeta, lines: TranscriptLine[]): TimedRow[] {
  return paragraphs(lines, isRoomRecording(meta) ? 0.5 : JOIN_GAP_SECONDS).map((p) => ({
    track: p.track,
    start: p.start,
    end: p.end,
    text: p.texts.join(' '),
    ...(p.speaker ? { speaker: p.speaker } : {}),
  }));
}

export function transcriptMarkdown(meta: MeetingMeta, lines: TranscriptLine[]): string {
  return rowsMarkdown(meta, transcriptRows(meta, lines));
}

/** The label a transcript.md line starts with: Speaker 1..., You / Them, or none (an unlabeled in-person line). */
function rowLabel(row: TimedRow): string | null {
  if (row.speaker) return autoSpeakerLabel(row.speaker);
  return row.track === 'room' ? null : TRACK_LABELS[row.track];
}

/** transcript.md from its rows (the same rows transcript.json holds, in the same order). */
export function rowsMarkdown(meta: MeetingMeta, rows: TimedRow[]): string {
  const room = isRoomRecording(meta);
  const auto = rows.some((r) => r.speaker);
  const notes: string[] = room
    ? [
        auto
          ? 'Imported recording. Everyone was on one microphone; Speaker 1, 2, 3... were told apart automatically by voice and can be wrong.'
          : "Imported recording. Everyone was on one microphone, so speakers aren't labeled.",
      ]
    : [
        auto
          ? '"You" is your microphone. Speaker 1, 2, 3... are the other people, told apart automatically by voice from the computer\'s audio; the labels can be wrong.'
          : '"You" is your microphone; "Them" is everyone else, from the computer\'s audio.',
      ];
  if (!room && !meta.tracks.them) notes.push("The computer's audio wasn't captured, so only your microphone was transcribed.");
  if (meta.recovered) notes.push('The app stopped unexpectedly during this meeting; this covers the audio saved up to that point.');
  const body = rows.map((p) => {
    const label = rowLabel(p);
    return label ? `**${label}** (${clock(p.start)}): ${escapeLine(p.text)}` : `**${clock(p.start)}** ${escapeLine(p.text)}`;
  });
  return [
    `# ${meta.title}`,
    '',
    dateLine(meta),
    '',
    ...notes.map((n) => `> ${n}`),
    '',
    body.length ? body.join('\n\n') : '_No speech was recognized._',
    '',
  ].join('\n');
}

export function notesMarkdown(meta: MeetingMeta, notes: MeetingNotes, model: string): string {
  const list = (items: string[], empty: string) => (items.length ? items.map((i) => `- ${i}`).join('\n') : `_${empty}_`);
  const actions = notes.actionItems.map((a) => {
    const extra = [a.owner ? `**Owner:** ${a.owner}` : '**Owner:** not clear', a.due ? `**Due:** ${a.due}` : null].filter(Boolean);
    return `- [ ] ${a.task} — ${extra.join(' · ')}`;
  });
  return [
    `# ${meta.title}`,
    '',
    dateLine(meta),
    '',
    ...(meta.calendar?.attendees.length ? [`**Invited:** ${meta.calendar.attendees.join(', ')}`, ''] : []),
    '## Summary',
    '',
    notes.summary || '_No summary._',
    '',
    '## Decisions',
    '',
    list(notes.decisions, 'No decisions were recorded.'),
    '',
    '## Action items',
    '',
    actions.length ? actions.join('\n') : '_No action items._',
    '',
    '---',
    '',
    `_Notes written by ${model} from the transcript (transcript.md). Check anything important against it._`,
    '',
  ].join('\n');
}
