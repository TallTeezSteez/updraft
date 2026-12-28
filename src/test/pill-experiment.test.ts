// Test-only slim pill experiments (UPDRAFT_EXP_PILL): each value changes only what it says, and nothing without it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Overlay, type OverlayDeps, type PillWindow } from '../main/overlay';
import type { Rect } from '../main/pill-layout';
import { OverlayChannel, type OverlayState } from '../shared/overlay-protocol';
import { keepAliveFor, pillExperiment } from '../shared/pill-experiment';

test('the knob: only hide or anim, and only with UPDRAFT_STAGE_CSV', () => {
  assert.equal(pillExperiment({}), null);
  assert.equal(pillExperiment({ UPDRAFT_EXP_PILL: 'hide' }), null, 'ignored without stage timing');
  assert.equal(pillExperiment({ UPDRAFT_STAGE_CSV: 'x.csv' }), null);
  assert.equal(pillExperiment({ UPDRAFT_STAGE_CSV: 'x.csv', UPDRAFT_EXP_PILL: 'hide' }), 'hide');
  assert.equal(pillExperiment({ UPDRAFT_STAGE_CSV: 'x.csv', UPDRAFT_EXP_PILL: 'anim' }), 'anim');
  for (const bad of ['HIDE', 'on', '1', '']) assert.equal(pillExperiment({ UPDRAFT_STAGE_CSV: 'x.csv', UPDRAFT_EXP_PILL: bad }), null, bad);
});

test('anim: the keep-alive runs only in the slim pill, from key release (transcribing) until the result', () => {
  for (const kind of ['transcribing', 'polishing']) {
    assert.equal(keepAliveFor(true, kind), true, kind);
    assert.equal(keepAliveFor(false, kind), false, `${kind}, today's pill`);
  }
  for (const kind of ['idle', 'listening', 'done', 'info', 'error']) assert.equal(keepAliveFor(true, kind), false, kind);
});

/** Everything the overlay does to its window and page, in order. */
function recordingWindow(log: string[]): PillWindow & { visible: boolean } {
  return {
    visible: false,
    webContents: { send: (channel: string, ...args: unknown[]) => void log.push(`send ${channel} ${JSON.stringify(args[0])}`) },
    setBounds: (b: Rect) => void log.push(`bounds ${b.width}x${b.height}`),
    showInactive() {
      this.visible = true;
      log.push('show');
    },
    hide() {
      this.visible = false;
      log.push('hide');
    },
    isVisible() {
      return this.visible;
    },
    isDestroyed: () => false,
    setAlwaysOnTop: () => {},
    moveTop: () => {},
    setVisibleOnAllWorkspaces: () => {},
    setIgnoreMouseEvents: (on: boolean) => void log.push(`ignore ${on}`),
    loadFile: async () => {},
  };
}

