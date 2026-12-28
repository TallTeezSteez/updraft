// Play buttons for transcript lines: one player for the whole window (the Meetings side panel and the meeting
// note share it), so starting a line anywhere stops the one playing. Each line plays only its own track and time
// range, read from the meeting's kept audio on this PC.
// Explicit .js: this runs as a browser ES module, which needs the real file name.
import { say } from './platform.js';
import { LinePlayer, type Clip, type PlayerView } from '../shared/line-player.js';
import type { LiveLine, MeetingListItem, MeetingsApi, TimedRow, TimedTranscript } from '../shared/meetings.js';
import { transcriptView, type ShownRow } from '../shared/meeting-text.js';
import { toast } from './dom.js';

const api = (window as unknown as { meetingsApi: MeetingsApi }).meetingsApi;

let context: AudioContext | null = null;
function audio(): AudioContext {
  context ??= new AudioContext();
  return context;
}

class WebClip implements Clip {
  private source: AudioBufferSourceNode | null = null;
  private startedAt = 0;
  private offset = 0;

  constructor(private readonly buffer: AudioBuffer) {}

  get duration(): number {
    return this.buffer.duration;
  }

  play(offset: number, onEnded: () => void): void {
    const c = audio();
    void c.resume();
    const s = c.createBufferSource();
    s.buffer = this.buffer;
    s.connect(c.destination);
    s.onended = () => {
      if (this.source !== s) return;
      this.source = null;
      this.offset = this.duration;
      onEnded();
    };
    this.offset = Math.min(offset, this.duration);
    this.startedAt = c.currentTime;
    s.start(0, this.offset);
    this.source = s;
  }

  stop(): number {
    const at = this.position();
    const s = this.source;
    this.source = null;
    if (s) {
      s.onended = null;
      try {
        s.stop();
      } catch {
        // already stopped
      }
      s.disconnect();
    }
    this.offset = at;
    return at;
  }

  position(): number {
    if (!this.source) return this.offset;
    return Math.min(this.duration, this.offset + (audio().currentTime - this.startedAt));
  }
}

/** A saved transcript line: `<meeting id>#<row>`. */
const lineKey = (id: string, index: number) => `${id}#${index}`;
/** A live line heard while recording: `live|<meeting id>|<track>|<start>|<end>` (seconds from the meeting's start). */
const liveKey = (line: LiveLine) => ['live', line.id, line.track, line.start, line.end].join('|');

export const player = new LinePlayer({
  async load(key) {
    let wav: ArrayBuffer | null;
    if (key.startsWith('live|')) {
      const [, id, track, start, end] = key.split('|');
      wav = await api.liveLineAudio(id, track as 'you' | 'them', Number(start), Number(end));
      if (!wav) throw new Error('This line is still being saved. Try again in a moment.');
    } else {
      const i = key.lastIndexOf('#');
      wav = await api.lineAudio(key.slice(0, i), Number(key.slice(i + 1)));
    }
    if (!wav) return null;
    return new WebClip(await audio().decodeAudioData(wav));
  },
});

const PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor" stroke="none"></path></svg>';
const PAUSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="5.5" width="3.6" height="13" rx="1" fill="currentColor" stroke="none"></rect><rect x="13.4" y="5.5" width="3.6" height="13" rx="1" fill="currentColor" stroke="none"></rect></svg>';

function paint(el: HTMLElement, view: PlayerView): void {
  const mine = view.key === el.dataset.key;
  const status = mine ? view.status : 'idle';
  const btn = el.querySelector('button')!;
  const playing = status === 'playing';
  if (btn.dataset.icon !== (playing ? 'pause' : 'play')) {
    btn.innerHTML = playing ? PAUSE : PLAY;
    btn.dataset.icon = playing ? 'pause' : 'play';
  }
  // A live line said a moment ago isn't on disk yet: Play waits, then turns on by itself.
  const waiting = el.dataset.ready === '0' && !mine;
  btn.disabled = waiting;
  btn.setAttribute('aria-label', waiting ? 'Saving this line, ready in a moment' : playing ? 'Pause this line' : status === 'loading' ? 'Loading this line' : 'Play this line');
  btn.title = waiting ? 'Saving this line… ready in a moment' : playing ? 'Pause' : 'Play this line';
  btn.setAttribute('aria-pressed', String(playing));
  el.dataset.status = status;
  const fill = el.querySelector<HTMLElement>('.lineprog i')!;
  fill.style.width = `${Math.round((mine && status !== 'idle' ? view.progress : 0) * 1000) / 10}%`;
  el.querySelector('.lineprog')!.setAttribute('aria-valuenow', String(Math.round((mine ? view.progress : 0) * 100)));
}

function paintAll(view: PlayerView): void {
  for (const el of document.querySelectorAll<HTMLElement>('.lineplay')) paint(el, view);
}

/** Progress updates while a line plays. A timer, not animation frames, so it keeps going when the window is covered. */
let ticker = 0;
function tick(): void {
  const view = player.view;
  if (view.status !== 'playing') {
    clearInterval(ticker);
    ticker = 0;
    return;
  }
  for (const el of document.querySelectorAll<HTMLElement>(`.lineplay[data-key="${CSS.escape(view.key ?? '')}"]`)) paint(el, view);
}

let lastError: string | null = null;
player.onChange((view) => {
  paintAll(view);
  if (view.status === 'playing' && !ticker) ticker = window.setInterval(tick, 50);
  if (view.error && view.error !== lastError) toast(say(view.error));
  lastError = view.error;
});

/** A saved line's play/pause button and progress bar. `who` names the line for screen readers. */
export function playControl(id: string, index: number, who: string, row: TimedRow): HTMLElement {
  return control(lineKey(id, index), who, row.end - row.start, true);
}

/** A live line's play/pause button and progress bar; `ready` is false until its audio is on disk. */
export function livePlayControl(line: LiveLine, who: string, ready: boolean): HTMLElement {
  return control(liveKey(line), who, line.end - line.start, ready);
}

function control(key: string, who: string, seconds: number, ready: boolean): HTMLElement {
  const el = document.createElement('span');
  el.className = 'lineplay';
  el.dataset.key = key;
  el.dataset.ready = ready ? '1' : '0';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'iconbtn playbtn';
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    void player.toggle(el.dataset.key!);
  });
  const bar = document.createElement('span');
  bar.className = 'lineprog';
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-label', `${who}, ${Math.max(1, Math.round(seconds))} seconds`);
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  bar.append(document.createElement('i'));
  el.append(btn, bar);
  paint(el, player.view);
  return el;
}

/**
 * A saved transcript's rows as shown, each with its exact time when the meeting has them (transcript.json). Rows are
 * `playable` only while its audio is still kept. Older meetings get rows with no timing (no play buttons, no
 * speaker fixes). See transcriptView.
 */
export async function shownRows(m: MeetingListItem, markdown: string): Promise<ShownRow[]> {
  let timed: TimedTranscript | null = null;
  if (m.hasTimedTranscript) {
    try {
      timed = await api.readTimed(m.id);
    } catch {
      timed = null;
    }
  }
  return transcriptView(markdown, timed, m.hasAudio);
}

/** Stops the line playing if its transcript is no longer on screen (closed, another meeting, another tab). */
export function stopIfNotShown(): void {
  const key = player.view.key;
  if (!key) return;
  const shown = [...document.querySelectorAll<HTMLElement>(`.lineplay[data-key="${CSS.escape(key)}"]`)].some((el) => !el.closest('[hidden]'));
  if (!shown) player.stop();
}
