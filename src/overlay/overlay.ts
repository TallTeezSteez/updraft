// The pill. Idle: hands-free and meeting buttons. Listening: level meter and "tap to stop" (click stops).
// Busy or done: a short status. It never takes focus; its window is resized to fit it exactly.
// Slim pill (a setting): a thin line that grows into the buttons when pointed at and opens into a wave while you talk.
// Its window has one fixed size per state (set by the main process); the line and the pill morph in place inside it
// (width, height and corners, so the border stays crisp).
import type { OverlayApi, OverlayState } from '../shared/overlay-protocol';
import { WAVE_FRAME_MS, WAVE_MAX_PX, barHeights, levelToTarget, slimLook, stepEnvelope, waveIsFlat } from '../shared/pill-wave.js';

const api = (window as unknown as { overlayApi: OverlayApi }).overlayApi;

const pill = document.getElementById('pill')!;
const idle = document.getElementById('idle')!;
const status = document.getElementById('status') as HTMLButtonElement;
const text = document.getElementById('text')!;
const mic = document.getElementById('mic') as HTMLButtonElement;
const meeting = document.getElementById('meeting') as HTMLButtonElement;
const bars = [...document.querySelectorAll<HTMLSpanElement>('#bars span')];

const slimEl = document.getElementById('slim')!;
const wave = document.getElementById('wave')!;
const slimMic = document.getElementById('s-mic') as HTMLButtonElement;
const slimMeeting = document.getElementById('s-meeting') as HTMLButtonElement;
const waveBars = [...document.querySelectorAll<HTMLElement>('#wave-bars i')];
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

/** Slim pill on (told by the main process between dictations). */
let slim = false;

const LABELS: Record<OverlayState['kind'], string> = {
  idle: '',
  listening: 'Listening · release to stop',
  transcribing: 'Transcribing...',
  polishing: 'Polishing...',
  done: '',
  info: '',
  error: '',
};

/** Recent levels, newest last; drawn as a scrolling bar meter. */
const history: number[] = new Array(bars.length).fill(0);

function drawLevels(): void {
  history.forEach((level, i) => {
    bars[i].style.height = `${3 + Math.round(level * 17)}px`;
  });
}

function setTip(el: HTMLElement, tip: string): void {
  el.title = tip;
  el.setAttribute('aria-label', tip);
}

api.onState((state) => {
  const wasListening = pill.dataset.kind === 'listening';
  pill.dataset.kind = state.kind;
  document.body.dataset.kind = state.kind;
  // Hold Space to mute: the pill shows it's muted while Space is held.
  const muted = state.kind === 'listening' && state.muted === true;
  pill.classList.toggle('muted', muted);
  slimEl.classList.toggle('muted', muted);
  idle.hidden = state.kind !== 'idle';
  status.hidden = state.kind === 'idle';
  if (state.kind === 'idle') {
    const micTip = `Hands-free dictation (or double-tap ${state.hotkey})`;
    const meetingTip = state.meetingRecording ? `Stop the meeting (${state.meetingHotkey})` : `Start a meeting (${state.meetingHotkey})`;
    setTip(mic, micTip);
    setTip(meeting, meetingTip);
    meeting.classList.toggle('on', state.meetingRecording);
    setTip(slimMic, micTip);
    setTip(slimMeeting, meetingTip);
    slimMeeting.classList.toggle('on', state.meetingRecording);
  } else {
    if (state.kind === 'listening') text.textContent = state.muted ? 'Muted · let go of Space' : state.handsFree ? 'Hands-free · tap to stop' : LABELS.listening;
    else text.textContent = 'text' in state ? state.text : LABELS[state.kind];
    // Only a recording can be stopped by a click; other states just show what happened.
    const clickable = state.kind === 'listening';
    status.disabled = !clickable;
    status.style.cursor = clickable ? 'pointer' : 'default';
    setTip(status, clickable ? 'Stop and paste' : text.textContent ?? '');
  }
  if (state.kind === 'listening' && !wasListening) {
    history.fill(0);
    drawLevels();
  }
  if (slim) slimState(state, wasListening);
  pill.classList.add('visible');
});

api.onLevel((peak) => {
  if (slim) {
    if (pill.dataset.kind === 'listening') waveLevel(peak);
    return;
  }
  // Speech peaks sit around 0.05-0.5; a square root makes quiet speech visible.
  history.push(Math.min(1, Math.sqrt(peak) * 1.4));
  history.shift();
  drawLevels();
});

