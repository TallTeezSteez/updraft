// Improvement › Capture my voice. The switch, the one-time setup steps (download the voice check, teach it your
// voice), today's and total minutes, and the clip folder buttons. Explicit .js: this runs as a browser ES module.
import { ENROLL_SECONDS, MIN_ENROLL_TAKES, type Strictness, type VoiceCaptureApi, type VoiceCaptureView } from '../shared/voice-capture.js';
import { $, confirmDialog, errorText, toast } from './dom.js';

const api = (window as unknown as { voiceCaptureApi?: VoiceCaptureApi }).voiceCaptureApi;
let view: VoiceCaptureView | null = null;
let enrolling: { index: number; takes: number } | null = null;
let busy = false;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', cls = '') => Object.assign(document.createElement(tag), { textContent: text, className: cls });

async function run(fn: () => Promise<void>): Promise<void> {
  if (busy) return;
  busy = true;
  render();
  try {
    await fn();
  } catch (err) {
    toast(errorText(err));
  } finally {
    busy = false;
    render();
  }
}

function step(label: string, done: boolean, action: HTMLElement | null): HTMLElement {
  const row = el('div', '', 'hrow');
  const body = el('div', '', 'grow');
  body.append(el('div', `${done ? '✓' : '○'} ${label}`, 'text'));
  row.append(body);
  if (action && !done) {
    const a = el('div', '', 'actions');
    a.append(action);
    row.append(a);
  }
  return row;
}

function render(): void {
  if (!view) return;
  const v = view;
  $<HTMLInputElement>('vc-enabled').checked = v.config.enabled;
  $<HTMLInputElement>('vc-enabled').disabled = busy;
  $<HTMLElement>('vc-status').textContent = v.status;
  $<HTMLSelectElement>('vc-strictness').value = v.config.strictness;

  const download = el('button', `Download the voice check (${v.modelMb} MB)`, 'btn small primary');
  download.disabled = busy;
  download.addEventListener('click', () =>
    void run(async () => {
      toast('Downloading the voice check…');
      view = await api!.installModel();
      toast('Voice check installed');
    }),
  );
  const teach = el('button', 'Teach it my voice (about a minute)', 'btn small primary');
  teach.disabled = busy || !v.modelInstalled;
  teach.addEventListener('click', () => {
    enrolling = { index: 0, takes: 0 };
    render();
  });
  $<HTMLElement>('vc-steps').replaceChildren(
    step('Download the voice check', v.modelInstalled, download),
    step(v.enrolled ? `Your voice is saved (${v.enrollTakes} takes)` : 'Teach it your voice', v.enrolled, teach),
  );

  const rows: [string, string][] = [
    ['Today', `${v.today.minutes} min in ${v.today.clips} clips · ${v.today.rejected} other voices/sounds thrown away`],
    ['All clips', `${v.total.minutes} min in ${v.total.clips} clips · ${v.total.gb} GB of ${v.config.maxGb} GB`],
    ['Folder', v.folder],
  ];
  $<HTMLElement>('vc-stats').replaceChildren(...rows.flatMap(([k, val]) => [el('dt', k), el('dd', val)]));

  const box = $<HTMLElement>('vc-enroll');
  box.hidden = enrolling === null;
  if (enrolling) {
    const i = enrolling.index % v.prompts.length;
    $<HTMLElement>('vc-prompt').textContent = v.prompts[i]!;
    $<HTMLElement>('vc-enroll-meta').textContent = `Line ${i + 1} of ${v.prompts.length} · ${enrolling.takes} good takes (need ${MIN_ENROLL_TAKES}, all ${v.prompts.length} is best)`;
    $<HTMLButtonElement>('vc-take').disabled = busy;
    $<HTMLButtonElement>('vc-take').textContent = busy ? 'Recording… keep reading' : 'Record this line';
    $<HTMLButtonElement>('vc-enroll-save').disabled = busy || enrolling.takes < MIN_ENROLL_TAKES;
  }
  $<HTMLButtonElement>('vc-reteach').hidden = !v.enrolled || enrolling !== null;
  $<HTMLButtonElement>('vc-reteach').disabled = busy;
  $<HTMLButtonElement>('vc-delete').disabled = busy || v.total.clips === 0;
}

export async function refreshVoiceCapture(): Promise<void> {
  if (!api) return;
  try {
    view = await api.view();
    render();
  } catch (err) {
    console.warn(errorText(err));
  }
}

export function initVoiceCapture(): void {
  const card = document.getElementById('vc-card');
  if (!api || !card) {
    if (card) card.hidden = true;
    return;
  }
  $<HTMLInputElement>('vc-enabled').addEventListener('change', (e) => {
    const on = (e.target as HTMLInputElement).checked;
    void run(async () => {
      view = await api.setEnabled(on);
      if (on && !view.modelInstalled) toast('Download the voice check, then teach it your voice. Capture starts after that.');
      else if (on && !view.enrolled) toast('Teach it your voice next. Capture starts after that.');
    });
  });
  $<HTMLSelectElement>('vc-strictness').addEventListener('change', (e) => {
    void run(async () => {
      view = await api.setStrictness((e.target as HTMLSelectElement).value as Strictness);
    });
  });
  $<HTMLButtonElement>('vc-take').addEventListener('click', () =>
    void run(async () => {
      if (!enrolling) return;
      const r = await api.enrollTake(ENROLL_SECONDS);
      if (r.peak < 0.01) toast("That take was silent. Check the microphone and try again.");
      else enrolling.index++;
      enrolling.takes = r.takes;
    }),
  );
  $<HTMLButtonElement>('vc-enroll-save').addEventListener('click', () =>
    void run(async () => {
      view = await api.enrollSave();
      enrolling = null;
      toast(view.config.enabled ? 'Voice saved. Capture is on.' : 'Voice saved. Turn on the switch to start capturing.');
    }),
  );
  $<HTMLButtonElement>('vc-enroll-cancel').addEventListener('click', () =>
    void run(async () => {
      await api.enrollCancel();
      enrolling = null;
      view = await api.view();
    }),
  );
  $<HTMLButtonElement>('vc-reteach').addEventListener('click', () => {
    // Adds to the saved voice (another mic or room makes it better); nothing is replaced.
    enrolling = { index: 0, takes: 0 };
    render();
  });
  $<HTMLButtonElement>('vc-open').addEventListener('click', () => void api.openFolder());
  $<HTMLButtonElement>('vc-delete').addEventListener('click', () =>
    void run(async () => {
      if (!view) return;
      const ok = await confirmDialog(
        `Delete all ${view.total.clips} clips (${view.total.minutes} minutes of your voice) from this PC? This can't be undone. Train on them first if you haven't. Your saved voice stays.`,
        'Delete',
        'Cancel',
      );
      if (!ok) return;
      view = await api.deleteClips();
      toast('Clips deleted');
    }),
  );
  // Only while the page is open: a hidden page never asks main for anything.
  api.onChanged(() => {
    if (card.offsetParent !== null) void refreshVoiceCapture();
  });
}
