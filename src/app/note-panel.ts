// The meeting note: beside the app while a meeting records, or popped out into its own small window.
// Tabs: My notes (typed, saved on this PC only), Transcript, Summary (progress, then the notes). Stop / Resume.
// Explicit .js: this runs as a browser ES module, which needs the real file name.
import { say } from './platform.js';
import { meetingStatusLabel, notesBody } from '../shared/meeting-text.js';
import type { AppApi } from '../shared/app.js';
import { liveLineReady, speakerLabel, type LiveLine, type MeetingListItem, type MeetingsApi, type MeetingsState, type SpeakerNames } from '../shared/meetings.js';
import { $, clock, errorText, formatDay, formatTime, promptDialog, toast } from './dom.js';
import { emptyCard, renderMarkdown } from './markdown.js';
import { livePlayControl, playControl, shownRows, stopIfNotShown } from './line-audio.js';
import { autoSpeakersNote, autoSpeakersOf, whoElement } from './speaker-menu.js';

const api = (window as unknown as { meetingsApi: MeetingsApi }).meetingsApi;
const appApi = (window as unknown as { appApi: AppApi }).appApi;

type Tab = 'mine' | 'transcript' | 'summary' | 'answers';

/** Ask anything: this meeting's questions and answers, in this window only (never saved). */
let answers: { question: string; answer: string | null; error?: string }[] = [];
/** The live preview for the meeting shown, as it's heard. */
let live: LiveLine[] = [];
let liveOn = true;
let hasKey = false;

let noteId: string | null = null;
/** Bumped by every open and close, so a slow open never shows a note that was since closed. */
let openSeq = 0;
let tab: Tab = 'mine';
let state: MeetingsState | null = null;
let meetings: MeetingListItem[] = [];
let popped = false;
let saveTimer = 0;
let dirty = false;
let onClose: () => void = () => {};
/** Meeting note settings: open beside the app when a recording starts. */
let autoOpen = true;

const els = () => ({
  panel: $<HTMLElement>('notepanel'),
  title: $<HTMLElement>('note-title'),
  date: $<HTMLElement>('note-date'),
  folder: $<HTMLButtonElement>('note-folder'),
  clock: $<HTMLElement>('note-clock'),
  popout: $<HTMLButtonElement>('note-popout'),
  close: $<HTMLButtonElement>('note-close'),
  mine: $<HTMLTextAreaElement>('note-mine'),
  transcript: $<HTMLElement>('note-transcript'),
  summary: $<HTMLElement>('note-summary'),
  answers: $<HTMLElement>('note-answers'),
  speakers: $<HTMLElement>('note-speakers'),
  nameYou: $<HTMLInputElement>('note-name-you'),
  nameThem: $<HTMLInputElement>('note-name-them'),
  answersTab: document.querySelector<HTMLButtonElement>('[data-note-tab="answers"]')!,
  askForm: $<HTMLFormElement>('note-ask-form'),
  ask: $<HTMLInputElement>('note-ask'),
  askSend: $<HTMLButtonElement>('note-ask-send'),
  askNote: $<HTMLElement>('note-ask-note'),
  stop: $<HTMLButtonElement>('note-stop'),
  pauseHint: $<HTMLElement>('note-pause-hint'),
});

function item(): MeetingListItem | null {
  return meetings.find((m) => m.id === noteId) ?? null;
}

/** Names typed for You and Them (shown while you type, before they're saved). */
let typedNames: SpeakerNames | null = null;
function names(): SpeakerNames {
  return typedNames ?? item()?.speakers ?? {};
}

/** The name box shows on the Transcript tab for calls (an in-person recording has no You/Them). */
function renderSpeakers(): void {
  const e = els();
  const m = item();
  const call = !m?.inPerson;
  e.speakers.hidden = tab !== 'transcript' || !call;
  // With automatic Speaker 1, 2, 3 there's no single "Them" to name: each speaker is named from its label instead.
  e.nameThem.hidden = Boolean(m?.autoSpeakers);
  const n = names();
  if (document.activeElement !== e.nameYou) e.nameYou.value = n.you ?? '';
  if (document.activeElement !== e.nameThem) e.nameThem.value = n.them ?? '';
}

