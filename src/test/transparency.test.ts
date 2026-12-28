import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { glassFor, glassOn, macVibrancy, overlayFor, themeSourceFor, titleBarOptions } from '../main/main-window';
import { migrateStored, normalizeSettings } from '../main/settings';
import { cleanTransparency, DEFAULT_SETTINGS, glassLook, LOOKS, lookFor, modeOf, TRANSPARENCY_MAX, transparencyActive, type Theme } from '../shared/settings';

// Window transparency for the Catppuccin Mocha theme: a 0% to 40% slider (0% by default).

test('window transparency is 0% by default and runs from 0% to 40%', () => {
  assert.equal(DEFAULT_SETTINGS.windowTransparency, 0);
  assert.equal(TRANSPARENCY_MAX, 40);
  for (const [saved, kept] of [[0, 0], [25, 25], [40, 40], [41, 40], [100, 40], [-5, 0], [12.6, 13], ['20', 0], [Number.NaN, 0], [null, 0]] as const) {
    assert.equal(cleanTransparency(saved), kept, String(saved));
    assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, windowTransparency: saved as number }).windowTransparency, kept, `normalized ${String(saved)}`);
  }
});

test('it is for the dark looks (Mocha, Dark, Black): Latte and Follow Windows stay solid', () => {
  for (const theme of ['mocha', 'dark', 'black'] as const) {
    assert.equal(transparencyActive({ theme, windowTransparency: 20 }), true, theme);
    assert.equal(transparencyActive({ theme, windowTransparency: 0 }), false, theme);
  }
  for (const theme of ['latte', 'system'] as const) assert.equal(transparencyActive({ theme, windowTransparency: 40 }), false, theme);
  assert.deepEqual(glassFor(0, 'mocha'), { material: 'none', transparent: false });
  assert.deepEqual(glassFor(1, 'mocha'), { material: 'acrylic', transparent: true });
  assert.deepEqual(glassFor(40, 'latte'), { material: 'none', transparent: false });
});

test('the looks come from the shared theme: Follow Windows is Latte or Mocha, and the title bar buttons use its colours', () => {
  assert.equal(lookFor('system', true), 'mocha');
  assert.equal(lookFor('system', false), 'latte');
  for (const look of ['mocha', 'latte', 'dark', 'black'] as const) assert.equal(lookFor(look, true), look);
  assert.equal(themeSourceFor('latte'), 'light');
  assert.equal(themeSourceFor('system'), 'system');
  for (const dark of ['mocha', 'dark', 'black'] as const) assert.equal(themeSourceFor(dark), 'dark');
  // Every look has its window and text colour in theme/tokens.json (what Windows' title bar buttons are drawn with).
  for (const look of ['mocha', 'latte', 'dark', 'black'] as const) {
    const o = overlayFor(look, false);
    assert.match(o.color, /^#[0-9A-F]{6}$/i, look);
    assert.match(o.symbolColor, /^#[0-9A-F]{6}$/i, look);
  }
  assert.deepEqual(overlayFor('system', true), overlayFor('mocha', false));
  assert.deepEqual(overlayFor('system', false), overlayFor('latte', true));
});

test('the old Light, Medium and Strong carry over to the slider', () => {
  assert.equal(migrateStored({ transparency: 0 }).windowTransparency, 0);
  assert.equal(migrateStored({ transparency: 1 }).windowTransparency, 12);
  assert.equal(migrateStored({ transparency: 2 }).windowTransparency, 24);
  assert.equal(migrateStored({ transparency: 3 }).windowTransparency, 38);
  assert.equal(migrateStored({ transparency: 9 }).windowTransparency, 0);
  assert.equal(migrateStored({ transparency: 2, windowTransparency: 5 }).windowTransparency, 5, 'a slider value saved since wins');
  assert.equal('transparency' in migrateStored({ transparency: 2 }), false, 'the old setting is dropped');
});

test('only backgrounds go see-through: text, buttons, cards and the other windows stay solid', () => {
  // The see-through rules come from the shared theme (theme/glass.css); app.css has none of its own.
  assert.doesNotMatch(readFileSync(path.join(__dirname, '..', '..', 'static', 'app.css'), 'utf8'), /data-glass/);
  const css = readFileSync(path.join(__dirname, '..', '..', 'theme', 'glass.css'), 'utf8');
  const rules = css.split('\n').filter((l) => l.includes("[data-glass='on']") && l.includes('{'));
  assert.ok(rules.length >= 2);
  for (const r of rules) assert.doesNotMatch(r, /[^-]color:|button|\.card|\.btn/, r);
  // Things that float over the window (pop-ups, menus, toasts) never drop below 78% solid, so their words stay easy to read.
  assert.match(css, /--float-min: 78%/);
  assert.match(css, /max\(var\(--g\), var\(--float-min\)\)/);
  // The pill, live box and meeting bar are their own pages, with no transparency at all.
  for (const page of ['overlay.html', 'live.html', 'meeting-bar.html']) {
    assert.doesNotMatch(readFileSync(path.join(__dirname, '..', '..', 'static', page), 'utf8'), /data-glass|--t\b/, page);
  }
});

test('the title bar option that only Windows has is never used on a Mac', () => {
  const colors = { color: '#000000', symbolColor: '#ffffff' };
  assert.equal(titleBarOptions('darwin', colors).titleBarOverlay, undefined);
  assert.ok(titleBarOptions('darwin', colors).trafficLightPosition);
  assert.deepEqual(titleBarOptions('win32', colors), { titleBarStyle: 'hidden', titleBarOverlay: { ...colors, height: 48 } });
});

test('on a Mac the slider works through blur instead of acrylic, and Windows is unchanged', () => {
  assert.deepEqual(glassOn('darwin', 20, 'mocha'), { material: 'none', transparent: true });
  assert.deepEqual(glassOn('darwin', 0, 'mocha'), { material: 'none', transparent: false });
  assert.deepEqual(glassOn('darwin', 40, 'latte'), { material: 'none', transparent: false });
  assert.deepEqual(glassOn('win32', 20, 'mocha'), glassFor(20, 'mocha'));
  assert.equal(macVibrancy(true), 'under-window');
  assert.equal(macVibrancy(false), null);
});


test('looks: Updraft knows every look in the shared theme, in the same order, with the same light/dark', () => {
  const json = JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'theme', 'themes.json'), 'utf8')) as { id: string; mode: string }[] | { themes: { id: string; mode: string }[] };
  const list = Array.isArray(json) ? json : json.themes;
  assert.deepEqual(LOOKS.map((l) => `${l.id}:${l.mode}`), list.map((t) => `${t.id}:${t.mode}`));
  assert.equal(modeOf('latte'), 'light');
  assert.equal(modeOf('spruce'), 'dark');
  assert.equal(glassLook('powder'), false);
  assert.equal(glassLook('glacier'), true);
  assert.equal(glassLook('system'), false);
  assert.equal(lookFor('nonsense' as Theme, true), 'mocha');
  // The main window's title-bar colors come from tokens.json: every look must be there.
  const tokens = JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'theme', 'tokens.json'), 'utf8')) as Record<string, { ground?: string; ink?: string }>;
  for (const l of LOOKS) assert.ok(tokens[l.id]?.ground && tokens[l.id]?.ink, l.id);
});
