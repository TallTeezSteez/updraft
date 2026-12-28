// Voice Test: read short phrases aloud (labeled with the mic and place), review them in the library, and run the
// improvement check. Everything stays on this PC. Explicit .js: this runs as a browser ES module.
import { say } from './platform.js';
import { CATEGORY_LABELS, MIC_LABELS, PLACE_LABELS, type CheckResult, type Phrase, type Score, type VoiceApi, type VoiceSample, type VoiceTestView } from '../shared/voice-test.js';
import { $, confirmDialog, errorText, formatDay, promptDialog, toast } from './dom.js';

const api = (window as unknown as { voiceApi: VoiceApi }).voiceApi;

let view: VoiceTestView | null = null;
let tab: 'record' | 'library' = 'record';
/** Phrases skipped this visit (so Skip moves on). */
const skipped = new Set<string>();
let phrase: Phrase | null = null;
let playing: { id: string; src: AudioBufferSourceNode; done(): void } | null = null;

const labelOf = (s: { mic: string; place: string }) => `${s.mic} · ${s.place}`;

export function fillLabels(mic: HTMLSelectElement, place: HTMLSelectElement, current: { mic: string; place: string }): void {
  const opts = (list: readonly string[], value: string) => [...new Set([...list, value])].map((v) => Object.assign(document.createElement('option'), { value: v, textContent: v }));
  mic.replaceChildren(...opts(MIC_LABELS, current.mic));
  place.replaceChildren(...opts(PLACE_LABELS, current.place));
  mic.value = current.mic;
  place.value = current.place;
}

/** The next phrase not yet recorded with this mic and place (then any not skipped). */
function nextPhrase(v: VoiceTestView): Phrase | null {
  const done = new Set(v.samples.filter((s) => s.mic === v.mic && s.place === v.place && s.phraseId).map((s) => s.phraseId));
  return v.phrases.find((p) => !done.has(p.id) && !skipped.has(p.id)) ?? v.phrases.find((p) => !skipped.has(p.id)) ?? v.phrases[0] ?? null;
}

function renderRecord(): void {
  if (!view) return;
  const v = view;
  fillLabels($<HTMLSelectElement>('vt-mic'), $<HTMLSelectElement>('vt-place'), v);
  if (!v.recording) phrase = nextPhrase(v);
  const done = new Set(v.samples.filter((s) => s.mic === v.mic && s.place === v.place && s.phraseId).map((s) => s.phraseId)).size;
  $<HTMLElement>('vt-progress').textContent = `${Math.min(done, v.phrases.length)} of ${v.phrases.length} phrases recorded with ${labelOf(v)}. ${v.samples.length} recordings in all.`;
  $<HTMLElement>('vt-cat').textContent = phrase ? (phrase.category === 'whisper' ? 'Whispered set: whisper this one' : CATEGORY_LABELS[phrase.category]) : '';
  $<HTMLElement>('vt-phrase').textContent = phrase?.text ?? 'Add a name or pick another mic to record more.';
  const rec = $<HTMLButtonElement>('vt-rec');
  rec.textContent = v.recording ? 'Stop and save' : 'Record';
  rec.classList.toggle('recording', v.recording);
  rec.disabled = !phrase || (v.micBusy && !v.recording);
  $<HTMLButtonElement>('vt-skip').disabled = v.recording;
  $<HTMLButtonElement>('vt-cancel').hidden = !v.recording;
  $<HTMLElement>('vt-status').textContent = v.recording ? 'Recording… read the phrase, then click Stop and save.' : v.micBusy ? 'Dictation is using the mic.' : '';
  $<HTMLElement>('vt-names').replaceChildren(
    ...v.names.map((n) => {
      const chip = document.createElement('button');
      chip.className = 'namechip';
      chip.textContent = `${n} ×`;
      chip.setAttribute('aria-label', `Remove ${n}`);
      chip.addEventListener('click', async () => {
        view = await api.setNames(v.names.filter((x) => x !== n));
        render();
      });
      return chip;
    }),
  );
}

/** Plays a recording with WebAudio (the window allows no media URLs); a second click, or another Play, stops it. */
async function play(s: VoiceSample, btn: HTMLButtonElement): Promise<void> {
  const wasThis = playing?.id === s.id;
  stopPlaying();
  if (wasThis) return;
  const wav = await api.audio(s.id);
  if (!wav) return toast('That recording is gone');
  audioCtx ??= new AudioContext();
  const buffer = await audioCtx.decodeAudioData(wav);
  const src = audioCtx.createBufferSource();
  src.buffer = buffer;
  src.connect(audioCtx.destination);
  const done = () => {
    btn.textContent = 'Play';
    btn.dataset.status = 'idle';
    if (playing?.src === src) playing = null;
  };
  src.addEventListener('ended', done, { once: true });
  playing = { id: s.id, src, done };
  btn.textContent = 'Stop';
  btn.dataset.status = 'playing';
  src.start();
}

