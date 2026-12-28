import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { OverlayChannel, type OverlayState } from '../shared/overlay-protocol';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { WAVE_BARS, WAVE_MAX_PX, WAVE_MIN_PX, WAVE_FRAME_MS, barHeights, isBusyKind, levelToTarget, slimLook, stepEnvelope, waveIsFlat } from '../shared/pill-wave';
import { normalizeSettings } from '../main/settings';
import { HOVER_POLL_MS, ON_TOP_EVERY_MS, Overlay, SLIM_WAVE_DELAY_MS, slimMouseFor, type OverlayDeps, type PillWindow } from '../main/overlay';
import { HOVER_CLOSE_AFTER_MS, idleLineRect, idlePillRect } from '../shared/pill-hover';
import {
  LIVE_GAP,
  PILL_BOTTOM_MARGIN,
  PILL_HEIGHT,
  SLIM_LINE,
  SLIM_SIZES,
  containsPoint,
  liveBounds,
  pillBounds,
  slimLineRect,
  slimPillBounds,
  slimShapeFor,
  type Rect,
  type SlimShape,
} from '../main/pill-layout';

// Slim pill, step 1: a thin line that grows on hover and opens into a wave while you talk. Off by default.

test('slim pill: off by default; only a real true turns it on', () => {
  assert.equal(DEFAULT_SETTINGS.slimPill, false);
  for (const bad of ['yes', 1, null, undefined, {}]) {
    assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, slimPill: bad as unknown as boolean }).slimPill, false);
  }
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, slimPill: true }).slimPill, true);
});

// ---- Layout ----

const SHAPES: SlimShape[] = ['idle', 'wave', 'text'];
const MONITORS: Rect[] = [
  { x: 0, y: 0, width: 2560, height: 1392 }, // main monitor, 100 %
  { x: -1536, y: 0, width: 1536, height: 824 }, // left monitor at 125 % (1920 px wide), negative x
  { x: 337, y: -720, width: 1281, height: 720 }, // above, odd width, negative y
];

test('slim pill: every size is even, so centring never lands on half a pixel', () => {
  for (const shape of SHAPES) {
    assert.equal(SLIM_SIZES[shape].width % 2, 0, shape);
  }
  assert.equal(SLIM_LINE.width % 2, 0);
  // One idle window for the line and the hover pill: 112 x 30 plus its whole 0 5px 16px shadow.
  assert.deepEqual(SLIM_SIZES.idle, { width: 112 + 2 * 16, height: 62 });
  assert.deepEqual(SLIM_SIZES.wave, { width: 78, height: 20 });
  assert.equal(SLIM_SIZES.text.height, PILL_HEIGHT, "the text states are today's 46 px pill");
});

test('slim pill: the line keeps the same place in all three window sizes, on every monitor', () => {
  for (const work of MONITORS) {
    const lines = SHAPES.map((shape) => slimLineRect(slimPillBounds(work, shape), shape));
    for (const line of lines) assert.deepEqual(line, lines[0], `monitor at ${work.x},${work.y}`);
    assert.ok(Number.isInteger(lines[0].x) && Number.isInteger(lines[0].y), 'whole pixels');
    // The line's bottom edge: the same as today's pill, above the taskbar. The wave and text windows end there.
    assert.equal(lines[0].y + lines[0].height, work.y + work.height - PILL_BOTTOM_MARGIN);
    for (const shape of SHAPES) {
      const b = slimPillBounds(work, shape);
      const below = shape === 'idle' ? 33 : 0;
      assert.equal(b.y + b.height, work.y + work.height - PILL_BOTTOM_MARGIN + below, shape);
      assert.ok(b.x >= work.x && b.x + b.width <= work.x + work.width, 'never off the monitor');
      assert.ok(b.y + b.height <= work.y + work.height, 'never over the taskbar');
    }
  }
});

test('slim pill: which shape each state has (hover never changes it)', () => {
  assert.equal(slimShapeFor(null), 'idle');
  assert.equal(slimShapeFor('idle'), 'idle');
  assert.equal(slimShapeFor('listening'), 'wave');
  for (const kind of ['transcribing', 'polishing'] as const) assert.equal(slimShapeFor(kind), 'wave', 'no resize while speech-to-text runs');
  for (const kind of ['done', 'info', 'error'] as const) assert.equal(slimShapeFor(kind), 'text');
});

test('slim pill: hit test edges, negative coordinates and two monitors with different scaling', () => {
  const [main, left] = MONITORS;
  const box = slimPillBounds(main, 'idle');
  assert.ok(containsPoint(box, { x: box.x, y: box.y }), 'top-left corner is inside');
  assert.ok(containsPoint(box, { x: box.x + box.width - 1, y: box.y + box.height - 1 }), 'last pixel is inside');
  assert.ok(!containsPoint(box, { x: box.x + box.width, y: box.y }), 'right edge is outside');
  assert.ok(!containsPoint(box, { x: box.x, y: box.y + box.height }), 'bottom edge is outside');
  assert.ok(!containsPoint(box, { x: box.x - 1, y: box.y }), 'left of it is outside');
  // The window holds the line with room on every side, including below it.
  const line = slimLineRect(box, 'idle');
  assert.ok(line.x - box.x >= 16 && line.y - box.y >= 16 && box.y + box.height - (line.y + line.height) >= 16);
  // The monitor on the left (negative x, 125 %): its own pill, in its own space.
  const leftBox = slimPillBounds(left, 'idle');
  assert.ok(leftBox.x < 0);
  assert.equal(leftBox.x, -1536 + (1536 - 144) / 2);
  const leftLine = slimLineRect(leftBox, 'idle');
  assert.ok(containsPoint(leftBox, { x: leftLine.x + 1, y: leftLine.y + 1 }));
  assert.ok(!containsPoint(box, { x: leftLine.x + 1, y: leftLine.y + 1 }), "a point on one monitor's pill isn't on the other's");
});