let speakerTimer = 0;
function saveSpeakers(): void {
  const e = els();
  typedNames = { ...item()?.speakers, you: e.nameYou.value, them: e.nameThem.value };
  renderTabs();
  clearTimeout(speakerTimer);
  const id = noteId;
  speakerTimer = window.setTimeout(async () => {
    if (!id) return;
    try {
      await api.setSpeakers(id, typedNames ?? {});
      meetings = await api.list();
      typedNames = null;
    } catch (err) {
      toast(`Names not saved: ${errorText(err)}`);
    }
  }, 500);
}

/** Saves "My notes" a moment after you stop typing (and straight away on close). */
async function saveMine(): Promise<void> {
  clearTimeout(saveTimer);
  if (!dirty || !noteId) return;
  dirty = false;
  const id = noteId;
  try {
    const current = await api.saveMyNotes(id, els().mine.value);
    // The meeting may have been renamed; follow it, unless another note was opened meanwhile.
    if (noteId === id) noteId = current;
  } catch (err) {
    dirty = true;
    toast(`Your notes weren't saved: ${errorText(err)}`);
  }
}

function stepBox(step: number, label: string, progress: number | null): HTMLElement {
  const box = document.createElement('div');
  box.className = 'stepbox';
  const name = document.createElement('span');
  name.textContent = label;
  const of = document.createElement('span');
  of.className = 'meta';
  of.textContent = `Step ${step} of 3`;
  box.append(name, of);
  const wrap = document.createElement('div');
  wrap.append(box);
  if (progress !== null) {
    const bar = document.createElement('div');
    bar.className = 'progress';
    const fill = document.createElement('i');
    fill.style.width = `${Math.round(progress * 100)}%`;
    bar.append(fill);
    wrap.append(bar);
  }
  for (const w of [60, 100, 80, 90]) {
    const skel = document.createElement('div');
    skel.className = 'skel';
    skel.style.width = `${w}%`;
    wrap.append(skel);
  }
  return wrap;
}

async function renderSummary(): Promise<void> {
  const e = els();
  const m = item();
  const id = noteId;
  if (!id) return;
  if (state?.recording?.id === id) return e.summary.replaceChildren(emptyCard('Still recording', 'Your summary will appear when you stop.'));
  if (state?.paused?.id === id) {
    const left = Math.max(0, Math.round((state.paused.resumeUntil - Date.now()) / 1000));
    const card = emptyCard('Stopped', say(`Resume within ${left} seconds to keep adding to this meeting. Then it's transcribed on this PC. `));
    const now = document.createElement('button');
    now.className = 'btn link';
    now.textContent = 'Transcribe now';
    now.addEventListener('click', () => void api.finishPaused().catch((err) => toast(errorText(err))));
    card.append(now);
    return e.summary.replaceChildren(card);
  }
  if (state?.mistake?.id === id) return e.summary.replaceChildren(emptyCard('Started by mistake?', 'Only a few seconds were recorded. Keep it or discard it first.'));
  if (!m) return e.summary.replaceChildren(emptyCard('Nothing yet', 'Start a recording to take notes here.'));
  const job = state?.job?.id === id ? state.job : null;
  if (m.status === 'recorded' && !job) return e.summary.replaceChildren(stepBox(1, say('Audio saved on this PC. Waiting to transcribe…'), null));
  if (m.status === 'transcribing' || job?.stage === 'transcribing') return e.summary.replaceChildren(stepBox(2, say('Transcribing on this PC'), job?.progress ?? 0));
  if (m.status === 'notes' || job?.stage === 'notes') return e.summary.replaceChildren(stepBox(3, 'Writing notes with Claude', null));
  if (m.status === 'transcription-failed' || m.status === 'notes-failed') {
    const card = emptyCard(meetingStatusLabel(m), say(m.error ?? ''));
    const retry = document.createElement('button');
    retry.className = 'btn small primary';
    retry.textContent = m.status === 'transcription-failed' ? 'Retry transcription' : 'Retry notes';
    retry.addEventListener('click', () => void api.retry(m.id).catch((err) => toast(errorText(err))));
    card.append(document.createElement('br'), retry);
    return e.summary.replaceChildren(card);
  }
  if (!m.hasNotes) return e.summary.replaceChildren(emptyCard('No AI notes for this one', m.hasTranscript ? 'The transcript is ready.' : (m.error ?? '')));
  const text = await api.read(m.id, 'notes');
  if (noteId !== id || tab !== 'summary') return;
  const wrap = document.createElement('div');
  wrap.className = 'notes';
  wrap.append(renderMarkdown(notesBody(text)));
  e.summary.replaceChildren(wrap);
}

