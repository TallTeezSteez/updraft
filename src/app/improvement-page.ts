// Improvement: the current speech setup, the last check and its history, the monthly reminder, comparing other
// models on this PC (with before/after results), switching with one-click rollback, Dictionary suggestions, and
// export/import. Everything runs on this PC. Explicit .js: this runs as a browser ES module.
import { say } from './platform.js';
import type { Comparison, ImprovementView, Score, VoiceApi } from '../shared/voice-test.js';
import { $, confirmDialog, errorText, formatDay, toast } from './dom.js';
import { checkReport } from './voicetest-page.js';
import { initVoiceCapture, refreshVoiceCapture } from './voicecapture-panel.js';

const api = (window as unknown as { voiceApi: VoiceApi }).voiceApi;
let view: ImprovementView | null = null;
let shown = false;
let goVoiceTest: () => void = () => {};

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', cls = '') => Object.assign(document.createElement(tag), { textContent: text, className: cls });

function button(label: string, fn: () => Promise<void>, cls = ''): HTMLButtonElement {
  const b = el('button', label, `btn small ${cls}`);
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await fn();
    } catch (err) {
      toast(errorText(err));
    } finally {
      b.disabled = false;
    }
  });
  return b;
}

function renderSetup(v: ImprovementView): void {
  const rows: [string, string][] = [
    ['Dictation model', `${v.model}${v.modelSetting ? '' : ' (best installed)'}`],
    ['Language', v.language === 'auto' ? 'Detect automatically' : v.language],
    ['Live preview', v.liveEngine],
    ['Meeting transcripts', `${v.model} (same model)`],
    ['Dictionary', `${v.dictionaryWords} words sent to the model, ${v.replacements} replacements after`],
    ['Voice Test recordings', String(v.samples)],
  ];
  $<HTMLElement>('imp-setup').replaceChildren(...rows.flatMap(([k, val]) => [el('dt', k), el('dd', val)]));
}

function renderComparison(c: Comparison | null): void {
  const box = $<HTMLElement>('imp-comparison');
  if (!c) return box.replaceChildren();
  const card = el('div', '', 'card comparison');
  card.append(el('h2', `Comparison, ${formatDay(new Date(c.at))}`, 'section'));
  const t = el('table', '', 'scoretable');
  t.innerHTML = '<thead><tr><th>Setup</th><th>Word errors</th><th>Names</th><th>Numbers</th><th>Delay</th><th></th></tr></thead>';
  const body = el('tbody');
  const row = (label: string, s: Score, extra: HTMLElement | null, note: string) => {
    const tr = el('tr');
    for (const v of [label, pct(s.wer), s.names ? `${s.names - s.nameErrors}/${s.names}` : '–', s.numbers ? `${s.numbers - s.numberErrors}/${s.numbers}` : '–', `${s.delayMedianMs} ms`]) tr.append(el('td', v));
    const last = el('td', note, 'meta');
    if (extra) last.prepend(extra, document.createTextNode(' '));
    tr.append(last);
    body.append(tr);
  };
  row(`Now: ${c.current.setup.model}${c.current.setup.language === 'auto' ? '' : ` (${c.current.setup.language})`}`, c.current.score, null, 'Current setup');
  c.candidates.forEach((cand, i) => {
    const sw =
      i === c.recommended
        ? button(
            `Switch to ${cand.setup.model}`,
            async () => {
              const ok = await confirmDialog(
                `Switch dictation and meetings to ${cand.label}? Before: ${pct(c.current.score.wer)} word errors. After: ${pct(cand.result.score.wer)}. ${view?.model ?? 'The current model'} is kept, so you can roll back with one click.`,
                'Switch',
                'Cancel',
              );
              if (!ok) return;
              view = await api.switchTo(i);
              toast(`Switched to ${view.model}`);
              render();
            },
            'primary impswitch',
          )
        : null;
    row(cand.label, cand.result.score, sw, cand.reason);
  });
  t.append(body);
  const wrap = el('div', '', 'tablewrap');
  wrap.append(t);
  card.append(wrap);
  card.append(
    el(
      'p',
      c.recommended === null
        ? say('Keep your current setup: nothing on this PC clearly beats it.')
        : `${c.candidates[c.recommended].label} clearly beats your current setup. Nothing changes unless you click Switch.`,
      'hint',
    ),
  );
  box.replaceChildren(card);
}