test("live box: the same gap above today's pill and the shorter slim wave", () => {
  for (const work of MONITORS) {
    for (const shape of ['text', 'wave'] as const) {
      const pill = slimPillBounds(work, shape);
      const box = liveBounds(work, { width: 300, height: 44 }, pill.height);
      assert.equal(pill.y - (box.y + box.height), LIVE_GAP, `${shape} on ${work.x},${work.y}`);
    }
    // Without a height it's today's pill, as before.
    assert.deepEqual(liveBounds(work, { width: 300, height: 44 }), liveBounds(work, { width: 300, height: 44 }, PILL_HEIGHT));
    assert.equal(pillBounds(work, { width: 96, height: 46 }).y - (liveBounds(work, { width: 300, height: 44 }).y + 44), LIVE_GAP);
  }
});

// ---- Wave math ----

test('wave: silence is flat 2 px bars; room noise stays flat', () => {
  for (const peak of [0, -1, NaN, 0.002, 0.005]) assert.equal(levelToTarget(peak), 0, String(peak));
  assert.deepEqual(barHeights(0), new Array(WAVE_BARS).fill(WAVE_MIN_PX));
  assert.deepEqual(barHeights(0, 12345), new Array(WAVE_BARS).fill(WAVE_MIN_PX));
  assert.ok(waveIsFlat(0, 0));
  assert.ok(!waveIsFlat(0.2, 0) && !waveIsFlat(0, 0.2));
});

test('wave: voice moves the bars, louder is taller, never past the top', () => {
  assert.ok(levelToTarget(0.05) > 0);
  assert.ok(levelToTarget(0.3) > levelToTarget(0.05));
  assert.equal(levelToTarget(1), 1);
  assert.equal(levelToTarget(50), 1);
  for (const env of [0, 0.3, 1, 2, -1, NaN]) {
    for (const t of [0, 500, 2000]) {
      for (const h of barHeights(env, t)) assert.ok(h >= WAVE_MIN_PX && h <= WAVE_MAX_PX, `${env} ${t} ${h}`);
    }
  }
  assert.equal(Math.max(...barHeights(1)), WAVE_MAX_PX);
});

test('wave: the middle bar is the tallest', () => {
  for (const env of [0.2, 0.6, 1]) {
    for (let t = 0; t < 3000; t += 37) {
      const h = barHeights(env, t);
      const mid = h[(WAVE_BARS - 1) / 2];
      assert.ok(h.every((v) => v <= mid), `env ${env} at ${t}`);
    }
  }
});

test('wave: fast rise, slow fall, and it glides between the ~10 levels a second', () => {
  const up = stepEnvelope(0, 1, WAVE_FRAME_MS);
  const down = 1 - stepEnvelope(1, 0, WAVE_FRAME_MS);
  assert.ok(up > down * 2, `rise ${up} vs fall ${down}`);
  // One level every 100 ms, drawn at 30 fps: three in-between frames, each closer to the level, none overshooting.
  let env = 0;
  const frames: number[] = [];
  for (let i = 0; i < 3; i++) frames.push((env = stepEnvelope(env, 0.8, WAVE_FRAME_MS)));
  assert.ok(frames[0] > 0 && frames[0] < frames[1] && frames[1] < frames[2] && frames[2] <= 0.8, frames.join(' '));
  // The same speed whatever the frame rate.
  const twoSmall = stepEnvelope(stepEnvelope(0, 1, WAVE_FRAME_MS / 2), 1, WAVE_FRAME_MS / 2);
  assert.ok(Math.abs(twoSmall - up) < 1e-9);
  // Falls all the way to flat and then stops (drawing stops when flat).
  env = 1;
  let steps = 0;
  while (!waveIsFlat(env, 0) && steps < 200) {
    env = stepEnvelope(env, 0, WAVE_FRAME_MS);
    steps++;
  }
  assert.equal(env, 0);
  assert.ok(steps > 5 && steps < 60, `${steps} frames to fall`);
  assert.ok(stepEnvelope(0.5, 0.5, 1e9) <= 1 && stepEnvelope(NaN, 2, 10) <= 1, 'bounded');
});

// ---- The pill window (fake Electron) ----