async function renderTranscript(): Promise<void> {
  const e = els();
  const m = item();
  const id = noteId;
  if (!id) return;
  const recordingNow = state?.recording?.id === id || state?.paused?.id === id;
  if (recordingNow || !m?.hasTranscript) {
    if (live.length) return renderLive();
    return e.transcript.replaceChildren(
      recordingNow && liveOn
        ? emptyCard('Listening…', say('Lines appear here a few seconds after they\'re said, transcribed on this PC.'))
        : emptyCard(recordingNow ? 'Transcript after the meeting' : 'No transcript yet', say('The full transcript is made on this PC once you stop, and appears here.')),
    );
  }
  const text = await api.read(m.id, 'transcript');
  if (noteId !== id || tab !== 'transcript') return;
  // Lines play only when they have exact times and the audio is still kept; older meetings show none.
  const rows = await shownRows(m, text);
  if (noteId !== id || tab !== 'transcript') return;
  if (!rows.length) return e.transcript.replaceChildren(emptyCard('Nothing was said', 'No speech was recognized in this recording.'));
  const speakers = autoSpeakersOf(rows);
  e.transcript.replaceChildren(
    ...(speakers.length ? [autoSpeakersNote()] : []),
    ...rows.map((r, i) => {
      const line = document.createElement('div');
      line.className = 'liveline';
      const who = whoElement({
        tag: 'b',
        className: '',
        meetingId: m.id,
        index: i,
        row: r,
        names: names(),
        speakers,
        onChanged: () => void refreshAfterSpeakerEdit(),
      });
      const said = document.createElement('span');
      said.className = 'said';
      said.textContent = r.text;
      line.append(who, said);
      if (r.timed && r.playable) {
        line.classList.add('playable');
        line.prepend(playControl(m.id, i, `${who.textContent} at ${r.time}`, r.timed));
      }
      return line;
    }),
  );
  stopIfNotShown();
}

/** A speaker label was fixed: re-read the meeting's names and transcript, keeping the scroll position. */
async function refreshAfterSpeakerEdit(): Promise<void> {
  const scroller = els().transcript.closest('.livescroll') as HTMLElement | null;
  const top = scroller?.scrollTop ?? 0;
  meetings = await api.list();
  await renderTranscript();
  if (scroller) scroller.scrollTop = top;
}

function renderAnswers(): void {
  const e = els();
  e.answers.replaceChildren(
    ...answers.map((a) => {
      const box = document.createElement('div');
      box.className = 'qa';
      const q = document.createElement('div');
      q.className = 'q';
      q.textContent = a.question;
      const ans = document.createElement('div');
      ans.className = a.error ? 'a err' : 'a';
      ans.textContent = a.error ?? a.answer ?? 'Thinking…';
      box.append(q, ans);
      return box;
    }),
  );
  e.answers.lastElementChild?.scrollIntoView({ block: 'nearest' });
}

/** The Ask box: off without a Claude key, and until the meeting has a transcript. Says what is sent. */
function renderAsk(): void {
  const e = els();
  const m = item();
  const ready = Boolean(m?.hasTranscript) && state?.recording?.id !== noteId && state?.paused?.id !== noteId;
  e.ask.disabled = !hasKey || !ready;
  e.askSend.disabled = e.ask.disabled;
  e.askNote.textContent = !hasKey
    ? 'Add a Claude key in Settings → Writing to ask questions about this meeting.'
    : !ready
      ? 'You can ask once the meeting has been transcribed.'
      : say("Asking sends this meeting's transcript and notes to Anthropic. Your own notes and the audio stay on this PC.");
}

