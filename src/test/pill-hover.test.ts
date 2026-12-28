import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  HOVER_CLOSE_AFTER_MS,
  HOVER_OPEN_ZONE,
  HOVER_STAY_ZONE,
  PillHover,
  SLIM_BUTTONS_DELAY_MS,
  SLIM_BUTTONS_FADE_MS,
  SLIM_EASE,
  SLIM_GROW_MS,
  SLIM_IDLE_WINDOW,
  SLIM_WAVE_BARS_DELAY_MS,
  SLIM_WAVE_BARS_FADE_MS,
  idleButtonRects,
  idleLineRect,
  idlePillRect,
  insideRect,
  type HoverPoint,
} from '../shared/pill-hover';

// Slim pill fixes: one fixed idle window, hover by hit test with hysteresis, crisp morphing shapes, Screen record.

const html = readFileSync(path.join(__dirname, '..', '..', 'static', 'overlay.html'), 'utf8');
const page = readFileSync(path.join(__dirname, '..', '..', 'src', 'overlay', 'overlay.ts'), 'utf8');

const line = idleLineRect();
const pill = idlePillRect();
const midX = line.x + line.width / 2;
const midY = line.y + line.height / 2;

test('idle window: line and pill centred, the pill grows up AND down, and its whole shadow fits', () => {
  assert.deepEqual(line, { x: 49, y: 22, width: 46, height: 7 });
  assert.deepEqual(pill, { x: 16, y: 11, width: 112, height: 30 });
  assert.equal(line.y - pill.y, 11, 'grows 11 px up');
  assert.equal(pill.y + pill.height - (line.y + line.height), 12, 'and 12 px down');
  assert.equal(pill.x + pill.width / 2, line.x + line.width / 2, 'centred');
  // Shadow 0 5px 16px: 16 px blur on every side, moved 5 px down.
  assert.ok(pill.x - 16 >= 0 && pill.x + pill.width + 16 <= SLIM_IDLE_WINDOW.width, 'sides');
  assert.ok(pill.y + 5 - 16 >= 0, 'top');
  assert.ok(pill.y + pill.height + 5 + 16 <= SLIM_IDLE_WINDOW.height, 'bottom');
  // Everything on whole pixels.
  for (const r of [line, pill, ...idleButtonRects()]) {
    for (const v of [r.x, r.y, r.width, r.height]) assert.ok(Number.isInteger(v), JSON.stringify(r));
  }
});

test('buttons: 34 x 24, centred in the pill; Dictate, Meeting', () => {
  const two = idleButtonRects();
  assert.deepEqual(two.map((r) => r.x), [38, 72], 'two buttons, centred');
  assert.ok(two.every((r) => r.y === 14 && r.width === 34 && r.height === 24));
  for (const r of two) assert.ok(insideRect(pill, r) && insideRect(pill, { x: r.x + r.width - 1, y: r.y + r.height - 1 }));
});

test('hit test: the pill opens within 8 px of the line from above, below and the sides, not further', () => {
  const opens = (p: HoverPoint) => new PillHover().move(p, 0) === 'open';
  // On the line.
  assert.ok(opens({ x: midX, y: midY }));
  // From below: the line's last row, and 8 px under it (the old 60 x 14 box had 0 px there).
  assert.ok(opens({ x: midX, y: line.y + line.height - 1 }));
  assert.ok(opens({ x: midX, y: line.y + line.height + 7 }));
  assert.ok(!opens({ x: midX, y: line.y + line.height + 8 }));
  // From above.
  assert.ok(opens({ x: midX, y: line.y - 8 }));
  assert.ok(!opens({ x: midX, y: line.y - 9 }));
  // From the sides.
  assert.ok(opens({ x: line.x - 8, y: midY }));
  assert.ok(!opens({ x: line.x - 9, y: midY }));
  assert.ok(opens({ x: line.x + line.width + 7, y: midY }));
  assert.ok(!opens({ x: line.x + line.width + 8, y: midY }));
  // Far away, or the mouse not on the window: nothing.
  assert.ok(!opens({ x: 0, y: 0 }));
  assert.equal(new PillHover().move(null, 0), null);
  // The zone sits inside the window.
  assert.ok(HOVER_OPEN_ZONE.x >= 0 && HOVER_OPEN_ZONE.y >= 0);
  assert.ok(HOVER_OPEN_ZONE.x + HOVER_OPEN_ZONE.width <= SLIM_IDLE_WINDOW.width && HOVER_OPEN_ZONE.y + HOVER_OPEN_ZONE.height <= SLIM_IDLE_WINDOW.height);
  // A mouse that closes the pill is outside the open zone, so it can't open again at once (no flapping).
  assert.ok(HOVER_STAY_ZONE.x < HOVER_OPEN_ZONE.x && HOVER_STAY_ZONE.y < HOVER_OPEN_ZONE.y);
  assert.ok(HOVER_STAY_ZONE.x + HOVER_STAY_ZONE.width > HOVER_OPEN_ZONE.x + HOVER_OPEN_ZONE.width);
  assert.ok(HOVER_STAY_ZONE.y + HOVER_STAY_ZONE.height > HOVER_OPEN_ZONE.y + HOVER_OPEN_ZONE.height);
});