class FakeWindow implements PillWindow {
  bounds: Rect | null = null;
  visible = false;
  boundsCalls: Rect[] = [];
  sent: [string, unknown][] = [];
  ignoring: boolean[] = [];
  readonly webContents = { send: (channel: string, ...args: unknown[]) => void this.sent.push([channel, args[0]]) };
  setBounds(b: Rect): void {
    this.bounds = b;
    this.boundsCalls.push(b);
  }
  showInactive(): void {
    this.visible = true;
  }
  hide(): void {
    this.visible = false;
  }
  isVisible(): boolean {
    return this.visible;
  }
  isDestroyed(): boolean {
    return false;
  }
  onTop = 0;
  setAlwaysOnTop(): void {}
  moveTop(): void {
    this.onTop++;
  }
  setVisibleOnAllWorkspaces(): void {}
  /** Each setIgnoreMouseEvents call as catch / through; `extra` counts calls with a second argument (none allowed). */
  mouse: string[] = [];
  extra = 0;
  setIgnoreMouseEvents(ignore: boolean, ...rest: unknown[]): void {
    this.ignoring.push(ignore);
    this.mouse.push(!ignore ? 'catch' : 'through');
    if (rest.length > 0) this.extra++;
  }
  async loadFile(): Promise<void> {}
}

const WORK = MONITORS[0];
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const IDLE: Extract<OverlayState, { kind: 'idle' }> = { kind: 'idle', meetingRecording: false, hotkey: 'F13', meetingHotkey: 'Ctrl+Alt+M' };

async function rig(opts: { slim: boolean; pillIdle: boolean }) {
  const win = new FakeWindow();
  const display = { current: { id: 1, workArea: WORK } };
  /** The mouse on screen, and how often main read it. Far from the pill until a test moves it. */
  const cursor = { x: -1000, y: -1000, reads: 0 };
  const listeners = new Map<string, (sender: unknown, ...args: unknown[]) => void>();
  const deps: OverlayDeps = {
    createWindow: () => win,
    cursorDisplay: () => display.current,
    cursorPoint: () => {
      cursor.reads++;
      return { x: cursor.x, y: cursor.y };
    },
    on: (channel, listener) => void listeners.set(channel, listener),
    pagePath: () => 'overlay.html',
  };
  const setting = { ...opts };
  const idle = () => IDLE;
  const overlay = new Overlay({ idle: () => (setting.pillIdle ? idle() : null), slim: () => setting.slim, slimWaveDelayMs: 0 }, deps);
  const heights: number[] = [];
  overlay.onHeight = (h) => heights.push(h);
  await overlay.init();
  const fromPage = (channel: string, ...args: unknown[]) => listeners.get(channel)!(win.webContents, ...args);
  const fromStranger = (channel: string, ...args: unknown[]) => listeners.get(channel)!({}, ...args);
  const followTimer = () => (overlay as unknown as { followTimer: unknown }).followTimer;
  const pollTimer = () => (overlay as unknown as { pollTimer: unknown }).pollTimer;
  /** Puts the mouse at a point in the idle window's own pixels. */
  const pointAt = (x: number, y: number) => {
    const w = win.bounds!;
    cursor.x = w.x + x;
    cursor.y = w.y + y;
  };
  return { win, overlay, setting, heights, fromPage, fromStranger, followTimer, pollTimer, display, cursor, pointAt };
}

/** Lets the slim wave's (0 ms in tests) timer fire. */
const waveOpens = () => new Promise<void>((resolve) => setTimeout(resolve, 2));

/** A whole slim dictation: talk, transcribe, polish, done, back. Returns the window resizes while it was on screen. */
async function dictate(overlay: Overlay, win: FakeWindow, between?: () => void): Promise<number> {
  const before = win.boundsCalls.length;
  overlay.show({ kind: 'listening' });
  await waveOpens();
  overlay.level(0.2);
  overlay.show({ kind: 'transcribing' });
  between?.();
  overlay.show({ kind: 'polishing' });
  overlay.show({ kind: 'done', text: 'a much longer piece of text than before' });
  const during = win.boundsCalls.length - before;
  overlay.hide();
  return during;
}

test('slim pill + "show when idle" off: nothing shows and nothing runs between dictations; the wave still shows', async () => {
  const { win, overlay, followTimer } = await rig({ slim: true, pillIdle: false });
  assert.equal(win.visible, false, 'nothing on screen');
  assert.equal(followTimer(), null, 'no timer running');
  assert.equal(win.boundsCalls.length, 0);
  overlay.show({ kind: 'listening' });
  await waveOpens();
  assert.equal(win.visible, true, 'the wave shows while dictating');
  assert.deepEqual(win.bounds, slimPillBounds(WORK, 'wave'));
  assert.ok(win.sent.some(([c, v]) => c === OverlayChannel.Mode && v === true), 'the page was told before anything showed');
  overlay.level(0.3);
  assert.ok(win.sent.some(([c]) => c === OverlayChannel.Level), 'levels reach the wave');
  overlay.show({ kind: 'transcribing' });
  overlay.hide();
  assert.equal(win.visible, false);
  assert.equal(followTimer(), null);
  assert.ok(overlay.lastDictationResizes !== null && overlay.lastDictationResizes <= 2);
});

test('slim pill: at most 2 window resizes per dictation, whatever the text', async () => {
  for (const pillIdle of [true, false]) {
    const { win, overlay } = await rig({ slim: true, pillIdle });
    for (let i = 0; i < 3; i++) {
      const during = await dictate(overlay, win);
      assert.ok(during <= 2, `pillIdle ${pillIdle}: ${during} resizes`);
      assert.equal(overlay.lastDictationResizes, during, 'the test hook reports it');
    }
    // An error after a dictation keeps the same text-sized window too.
    overlay.show({ kind: 'listening', handsFree: true });
    await waveOpens();
    overlay.show({ kind: 'error', text: 'Microphone unavailable' });
    overlay.hide();
    assert.ok(overlay.lastDictationResizes! <= 2);
  }
});