/** One dictation through the pill: talk, release, polish, done, back. Returns the log from the key press on. */
async function dictation(opts: { slim: boolean; experimentHide?: boolean }): Promise<{ log: string[]; visibleWhileBusy: boolean[] }> {
  const log: string[] = [];
  const win = recordingWindow(log);
  const deps: OverlayDeps = {
    createWindow: () => win,
    cursorDisplay: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    cursorPoint: () => ({ x: -1000, y: -1000 }),
    on: () => {},
    pagePath: () => 'overlay.html',
  };
  const overlay = new Overlay({ idle: () => null, slim: () => opts.slim, slimWaveDelayMs: 0, experimentHide: opts.experimentHide }, deps);
  await overlay.init();
  log.length = 0;
  const visibleWhileBusy: boolean[] = [];
  const show = (s: OverlayState) => overlay.show(s);
  show({ kind: 'listening' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  show({ kind: 'transcribing' });
  visibleWhileBusy.push(win.visible);
  show({ kind: 'polishing' });
  visibleWhileBusy.push(win.visible);
  show({ kind: 'done', text: 'ok' });
  overlay.hide();
  return { log, visibleWhileBusy };
}

test('hide: the slim window hides at key release and shows again with the result; nothing else changes', async () => {
  const base = await dictation({ slim: true });
  const exp = await dictation({ slim: true, experimentHide: true });
  assert.deepEqual(base.visibleWhileBusy, [true, true]);
  assert.deepEqual(exp.visibleWhileBusy, [false, false]);
  const transcribing = `send ${OverlayChannel.State} {"kind":"transcribing"}`;
  // Same as today with exactly one "hide" after the transcribing message and one "show" with the result.
  const expected = [...base.log];
  expected.splice(expected.indexOf(transcribing) + 1, 0, 'hide');
  const done = expected.findIndex((l) => l.includes('"kind":"done"'));
  const firstBoundsAfter = expected.findIndex((l, i) => i > done && l.startsWith('bounds'));
  expected.splice(firstBoundsAfter + 1, 0, 'show');
  assert.deepEqual(exp.log, expected);
});

test('hide does nothing to the pill when the slim pill is off, and no experiment is exactly today', async () => {
  assert.deepEqual((await dictation({ slim: false, experimentHide: true })).log, (await dictation({ slim: false })).log);
  assert.deepEqual((await dictation({ slim: true, experimentHide: false })).log, (await dictation({ slim: true })).log);
});

test('anim: the page gets a 1x1 keep-alive while busy in the slim pill, and loses it at the result', async () => {
  // Load the pill's preload part with a fake Electron and a fake page.
  const listeners = new Map<string, (event: unknown, ...args: unknown[]) => void>();
  const electronPath = require.resolve('electron');
  require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: { ipcRenderer: { on: (channel: string, fn: (event: unknown, ...args: unknown[]) => void) => listeners.set(channel, fn) } },
  } as unknown as NodeJS.Module;
  const nodes = new Map<string, { id: string; style: { cssText: string }; textContent: string | null; remove(): void }>();
  const make = () => {
    const el = {
      id: '',
      textContent: null as string | null,
      style: { cssText: '' },
      remove: () => void nodes.delete(el.id),
    };
    return el;
  };
  const add = (el: ReturnType<typeof make>) => void nodes.set(el.id, el);
  (globalThis as { document?: unknown }).document = {
    createElement: make,
    getElementById: (id: string) => nodes.get(id) ?? null,
    head: { appendChild: add },
    body: { appendChild: add },
  };
  const saved = { csv: process.env.UPDRAFT_STAGE_CSV, exp: process.env.UPDRAFT_EXP_PILL };
  process.env.UPDRAFT_STAGE_CSV = 'x.csv';
  process.env.UPDRAFT_EXP_PILL = 'anim';
  try {
    require('../preload/overlay-experiment');
  } finally {
    if (saved.csv === undefined) delete process.env.UPDRAFT_STAGE_CSV;
    if (saved.exp === undefined) delete process.env.UPDRAFT_EXP_PILL;
  }
  const state = (kind: string) => listeners.get(OverlayChannel.State)!(null, { kind });
  const mode = (on: boolean) => listeners.get(OverlayChannel.Mode)!(null, on);
  const running = () => nodes.has('exp-keepalive');

  state('transcribing');
  assert.equal(running(), false, "today's pill: nothing");
  mode(true);
  for (const kind of ['idle', 'listening']) {
    state(kind);
    assert.equal(running(), false, kind);
  }
  state('transcribing');
  assert.equal(running(), true, 'from key release');
  assert.match(nodes.get('exp-keepalive')!.style.cssText, /width: 1px.*height: 1px.*animation: exp-keepalive 0\.7s/);
  assert.match(nodes.get('exp-keepalive-style')!.textContent ?? '', /opacity: 0\.01.*opacity: 0\.02/);
  state('polishing');
  assert.equal(running(), true);
  state('done');
  assert.equal(running(), false, 'stops at the result');
  state('transcribing');
  mode(false);
  assert.equal(running(), false, 'switching the slim pill off removes it');
});