let audioCtx: AudioContext | null = null;

function stopPlaying(): void {
  const p = playing;
  playing = null;
  if (!p) return;
  try {
    p.src.stop();
  } catch {
    // already ended
  }
  p.done();
}

function sampleRow(s: VoiceSample): HTMLElement {
  const row = document.createElement('div');
  row.className = 'hrow vtrow';
  row.dataset.id = s.id;
  const body = document.createElement('div');
  body.className = 'grow';
  const text = document.createElement('div');
  text.className = 'text';
  text.textContent = s.text;
  const meta = document.createElement('span');
  meta.className = 'meta';
  meta.textContent = `${CATEGORY_LABELS[s.category]} · ${labelOf(s)} · ${formatDay(new Date(s.createdAt))} · ${(s.durationMs / 1000).toFixed(1)} s${s.heard ? ` · Updraft wrote: "${s.heard}"` : ''}`;
  body.append(text, meta);
  const actions = document.createElement('div');
  actions.className = 'actions';
  const btn = (label: string, fn: (b: HTMLButtonElement) => Promise<void>, cls = '') => {
    const b = document.createElement('button');
    b.className = `btn small ${cls}`;
    b.textContent = label;
    b.addEventListener('click', () => void fn(b).catch((err) => toast(errorText(err))));
    return b;
  };
  actions.append(
    btn('Play', (b) => play(s, b), 'vtplay'),
    btn('Edit', async () => {
      const t = await promptDialog('The correct text for this recording', s.text, 'Save');
      if (t === null) return;
      view = await api.edit(s.id, { text: t });
      render();
    }),
    btn('Label', async () => {
      const t = await promptDialog(`Mic and place, as "mic · place" (for example "${MIC_LABELS[1]} · ${PLACE_LABELS[2]}")`, labelOf(s), 'Save');
      if (t === null) return;
      const [mic, place] = t.split(/\s*[·|,]\s*/);
      view = await api.edit(s.id, { mic: mic || s.mic, place: place || s.place });
      render();
    }),
    btn('Delete', async () => {
      if (!(await confirmDialog(say('Delete this recording? It is removed from this PC, and from future checks and exports.'), 'Delete', 'Cancel'))) return;
      view = await api.remove(s.id);
      render();
    }, 'vtdelete'),
  );
  row.append(body, actions);
  return row;
}

function renderLibrary(): void {
  if (!view) return;
  $<HTMLElement>('vt-count').textContent = say(`${view.samples.length} recording${view.samples.length === 1 ? '' : 's'} on this PC`);
  $<HTMLElement>('vt-list').replaceChildren(...view.samples.map(sampleRow));
  $<HTMLElement>('vt-empty').hidden = view.samples.length > 0;
  $<HTMLButtonElement>('vt-delete-all').disabled = view.samples.length === 0;
}

function render(): void {
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-vt-tab]')) {
    const on = b.dataset.vtTab === tab;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  }
  $<HTMLElement>('vt-record').hidden = tab !== 'record';
  $<HTMLElement>('vt-library').hidden = tab !== 'library';
  renderRecord();
  renderLibrary();
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

/** A score as a short line: word errors, names, numbers, punctuation, delay. */
function scoreLine(s: Score): string {
  const of = (bad: number, all: number, what: string) => (all ? `${all - bad} of ${all} ${what} right` : `no ${what}`);
  return `${pct(s.wer)} word errors · ${of(s.nameErrors, s.names, 'names')} · ${of(s.numberErrors, s.numbers, 'numbers')} · ${of(s.punctuationErrors, s.punctuation, 'punctuation marks')} · ${s.delayMedianMs} ms typical delay (${s.delayP95Ms} ms slowest)`;
}