test('slim pill: moving the mouse to another monitor mid-dictation no longer adds a third window change', async () => {
  // Guard finding: one dictation logged 3 resizes. The text states re-read the monitor under the mouse, so moving it
  // to another monitor between "Transcribing" and "Done" moved the window again. A dictation now stays where it began.
  const { win, overlay, display } = await rig({ slim: true, pillIdle: true });
  const during = await dictate(overlay, win, () => (display.current = { id: 2, workArea: MONITORS[1] }));
  assert.equal(during, 2);
  assert.ok(win.boundsCalls.slice(-3, -1).every((b) => b.x >= 0), 'the wave and the text stayed on the first monitor');
  // Back to idle, it follows the mouse again.
  assert.deepEqual(win.bounds, slimPillBounds(MONITORS[1], 'idle'));
});

test('slim pill: the hotkey press only sets a timer; the wave opens after the mic has had time to open', async () => {
  // Guard finding: key down -> mic open p95 went from 16-25 ms to 50 ms with the slim pill on. At the press the slim
  // pill moved its window (line -> wave) and started the page's animation, right before recorder.start().
  for (const pillIdle of [true, false]) {
    const { win, overlay } = await rig({ slim: true, pillIdle });
    const calls = win.boundsCalls.length;
    const sent = win.sent.length;
    const ignoring = win.ignoring.length;
    const visible = win.visible;
    const result: unknown = overlay.show({ kind: 'listening' });
    assert.equal(result, undefined, 'returns nothing to wait on');
    assert.ok(!((result as object | undefined) instanceof Promise));
    assert.equal(win.boundsCalls.length, calls, 'no window move at the key press');
    assert.equal(win.sent.length, sent, 'nothing sent to the page at the key press');
    assert.equal(win.ignoring.length, ignoring);
    assert.equal(win.visible, visible, 'not shown at the key press');
    await waveOpens();
    assert.deepEqual(win.bounds, slimPillBounds(WORK, 'wave'), 'then the wave opens');
    assert.equal(win.boundsCalls.length, calls + 1, 'with one window move');
    assert.deepEqual(win.sent.at(-1), [OverlayChannel.State, { kind: 'listening' }], 'the page animates after the window is the right size');
    assert.equal(win.visible, true);
    // A held dictation turning hands-free updates the wave without moving it.
    overlay.show({ kind: 'listening', handsFree: true });
    assert.equal(win.boundsCalls.length, calls + 1);
    assert.deepEqual(win.sent.at(-1), [OverlayChannel.State, { kind: 'listening', handsFree: true }]);
    overlay.hide();
  }
  assert.equal(SLIM_WAVE_DELAY_MS, 60);
});

test('slim pill: a very short tap never opens the wave', async () => {
  const { win, overlay } = await rig({ slim: true, pillIdle: true });
  const calls = win.boundsCalls.length;
  overlay.show({ kind: 'listening' });
  overlay.show({ kind: 'info', text: 'Too short' });
  await waveOpens();
  assert.deepEqual(win.bounds, slimPillBounds(WORK, 'text'), 'straight to the text pill');
  assert.equal(win.boundsCalls.length, calls + 1);
  assert.ok(!win.sent.some(([c, v]) => c === OverlayChannel.State && (v as OverlayState).kind === 'listening'));
  overlay.show({ kind: 'listening' });
  overlay.hide();
  await waveOpens();
  assert.deepEqual(win.bounds, slimPillBounds(WORK, 'idle'), 'a cancelled dictation leaves no wave behind');
});

/**
 * Moves the fake clock forward in 10 ms steps (the fake Date jumps to the end of each tick, so one long tick would
 * give every timer inside it the same "now").
 */
function run(t: { mock: { timers: { tick(ms: number): void } } }, ms: number): void {
  for (let done = 0; done < ms; done += 10) t.mock.timers.tick(Math.min(10, ms - done));
}

/** Hover messages main sent to the page, in order. */
const hoverSent = (win: FakeWindow) => win.sent.filter(([c]) => c === OverlayChannel.Hover).map(([, v]) => v);

