import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_SETTINGS_SECTION, LEGACY_SETTINGS_SECTIONS, SETTINGS_SECTIONS, settingsSectionFor } from '../shared/app';

// The Settings list (Dec 1, 2026): one flat list like Drift's, rows and ids unchanged.
const repo = path.join(__dirname, '..', '..');
const html = readFileSync(path.join(repo, 'static', 'app.html'), 'utf8');
const read = (rel: string) => readFileSync(path.join(repo, rel), 'utf8');

/** The Settings section an element id sits in, from the page. */
function sectionOfId(id: string): string | null {
  const at = html.indexOf(`id="${id}"`);
  assert.ok(at >= 0, `id ${id}`);
  const before = [...html.slice(0, at).matchAll(/<section class="setgroup[^"]*" data-section="([a-z]+)"/g)];
  return before.at(-1)?.[1] ?? null;
}

test('settings: one flat list like Drift, Look first and About last, an icon on every item (Dec 1, 2026)', () => {
  assert.deepEqual([...SETTINGS_SECTIONS], ['appearance', 'speaking', 'writing', 'shortcuts', 'meetings', 'clipboard', 'privacy', 'connectors', 'about']);
  const navAt = html.indexOf('<nav class="setnav"');
  const nav = html.slice(navAt, html.indexOf('</nav>', navAt));
  assert.ok(!nav.includes('setnavgroup'), 'no group headings in the list');
  const items = [...nav.matchAll(/<button class="nav navbtn" data-section="([a-z]+)"[^>]*>(<svg class="icon"[^]*?<\/svg>)?<span>([^<]+)<\/span>/g)];
  assert.deepEqual(items.map((m) => `${m[1]}:${m[3]}`), [
    'appearance:Look', 'speaking:Speaking', 'writing:Writing', 'shortcuts:Shortcuts', 'meetings:Meetings',
    'clipboard:Clipboard', 'privacy:Privacy', 'connectors:Connectors', 'about:About &amp; updates',
  ]);
  for (const m of items) assert.ok(m[2], `${m[1]} has an icon`);
  for (const s of SETTINGS_SECTIONS) assert.match(html, new RegExp(`<section class="setgroup[^"]*" data-section="${s}"`), s);
  // A search box over all of Settings, at the top of the menu.
  assert.match(nav, /<input id="settings-search" type="search" aria-label="Search settings"/);
  assert.ok(html.includes('id="settings-search-status"'));
});

test('settings: every section name a caller uses opens a real section (old names included)', () => {
  const files = [
    ...readdirSync(path.join(repo, 'src', 'app')).filter((f) => f.endsWith('.ts')).map((f) => `src/app/${f}`),
    'src/main/index.ts', 'src/shared/readiness.ts',
  ];
  const names = new Set<string>();
  for (const f of files) {
    const text = read(f);
    for (const m of text.matchAll(/openSettings\('([a-z]+)'/g)) names.add(m[1]);
    for (const m of text.matchAll(/settings: '([a-z]+)'/g)) names.add(m[1]);
    for (const m of text.matchAll(/fix: '([a-z]+)'/g)) names.add(m[1]);
  }
  assert.ok(names.size >= 5, [...names].join());
  assert.ok(names.has('general'), 'index.ts still opens "general" (the tray, Cmd+, and --settings)');
  for (const name of names) {
    const known = (SETTINGS_SECTIONS as readonly string[]).includes(name) || Object.hasOwn(LEGACY_SETTINGS_SECTIONS, name);
    assert.ok(known, `unknown section "${name}"`);
    const section = settingsSectionFor(name);
    assert.match(html, new RegExp(`<button class="nav navbtn" data-section="${section}"`), name);
  }
});

test('settings: old section names open the section that took their rows', () => {
  assert.equal(settingsSectionFor('general'), DEFAULT_SETTINGS_SECTION);
  assert.equal(DEFAULT_SETTINGS_SECTION, 'speaking');
  assert.equal(settingsSectionFor('dictation'), 'speaking');
  assert.equal(settingsSectionFor('ai'), 'writing');
  assert.equal(settingsSectionFor('pasting'), 'writing');
  assert.equal(settingsSectionFor('app'), 'about');
  assert.equal(settingsSectionFor('privacy'), 'privacy');
  assert.equal(settingsSectionFor('nonsense'), DEFAULT_SETTINGS_SECTION);
  assert.equal(settingsSectionFor('toString'), DEFAULT_SETTINGS_SECTION);
  assert.equal(settingsSectionFor(undefined), DEFAULT_SETTINGS_SECTION);
});

test('settings: every element the Settings code looks up is still on the page, once', () => {
  const ids = new Set<string>();
  for (const f of ['src/app/settings-popup.ts', 'src/app/shortcuts-page.ts']) {
    for (const m of read(f).matchAll(/\$(?:<[^>]+>)?\('([a-z0-9-]+)'\)/g)) ids.add(m[1]);
  }
  assert.ok(ids.size > 60, String(ids.size));
  for (const id of ids) assert.equal(html.split(`id="${id}"`).length - 1, 1, id);
});

test('settings: rows sit where the approved design puts them', () => {
  const where: Record<string, string> = {
    'hotkey-change': 'speaking', 'tap-toggle': 'speaking', 'double-tap': 'speaking', 'mac-dictation-key': 'speaking', 'live-dictation': 'speaking',
    mic: 'speaking', warm: 'speaking', 'avoid-bt': 'speaking', language: 'speaking', model: 'speaking', 'open-dictionary': 'speaking',
    paste: 'writing', cleanup: 'writing', 'cleanup-model': 'writing', 'api-key': 'writing', 'test-run': 'writing', restore: 'writing',
    'meeting-hotkey-change': 'meetings', 'meetings-folder': 'meetings', 'meeting-notes-model': 'meetings', 'meeting-audio-retention': 'meetings',
    'clip-enabled': 'clipboard', 'clip-picker-change': 'clipboard', 'clip-pins-open': 'clipboard',
    'theme-picker': 'appearance', 'theme-follow': 'appearance', transparency: 'appearance', 'pill-idle': 'appearance', 'slim-pill': 'appearance',
    'launch-at-login': 'about', 'create-shortcuts': 'about', 'auto-update': 'about', 'shortcuts-page': 'about',
    'history-enabled': 'privacy', 'save-recordings': 'privacy', 'clear-log': 'privacy', 'privacy-clip-kept': 'privacy', 'privacy-meet-kept': 'privacy',
    version: 'about', 'update-check': 'about', 'open-log': 'about', 'open-files': 'about',
  };
  for (const [id, section] of Object.entries(where)) assert.equal(sectionOfId(id), section, id);
  // The dictation hotkey is the first row of Speaking.
  const speaking = html.slice(html.indexOf('data-section="speaking" aria-label="Speaking"'));
  // Rows are the shared theme's .field (theme/components.css); "row" stays as the hook the Settings search uses.
  assert.ok(speaking.indexOf('<div class="field row">') < speaking.indexOf('id="hotkey"'));
  assert.ok(speaking.indexOf('id="hotkey"') < speaking.indexOf('<div class="field row', speaking.indexOf('<div class="field row">') + 1));
  // Kept elsewhere links open the choice in its own section.
  assert.match(html, /data-go-row="clip-retention">Change in Clipboard</);
  assert.match(html, /data-go-row="meeting-audio-retention">Change in Meetings</);
});

test('settings: the label fixes are in, and the old labels are gone', () => {
  for (const text of [
    '<span class="label">Start / stop a meeting</span>',
    '<label for="cleanup-model">Claude model for cleanup</label>',
    '<label for="meeting-notes-model">Claude model for meeting notes</label>',
    '<span class="label">App icons</span>',
    '<label for="save-recordings">Save every dictation as a WAV file, for testing</label>',
    'Clipboard restore wait (ms)',
    '<span class="label">Download more speech models</span>',
    'Also used by meeting notes and Transforms.',
    '<span class="label">Pinned item shortcuts</span>',
    '<h4 class="setsub">Kept elsewhere</h4>',
  ]) assert.ok(html.includes(text), text);
  for (const old of ['>Meeting hotkey<', '>Notes model<', '<label for="cleanup-model">Model<', 'Keep audio recordings', 'Clipboard restore delay', '<span class="label">Shortcuts</span>', '<span class="label">Speech Models</span>', 'Settings → AI cleanup']) {
    assert.equal(html.includes(old), false, old);
  }
  // Messages that send you to Settings name today's sections.
  for (const f of ['src/main/meetings/ask.ts', 'src/main/meetings/notes.ts', 'src/app/note-panel.ts', 'src/app/transforms-page.ts']) {
    assert.doesNotMatch(read(f), /Settings (>|→|›) (AI cleanup|General|Dictation|Pasting)\b/, f);
  }
});