function renderModels(v: ImprovementView): void {
  const rb = $<HTMLElement>('imp-rollback');
  if (v.previous) {
    const p = el('p', `You switched from ${v.previous.label} on ${formatDay(new Date(v.previous.at))}. `, 'hint');
    const prev = v.previous;
    p.append(
      button(`Roll back to ${prev.label}`, async () => {
        view = await api.rollback();
        toast(`Back to ${view.model}`);
        render();
      }, 'primary improllback'),
    );
    rb.replaceChildren(p);
  } else rb.replaceChildren();
  $<HTMLElement>('imp-models').replaceChildren(
    ...v.installed.map((m) => {
      const row = el('div', '', 'hrow');
      const body = el('div', '', 'grow');
      body.append(el('div', m.name, 'text'), el('span', [m.current ? 'In use' : '', m.previous ? 'Kept for rollback' : '', m.sizeMb ? `${m.sizeMb} MB` : 'Comes with Updraft'].filter(Boolean).join(' · '), 'meta'));
      const actions = el('div', '', 'actions');
      if (m.removable) {
        actions.append(
          button('Remove', async () => {
            const warn = m.previous ? ' It is the model you would roll back to, so rollback will no longer be possible.' : '';
            if (!(await confirmDialog(say(`Delete ${m.name} (${m.sizeMb} MB) from this PC?${warn}`), 'Remove', 'Cancel'))) return;
            view = await api.removeModel(m.name);
            render();
          }),
        );
      }
      row.append(body, actions);
      return row;
    }),
  );
}

function renderSuggestions(v: ImprovementView): void {
  const box = $<HTMLElement>('imp-suggestions');
  if (!v.suggestions.length) return box.replaceChildren(el('p', 'No suggestions yet.', 'meta'));
  box.replaceChildren(
    ...v.suggestions.map((s) => {
      const row = el('div', '', 'hrow suggestion');
      row.dataset.id = s.id;
      const body = el('div', '', 'grow');
      body.append(
        el('div', s.kind === 'word' ? `Add the word "${s.to}" to your Dictionary` : `Replace "${s.from}" with "${s.to}"`, 'text'),
        el('span', `You corrected this ${s.count} times`, 'meta'),
      );
      const actions = el('div', '', 'actions');
      actions.append(
        button('Approve', async () => {
          view = await api.approve(s.id);
          toast('Added to your Dictionary');
          render();
        }, 'primary approve'),
        button('Dismiss', async () => {
          view = await api.dismiss(s.id);
          render();
        }, 'dismiss'),
      );
      row.append(body, actions);
      return row;
    }),
  );
}

function renderHistory(v: ImprovementView): void {
  const box = $<HTMLElement>('imp-history');
  if (!v.history.length) return box.replaceChildren(el('p', 'No checks yet.', 'meta'));
  const t = el('table', '', 'scoretable');
  t.innerHTML = '<thead><tr><th>Date</th><th>Model</th><th>Recordings</th><th>Word errors</th><th>Names</th><th>Numbers</th><th>Delay</th></tr></thead>';
  const body = el('tbody');
  for (const h of v.history) {
    const tr = el('tr');
    for (const x of [formatDay(new Date(h.at)), h.model, String(h.samples), pct(h.wer), h.names ? `${h.names - h.nameErrors}/${h.names}` : '–', h.numbers ? `${h.numbers - h.numberErrors}/${h.numbers}` : '–', `${h.delayMedianMs} ms`]) tr.append(el('td', x));
    body.append(tr);
  }
  t.append(body);
  const wrap = el('div', '', 'tablewrap');
  wrap.append(t);
  box.replaceChildren(wrap);
}