test('slim pill: hover by polling the mouse; it never moves or resizes the window, only switches clicks on and off', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  return (async () => {
    const { win, overlay, followTimer, pollTimer, cursor, pointAt } = await rig({ slim: true, pillIdle: true });
    assert.deepEqual(win.bounds, slimPillBounds(WORK, 'idle'));
    assert.deepEqual(win.mouse, ['through'], 'idle: clicks go through (no forwarding)');
    assert.ok(followTimer() !== null && pollTimer() !== null);
    const n = win.boundsCalls.length;
    const line = idleLineRect();
    const pill = idlePillRect();
    // Far away: polled at 20 Hz, nothing happens.
    run(t, HOVER_POLL_MS * 4);
    assert.equal(cursor.reads, 4, 'one read per 50 ms');
    assert.deepEqual(hoverSent(win), []);
    // 8 px under the line opens it at the next poll: clicks caught, the page told.
    pointAt(line.x + 10, line.y + line.height + 7);
    run(t, HOVER_POLL_MS);
    assert.equal(overlay.testState().hovered, true);
    assert.equal(win.mouse.at(-1), 'catch', 'open: the buttons take clicks');
    assert.deepEqual(hoverSent(win), [true]);
    // Wobbling up to 6 px off the pill: stays open.
    for (let i = 0; i < 10; i++) {
      pointAt(pill.x + 20, pill.y + pill.height - 1 + (i % 2 ? 6 : 0));
      run(t, HOVER_POLL_MS);
    }
    assert.equal(overlay.testState().hovered, true);
    // 7 px under: off it, but back within 80 ms keeps it open.
    pointAt(pill.x + 20, pill.y + pill.height + 6);
    run(t, HOVER_POLL_MS);
    pointAt(line.x + 10, line.y + 2);
    run(t, HOVER_POLL_MS);
    run(t, HOVER_CLOSE_AFTER_MS * 2);
    assert.equal(overlay.testState().hovered, true, 'came back in time');
    // Away for 80 ms: closes once, clicks go through again.
    pointAt(-500, -500);
    run(t, HOVER_POLL_MS);
    assert.equal(overlay.testState().hovered, true, 'not at once');
    run(t, HOVER_CLOSE_AFTER_MS);
    assert.equal(overlay.testState().hovered, false);
    assert.equal(win.mouse.at(-1), 'through');
    assert.deepEqual(hoverSent(win), [true, false]);
    // Many opens and closes: no setBounds, one mouse switch each.
    for (let i = 0; i < 5; i++) {
      pointAt(line.x + 1, line.y + 1);
      run(t, HOVER_POLL_MS);
      pointAt(-500, -500);
      run(t, HOVER_POLL_MS + HOVER_CLOSE_AFTER_MS);
    }
    assert.equal(win.boundsCalls.length, n, 'no setBounds on hover');
    assert.deepEqual(win.mouse, ['through', ...Array(6).fill(['catch', 'through']).flat()]);
    assert.ok(!win.sent.some(([c]) => c === OverlayChannel.Size));
    assert.equal(win.extra, 0, 'never a forward option');
    overlay.dispose();
  })();
});

test('slim pill: the mouse poll runs only while the idle line is on screen', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  return (async () => {
    // Slim on, idle shown: polling.
    const r = await rig({ slim: true, pillIdle: true });
    assert.ok(r.pollTimer() !== null, 'idle line: polling');
    // Open it, then a key press: the poll stops at once, and the press itself changes nothing in the window.
    const line = idleLineRect();
    r.pointAt(line.x + 1, line.y + 1);
    run(t, HOVER_POLL_MS);
    const mouse = r.win.mouse.length;
    const sent = r.win.sent.length;
    const bounds = r.win.boundsCalls.length;
    r.overlay.show({ kind: 'listening' });
    assert.equal(r.pollTimer(), null, 'listening: stopped');
    assert.equal(r.win.mouse.length, mouse, 'nothing at the key press');
    assert.equal(r.win.sent.length, sent);
    assert.equal(r.win.boundsCalls.length, bounds);
    const reads = r.cursor.reads;
    run(t, SLIM_WAVE_DELAY_MS);
    assert.deepEqual(r.win.bounds, slimPillBounds(WORK, 'wave'));
    assert.equal(r.win.mouse.length, mouse, 'the wave keeps "catch" (already on): no extra switch');
    for (const kind of ['transcribing', 'polishing'] as const) {
      r.overlay.show({ kind });
      assert.equal(r.pollTimer(), null, kind);
    }
    r.overlay.show({ kind: 'done', text: 'ok' });
    assert.equal(r.pollTimer(), null, 'text: stopped');
    run(t, 1000);
    assert.equal(r.cursor.reads, reads, 'no mouse reads from key press to the end of the text');
    // Back to the line (mouse elsewhere now): polling again, closed.
    r.cursor.x = -1000;
    r.cursor.y = -1000;
    run(t, 2000);
    assert.equal(r.overlay.testState().kind, 'idle');
    assert.ok(r.pollTimer() !== null);
    assert.equal(r.overlay.testState().hovered, false);
    assert.equal(r.win.mouse.at(-1), 'through');
    // "Show when idle" off: hidden, stopped.
    r.setting.pillIdle = false;
    r.overlay.refreshIdle();
    assert.equal(r.win.visible, false);
    assert.equal(r.pollTimer(), null, 'hidden: stopped');
    r.setting.pillIdle = true;
    r.overlay.refreshIdle();
    assert.ok(r.pollTimer() !== null);
    // Slim off: stopped.
    r.setting.slim = false;
    r.overlay.refreshIdle();
    assert.equal(r.pollTimer(), null, 'slim off: stopped');
    r.setting.slim = true;
    r.overlay.refreshIdle();
    assert.ok(r.pollTimer() !== null);
    // Dispose: stopped.
    r.overlay.dispose();
    assert.equal(r.pollTimer(), null, 'disposed: stopped');
    const after = r.cursor.reads;
    run(t, 1000);
    assert.equal(r.cursor.reads, after);
    // Slim pill off, or "show when idle" off: never polls.
    for (const opts of [{ slim: false, pillIdle: true }, { slim: true, pillIdle: false }]) {
      const q = await rig(opts);
      run(t, 1000);
      assert.equal(q.pollTimer(), null, JSON.stringify(opts));
      assert.equal(q.cursor.reads, 0);
      q.overlay.dispose();
    }
  })();
});

