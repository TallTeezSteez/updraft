// <ud-modal>: a pop-up built from the shared theme's .scrim + .dialog (theme/components.css), with the small part of
// the built-in <dialog> element's API that the pages use: showModal(), close(value), open, returnValue, and the
// 'close' and 'cancel' events. The scrim class is on only while the pop-up is open, which is how the theme's
// dialog-keys.js (Escape closes the top dialog, Tab moves into it) finds the one on top.

export class ModalElement extends HTMLElement {
  /** What closed it: a button's value ("ok", "cancel", ...), or '' for Escape and a click outside. */
  returnValue = '';

  get open(): boolean {
    return !this.hidden;
  }

  connectedCallback(): void {
    // A press on the dark area around the box (what dialog-keys.js sends for Escape too) asks to close.
    this.addEventListener('mousedown', (e) => {
      if (e.target === this) this.cancel();
    });
    // Escape with the cursor inside the pop-up (dialog-keys.js covers the cursor being on the page behind it).
    this.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      // Asked once every other Escape listener has run, the same order as a built-in <dialog>: the page's own
      // Escape handlers still see the pop-up open, and a hotkey being recorded can still say no to closing.
      setTimeout(() => this.cancel());
    });
    // An x in the header: <button type="button" data-close>.
    this.addEventListener('click', (e) => {
      if (e.target instanceof Element && e.target.closest('[data-close]')) this.cancel();
    });
    // <form method="dialog"> only closes a real <dialog>; here its buttons close the pop-up with their value.
    this.addEventListener('submit', (e) => {
      const form = e.target;
      if (!(form instanceof HTMLFormElement) || form.getAttribute('method') !== 'dialog') return;
      e.preventDefault();
      const by = e.submitter;
      this.close(by instanceof HTMLButtonElement ? by.value : '');
    });
  }

  showModal(): void {
    if (this.open) return;
    this.hidden = false;
    this.classList.add('scrim');
    // Like <dialog>: the cursor starts on the first control (a text box if there is one, else the first button).
    const first =
      this.querySelector<HTMLElement>('[autofocus]') ??
      this.querySelector<HTMLElement>('input:not([type=hidden]):not([disabled]), select:not([disabled]), textarea:not([disabled])') ??
      this.querySelector<HTMLElement>('button:not([disabled]):not([data-close])');
    first?.focus({ preventScroll: true });
  }

  close(value?: string): void {
    if (!this.open) return;
    if (value !== undefined) this.returnValue = value;
    this.hidden = true;
    this.classList.remove('scrim');
    this.dispatchEvent(new Event('close'));
  }

  /** Escape, a click outside or the x: closes unless a 'cancel' listener says no (preventDefault). */
  private cancel(): void {
    if (this.dispatchEvent(new Event('cancel', { cancelable: true }))) this.close();
  }
}

if (!customElements.get('ud-modal')) customElements.define('ud-modal', ModalElement);

/** True while any pop-up is open. */
export function modalOpen(): boolean {
  return document.querySelector('ud-modal.scrim') !== null;
}