function render(): void {
  const v = view;
  if (!v) return;
  $<HTMLElement>('imp-reminder').hidden = !v.reminderDue;
  renderSetup(v);
  const last = $<HTMLElement>('imp-last');
  if (v.lastCheck) {
    const report = checkReport(v.lastCheck);
    report.classList.remove('card');
    last.replaceChildren(el('p', `Last checked ${formatDay(new Date(v.lastCheck.at))}`, 'meta'), report);
  }
  else last.replaceChildren(el('p', v.samples ? 'Not checked yet.' : 'Record some Voice Test phrases first, then run the check.', 'meta'));
  const busy = Boolean(v.progress?.running);
  $<HTMLButtonElement>('imp-check').disabled = busy || v.samples === 0;
  $<HTMLButtonElement>('imp-compare').disabled = busy || v.samples < 10;
  $<HTMLButtonElement>('imp-compare').title = v.samples < 10 ? 'Record at least 10 Voice Test phrases first' : '';
  $<HTMLElement>('imp-progress').textContent = v.progress ? `${v.progress.label}: ${v.progress.done} of ${v.progress.total}` : '';
  renderComparison(v.comparison);
  renderSuggestions(v);
  renderHistory(v);
  renderModels(v);
}

async function refresh(): Promise<void> {
  view = await api.improvement();
  render();
  renderReminder(view);
}

/** The monthly reminder: a dot on Improvement, and a card on Home. It never runs anything by itself. */
function renderReminder(v: ImprovementView): void {
  const quiet = !v.reminderDue && v.suggestions.length === 0;
  // Improvement lives in Settings now, so the dot shows on the Settings button and on its row there.
  $<HTMLElement>('imp-dot').hidden = quiet;
  $<HTMLElement>('imp-dot-row').hidden = quiet;
  const home = $<HTMLElement>('home-improve');
  home.hidden = !v.reminderDue;
  $<HTMLElement>('home-improve-text').textContent = v.samples
    ? say("It's been a month since your last improvement check. It runs on this PC and changes nothing unless you approve.")
    : say('Record a few Voice Test phrases, then run the improvement check. It runs on this PC and changes nothing unless you approve.');
}

export function showImprovement(on: boolean): void {
  shown = on;
  if (on) {
    void refresh();
    void refreshVoiceCapture();
  }
}

export function initImprovement(deps: { goImprovement(): void; goVoiceTest(): void }): void {
  goVoiceTest = deps.goVoiceTest;
  initVoiceCapture();
  const run = async (b: HTMLButtonElement, what: 'check' | 'compare') => {
    b.disabled = true;
    try {
      if (what === 'check') {
        if (!view?.samples) return goVoiceTest();
        await api.runCheck();
      } else {
        const ok = await confirmDialog(
          say('Compare other speech models already on this PC with your current setup, using your Voice Test recordings? It takes a while, runs on this PC only, and changes nothing.'),
          'Compare',
          'Cancel',
        );
        if (!ok) return;
        const c = await api.compare();
        toast(c.recommended === null ? 'Done: keep your current setup' : `Done: ${c.candidates[c.recommended].label} is better`);
      }
    } catch (err) {
      toast(errorText(err));
    } finally {
      b.disabled = false;
      await refresh();
    }
  };
  $<HTMLButtonElement>('imp-check').addEventListener('click', () => void run($<HTMLButtonElement>('imp-check'), 'check'));
  $<HTMLButtonElement>('imp-compare').addEventListener('click', () => void run($<HTMLButtonElement>('imp-compare'), 'compare'));
  $<HTMLButtonElement>('imp-reminder-run').addEventListener('click', () => void run($<HTMLButtonElement>('imp-reminder-run'), 'check'));
  const later = async () => {
    view = await api.snoozeReminder();
    render();
    renderReminder(view);
  };
  $<HTMLButtonElement>('imp-reminder-later').addEventListener('click', () => void later());
  $<HTMLButtonElement>('home-improve-later').addEventListener('click', () => void later());
  $<HTMLButtonElement>('home-improve-go').addEventListener('click', () => deps.goImprovement());
  $<HTMLButtonElement>('imp-export').addEventListener('click', async () => {
    try {
      const file = await api.exportData();
      if (file) toast(`Exported to ${file}`);
    } catch (err) {
      toast(errorText(err));
    }
  });
  $<HTMLButtonElement>('imp-import').addEventListener('click', async () => {
    try {
      const added = await api.importData();
      if (added) toast(`Imported ${added.samples} recordings, ${added.words} words, ${added.replacements} replacements`);
      await refresh();
    } catch (err) {
      toast(errorText(err));
    }
  });
  api.onChanged(() => {
    if (shown) void refresh();
    else void api.improvement().then(renderReminder);
  });
  void api.improvement().then(renderReminder);
}