test('slim pill: no mouse forwarding anywhere in the pill (a global mouse hook on Windows)', () => {
  const src = (p: string) => readFileSync(path.join(__dirname, '..', '..', 'src', ...p.split('/')), 'utf8');
  for (const file of ['main/overlay.ts', 'overlay/overlay.ts', 'preload/overlay.ts', 'shared/overlay-protocol.ts', 'shared/pill-hover.ts']) {
    assert.ok(!/forward\s*:/.test(src(file)), `${file}: no { forward: ... }`);
    assert.ok(!/'forward'/.test(src(file)), `${file}: no 'forward' mode`);
  }
  // The page doesn't track the mouse itself any more; main's poll is the source of truth.
  const page = src('overlay/overlay.ts');
  assert.ok(!page.includes("'mousemove'") && !page.includes('inIdleWindow'));
});

test('slim pill: mouse rules per state', () => {
  assert.equal(slimMouseFor('idle', false), 'through');
  assert.equal(slimMouseFor(null, false), 'through');
  assert.equal(slimMouseFor('idle', true), 'catch');
  assert.equal(slimMouseFor('listening', false), 'catch');
  for (const kind of ['transcribing', 'polishing', 'done', 'info', 'error'] as const) assert.equal(slimMouseFor(kind, true), 'through', kind);
});

test('slim pill: from the idle line, a dictation adds exactly one mouse switch before the paste (with the wave move)', async () => {
  // Today (60 x 14 line that caught the mouse): 0 switches from key press to paste. Now the closed line lets clicks
  // through, so the wave's "catch" is one setIgnoreMouseEvents call, made with the wave's window move 60 ms after the press.
  const { win, overlay } = await rig({ slim: true, pillIdle: true });
  const bounds0 = win.boundsCalls.length;
  const mouse0 = win.mouse.length;
  overlay.show({ kind: 'listening' });
  assert.equal(win.mouse.length, mouse0);
  await waveOpens();
  assert.deepEqual(win.mouse.slice(mouse0), ['catch']);
  assert.equal(win.boundsCalls.length, bounds0 + 1);
  overlay.show({ kind: 'transcribing' });
  overlay.show({ kind: 'polishing' });
  assert.deepEqual(win.mouse.slice(mouse0), ['catch'], 'nothing from release to paste');
  overlay.show({ kind: 'done', text: 'pasted' });
  overlay.hide();
  assert.deepEqual(win.mouse.slice(mouse0), ['catch', 'through'], 'the text and the line both let clicks through: one call');
  assert.equal(overlay.lastDictationResizes, 2, 'resizes per dictation: same as today');
});

test('slim pill: Dictate and Meeting clicks are routed; anything else (the old Screen record) is ignored', async () => {
  for (const slim of [false, true]) {
    const { overlay, fromPage, fromStranger } = await rig({ slim, pillIdle: true });
    const actions: string[] = [];
    overlay.onAction = (a) => actions.push(a);
    fromPage(OverlayChannel.Click, 'handsFree');
    fromPage(OverlayChannel.Click, 'meeting');
    fromPage(OverlayChannel.Click, 'screenRecord');
    fromPage(OverlayChannel.Click, 'screenshot');
    fromPage(OverlayChannel.Click, 'junk');
    fromStranger(OverlayChannel.Click, 'meeting');
    assert.deepEqual(actions, ['handsFree', 'meeting']);
    overlay.dispose();
  }
});

test('slim pill test hook: bounds and state for recording scripts', async () => {
  const { overlay } = await rig({ slim: true, pillIdle: true });
  const b = overlay.testBounds();
  const w = b.window!;
  assert.deepEqual(w, slimPillBounds(WORK, 'idle'));
  assert.deepEqual(b.line, slimLineRect(w, 'idle'));
  // The open zone is the line and 8 px around it; the pill is centred on the line, inside the window.
  assert.deepEqual(b.openZone, { x: b.line!.x - 8, y: b.line!.y - 8, width: 46 + 16, height: 7 + 16 });
  assert.deepEqual(b.pill, { x: w.x + 16, y: b.line!.y - 11, width: 112, height: 30 });
  assert.equal(b.pill!.y + b.pill!.height, b.line!.y + b.line!.height + 12, 'grows 12 px below the line');
  assert.deepEqual(overlay.testState(), { slim: true, kind: 'idle', hovered: false, mouse: 'through', visible: true });
  overlay.show({ kind: 'listening' });
  await waveOpens();
  assert.deepEqual(overlay.testBounds().pill, null);
  assert.equal(overlay.testState().kind, 'listening');
  overlay.hide();
});

test('slim pill: the live box is told the pill height (20 while talking and transcribing, 46 for text)', async () => {
  const { overlay, heights } = await rig({ slim: true, pillIdle: false });
  overlay.show({ kind: 'listening' });
  assert.deepEqual(heights, [], 'never during show(): the live box must not move at the hotkey press');
  await waveOpens();
  await nextTurn();
  assert.deepEqual(heights, [SLIM_SIZES.wave.height]);
  overlay.show({ kind: 'transcribing' });
  await nextTurn();
  assert.deepEqual(heights, [SLIM_SIZES.wave.height], 'the live box does not move at the key release either');
  overlay.show({ kind: 'done', text: 'ok' });
  assert.deepEqual(heights, [SLIM_SIZES.wave.height]);
  await nextTurn();
  assert.deepEqual(heights, [SLIM_SIZES.wave.height, PILL_HEIGHT]);
});

