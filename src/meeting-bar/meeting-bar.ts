// Explicit .js: this runs as a browser ES module, which needs the real file name.
import { localizeText } from '../shared/platform-words.js';
import type { MeetingBarApi, MeetingBarState } from '../shared/meetings.js';

const api = (window as unknown as { meetingBarApi: MeetingBarApi }).meetingBarApi;

const $ = (id: string) => document.getElementById(id)!;
const prompt = $('prompt');
const isMac = (window as unknown as { updraftPlatform?: string }).updraftPlatform === 'darwin';
const recording = $('recording');
const info = $('info');
const mistake = $('mistake');
const saved = $('saved');

function clock(ms: number): string {
  const s = Math.floor(ms / 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}

api.onState((state: MeetingBarState) => {
  prompt.hidden = state.kind !== 'prompt';
  recording.hidden = state.kind !== 'recording';
  info.hidden = state.kind !== 'info';
  mistake.hidden = state.kind !== 'mistake';
  saved.hidden = state.kind !== 'saved';
  if (state.kind === 'saved') {
    $('saved-text').textContent = localizeText(state.text, isMac);
  } else if (state.kind === 'prompt') {
    $('prompt-title').textContent = `${state.appName} meeting started. Record it?`;
    $('ignore-app').textContent = `Ignore for ${state.appName}`;
  } else if (state.kind === 'recording') {
    $('elapsed').textContent = clock(state.elapsedMs);
    $('warning').textContent = state.warning ?? '';
    $('warning').hidden = !state.warning;
    $('dot').style.opacity = String(0.55 + Math.min(1, Math.sqrt(state.level) * 1.4) * 0.45);
  } else if (state.kind === 'mistake') {
    const s = state.seconds;
    $('mistake-text').textContent = `Only ${s} second${s === 1 ? ' was' : 's were'} recorded. Keep this meeting, or throw it away.`;
  } else {
    info.textContent = localizeText(state.text, isMac);
  }
});

$('record').addEventListener('click', () => api.answer('record'));
$('ignore').addEventListener('click', () => api.answer('ignore'));
$('ignore-app').addEventListener('click', () => api.answer('ignoreApp'));
$('stop').addEventListener('click', () => api.stop());
$('notes').addEventListener('click', () => api.notes());
$('keep').addEventListener('click', () => api.mistake('keep'));
$('discard').addEventListener('click', () => api.mistake('discard'));
$('open-meeting').addEventListener('click', () => api.open());