async function askQuestion(): Promise<void> {
  const e = els();
  const question = e.ask.value.trim();
  if (!question || !noteId) return;
  const history = answers.filter((a) => a.answer).map((a) => ({ question: a.question, answer: a.answer! }));
  const turn: (typeof answers)[number] = { question, answer: null };
  answers.push(turn);
  e.ask.value = '';
  e.answersTab.hidden = false;
  tab = 'answers';
  renderTabs();
  e.askSend.disabled = true;
  try {
    const result = await api.ask(noteId, question, history);
    if (result.ok) turn.answer = result.answer;
    else turn.error = result.error;
  } catch (err) {
    turn.error = errorText(err);
  } finally {
    e.askSend.disabled = false;
    renderAnswers();
  }
}

/** The live preview, with a note that the saved transcript comes after the meeting. Follows the newest line. */
function renderLive(): void {
  const e = els();
  const scroller = e.transcript.closest('.livescroll') as HTMLElement | null;
  const atBottom = !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
  const note = document.createElement('p');
  note.className = 'meta';
  note.textContent = say('Live preview, made on this PC. The saved transcript is made after the meeting.');
  const parts: HTMLElement[] = [note];
  const recording = state?.recording?.id === noteId ? state.recording : null;
  if (recording) {
    // Playing a line while recording: the computer's speakers would be recorded as "Them".
    const tip = document.createElement('p');
    tip.className = 'meta playtip';
    tip.textContent = 'Playing a line while you record? Your speakers can be picked up by the recording. Headphones avoid that.';
    parts.push(tip);
  }
  // How much of the meeting is on disk: a line said a moment ago can be played a second or two later.
  const recordedSeconds = recording ? recording.elapsedMs / 1000 : null;
  const rows = live.map((l) => {
    const line = document.createElement('div');
    line.className = 'liveline playable';
    const who = document.createElement('b');
    who.textContent = speakerLabel(l.track, names());
    const said = document.createElement('span');
    said.className = 'said';
    said.textContent = l.text;
    line.append(livePlayControl(l, `${who.textContent} at ${clock(l.start * 1000)}`, liveLineReady(l, recordedSeconds)), who, said);
    return line;
  });
  e.transcript.replaceChildren(...parts, ...rows);
  stopIfNotShown();
  if (atBottom && scroller) scroller.scrollTop = scroller.scrollHeight;
}

function renderTabs(): void {
  const e = els();
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-note-tab]')) {
    const on = b.dataset.noteTab === tab;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  }
  e.mine.hidden = tab !== 'mine';
  e.transcript.hidden = tab !== 'transcript';
  e.summary.hidden = tab !== 'summary';
  e.answers.hidden = tab !== 'answers';
  stopIfNotShown();
  renderSpeakers();
  if (tab === 'answers') renderAnswers();
  if (tab === 'transcript') void renderTranscript().catch((err) => toast(errorText(err)));
  if (tab === 'summary') void renderSummary().catch((err) => toast(errorText(err)));
}

function render(): void {
  const e = els();
  if (!noteId) return;
  const m = item();
  const recording = state?.recording?.id === noteId ? state.recording : null;
  const paused = state?.paused?.id === noteId ? state.paused : null;
  e.title.textContent = recording?.title ?? paused?.title ?? m?.title ?? 'New meeting note';
  const started = new Date(recording?.startedAt ?? m?.startedAt ?? Date.now());
  e.date.textContent = `${formatDay(started)}, ${formatTime(started)}`;
  e.folder.textContent = m?.group ? `Folder: ${m.group}` : 'Add folder';
  e.clock.hidden = !recording;
  if (recording) e.clock.textContent = clock(recording.elapsedMs);
  e.stop.hidden = !recording && !paused;
  e.stop.textContent = recording ? 'Stop' : 'Resume';
  e.stop.classList.toggle('primary', Boolean(paused));
  e.pauseHint.hidden = !paused;
  if (paused) e.pauseHint.textContent = `Resume within ${Math.max(0, Math.round((paused.resumeUntil - Date.now()) / 1000))} s`;
  e.popout.hidden = popped;
  renderAsk();
  // Repaint the live parts (not My notes, which you may be typing in).
  if (tab !== 'mine') renderTabs();
}

