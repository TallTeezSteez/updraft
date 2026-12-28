// The live dictation box: your words while you talk. Shows the end of the text; "Listening…" until the first words.
import type { LiveOverlayApi } from '../shared/live-protocol';

const api = (window as unknown as { liveApi: LiveOverlayApi }).liveApi;
const box = document.getElementById('box')!;
const words = document.getElementById('words')!;

api.onText(({ text, finishing }) => {
  box.classList.toggle('finishing', finishing);
  box.classList.toggle('empty', !text);
  words.textContent = text || 'Listening…';
  box.classList.add('visible');
});

new ResizeObserver(() => {
  const r = box.getBoundingClientRect();
  api.size(Math.ceil(r.width), Math.ceil(r.height));
}).observe(box);