test('hysteresis: a 1 px wobble at the edge never closes it; > 6 px off for 80 ms does', () => {
  const h = new PillHover();
  // Came in from below, onto the bottom rows of the line.
  assert.equal(h.move({ x: midX, y: line.y + line.height + 7 }, 0), 'open');
  // Wobbling around the bottom edge of the open pill and up to 6 px under it: stays open, no timer.
  let t = 0;
  for (let i = 0; i < 50; i++) {
    t += 8;
    const y = pill.y + pill.height - 1 + (i % 2 === 0 ? 0 : 6);
    assert.equal(h.move({ x: midX, y }, t), null);
    assert.equal(h.closeDueIn(t), null);
  }
  assert.ok(h.isOpen);
  // Same on the sides and the top.
  for (const p of [{ x: pill.x - 6, y: midY }, { x: pill.x + pill.width + 5, y: midY }, { x: midX, y: pill.y - 6 }]) {
    assert.equal(h.move(p, (t += 8)), null);
    assert.ok(h.isOpen);
  }
  // 7 px under: the timer starts, but coming back within 80 ms keeps it open.
  assert.equal(h.move({ x: midX, y: pill.y + pill.height + 6 }, (t += 8)), null);
  assert.equal(h.closeDueIn(t), HOVER_CLOSE_AFTER_MS);
  assert.equal(h.check(t + HOVER_CLOSE_AFTER_MS - 1), null);
  assert.equal(h.move({ x: midX, y: midY }, t + 40), null);
  assert.equal(h.check(t + 200), null, 'came back: no close');
  // Off it for 80 ms: closes once.
  t += 300;
  assert.equal(h.move({ x: 2, y: 2 }, t), null);
  assert.equal(h.check(t + 79), null);
  assert.equal(h.check(t + 80), 'close');
  assert.equal(h.check(t + 200), null, 'only once');
  assert.ok(!h.isOpen);
  // Closed: the same spot doesn't reopen it; the line does.
  assert.equal(h.move({ x: midX, y: pill.y + pill.height + 6 }, t + 300), null);
  assert.equal(h.move({ x: midX, y: midY }, t + 310), 'open');
});

test('hysteresis: leaving the window counts as outside; the moves in between keep the timer', () => {
  const h = new PillHover();
  h.move({ x: midX, y: midY }, 0);
  assert.equal(h.move(null, 100), null);
  assert.equal(h.move(null, 150), null, 'the timer is not restarted');
  assert.equal(h.closeDueIn(150), 30);
  assert.equal(h.check(180), 'close');
});

test('reset(): a dictation started closes the pill at once', () => {
  const k = new PillHover();
  k.move({ x: midX, y: midY }, 0);
  assert.ok(k.isOpen);
  k.reset();
  assert.ok(!k.isOpen);
});