/** Shows a meeting's note (the one recording, usually). */
export async function openNote(id: string): Promise<void> {
  await saveMine();
  const e = els();
  // A newer open or a close while this one is loading wins; this one just stops.
  const seq = ++openSeq;
  const current = await api.resolveId(id);
  const [list, mine, lines, status] = await Promise.all([api.list(), api.readMyNotes(current), api.liveLines(current), appApi.status()]);
  if (seq !== openSeq) return;
  noteId = current;
  meetings = list;
  e.mine.value = mine;
  dirty = false;
  answers = [];
  e.answersTab.hidden = true;
  live = lines;
  typedNames = null;
  hasKey = status.keySource !== 'none';
  tab = liveOn && state?.recording?.id === noteId ? 'transcript' : 'mine';
  e.panel.hidden = false;
  document.body.classList.add('note-open');
  renderTabs();
  render();
}

function closeNote(): void {
  openSeq++;
  void saveMine();
  els().panel.hidden = true;
  document.body.classList.remove('note-open');
  noteId = null;
  stopIfNotShown();
  onClose();
}

export function setNoteAutoOpen(on: boolean): void {
  autoOpen = on;
}

export function setLiveTranscript(on: boolean): void {
  liveOn = on;
}

/** `popout`: this window is the popped-out meeting note, so there's no Pop out button and closing closes it. */
export function initNotePanel(opts: { popout: boolean; onClose?(): void }): void {
  popped = opts.popout;
  onClose = opts.onClose ?? (() => {});
  const e = els();
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-note-tab]')) {
    b.addEventListener('click', () => {
      void saveMine();
      tab = b.dataset.noteTab as Tab;
      renderTabs();
    });
  }
  e.mine.addEventListener('input', () => {
    dirty = true;
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => void saveMine(), 600);
  });
  e.mine.addEventListener('blur', () => void saveMine());
  e.nameYou.addEventListener('input', saveSpeakers);
  e.nameThem.addEventListener('input', saveSpeakers);
  e.askForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    void askQuestion();
  });
  api.onLive((lines) => {
    const mine = lines.filter((l) => l.id === noteId);
    if (!mine.length) return;
    live.push(...mine);
    if (tab === 'transcript' && !(item()?.hasTranscript && state?.recording?.id !== noteId)) renderLive();
  });
  appApi.onStatus((s) => {
    hasKey = s.keySource !== 'none';
    renderAsk();
  });
  window.addEventListener('beforeunload', () => void saveMine());
  e.close.addEventListener('click', () => (popped ? window.close() : closeNote()));
  e.popout.addEventListener('click', async () => {
    if (!noteId) return;
    await saveMine();
    const id = noteId;
    closeNote();
    await api.popOutNote(id).catch((err) => toast(errorText(err)));
  });
  e.stop.addEventListener('click', async () => {
    e.stop.disabled = true;
    try {
      if (state?.recording?.id === noteId) await api.pause();
      else if (state?.paused?.id === noteId) await api.resume();
    } catch (err) {
      toast(errorText(err));
    } finally {
      e.stop.disabled = false;
    }
  });
  e.folder.addEventListener('click', async () => {
    if (!noteId) return;
    const current = item()?.group ?? '';
    const name = await promptDialog('File this meeting under a folder (a job, team, or project)', current, 'Save');
    if (name === null) return;
    try {
      await api.setGroup(noteId, name);
      toast(`Filed under ${name}`);
    } catch (err) {
      toast(errorText(err));
    }
  });

  let wasRecording: string | null = null;
  api.onState((s) => {
    state = s;
    const rec = s.recording?.id ?? null;
    // A new recording: open its note beside the app if the window is in front (never pops up a window by itself).
    if (rec && rec !== wasRecording && rec !== noteId && !popped && autoOpen && document.visibilityState === 'visible') void openNote(rec);
    wasRecording = rec;
    render();
  });
  api.onListChanged(async () => {
    meetings = await api.list();
    if (noteId && !meetings.some((m) => m.id === noteId)) {
      const now = await api.resolveId(noteId);
      if (meetings.some((m) => m.id === now)) noteId = now;
    }
    render();
  });
  void api.getState().then((s) => {
    state = s;
    render();
  });
  // The pause countdown ticks while it's showing.
  window.setInterval(() => {
    if (noteId && state?.paused?.id === noteId) render();
  }, 1000);
}
