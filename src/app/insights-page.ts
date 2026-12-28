// Insights: your usage (speed, fixes, words, apps, streak) and your voice (top words, fillers removed).
// Everything is counted on this PC by the main process; this page only shows it.
// Explicit .js: this runs as a browser ES module, which needs the real file name.
import type { HistoryApi } from '../shared/history.js';
import type { InsightsApi, InsightsView } from '../shared/insights.js';
import { $, errorText, formatDay, toast } from './dom.js';

const api = (window as unknown as { insightsApi: InsightsApi }).insightsApi;
const historyApi = (window as unknown as { historyApi: HistoryApi }).historyApi;

/** A typical typing speed, for the "about N times" comparison. */
const TYPING_WPM = 40;

let tab: 'usage' | 'voice' = 'usage';
let visible = false;

const plural = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? '' : 's'}`;

function render(v: InsightsView): void {
  $<HTMLElement>('ins-off').hidden = v.counting;
  $<HTMLElement>('ins-usage').hidden = tab !== 'usage';
  $<HTMLElement>('ins-voice').hidden = tab !== 'voice';
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-ins-tab]')) {
    const on = b.dataset.insTab === tab;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  }

  $<HTMLElement>('ins-wpm').textContent = v.wordsPerMinute.toLocaleString();
  const times = v.wordsPerMinute / TYPING_WPM;
  $<HTMLElement>('ins-wpm-detail').textContent = !v.wordsPerMinute
    ? 'Dictate a few times to see this'
    : times >= 1.5
      ? `About ${Math.round(times)} times a typical typing speed`
      : 'About a typical typing speed';
  $<HTMLElement>('ins-fixes').textContent = v.fixes.toLocaleString();
  $<HTMLElement>('ins-fixes-detail').textContent = v.fixes
    ? `${v.cleaned.toLocaleString()} cleaned up, ${v.replaced.toLocaleString()} from your dictionary`
    : 'Nothing fixed yet';
  $<HTMLElement>('ins-total').textContent = v.totalWords.toLocaleString();
  $<HTMLElement>('ins-total-detail').textContent = v.since
    ? `In ${plural(v.dictations, 'dictation')} since ${formatDay(new Date(v.since))}`
    : 'Nothing counted yet';

  const apps = $<HTMLElement>('ins-apps');
  apps.replaceChildren(
    ...v.apps.map((a) => {
      const row = document.createElement('div');
      row.className = 'barrow';
      const name = document.createElement('span');
      name.textContent = a.app;
      name.title = a.app;
      const track = document.createElement('span');
      track.className = 'progress track';
      const fill = document.createElement('i');
      fill.style.width = `${a.pct}%`;
      track.append(fill);
      const pct = document.createElement('span');
      pct.className = 'meta';
      pct.textContent = `${a.pct}%`;
      row.append(name, track, pct);
      row.setAttribute('aria-label', `${a.app}: ${a.pct} percent of your words`);
      return row;
    }),
  );
  $<HTMLElement>('ins-apps-empty').hidden = v.apps.length > 0;

  $<HTMLElement>('ins-streak').textContent = v.streak.current ? `${plural(v.streak.current, 'day')} in a row` : 'No streak yet';
  $<HTMLElement>('ins-best').textContent = v.streak.best ? `Best: ${plural(v.streak.best, 'day')}` : '';
  $<HTMLElement>('ins-heat').replaceChildren(
    ...v.heat.map((c) => {
      const cell = document.createElement('span');
      cell.className = `cell${c.level ? ` l${c.level}` : ''}${c.future ? ' future' : ''}`;
      cell.title = c.day;
      return cell;
    }),
  );

  $<HTMLElement>('ins-words').replaceChildren(
    ...v.topWords.map((w) => {
      const chip = document.createElement('span');
      chip.className = 'pill accent big';
      chip.textContent = w;
      return chip;
    }),
  );
  $<HTMLElement>('ins-words-empty').hidden = v.topWords.length > 0;
  $<HTMLElement>('ins-fillers').textContent = v.fillers.toLocaleString();
  $<HTMLElement>('ins-fillers-note').hidden = v.cleanupOn;
}

async function refresh(): Promise<void> {
  try {
    render(await api.get());
  } catch (err) {
    toast(`Couldn't load Insights: ${errorText(err)}`);
  }
}

/** The page is counted fresh each time it's shown, and while it's showing when a dictation is saved. */
export function showInsights(shown: boolean): void {
  visible = shown;
  if (shown) void refresh();
}

export function initInsights(deps: { openPrivacy(): void }): void {
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-ins-tab]')) {
    b.addEventListener('click', () => {
      tab = b.dataset.insTab as 'usage' | 'voice';
      void refresh();
    });
  }
  $<HTMLButtonElement>('ins-privacy').addEventListener('click', () => deps.openPrivacy());
  historyApi.onChanged(() => {
    if (visible) void refresh();
  });
}