/** The check's report: overall, by mic, by place, by kind of phrase, and the worst misses. */
export function checkReport(r: CheckResult): HTMLElement {
  const card = document.createElement('div');
  card.className = 'card report';
  const h = document.createElement('h2');
  h.className = 'section';
  h.textContent = `Check of ${r.setup.model} (${r.score.samples} recordings, ${formatDay(new Date(r.at))})`;
  const overall = document.createElement('p');
  overall.className = 'score';
  overall.textContent = scoreLine(r.score);
  card.append(h, overall);
  const table = (title: string, rows: Record<string, Score>) => {
    const entries = Object.entries(rows);
    if (!entries.length) return;
    const t = document.createElement('table');
    t.className = 'scoretable';
    t.innerHTML = `<caption>${title}</caption><thead><tr><th></th><th>Recordings</th><th>Word errors</th><th>Names</th><th>Numbers</th><th>Delay</th></tr></thead>`;
    const body = document.createElement('tbody');
    for (const [k, s] of entries) {
      const tr = document.createElement('tr');
      for (const v of [k, String(s.samples), pct(s.wer), s.names ? `${s.names - s.nameErrors}/${s.names}` : '–', s.numbers ? `${s.numbers - s.numberErrors}/${s.numbers}` : '–', `${s.delayMedianMs} ms`]) {
        const td = document.createElement('td');
        td.textContent = v;
        tr.append(td);
      }
      body.append(tr);
    }
    t.append(body);
    const wrap = document.createElement('div');
    wrap.className = 'tablewrap';
    wrap.append(t);
    card.append(wrap);
  };
  table('By mic', r.byMic);
  table('By place', r.byPlace);
  table('By kind of phrase', Object.fromEntries(Object.entries(r.byCategory).map(([k, v]) => [CATEGORY_LABELS[k as keyof typeof CATEGORY_LABELS] ?? k, v!])));
  if (r.worst.length) {
    const w = document.createElement('div');
    w.className = 'worst';
    const wh = document.createElement('h3');
    wh.textContent = 'Worst misses';
    w.append(wh);
    for (const m of r.worst) {
      const p = document.createElement('div');
      p.className = 'miss';
      const exp = document.createElement('div');
      exp.textContent = `Said: ${m.expected}`;
      const got = document.createElement('div');
      got.className = 'meta';
      got.textContent = `Heard: ${m.error ? `(failed: ${m.error})` : m.heard || '(nothing)'} · ${m.mic} · ${m.place}${m.missedNames.length ? ` · missed ${m.missedNames.join(', ')}` : ''}${m.missedNumbers.length ? ` · missed ${m.missedNumbers.join(', ')}` : ''}`;
      p.append(exp, got);
      w.append(p);
    }
    card.append(w);
  }
  return card;
}

async function refresh(): Promise<void> {
  view = await api.view();
  render();
}

async function runVoiceCheck(button: HTMLButtonElement, out: HTMLElement): Promise<CheckResult | null> {
  button.disabled = true;
  const label = button.textContent;
  button.textContent = 'Checking…';
  try {
    const r = await api.runCheck();
    out.replaceChildren(checkReport(r));
    toast(`Check done: ${pct(r.score.wer)} word errors`);
    return r;
  } catch (err) {
    toast(errorText(err));
    return null;
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

export function showVoiceTest(on: boolean): void {
  if (on) void refresh();
  else {
    stopPlaying();
    if (view?.recording) void api.cancelRecording().then(refresh);
  }
}

export function initVoiceTest(): void {
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-vt-tab]')) {
    b.addEventListener('click', () => {
      tab = b.dataset.vtTab as typeof tab;
      render();
    });
  }
  const onLabel = async () => {
    await api.setLabels($<HTMLSelectElement>('vt-mic').value, $<HTMLSelectElement>('vt-place').value);
    await refresh();
  };
  $<HTMLSelectElement>('vt-mic').addEventListener('change', () => void onLabel());
  $<HTMLSelectElement>('vt-place').addEventListener('change', () => void onLabel());
  $<HTMLButtonElement>('vt-rec').addEventListener('click', async () => {
    const b = $<HTMLButtonElement>('vt-rec');
    b.disabled = true;
    try {
      if (!view?.recording) {
        await api.startRecording();
      } else if (phrase) {
        await api.stopRecording({ id: phrase.id, text: phrase.text, category: phrase.category });
        toast('Saved');
      }
    } catch (err) {
      toast(errorText(err));
    } finally {
      await refresh();
    }
  });
  $<HTMLButtonElement>('vt-cancel').addEventListener('click', async () => {
    await api.cancelRecording();
    await refresh();
  });
  $<HTMLButtonElement>('vt-skip').addEventListener('click', () => {
    if (phrase) skipped.add(phrase.id);
    render();
  });
  $<HTMLFormElement>('vt-name-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $<HTMLInputElement>('vt-name');
    const name = input.value.trim();
    if (!name || !view) return;
    view = await api.setNames([...view.names, name]);
    input.value = '';
    render();
  });
  $<HTMLButtonElement>('vt-delete-all').addEventListener('click', async () => {
    if (!view?.samples.length) return;
    if (!(await confirmDialog(say(`Delete all ${view.samples.length} Voice Test recordings? They are removed from this PC, and from future checks and exports.`), 'Delete all', 'Cancel'))) return;
    view = await api.removeAll();
    render();
  });
  $<HTMLButtonElement>('vt-check').addEventListener('click', () => void runVoiceCheck($<HTMLButtonElement>('vt-check'), $<HTMLElement>('vt-result')));
  api.onChanged(() => {
    if (!$<HTMLElement>('vt-record').closest('.page')?.hasAttribute('hidden')) void refresh();
  });
}
