// Automatic speaker labels (Speaker 1, 2, 3...) on a saved transcript: each label is a button that opens a small
// dialog to rename that speaker, move this one line to another speaker, or merge the speaker into another.
// Used by the Meetings page's side panel and the meeting note. Explicit .js: this runs as a browser ES module.
import { AUTO_SPEAKERS_NOTE, autoSpeakerLabel, speakerLabel, type MeetingsApi, type SpeakerEdit, type SpeakerNames } from '../shared/meetings.js';
import type { ShownRow } from '../shared/meeting-text.js';
import { $, errorText, toast } from './dom.js';
import type { ModalElement } from './modal.js';

const api = (window as unknown as { meetingsApi: MeetingsApi }).meetingsApi;

/** The automatic speakers in these rows, in number order ("S1", "S2"...). */
export function autoSpeakersOf(rows: ShownRow[]): string[] {
  const keys = new Set(rows.map((r) => r.timed?.speaker).filter((s): s is string => Boolean(s)));
  return [...keys].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

/** The "labels can be wrong" note shown above a transcript with automatic speakers. */
export function autoSpeakersNote(): HTMLElement {
  const p = document.createElement('p');
  p.className = 'meta autonote';
  p.textContent = AUTO_SPEAKERS_NOTE;
  return p;
}

/**
 * The label element of a transcript line. Lines with an automatic speaker get a button; others plain text.
 * `onChanged` re-reads the meeting after a fix is saved.
 */
export function whoElement(opts: {
  tag: 'span' | 'b';
  className: string;
  meetingId: string;
  index: number;
  row: ShownRow;
  names: SpeakerNames | undefined;
  speakers: string[];
  onChanged(): void;
}): HTMLElement {
  const { row } = opts;
  const text = row.who ? speakerLabel(row.timed?.speaker ?? row.who, opts.names) : row.time;
  const key = row.timed?.speaker;
  if (!key) {
    const el = document.createElement(opts.tag);
    el.className = opts.className;
    el.textContent = text;
    el.title = row.time;
    return el;
  }
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `whobtn ${opts.className}`;
  b.textContent = text;
  b.title = `${row.time}. Click to rename this speaker, merge it, or move this line.`;
  b.dataset.speaker = key;
  b.addEventListener('click', () => void openSpeakerDialog({ ...opts, key }));
  return b;
}

async function openSpeakerDialog(opts: {
  meetingId: string;
  index: number;
  key: string;
  names: SpeakerNames | undefined;
  speakers: string[];
  onChanged(): void;
}): Promise<void> {
  const dialog = $<ModalElement>('speaker-dialog');
  const name = $<HTMLInputElement>('speaker-name');
  const label = (k: string) => speakerLabel(k, opts.names);
  const others = opts.speakers.filter((k) => k !== opts.key);
  $<HTMLElement>('speaker-dialog-title').textContent = label(opts.key);
  name.value = opts.names?.others?.[opts.key] ?? '';
  name.placeholder = autoSpeakerLabel(opts.key);
  const choice = (value: string, text: string) => {
    const b = document.createElement('button');
    b.className = 'btn small';
    b.value = value;
    b.textContent = text;
    return b;
  };
  $<HTMLElement>('speaker-move').replaceChildren(...others.map((k) => choice(`move:${k}`, label(k))), choice('move:new', 'New speaker'));
  $<HTMLElement>('speaker-merge-label').textContent = `Merge all of ${label(opts.key)}'s lines into`;
  $<HTMLElement>('speaker-merge-wrap').hidden = others.length === 0;
  $<HTMLElement>('speaker-merge').replaceChildren(...others.map((k) => choice(`merge:${k}`, label(k))));
  name.onkeydown = (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    dialog.close('rename');
  };
  dialog.returnValue = '';
  dialog.showModal();
  name.focus();
  name.select();
  const answer = await new Promise<string>((resolve) => dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true }));
  let edit: SpeakerEdit | null = null;
  if (answer === 'rename') edit = { kind: 'rename', speaker: opts.key, name: name.value };
  else if (answer.startsWith('move:')) edit = { kind: 'move', index: opts.index, to: answer.slice(5) };
  else if (answer.startsWith('merge:')) edit = { kind: 'merge', from: opts.key, into: answer.slice(6) };
  if (!edit) return;
  try {
    await api.editSpeakers(opts.meetingId, edit);
    toast(edit.kind === 'rename' ? 'Name saved' : edit.kind === 'merge' ? 'Speakers merged' : 'Line moved');
    opts.onChanged();
  } catch (err) {
    toast(`Not changed: ${errorText(err)}`);
  }
}