// Dictation Guard (gaming PC, whisper.cpp on CUDA): with the slim pill on, release -> text p95 was 469 vs
// 388 ms, all of it inside speech-to-text. At the release the pill resized its window (wave 78x20 -> text 440x46)
// and changed shape while whisper ran on the GPU. Now nothing happens in the pill window from release to the paste.

test('slim pill: from key release until the text is in, the window does nothing (no resize, no click-through, no levels)', async () => {
  for (const pillIdle of [true, false]) {
    const { win, overlay, display } = await rig({ slim: true, pillIdle });
    overlay.show({ kind: 'listening' });
    await waveOpens();
    overlay.level(0.4);
    const calls = win.boundsCalls.length;
    const ignoring = win.ignoring.length;
    const sent = win.sent.length;
    // Release.
    overlay.show({ kind: 'transcribing' });
    assert.equal(win.boundsCalls.length, calls, 'no resize at the release');
    assert.deepEqual(win.bounds, slimPillBounds(WORK, 'wave'), "still the wave's window");
    assert.equal(win.ignoring.length, ignoring, 'no click-through change');
    assert.deepEqual(win.sent.slice(sent), [[OverlayChannel.State, { kind: 'transcribing' }]], 'one message to the page, nothing else');
    assert.equal(win.visible, true);
    // While speech-to-text runs: late mic levels aren't sent, cleanup doesn't move it, the mouse moving doesn't either.
    overlay.level(0.5);
    display.current = { id: 2, workArea: MONITORS[1] };
    overlay.show({ kind: 'polishing' });
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    assert.equal(win.boundsCalls.length, calls, 'still no window change');
    assert.equal(win.ignoring.length, ignoring);
    assert.ok(!win.sent.slice(sent).some(([c]) => c === OverlayChannel.Level), 'no levels after the release');
    // The text is pasted: now (and only now) the text pill, still on the first monitor.
    overlay.show({ kind: 'done', text: 'pasted' });
    assert.equal(win.boundsCalls.length, calls + 1);
    assert.deepEqual(win.bounds, slimPillBounds(WORK, 'text'));
    assert.equal(win.ignoring.at(-1), true);
    overlay.hide();
    assert.equal(overlay.lastDictationResizes, 2, 'still at most 2 resizes per dictation');
    display.current = { id: 1, workArea: WORK };
  }
});

test('slim pill: a release before the wave opened cancels it and still moves nothing until the text is in', async () => {
  for (const pillIdle of [true, false]) {
    const { win, overlay } = await rig({ slim: true, pillIdle });
    const calls = win.boundsCalls.length;
    const visible = win.visible;
    overlay.show({ kind: 'listening' });
    overlay.show({ kind: 'transcribing' });
    await waveOpens();
    assert.equal(win.boundsCalls.length, calls, 'the wave never opened');
    assert.equal(win.visible, visible, 'nothing shown or hidden');
    assert.ok(!win.sent.some(([c, v]) => c === OverlayChannel.State && (v as OverlayState).kind === 'listening'));
    overlay.show({ kind: 'done', text: 'pasted' });
    assert.deepEqual(win.bounds, slimPillBounds(WORK, 'text'));
    assert.equal(win.visible, true);
    overlay.hide();
    assert.ok(overlay.lastDictationResizes! <= 2);
  }
});

test('slim pill page: at the release the wave freezes in place (no shape change), a short tap keeps the line', () => {
  assert.deepEqual(slimLook('listening', false), { talk: true, busy: false, pulse: false });
  assert.deepEqual(slimLook('listening', true), { talk: true, busy: false, pulse: false });
  for (const kind of ['transcribing', 'polishing'] as const) {
    assert.deepEqual(slimLook(kind, true), { talk: true, busy: true, pulse: true }, `${kind}: the wave stays open, still, and pulses`);
    assert.deepEqual(slimLook(kind, false), { talk: false, busy: false, pulse: false }, `${kind}: never opened, so it stays the line`);
  }
  for (const kind of ['idle', 'done', 'info', 'error'] as const) assert.deepEqual(slimLook(kind, true), { talk: false, busy: false, pulse: false });
  assert.ok(isBusyKind('transcribing') && isBusyKind('polishing'));
  assert.ok(!isBusyKind('listening') && !isBusyKind('done') && !isBusyKind(null));
});

test('slim pill page: the busy pulse is on only from key release until the result, and off again after', () => {
  // A whole dictation, feeding each state the page's own "wave showing" the way the page does.
  let talk = false;
  const pulses: Record<string, boolean> = {};
  for (const kind of ['idle', 'listening', 'transcribing', 'polishing', 'done', 'idle'] as const) {
    const look = slimLook(kind, talk);
    talk = look.talk;
    pulses[kind] = look.pulse;
    assert.equal(look.pulse, look.busy, `${kind}: the pulse goes with the busy look`);
  }
  assert.deepEqual(pulses, { idle: false, listening: false, transcribing: true, polishing: true, done: false });
  for (const end of ['done', 'info', 'error', 'idle'] as const) assert.equal(slimLook(end, true).pulse, false, `${end}: the pulse stops`);
});

