// Small helpers shared by the main window's pages. toast, errorText, clock, duration and button are
// moved unchanged from the old Meetings page (src/meetings/meetings.ts); one notice duration everywhere.
import type { ModalElement } from './modal.js';
import { say } from './platform.js';

export const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const TOAST_MS = 3000;
let toastTimer = 0;

export function toast(message: string): void {
  // The theme's .toast: it sits above pop-ups too, so it never has to move into one.
  const el = $<HTMLElement>('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (el.hidden = true), TOAST_MS);
}

export function errorText(err: unknown): string {
  return say((err instanceof Error ? err.message : String(err)).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
}

export function clock(ms: number): string {
  const s = Math.floor(ms / 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}

export function duration(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return '< 1 min';
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

export function button(label: string, onClick: () => Promise<void> | void, primary = false): HTMLButtonElement {
  const b = document.createElement('button');
  b.textContent = label;
  b.className = primary ? 'btn primary' : 'btn';
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await onClick();
    } catch (err) {
      toast(errorText(err));
    } finally {
      b.disabled = false;
    }
  });
  return b;
}

/** "Today", "Yesterday", or a date like "Oct 30". */
export function formatDay(date: Date, now = new Date()): string {
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((start(now) - start(date)) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}

export function formatTime(date: Date): string {
  return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** Tip banners: the X hides one for good (remembered in this window's local storage only). */
export function initTips(): void {
  for (const banner of document.querySelectorAll<HTMLElement>('.banner[data-tipid]')) {
    const key = `wisper.tip.${banner.dataset.tipid}`;
    try {
      if (localStorage.getItem(key) === 'hidden') banner.hidden = true;
    } catch {
      // Storage can be unavailable; the tip just shows.
    }
    banner.querySelector('.bannerx')?.addEventListener('click', () => {
      banner.hidden = true;
      try {
        localStorage.setItem(key, 'hidden');
      } catch {
        // ignore
      }
    });
  }
}

/** Asks for a line of text. Resolves with the trimmed text, or null for Cancel, Esc or an empty box. */
export function promptDialog(label: string, value: string, okLabel: string): Promise<string | null> {
  const dialog = $<ModalElement>('prompt');
  const input = $<HTMLInputElement>('prompt-input');
  $<HTMLElement>('prompt-label').textContent = label;
  $<HTMLButtonElement>('prompt-ok').textContent = okLabel;
  input.value = value;
  // Enter means OK (the form's first button is Cancel, which Enter would otherwise press).
  input.onkeydown = (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    dialog.close('ok');
  };
  dialog.returnValue = '';
  dialog.showModal();
  input.focus();
  input.select();
  return new Promise((resolve) =>
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok' && input.value.trim() ? input.value.trim() : null), { once: true }),
  );
}

/**
 * Asks a question with two buttons. Resolves true only for the OK button: Esc or closing counts as cancel,
 * so a stray key never deletes anything.
 */
export function confirmDialog(message: string, okLabel: string, cancelLabel: string): Promise<boolean> {
  const dialog = $<ModalElement>('confirm');
  $<HTMLElement>('confirm-text').textContent = message;
  $<HTMLButtonElement>('confirm-ok').textContent = okLabel;
  $<HTMLButtonElement>('confirm-cancel').textContent = cancelLabel;
  dialog.returnValue = '';
  dialog.showModal();
  $<HTMLButtonElement>('confirm-cancel').focus();
  return new Promise((resolve) => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true }));
}