test('timings: the CSS matches the boards and the shared constants', () => {
  assert.equal(SLIM_GROW_MS, 320);
  assert.equal(SLIM_EASE, 'cubic-bezier(.2,.9,.25,1)');
  assert.equal(SLIM_BUTTONS_FADE_MS, 120);
  assert.equal(SLIM_BUTTONS_DELAY_MS, 100);
  assert.equal(SLIM_WAVE_BARS_FADE_MS, 180);
  assert.equal(SLIM_WAVE_BARS_DELAY_MS, 80);
  assert.ok(html.includes(`--ease: ${SLIM_EASE}`));
  const s = (ms: number) => `${ms / 1000}s`.replace(/^0\./, '.');
  const grow = s(SLIM_GROW_MS);
  // Hover: width, height and corners (no scale), buttons fade in after a delay.
  assert.ok(html.includes(`#notch { margin-top: 0; transition: width ${grow} var(--ease), height ${grow} var(--ease), margin-top ${grow} var(--ease), border-radius ${grow} var(--ease), box-shadow ${grow} ease; }`));
  assert.ok(html.includes(`pointer-events: none; opacity: 0; transition: opacity ${s(SLIM_BUTTONS_FADE_MS)} ease; }`));
  assert.ok(html.includes(`#slim.open #notch-row .in { opacity: 1; transition-delay: ${s(SLIM_BUTTONS_DELAY_MS)}; }`));
  // No jitter: the buttons are not inside the growing pill, they sit in the row's own layer (fixed size).
  assert.ok(html.includes('<div id="notch" class="slim-part"></div>'));
  assert.ok(html.includes('#notch-row .in { position: absolute; left: 0; right: 0; top: -8px;'));
  assert.ok(html.includes('#slim.open #notch { width: 112px; height: 30px; margin-top: -11px; border-radius: 15px; box-shadow: 0 5px 16px rgba(0, 0, 0, 0.4);'));
  // Wave (dictating.dc.html).
  assert.ok(html.includes(`#wave { cursor: pointer; transition: width ${grow} var(--ease), height ${grow} var(--ease), border-radius ${grow} var(--ease), box-shadow ${grow} ease; }`));
  assert.ok(html.includes('#slim.talk #wave { width: 78px; height: 20px; border-radius: 10px; box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);'));
  assert.ok(html.includes(`transition: opacity ${s(SLIM_WAVE_BARS_FADE_MS)} ease, transform ${grow} var(--ease); }`));
  assert.ok(html.includes(`#slim.talk #wave-bars { opacity: 1; transform: none; transition-delay: ${s(SLIM_WAVE_BARS_DELAY_MS)}; }`));
  // The idle window's line sits 33 px up (and only the idle window is that tall).
  assert.ok(html.includes('@media (min-height: 56px) { body.slim #slim { --lb: 33px; } }'));
});

test('crisp and no blink: the slim shapes never scale, and the line never fades out', () => {
  const slimCss = html.slice(html.indexOf('/* Slim pill'), html.indexOf('#wave-bars i {'));
  assert.ok(!/#(notch|wave)(?![\w-])[^{,]*\{[^}]*scale\(/.test(slimCss), 'no scale() on the pill or the wave');
  assert.ok(!/#(notch|wave) \{[^}]*opacity/.test(slimCss), 'the shapes themselves never fade');
  assert.ok(!/\.slim-part \{[^}]*opacity/.test(slimCss));
  assert.ok(!html.includes('id="line"'), 'the line is the closed pill, not a second shape to cross-fade');
  // The old resize-on-hover dance is gone from the page.
  assert.ok(!page.includes("addEventListener('resize'"));
  assert.ok(!page.includes('GROW_WAIT_MS') && !page.includes('CLOSE_WAIT_MS'));
});

test('reduce motion: every transition off (instant sizes)', () => {
  assert.match(html, /@media \(prefers-reduced-motion: reduce\) \{ \* \{ animation: none !important; transition: none !important; \} \}/);
});

test('Screen capture removed (Nov 18, 2026): the pill has only Dictate and Meeting, no options menu', () => {
  const notch = html.slice(html.indexOf('id="notch"'), html.indexOf('id="wave-row"'));
  const ids = [...notch.matchAll(/<button id="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids, ['s-mic', 's-meeting']);
  assert.ok(html.includes('.nb { flex: none; width: 34px; height: 24px;'));
  assert.ok(!html.includes('#slim.wide'));
  assert.ok(!page.includes('screenRecord') && !page.includes('screenshot') && !page.includes('api.options'));
});