api.onMode((on) => {
  slim = on;
  document.body.classList.toggle('slim', on);
  closeNow();
  slimEl.classList.remove('talk');
  stopWave();
  // Back to today's pill: size the window to it again.
  if (!on) sendSize();
});

mic.addEventListener('click', () => api.click('handsFree'));
meeting.addEventListener('click', () => api.click('meeting'));
slimMic.addEventListener('click', () => api.click('handsFree'));
slimMeeting.addEventListener('click', () => api.click('meeting'));
status.addEventListener('click', () => {
  if (pill.dataset.kind === 'listening') api.click('stop');
});
wave.addEventListener('click', () => {
  if (slim && pill.dataset.kind === 'listening') api.click('stop');
});

function sendSize(): void {
  const r = pill.getBoundingClientRect();
  api.size(Math.ceil(r.width), Math.ceil(r.height));
}

// Keep the window exactly the pill's size (today's pill only; the slim pill's sizes are fixed).
new ResizeObserver(() => {
  if (!slim) sendSize();
}).observe(pill);

// ---- Slim pill ----

function slimState(state: OverlayState, wasListening: boolean): void {
  if (state.kind !== 'idle') closeNow();
  // From key release until the text is in, the wave stays open and still: the timer stops now, the bars go flat
  // once, and `busy` switches off every transition and animation. Only `pulse` runs then: a gentle opacity pulse on
  // the flat bars (off with reduced motion), which keeps the GPU from idling down while speech-to-text runs.
  const look = slimLook(state.kind, slimEl.classList.contains('talk'));
  slimEl.classList.toggle('busy', look.busy);
  slimEl.classList.toggle('pulse', look.pulse);
  slimEl.classList.toggle('talk', look.talk);
  if (state.kind === 'listening') {
    setTip(wave, state.muted ? 'Muted: let go of Space' : state.handsFree ? 'Tap to stop' : 'Stop and paste');
    if (!wasListening) stopWave();
  } else {
    if (look.busy) setTip(wave, LABELS[state.kind]);
    stopWave();
  }
}

// Hover. Between dictations the window has one fixed size (the line plus room for the open pill and its shadow) and
// lets clicks through. The main process polls where the mouse is (no mouse hook) and tells the page to open the pill
// near the line and to close it once the mouse has been clearly off it for a moment; it catches clicks only while the
// pill is open. The window never changes size for any of this, so nothing can flash mid-animation.

api.onHover((open) => {
  if (open && (!slim || pill.dataset.kind !== 'idle')) return;
  slimEl.classList.toggle('open', open);
});

/** Back to the line straight away (a dictation started, or the mode changed); the main process sets the window. */
function closeNow(): void {
  slimEl.classList.remove('open');
}

// The wave: levels arrive about 10 times a second; between them the bars glide (fast rise, slow fall), drawn at most
// 30 times a second (a 33 ms timer while they move), and nothing is drawn once they're flat.

let env = 0;
let target = 0;
/** The pending frame timer (0: not drawing). */
let raf = 0;
let lastFrame = 0;

function drawWave(heights: number[]): void {
  heights.forEach((h, i) => {
    waveBars[i].style.transform = `scaleY(${(h / WAVE_MAX_PX).toFixed(3)})`;
  });
}

function frame(): void {
  raf = 0;
  const now = performance.now();
  const dt = lastFrame ? now - lastFrame : WAVE_FRAME_MS;
  lastFrame = now;
  env = stepEnvelope(env, target, dt);
  drawWave(barHeights(env, now));
  if (waveIsFlat(env, target)) {
    lastFrame = 0;
    return;
  }
  raf = window.setTimeout(frame, WAVE_FRAME_MS);
}

function waveLevel(peak: number): void {
  target = levelToTarget(peak);
  if (reduceMotion.matches) {
    // No gliding: show each level as it comes.
    env = target;
    drawWave(barHeights(env));
    return;
  }
  if (!raf && !waveIsFlat(env, target)) raf = window.setTimeout(frame, 0);
}

function stopWave(): void {
  if (raf) window.clearTimeout(raf);
  raf = 0;
  env = 0;
  target = 0;
  lastFrame = 0;
  drawWave(barHeights(0));
}
