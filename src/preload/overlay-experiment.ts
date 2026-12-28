// Test-only slim pill experiment "anim" (shared/pill-experiment.ts): from key release until the result, a 1x1 px
// element keeps a tiny animation running so the compositor keeps producing frames. Without UPDRAFT_STAGE_CSV and
// UPDRAFT_EXP_PILL=anim nothing here runs.
import { ipcRenderer } from 'electron';
import { OverlayChannel } from '../shared/overlay-protocol';
import { keepAliveFor, pillExperiment } from '../shared/pill-experiment';

// The main tsconfig has no DOM types; only these are used.
interface El {
  id: string;
  textContent: string | null;
  style: { cssText: string };
  remove(): void;
}
declare const document: {
  createElement(tag: string): El;
  getElementById(id: string): El | null;
  head: { appendChild(el: El): void };
  body: { appendChild(el: El): void } | null;
};

const ID = 'exp-keepalive';
// Inline !important beats the page's "no animation" rules (the frozen slim wave, reduced motion).
const STYLE =
  'position: fixed !important; left: 0 !important; bottom: 0 !important; width: 1px !important; height: 1px !important; ' +
  'background: #fff !important; pointer-events: none !important; animation: exp-keepalive 0.7s ease-in-out infinite alternate !important;';

if (pillExperiment(process.env) === 'anim') {
  let slim = false;
  const set = (on: boolean) => {
    const running = document.getElementById(ID);
    if (on && !running && document.body) {
      if (!document.getElementById(`${ID}-style`)) {
        const css = document.createElement('style');
        css.id = `${ID}-style`;
        css.textContent = '@keyframes exp-keepalive { from { opacity: 0.01; } to { opacity: 0.02; } }';
        document.head.appendChild(css);
      }
      const el = document.createElement('div');
      el.id = ID;
      el.style.cssText = STYLE;
      document.body.appendChild(el);
    } else if (!on && running) {
      running.remove();
    }
  };
  ipcRenderer.on(OverlayChannel.Mode, (_event, on: boolean) => {
    slim = on === true;
    if (!slim) set(false);
  });
  ipcRenderer.on(OverlayChannel.State, (_event, state: { kind?: unknown }) => set(keepAliveFor(slim, String(state?.kind))));
}