test('slim pill page: the busy pulse is opacity only, 0.7 s like the dot, and off with reduced motion', () => {
  const html = readFileSync(path.join(__dirname, '..', '..', 'static', 'overlay.html'), 'utf8');
  const page = readFileSync(path.join(__dirname, '..', '..', 'src', 'overlay', 'overlay.ts'), 'utf8');
  assert.match(page, /slimEl\.classList\.toggle\('pulse', look\.pulse\)/);
  // Only on the busy wave's bars, and only when motion is allowed (today's dot stops under reduced motion too).
  assert.match(
    html,
    /@media \(prefers-reduced-motion: no-preference\) \{\s*#slim\.busy\.pulse #wave-bars i \{ animation: slim-pulse 0\.7s ease-in-out infinite !important; \}\s*\}/,
  );
  assert.equal(html.match(/slim-pulse 0\.7s/g)?.length, 1, 'used in one place only');
  const frames = html.match(/@keyframes slim-pulse \{(.*)\}/);
  assert.ok(frames, 'keyframes present');
  assert.deepEqual([...frames[1].matchAll(/([a-z-]+):/g)].map((m) => m[1]), ['opacity', 'opacity'], 'opacity only: no size or shape change');
  // Same speed and curve as today's busy dot.
  assert.match(html, /#pill\[data-kind="polishing"\] #dot \{ background: var\(--busy\); animation: pulse 0\.7s ease-in-out infinite; \}/);
});

test('slim pill page: the busy wave holds still apart from the pulse, and stays on screen while transcribing', () => {
  const html = readFileSync(path.join(__dirname, '..', '..', 'static', 'overlay.html'), 'utf8');
  assert.match(html, /#slim\.busy, #slim\.busy \* \{ transition: none !important; animation: none !important; \}/);
  // Transcribing and polishing show the slim pill (not today's pill with its pulsing dot).
  for (const kind of ['transcribing', 'polishing']) {
    assert.ok(html.includes(`body.slim[data-kind="${kind}"] #pill`), `${kind} hides today's pill`);
    assert.ok(html.includes(`:not([data-kind="${kind}"]) #slim { display: none; }`) || html.includes(`:not([data-kind="${kind}"]):not(`), `${kind} keeps the slim pill`);
  }
  // Reduced motion still turns every animation off.
  assert.match(html, /@media \(prefers-reduced-motion: reduce\) \{ \* \{ animation: none !important; transition: none !important; \} \}/);
});


test('slim pill: turning it on or off mid-dictation waits until the dictation ends', async () => {
  const { win, overlay, setting } = await rig({ slim: false, pillIdle: true });
  overlay.show({ kind: 'listening' });
  setting.slim = true;
  overlay.refreshIdle();
  assert.ok(!win.sent.some(([c]) => c === OverlayChannel.Mode), 'not mid-dictation');
  overlay.hide();
  assert.ok(win.sent.some(([c, v]) => c === OverlayChannel.Mode && v === true));
  assert.deepEqual(win.bounds, slimPillBounds(WORK, 'idle'));
});

test("slim pill off: today's pill exactly (sized by the page, no mode message, no click-through)", async () => {
  const { win, overlay, fromPage, heights } = await rig({ slim: false, pillIdle: true });
  assert.deepEqual(win.bounds, pillBounds(WORK, { width: 96, height: 46 }));
  fromPage(OverlayChannel.Size, 100, 46);
  assert.deepEqual(win.bounds, pillBounds(WORK, { width: 100, height: 46 }));
  assert.equal((overlay as unknown as { pollTimer: unknown }).pollTimer, null, 'no mouse poll');
  overlay.show({ kind: 'listening' });
  assert.deepEqual(win.bounds, pillBounds(WORK, { width: 100, height: 46 }), "the page's size, not a slim one");
  fromPage(OverlayChannel.Size, 260, 46);
  assert.deepEqual(win.bounds, pillBounds(WORK, { width: 260, height: 46 }));
  overlay.show({ kind: 'done', text: 'ok' });
  overlay.hide();
  assert.ok(!win.sent.some(([c]) => c === OverlayChannel.Mode));
  assert.deepEqual(win.ignoring, []);
  await nextTurn();
  assert.deepEqual(heights, [], 'the live box keeps its usual gap');
});

test('slim pill: the idle line puts itself back on top once a second and when the hover opens, never while dictating', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  return (async () => {
    const { win, overlay, pointAt } = await rig({ slim: true, pillIdle: true });
    const start = win.onTop;
    run(t, ON_TOP_EVERY_MS * 3);
    const idle = win.onTop - start;
    assert.ok(idle >= 2 && idle <= 3, `about once a second while idle (got ${idle})`);
    const line = idleLineRect();
    const before = win.onTop;
    pointAt(line.x + 10, line.y + line.height + 7);
    run(t, HOVER_POLL_MS);
    assert.equal(overlay.testState().hovered, true);
    assert.equal(win.onTop, before + 1, 'at once when the hover opens');
    overlay.show({ kind: 'listening' });
    const dictating = win.onTop;
    run(t, ON_TOP_EVERY_MS * 3);
    assert.equal(win.onTop, dictating, 'nothing while dictating');
  })();
});
