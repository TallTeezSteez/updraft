import { meetingChecks, speakerChecks } from './smoke-meetings.mjs';
import { improvementChecks } from './smoke-improvement.mjs';
import { clipboardChecks } from './smoke-clipboard.mjs';
// Checks run inside the test copy's main window by scripts/smoke-test.mjs. Each `run` is the body of an async
// function evaluated in the page; it returns true, or a string saying what was wrong.

const helpers = `
  const $ = (s) => document.querySelector(s);
  const wait = async (fn, ms = 5000) => { const until = Date.now() + ms; while (Date.now() < until) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } return null; };
  const visible = (el) => !!el && !el.closest('[hidden]') && el.getClientRects().length > 0;
  const go = (page) => { document.querySelector('.navlist .nav[data-page="' + page + '"]').click(); };
`;

export const checks = [
  {
    name: 'Mac wording: no page or Settings section shows Windows names (Windows keeps its own)',
    run: `${helpers}
      if (window.updraftPlatform !== 'darwin') return document.documentElement.dataset.platform === 'other' ? true : 'platform: ' + document.documentElement.dataset.platform;
      const banned = /\\b(PC|Ctrl|Alt|Win|RAlt|LAlt|RCtrl|LCtrl|LWin|RWin|taskbar|tray)\\b|Windows|File Explorer|Start Menu|npm\\.cmd|\\.exe\\b/;
      const found = new Set();
      const scan = () => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const p = n.parentElement;
          if (!p || ['SCRIPT', 'STYLE'].includes(p.tagName) || p.closest('.win-only')) continue;
          if (banned.test(n.textContent)) found.add(n.textContent.trim().slice(0, 90));
        }
        for (const attr of ['title', 'placeholder', 'aria-label']) {
          for (const e of document.querySelectorAll('[' + attr + ']')) if (banned.test(e.getAttribute(attr))) found.add(attr + ': ' + e.getAttribute(attr).slice(0, 90));
        }
      };
      for (const b of document.querySelectorAll('.navlist .nav[data-page]')) { b.click(); await new Promise((r) => setTimeout(r, 250)); scan(); }
      document.getElementById('open-settings').click();
      await new Promise((r) => setTimeout(r, 300));
      for (const b of document.querySelectorAll('.setnav [data-section]')) { b.click(); await new Promise((r) => setTimeout(r, 120)); scan(); }
      document.getElementById('settings-dialog').close();
      document.querySelector('.navlist .nav[data-page="meetings"]').click();
      return found.size ? [...found].join(' || ') : true;`,
  },
  {
    name: 'Speech Models: names with technical names beneath, Fast or better marked, and no first-run card on an existing install',
    run: `${helpers}
      document.querySelector('.navlist .nav[data-page="models"]').click();
      const cards = await wait(() => { const c = [...document.querySelectorAll('.modelcard')]; return c.length >= 5 ? c : null; });
      if (!cards) return 'no model cards';
      const text = cards.map((c) => c.textContent).join(' | ');
      for (const [name, tech] of [['Fast', 'base.en'], ['Balanced', 'small.en'], ['Accurate', 'large-v3-turbo-q5_0'], ['Live Preview', 'Nemotron Speech'], ['Speaker Labels', 'Diarization']]) {
        const card = cards.find((c) => c.querySelector('strong').textContent === name);
        if (!card) return 'missing ' + name;
        if (!card.querySelector('.modeltech').textContent.includes(tech)) return name + ' technical name: ' + card.querySelector('.modeltech').textContent;
      }
      if (cards.filter((c) => /Best for this computer/.test(c.textContent)).length !== 1) return 'exactly one model should be marked best';
      if ($('#models-first-run')) return 'first-run card on an existing install';
      if ((await window.modelsApi.view()).items.length < 5) return 'too few models';
      if (/Most Accurate/.test(text)) return 'Most Accurate should be gone';
      document.querySelector('.navlist .nav[data-page="meetings"]').click();
      return true;`,
  },
  {
    name: 'Check for updates: a button in Settings → About, which does nothing until clicked',
    run: `${helpers}
      if (!$('#update-check')) return 'no button';
      const s = await window.updatesApi.state();
      return s.stage === 'idle' ? true : 'should not have checked by itself: ' + JSON.stringify(s);`,
  },
  {
    name: 'opens on Meetings with --meetings',
    run: `${helpers} return (await wait(() => visible($('.page[data-page="meetings"]')))) ? true : 'Meetings is not showing';`,
  },
  {
    name: 'every sidebar page opens',
    run: `${helpers}
      const pages = [...document.querySelectorAll('.navlist .nav')].map((b) => b.dataset.page);
      for (const p of pages) {
        go(p);
        if (!visible($('.page[data-page="' + p + '"]'))) return 'page ' + p + ' did not show';
      }
      go('home');
      return true;`,
  },
  {
    name: 'Home lists the seeded meetings',
    run: `${helpers} go('home'); return (await wait(() => document.querySelectorAll('#home-meetings .rowbtn').length >= 1)) ? true : 'expected meetings on Home';`,
  },
  // ---- Step 4: Meetings page ----
  {
    name: 'Meetings: list, status labels, Today card',
    run: `${helpers} go('meetings');
      const rows = await wait(() => document.querySelectorAll('#list .meetrow').length === 2 && document.querySelectorAll('#list .meetrow'));
      if (!rows) return 'expected 2 rows';
      const text = [...rows].map((r) => r.textContent).join(' | ');
      if (!/Notes ready/.test(text) || !/Notes failed/.test(text)) return 'status labels: ' + text;
      if (!/won't ask/.test($('#today-title').textContent)) return 'Today card should say detection is off: ' + $('#today-title').textContent;
      if (!/Ctrl\\+Alt\\+Shift\\+F14/.test($('#today-text').textContent)) return 'Today card hotkey: ' + $('#today-text').textContent;
      return true;`,
  },
  {
    name: 'Meetings: side panel shows notes, then transcript lines',
    run: `${helpers} go('meetings');
      [...document.querySelectorAll('#list .meetrow')].find((r) => /Install team sync/.test(r.textContent)).click();
      if (!visible($('#meetside'))) return 'side panel did not open';
      if (!(await wait(() => /We went over the installs/.test($('#side-doc').textContent)))) return 'notes not shown: ' + $('#side-doc').textContent;
      if (/\\*\\*Date/.test($('#side-doc').textContent)) return 'date line should be hidden';
      $('#side-tab-transcript').click();
      if (!(await wait(() => document.querySelectorAll('#side-doc .line').length === 2))) return 'transcript lines: ' + $('#side-doc').textContent;
      if ($('#side-doc .line .who').textContent !== 'You') return 'speaker label';
      return true;`,
  },
  {
    name: 'Meetings: a failed meeting offers Retry notes and opens on its transcript',
    run: `${helpers} go('meetings');
      [...document.querySelectorAll('#list .meetrow')].find((r) => /Vendor/.test(r.textContent)).click();
      if (!(await wait(() => /Retry notes/.test($('#side-status').textContent)))) return 'no Retry: ' + $('#side-status').textContent;
      if (!(await wait(() => document.querySelectorAll('#side-doc .line').length === 1))) return 'should open on the transcript';
      return true;`,
  },
  {
    name: 'Meetings: Esc closes the side panel',
    run: `${helpers} document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return !visible($('#meetside')) ? true : 'still open';`,
  },
  {
    name: 'Meetings: search filters the list',
    run: `${helpers} go('meetings'); const s = $('#meetings-search');
      s.value = 'vendor'; s.dispatchEvent(new Event('input'));
      const n = document.querySelectorAll('#list .meetrow').length;
      s.value = 'nothing like this'; s.dispatchEvent(new Event('input'));
      const empty = visible($('#empty'));
      s.value = ''; s.dispatchEvent(new Event('input'));
      return n === 1 && empty ? true : 'filter gave ' + n + ', empty shown ' + empty;`,
  },
  {
    name: 'Meetings: filing under a folder shows it on the Folders tab',
    run: `${helpers} go('meetings');
      const id = [...document.querySelectorAll('#list .meetrow')].find((r) => /Install/.test(r.textContent)).dataset.id;
      await window.meetingsApi.setGroup(id, 'Smith job');
      await wait(() => /Smith job/.test($('#list').textContent));
      $('#tab-groups').click();
      const g = await wait(() => [...document.querySelectorAll('#groups .rowbtn')].find((b) => /Smith job/.test(b.textContent)));
      if (!g) return 'folder not listed';
      g.click();
      if (!visible($('#group-filter')) || document.querySelectorAll('#list .meetrow').length !== 1) return 'folder filter not applied';
      $('#group-filter-clear').click();
      return document.querySelectorAll('#list .meetrow').length === 2 ? true : 'filter not cleared';`,
  },
  {
    name: 'Meetings: rename and delete from the side panel',
    run: `${helpers} go('meetings');
      [...document.querySelectorAll('#list .meetrow')].find((r) => /Vendor/.test(r.textContent)).click();
      $('#side-rename').click();
      if (!(await wait(() => $('#prompt').open))) return 'rename box did not open';
      $('#prompt-input').value = 'Supplier call';
      $('#prompt-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      if (!(await wait(() => $('#side-title').textContent === 'Supplier call'))) return 'not renamed: ' + $('#side-title').textContent;
      $('#side-delete').click();
      if (!(await wait(() => $('#confirm').open))) return 'no confirmation';
      $('#confirm').close('ok');
      if (!(await wait(() => document.querySelectorAll('#list .meetrow').length === 1))) return 'not deleted';
      return !visible($('#meetside')) ? true : 'panel should close after delete';`,
  },
  {
    name: 'Home opens a meeting in the side panel',
    run: `${helpers} go('home');
      const row = await wait(() => $('#home-meetings .rowbtn')); row.click();
      return (await wait(() => visible($('#meetside')) && visible($('.page[data-page="meetings"]')))) ? true : 'did not open';`,
  },
  // ---- Step 9: meeting note ----
  {
    name: 'Meeting note: your typed notes show in the side panel; Pop out opens its own window',
    run: `${helpers} go('meetings');
      const row = [...document.querySelectorAll('#list .meetrow')].find((r) => /Install/.test(r.textContent));
      await window.meetingsApi.saveMyNotes(row.dataset.id, 'Bring the ladder.');
      row.click();
      $('#side-tab-transcript').click(); $('#side-tab-notes').click();
      if (!(await wait(() => /Your notes/.test($('#side-doc').textContent) && /Bring the ladder/.test($('#side-doc').textContent)))) return 'not shown: ' + $('#side-doc').textContent;
      $('#side-close').click();
      await window.meetingsApi.popOutNote(row.dataset.id);
      return true;`,
  },
  // ---- Step 16: Scratchpad ----
  {
    name: 'Scratchpad: Ctrl+8; new note saved, edited, copied and deleted',
    run: `${helpers}
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '8', ctrlKey: true, bubbles: true }));
      if (!visible($('.page[data-page="scratchpad"]'))) return 'Ctrl+8 did not open Scratchpad';
      if (!(await wait(() => visible($('#sp-empty'))))) return 'empty state';
      $('#sp-new').click();
      if (!/hold Ctrl\\+Alt\\+Shift\\+F15 and talk/.test($('#sp-text').placeholder)) return 'placeholder: ' + $('#sp-text').placeholder;
      if (document.activeElement !== $('#sp-text')) return 'note box should have focus, so dictation lands in it';
      $('#sp-text').value = 'Van stock count Friday';
      $('#sp-save').click();
      if (!(await wait(() => /Van stock count Friday/.test($('#sp-list').textContent)))) return 'not saved';
      [...document.querySelectorAll('#sp-list .row button')].find((b) => b.textContent === 'Edit').click();
      $('#sp-text').value = 'Van stock count Friday at 8';
      $('#sp-save').click();
      if (!(await wait(() => /at 8/.test($('#sp-list').textContent) && document.querySelectorAll('#sp-list .row').length === 1))) return 'edit failed';
      const events = [];
      const log = (e) => events.push(e.type + ':' + JSON.stringify($('#confirm').returnValue) + '@' + Math.round(performance.now()) + (document.hasFocus() ? '' : '(no focus)'));
      $('#confirm').addEventListener('close', log);
      $('#confirm').addEventListener('cancel', log);
      [...document.querySelectorAll('#sp-list .row button')].find((b) => b.textContent === 'Delete').click();
      if (!(await wait(() => $('#confirm').open))) return 'no confirmation';
      events.push('closing@' + Math.round(performance.now()));
      $('#confirm').close('ok');
      if (await wait(() => document.querySelectorAll('#sp-list .row').length === 0)) return true;
      $('#confirm').removeEventListener('close', log);
      $('#confirm').removeEventListener('cancel', log);
      return 'not deleted; dialog events: ' + events.join(', ');
      // Diagnose: how fast the main process answers now, and whether the delete finishes late.
      const t0 = performance.now();
      const stored = await window.scratchpadApi.list();
      const ipc = Math.round(performance.now() - t0);
      const late = await wait(() => document.querySelectorAll('#sp-list .row').length === 0, 15000);
      return 'not deleted within 5 s: rows ' + document.querySelectorAll('#sp-list .row').length + ', stored notes ' + JSON.stringify(stored).length + ' chars, a request now takes ' + ipc + ' ms, finished later: ' + Boolean(late) + ', dialogs open ' + document.querySelectorAll('dialog[open]').length;`,
  },
  // ---- Step 15: Transforms ----
  {
    name: 'Transforms: Ctrl+7; off by default; three built-ins with hotkeys; create, edit and delete your own',
    run: `${helpers}
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '7', ctrlKey: true, bubbles: true }));
      if (!visible($('.page[data-page="transforms"]'))) return 'Ctrl+7 did not open Transforms';
      if ($('#tf-enabled').checked) return 'should be off by default';
      const cards = () => [...document.querySelectorAll('#tf-cards .tcard')].map((c) => c.textContent);
      if (cards().length !== 4 || !/Ctrl\\+Alt\\+1Clean it up/.test(cards()[0])) return 'cards: ' + cards().join(' | ');
      if (!/Add a Claude key/.test($('#tf-note').textContent)) return 'should say a key is needed: ' + $('#tf-note').textContent;
      $('#tf-create').click();
      if (!$('#tf-editor').open) return 'editor did not open';
      $('#tf-name').value = 'Pirate'; $('#tf-instructions').value = 'Say it like a pirate.';
      $('#tf-save').click();
      if (!(await wait(() => cards().some((c) => /Pirate/.test(c))))) return 'not added';
      [...document.querySelectorAll('#tf-cards .tcard')].find((c) => /Pirate/.test(c.textContent)).click();
      if ($('#tf-delete').hidden) return 'your own can be deleted';
      $('#tf-delete').click();
      if (!(await wait(() => $('#confirm').open))) return 'no confirmation';
      $('#confirm').close('ok');
      if (!(await wait(() => !cards().some((c) => /Pirate/.test(c))))) return 'not deleted';
      document.querySelector('#tf-cards .tcard').click();
      const builtinDeletable = !$('#tf-delete').hidden;
      $('#tf-editor').close();
      if (builtinDeletable) return 'built-ins should not be deletable';
      $('#tf-enabled').click();
      const s = await wait(async () => (await window.settingsApi.get()).transformsEnabled === true);
      $('#tf-enabled').click();
      await wait(async () => (await window.settingsApi.get()).transformsEnabled === false);
      return s ? true : 'switch did not save';`,
  },
  // ---- Step 14: Style ----
  {
    name: 'Style: Ctrl+6 opens it; four kinds of app, three tones; picking one saves it; says cleanup is off',
    run: `${helpers}
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '6', ctrlKey: true, bubbles: true }));
      if (!visible($('.page[data-page="style"]'))) return 'Ctrl+6 did not open Style';
      const tabs = [...document.querySelectorAll('#style-tabs .tab')].map((t) => t.textContent);
      if (tabs.join('|') !== 'Personal messages|Work messages|Email|Other') return 'tabs: ' + tabs.join('|');
      if (!visible($('#style-off'))) return 'should say cleanup is off';
      document.querySelectorAll('#style-tabs .tab')[2].click();
      if (!document.querySelector('#style-tones .tone.on')?.textContent.startsWith('Formal')) return 'Email should default to Formal';
      [...document.querySelectorAll('#style-tones .tone')].find((b) => b.textContent.startsWith('Casual')).click();
      if (!(await wait(async () => (await window.settingsApi.get()).styles.email === 'casual'))) return 'not saved';
      return (await wait(() => document.querySelector('#style-tones .tone.on')?.textContent.startsWith('Casual'))) ? true : 'not shown as picked';`,
  },
  // ---- Step 13: speaker names ----
  {
    name: 'Speaker names: typing a name for Them updates every line, and is saved',
    run: `${helpers} go('meetings');
      const row = [...document.querySelectorAll('#list .meetrow')].find((r) => /Install/.test(r.textContent));
      row.click();
      $('#side-note').click();
      if (!(await wait(() => visible($('#notepanel'))))) return 'meeting note did not open';
      document.querySelector('[data-note-tab=transcript]').click();
      if (!(await wait(() => visible($('#note-speakers')) && document.querySelectorAll('#note-transcript .liveline').length === 2))) return 'name box or lines missing';
      $('#note-name-them').value = 'Dana'; $('#note-name-them').dispatchEvent(new Event('input'));
      const labelsOk = await wait(() => [...document.querySelectorAll('#note-transcript .liveline b')].map((b) => b.textContent).join(',') === 'You,Dana');
      if (!labelsOk) return 'labels: ' + [...document.querySelectorAll('#note-transcript .liveline b')].map((b) => b.textContent).join(',');
      await new Promise((r) => setTimeout(r, 900));
      const saved = (await window.meetingsApi.list()).find((m) => m.id === row.dataset.id)?.speakers;
      $('#note-close').click();
      $('#side-tab-transcript').click();
      const side = await wait(() => [...document.querySelectorAll('#side-doc .who')].map((w) => w.textContent).join(',') === 'You,Dana');
      return saved?.them === 'Dana' && side ? true : 'saved ' + JSON.stringify(saved) + ' side ' + side;`,
  },
  // ---- Step 12: live transcript ----
  {
    name: 'Live transcript: a setting (on by default); nothing for a meeting that was not recorded live',
    run: `${helpers}
      const s = await window.settingsApi.get();
      if (s.meetingLiveTranscript !== true) return 'default should be on';
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '9', ctrlKey: true, bubbles: true }));
      document.querySelector('.setnav .nav[data-section="meetings"]').click();
      const ok = visible($('#meeting-live')) && $('#meeting-live').checked;
      $('#settings-dialog').close();
      if (!ok) return 'toggle not shown';
      const id = document.querySelector('#list .meetrow')?.dataset.id ?? 'x';
      const lines = await window.meetingsApi.liveLines(id);
      return Array.isArray(lines) && lines.length === 0 ? true : 'lines: ' + JSON.stringify(lines);`,
  },
  // ---- Step 10: Ask anything ----
  {
    name: 'Ask anything: off without a Claude key, says so, and sends nothing',
    run: `${helpers} go('meetings');
      const row = [...document.querySelectorAll('#list .meetrow')].find((r) => /Install/.test(r.textContent));
      row.click();
      $('#side-note').click();
      if (!(await wait(() => visible($('#notepanel'))))) return 'meeting note did not open beside';
      if (!(await wait(() => $('#note-ask').disabled && /Add a Claude key/.test($('#note-ask-note').textContent)))) return 'ask box: ' + $('#note-ask-note').textContent;
      const r = await window.meetingsApi.ask(row.dataset.id, 'When is the coil due?', []);
      if (r.ok || !/Add a Claude key/.test(r.error)) return 'api: ' + JSON.stringify(r);
      $('#note-close').click();
      return !visible($('#notepanel')) ? true : 'did not close';`,
  },
  // ---- Step 6: Insights ----
  {
    name: 'Insights: Ctrl+3 opens it; a fresh copy shows zeros, the calendar and both tabs',
    run: `${helpers}
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '3', ctrlKey: true, bubbles: true }));
      if (!visible($('.page[data-page="insights"]'))) return 'Ctrl+3 did not open Insights';
      if (!(await wait(() => document.querySelectorAll('#ins-heat .cell').length === 126))) return 'calendar cells: ' + document.querySelectorAll('#ins-heat .cell').length;
      if ($('#ins-total').textContent !== '0' || !/Nothing counted yet/.test($('#ins-total-detail').textContent)) return 'totals: ' + $('#ins-total-detail').textContent;
      if (visible($('#ins-off'))) return 'should be counting (history is on)';
      document.querySelector('[data-ins-tab="voice"]').click();
      if (!(await wait(() => visible($('#ins-voice')) && !visible($('#ins-usage'))))) return 'voice tab';
      if (!visible($('#ins-fillers-note'))) return 'should say fillers need cleanup';
      document.querySelector('[data-ins-tab="usage"]').click();
      const v = await window.insightsApi.get();
      return v.counting && v.heat.length === 126 ? true : 'api: ' + JSON.stringify(v).slice(0, 200);`,
  },
  // ---- Step 5: Dictionary and Snippets ----
  {
    name: 'Dictionary: Ctrl+4 opens it; add a word and a replacement; tabs filter',
    run: `${helpers}
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '4', ctrlKey: true, bubbles: true }));
      if (!visible($('.page[data-page="dictionary"]'))) return 'Ctrl+4 did not open Dictionary';
      if (!visible($('#dict-empty'))) return 'empty state missing';
      $('#dict-add').click();
      $('#dict-a').value = 'Daikin'; $('#dict-form').requestSubmit();
      if (!(await wait(() => /Daikin/.test($('#dict-list').textContent)))) return 'word not added';
      $('#dict-add').click();
      $('#dict-a').value = 'tstat'; $('#dict-b').value = 'thermostat'; $('#dict-form').requestSubmit();
      if (!(await wait(() => /thermostat/.test($('#dict-list').textContent)))) return 'replacement not added';
      const s = await window.settingsApi.get();
      if (s.vocabulary.join() !== 'Daikin' || s.replacements[0]?.to !== 'thermostat') return 'not saved: ' + JSON.stringify([s.vocabulary, s.replacements]);
      document.querySelector('[data-dict-tab="words"]').click();
      if (document.querySelectorAll('#dict-list .row').length !== 1 || /thermostat/.test($('#dict-list').textContent)) return 'Words tab shows replacements';
      document.querySelector('[data-dict-tab="replacements"]').click();
      if (document.querySelectorAll('#dict-list .row').length !== 1) return 'Replacements tab';
      document.querySelector('[data-dict-tab="all"]').click();
      return document.querySelectorAll('#dict-list .row').length === 2 ? true : 'All tab';`,
  },
  {
    name: 'Dictionary: delete, hide the tip, and the Settings summary follows',
    run: `${helpers} go('dictionary');
      [...document.querySelectorAll('#dict-list .row')].find((r) => /Daikin/.test(r.textContent)).querySelector('button').click();
      if (!(await wait(() => !/Daikin/.test($('#dict-list').textContent)))) return 'not deleted';
      $('.banner[data-tip="dictionary"] .bannerx').click();
      if (visible($('.banner[data-tip="dictionary"]'))) return 'tip still shown';
      if (!/0 words, 1 replacement and 0 snippets/.test($('#dict-summary').textContent)) return 'summary: ' + $('#dict-summary').textContent;
      return true;`,
  },
  {
    name: 'Snippets: add one; Settings → Dictation → Open goes to Dictionary',
    run: `${helpers}
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '5', ctrlKey: true, bubbles: true }));
      if (!visible($('.page[data-page="snippets"]'))) return 'Ctrl+5 did not open Snippets';
      $('#snip-add').click();
      $('#snip-a').value = 'sign off'; $('#snip-b').value = 'Thanks,\\nJamie'; $('#snip-form').requestSubmit();
      if (!(await wait(() => /sign off/.test($('#snip-list').textContent)))) return 'snippet not added';
      const s = await window.settingsApi.get();
      if (s.snippets[0]?.text !== 'Thanks,\\nJamie') return 'not saved: ' + JSON.stringify(s.snippets);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '9', ctrlKey: true, bubbles: true }));
      document.querySelector('.setnav .nav[data-section="dictation"]').click();
      $('#open-dictionary').click();
      return !$('#settings-dialog').open && visible($('.page[data-page="dictionary"]')) ? true : 'Open did not go to Dictionary';`,
  },
  {
    name: 'Settings opens with Ctrl+9 and closes with Esc',
    run: `${helpers}
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '9', ctrlKey: true, bubbles: true }));
      if (!$('#settings-dialog').open) return 'did not open';
      $('#settings-dialog').close();
      return true;`,
  },
];

// Run in the test copy's main process (`electron` is the Electron module).
const pillHelpers = `
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const pill = electron.BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/static/overlay.html'));
  if (!pill) return 'no pill window';
  const inPill = (js) => pill.webContents.executeJavaScript(js);
`;

export const mainChecks = [
  // ---- Step 8: the pill ----
  {
    name: 'Pill: idle with two buttons, never takes focus, window fits it exactly',
    run: `${pillHelpers}
      for (let i = 0; i < 30 && !pill.isVisible(); i++) await sleep(100);
      if (!pill.isVisible()) return 'idle pill not shown';
      if (pill.isFocusable()) return 'pill can take focus';
      if (!pill.isAlwaysOnTop()) return 'not on top';
      await sleep(300);
      const kind = await inPill('document.getElementById("pill").dataset.kind');
      if (kind !== 'idle') return 'kind ' + kind;
      const tips = await inPill('[...document.querySelectorAll("#idle button")].map((b) => b.title).join(" | ")');
      if (!tips.includes('Hands-free') || !tips.includes('Start a meeting (Ctrl+Alt+Shift+F14)')) return 'tooltips: ' + tips;
      const b = pill.getBounds();
      const r = await inPill('(() => { const r = document.getElementById("pill").getBoundingClientRect(); return [Math.ceil(r.width), Math.ceil(r.height)]; })()');
      if (b.width !== r[0] || b.height !== r[1]) return 'window ' + b.width + 'x' + b.height + ' but pill ' + r.join('x');
      const d = electron.screen.getDisplayMatching(b).workArea;
      if (Math.abs(b.x + b.width / 2 - (d.x + d.width / 2)) > 1) return 'not centred';
      return true;`,
  },
  {
    name: 'Pill: listening grows to fit and is clickable; done goes back to idle',
    run: `${pillHelpers}
      pill.webContents.send('overlay:state', { kind: 'listening', handsFree: true });
      await sleep(400);
      const w = pill.getBounds().width;
      const t = await inPill('[document.getElementById("text").textContent, document.getElementById("status").disabled]');
      if (t[0] !== 'Hands-free · tap to stop' || t[1]) return 'listening: ' + JSON.stringify(t);
      if (w < 150) return 'did not grow: ' + w;
      const shot = async (name) => {
        if (!process.env.SMOKE_SHOTS) return;
        const img = await pill.webContents.capturePage();
        process.mainModule.require('fs').writeFileSync(process.mainModule.require('path').join(process.env.SMOKE_SHOTS, name + '.png'), img.toPNG());
      };
      await shot('pill-listening');
      pill.webContents.send('overlay:state', { kind: 'transcribing' });
      await sleep(200);
      if (!(await inPill('document.getElementById("status").disabled'))) return 'transcribing should not be clickable';
      pill.webContents.send('overlay:state', { kind: 'idle', meetingRecording: false, hotkey: 'Ctrl+Alt+Shift+F15', meetingHotkey: 'Ctrl+Alt+Shift+F14' });
      await sleep(400);
      await shot('pill-idle');
      return pill.getBounds().width < 120 ? true : 'did not shrink back';`,
  },
];

mainChecks.push({
  name: 'Meeting note window: note-only page, typing saves my-notes.md, Summary shows the notes',
  run: `
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let note;
    for (let i = 0; i < 50 && !note; i++) {
      note = electron.BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('app.html?note='));
      if (!note) await sleep(100);
    }
    if (!note) return 'no meeting note window';
    const inNote = (js) => note.webContents.executeJavaScript(js);
    for (let i = 0; i < 50; i++) { if (await inNote('!!document.getElementById("notepanel") && !document.getElementById("notepanel").hidden && document.getElementById("note-mine").value.length > 0')) break; await sleep(100); }
    const shown = await inNote('[document.body.classList.contains("note-mode"), getComputedStyle(document.querySelector(".side")).display, document.getElementById("note-title").textContent, document.getElementById("note-mine").value, document.getElementById("note-popout").hidden]');
    if (!shown[0] || shown[1] !== 'none') return 'not note-only: ' + JSON.stringify(shown);
    if (shown[2] !== 'Install team sync' || shown[3] !== 'Bring the ladder.' || !shown[4]) return 'contents: ' + JSON.stringify(shown);
    await inNote('(() => { const t = document.getElementById("note-mine"); t.value += " And the coil."; t.dispatchEvent(new Event("input")); })()');
    const fs = process.mainModule.require('fs');
    const path = process.mainModule.require('path');
    const root = process.env.UPDRAFT_MEETINGS_DIR;
    const folder = fs.readdirSync(root).find((f) => f.includes('Install team sync'));
    // It saves 0.6 s after typing stops; allow for a busy PC.
    let saved = '';
    for (let i = 0; i < 50 && saved !== 'Bring the ladder. And the coil.'; i++) {
      await sleep(100);
      saved = fs.readFileSync(path.join(root, folder, 'my-notes.md'), 'utf8');
    }
    if (saved !== 'Bring the ladder. And the coil.') return 'saved: ' + saved;
    await inNote('document.querySelector("[data-note-tab=summary]").click()');
    await sleep(500);
    const summary = await inNote('document.getElementById("note-summary").textContent');
    if (!/We went over the installs/.test(summary)) return 'summary: ' + summary;
    if (process.env.SMOKE_SHOTS) fs.writeFileSync(path.join(process.env.SMOKE_SHOTS, 'meeting-note.png'), (await note.webContents.capturePage()).toPNG());
    // Wait until it's really gone, so the next check never finds a half-closed window.
    await new Promise((resolve) => {
      note.once('closed', resolve);
      note.close();
    });
    return true;`,
});

// ---- Feature 2: play buttons (the test copy is muted) ----
checks.splice(checks.findIndex((c) => c.name.startsWith('Meetings: Esc closes')), 0, {
  name: 'Play buttons: none for an older meeting without exact times or audio',
  run: `${helpers} go('meetings');
    [...document.querySelectorAll('#list .meetrow')].find((r) => /Vendor/.test(r.textContent)).click();
    $('#side-tab-transcript').click();
    if (!(await wait(() => document.querySelectorAll('#side-doc .line').length === 1))) return 'transcript did not open normally';
    return document.querySelectorAll('#side-doc .lineplay').length === 0 ? true : 'old meeting shows play buttons';`,
});
checks.push(
  {
    name: 'Play buttons: a line plays and pauses with progress; another line stops it; it ends at the line end',
    run: `${helpers} go('meetings');
      [...document.querySelectorAll('#list .meetrow')].find((r) => /Install/.test(r.textContent)).click();
      $('#side-tab-transcript').click();
      const els = await wait(() => document.querySelectorAll('#side-doc .lineplay').length === 2 && [...document.querySelectorAll('#side-doc .lineplay')]);
      if (!els) return 'expected 2 play buttons, got ' + document.querySelectorAll('#side-doc .lineplay').length;
      if (!/unencrypted on this PC/.test($('#side-doc').textContent)) return 'should say the audio is kept unencrypted';
      const st = (i) => document.querySelectorAll('#side-doc .lineplay')[i]?.dataset.status;
      const btn = (i) => document.querySelectorAll('#side-doc .lineplay')[i].querySelector('button');
      btn(0).click();
      if (!(await wait(() => st(0) === 'playing'))) return 'line 1 did not play: ' + st(0);
      await new Promise((r) => setTimeout(r, 500));
      const progress = parseFloat(document.querySelectorAll('#side-doc .lineplay')[0].querySelector('.lineprog i').style.width);
      if (!(progress > 0 && progress < 100)) return 'progress bar: ' + progress;
      if (btn(0).getAttribute('aria-label') !== 'Pause this line') return 'button label: ' + btn(0).getAttribute('aria-label');
      btn(1).click();
      if (!(await wait(() => st(1) === 'playing' && st(0) === 'idle'))) return 'line 2 should stop line 1: ' + st(0) + ' / ' + st(1);
      btn(1).click();
      if (!(await wait(() => st(1) === 'paused'))) return 'pause: ' + st(1);
      btn(1).click();
      if (!(await wait(() => st(1) === 'playing'))) return 'resume: ' + st(1);
      // Line 2 is 2.5 s long: it stops by itself at its end.
      if (!(await wait(() => st(1) === 'idle', 6000))) return 'did not stop at the end of the line: ' + st(1);
      $('#side-close').click();
      return true;`,
  },
  {
    name: 'Play buttons: switching to Notes or closing the panel stops the line',
    run: `${helpers} go('meetings');
      [...document.querySelectorAll('#list .meetrow')].find((r) => /Install/.test(r.textContent)).click();
      $('#side-tab-transcript').click();
      const el = await wait(() => document.querySelector('#side-doc .lineplay'));
      el.querySelector('button').click();
      if (!(await wait(() => document.querySelector('#side-doc .lineplay')?.dataset.status === 'playing'))) return 'did not play';
      $('#side-tab-notes').click();
      await wait(() => !document.querySelector('#side-doc .lineplay'));
      $('#side-tab-transcript').click();
      const again = await wait(() => document.querySelector('#side-doc .lineplay'));
      if (again.dataset.status !== 'idle') return 'still playing after switching to Notes: ' + again.dataset.status;
      $('#side-close').click();
      return true;`,
  },
  {
    name: 'Keep meeting audio: 30 days by default, five choices, says kept audio is unencrypted on this PC',
    run: `${helpers}
      const s = await window.settingsApi.get();
      if (s.meetingAudioRetention !== 30) return 'default: ' + s.meetingAudioRetention;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '9', ctrlKey: true, bubbles: true }));
      document.querySelector('.setnav .nav[data-section="meetings"]').click();
      const sel = $('#meeting-audio-retention');
      const shown = visible(sel) && sel.value === '30';
      const opts = [...sel.options].map((o) => o.textContent).join('|');
      const hint = $('#meeting-audio-hint').textContent;
      $('#settings-dialog').close();
      if (!shown) return 'select not shown with 30 days';
      if (opts !== '7 days|30 days|90 days|Forever|Never') return 'choices: ' + opts;
      if (!/unencrypted on this PC/.test(hint)) return 'hint: ' + hint;
      // Asking how much "Never" would delete only counts; nothing is deleted.
      const n = await window.meetingsApi.countExpiredAudio('never');
      const still = (await window.meetingsApi.list()).find((m) => /Install/.test(m.title));
      return n === 1 && still.hasAudio ? true : 'count ' + n + ', audio still there ' + still?.hasAudio;`,
  },
);

mainChecks.push({
  name: 'Every window of the test copy is muted (nothing plays aloud)',
  run: `
    const wins = electron.BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && !w.webContents.isDestroyed());
    const loud = wins.filter((w) => !w.webContents.isAudioMuted()).map((w) => w.webContents.getURL());
    return loud.length === 0 ? true : 'not muted: ' + loud.join(', ');`,
});

// ---- Feature 1: live dictation ----
checks.push({
  name: 'Live dictation: off by default in Settings → Dictation; turning it on picks an engine and says which and why',
  run: `${helpers}
    const s = await window.settingsApi.get();
    if (s.liveDictation !== false) return 'should be off by default';
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '9', ctrlKey: true, bubbles: true }));
    document.querySelector('.setnav .nav[data-section="dictation"]').click();
    const box = $('#live-dictation');
    if (!visible(box) || box.checked) return 'toggle not shown, off';
    box.click();
    const v = await wait(async () => { const x = await window.settingsApi.get(); return x.liveStatus.state === 'ready' || x.liveStatus.state === 'failed' ? x : null; }, 90000);
    if (!v) return 'the engine did not start within 90 s';
    if (v.liveStatus.state !== 'ready') { $('#settings-dialog').close(); return 'failed: ' + v.liveStatus.error; }
    const shown = await wait(() => /^Using /.test($('#live-status').textContent) && $('#live-status').textContent, 5000);
    $('#settings-dialog').close();
    return shown ? true : 'status line: ' + $('#live-status').textContent;`,
});

const liveHelpers = `
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const open = (w) => !w.isDestroyed() && !w.webContents.isDestroyed();
  const win = (end) => electron.BrowserWindow.getAllWindows().find((w) => open(w) && w.webContents.getURL().endsWith(end));
  const live = globalThis.__updraftTest && globalThis.__updraftTest.live;
  if (!live) return 'no test hook (UPDRAFT_EXPOSE_TEST_HOOKS)';
`;
mainChecks.push(
  {
    name: 'Live dictation: words show in the box while audio plays, it never takes focus, sits above the pill, and goes when done',
    run: `${liveHelpers}
      if (live.status.state !== 'ready') return 'engine: ' + JSON.stringify(live.status);
      const box = win('/static/live.html');
      const pill = win('/static/overlay.html');
      if (!box) return 'no live window';
      if (box.isFocusable()) return 'the box can take focus';
      if (!box.isAlwaysOnTop()) return 'the box is not on top';
      const fs = process.mainModule.require('fs');
      const wav = fs.readFileSync(process.env.SMOKE_LIVE_WAV);
      let p = 12, pcm = null;
      while (p + 8 <= wav.length) { const id = wav.toString('ascii', p, p + 4); const size = wav.readUInt32LE(p + 4); if (id === 'data') { pcm = wav.subarray(p + 8, p + 8 + size); break; } p += 8 + size + (size % 2); }
      if (!pcm || pcm.length < 32000) return 'no test audio';
      const words = () => box.webContents.executeJavaScript('document.getElementById("words").textContent');
      live.begin();
      await sleep(150);
      if (!box.isVisible()) return 'box not shown when dictation starts';
      if ((await words()) !== 'Listening…') return 'should say Listening… first: ' + (await words());
      const seen = [];
      const t0 = Date.now();
      for (let at = 0, i = 0; at < pcm.length; at += 3200, i++) {
        live.audio(pcm.subarray(at, at + 3200));
        const due = t0 + (at + 3200) / 32;
        await sleep(Math.max(0, due - Date.now()));
        if (i % 3 === 0) seen.push({ at: Date.now() - t0, text: await words() });
        if (i === 30 && process.env.SMOKE_SHOTS) fs.writeFileSync(process.mainModule.require('path').join(process.env.SMOKE_SHOTS, 'live-box.png'), (await box.webContents.capturePage()).toPNG());
      }
      const audioMs = Date.now() - t0;
      live.end(true);
      await sleep(1500);
      const [finalText, finishing] = await box.webContents.executeJavaScript('[document.getElementById("words").textContent, document.getElementById("box").classList.contains("finishing")]');
      const b = box.getBounds();
      const focused = electron.BrowserWindow.getFocusedWindow();
      live.finished();
      await sleep(300);
      const early = seen.find((s) => s.text && s.text !== 'Listening…');
      if (!early || early.at > audioMs - 1000) return 'no words while the audio played: ' + JSON.stringify(seen.slice(-3));
      for (const w of ['supplier', 'thermostat', 'thursday']) if (!finalText.toLowerCase().includes(w)) return 'last words: ' + finalText;
      if (!finishing) return 'should be dimmed after release';
      if (focused && focused.id === box.id) return 'the box took focus';
      // The idle pill follows the mouse; compare only when both are on the same monitor.
      const same = pill && pill.isVisible() && electron.screen.getDisplayMatching(pill.getBounds()).id === electron.screen.getDisplayMatching(b).id;
      if (same && b.y + b.height > pill.getBounds().y) return 'box overlaps the pill: ' + JSON.stringify([b, pill.getBounds()]);
      if (box.isVisible()) return 'box still shown after the dictation finished';
      console.log('[smoke] live: first words after ' + early.at + ' ms of ' + audioMs + ' ms audio; engine: ' + live.status.label);
      return true;`,
  },
  {
    name: 'Live dictation: turning it off closes the engine',
    run: `${liveHelpers}
      const main = win('/static/app.html');
      await main.webContents.executeJavaScript('window.settingsApi.update({ liveDictation: false })');
      for (let i = 0; i < 50 && live.status.state !== 'off'; i++) await sleep(100);
      return live.status.state === 'off' ? true : 'status: ' + JSON.stringify(live.status);`,
  },
);

// ---- Feature 3: Updraft (the name everywhere; the installed app) ----
checks.push({
  name: 'Updraft: window title, sidebar name and icon, tray-menu wording in Settings',
  run: `${helpers}
    if (document.title !== 'Updraft') return 'title: ' + document.title;
    if ($('.brand span').textContent !== 'Updraft') return 'sidebar: ' + $('.brand span').textContent;
    if (!$('.brand svg rect') || $('.brand svg path').getAttribute('stroke') !== '#cba6f7') return 'sidebar icon is not the Updraft icon';
    const text = document.body.innerText;
    return /Wisper/.test(text.replace(/Wisper Clone Meetings|wisper-clone/g, '')) ? 'still says Wisper: ' + text.match(/.{0,40}Wisper.{0,40}/)[0] : true;`,
});
mainChecks.push({
  name: 'Updraft: the app is named Updraft and keeps its data in the folder it was given',
  run: `
    const { app, BrowserWindow } = electron;
    if (app.getName() !== 'Updraft') return 'name: ' + app.getName();
    if (app.getPath('userData') !== process.env.UPDRAFT_USER_DATA_DIR) return 'userData: ' + app.getPath('userData');
    const main = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.webContents.getURL().endsWith('/static/app.html'));
    if (main.getTitle() !== 'Updraft') return 'window title: ' + main.getTitle();
    return true;`,
});
if (process.env.SMOKE_EXE) {
  checks.push({
    name: 'Installed app: the speech engine starts (yours, or the bundled one when you have none)',
    run: `${helpers}
      const s = await wait(async () => { const x = await window.appApi.status(); return x.engine === 'ready' || x.engine === 'failed' ? x : null; }, 90000);
      if (!s) return 'speech engine did not start';
      return s.engine === 'ready' ? true : 'engine: ' + JSON.stringify(s);`,
  });
  if (process.platform === 'darwin') mainChecks.push({
    name: 'Installed app: Updraft.app, with everything it needs inside, and no Nemotron or speaker models',
    run: `
      const { app } = electron;
      if (!app.isPackaged) return 'not packaged';
      if (!/Updraft\\.app\\/Contents\\/MacOS\\/Updraft$/.test(process.execPath)) return 'exe: ' + process.execPath;
      const cp = process.mainModule.require('child_process');
      const fs = process.mainModule.require('fs');
      const path = process.mainModule.require('path');
      const running = cp.spawnSync('pgrep', ['-P', String(process.pid), '-l'], { encoding: 'utf8' }).stdout;
      if (!/updraft-helper/.test(running)) return 'helper not running: ' + running;
      for (const f of ['updraft-helper', 'live-engine/updraft-live', 'whisper/metal/Release/whisper-server', 'whisper/models/ggml-base.en.bin', 'ffmpeg/ffmpeg']) {
        if (!fs.existsSync(path.join(process.resourcesPath, f))) return 'missing bundled ' + f;
      }
      const onnx = cp.spawnSync('find', [process.resourcesPath, '-name', '*.onnx*'], { encoding: 'utf8' }).stdout.trim();
      if (onnx) return 'models that should not be bundled: ' + onnx;
      const ff = cp.spawnSync(path.join(process.resourcesPath, 'ffmpeg', 'ffmpeg'), ['-hide_banner', '-version'], { encoding: 'utf8' });
      if (ff.status !== 0) return 'bundled ffmpeg did not run';
      if (fs.existsSync(path.join(process.resourcesPath, 'whisper/models/ggml-large-v3-turbo-q5_0.bin'))) return 'only one small model should be bundled';
      return true;`,
  });
  else mainChecks.push({
    name: 'Installed app: Updraft.exe, packaged, with its helper running as updraft-helper.exe',
    run: `
      const { app } = electron;
      if (!app.isPackaged) return 'not packaged';
      if (!/\\\\Updraft\\.exe$/i.test(process.execPath)) return 'exe: ' + process.execPath;
      const out = process.mainModule.require('child_process').execSync('tasklist /FI "IMAGENAME eq updraft-helper.exe" /FO CSV /NH').toString();
      if (!/updraft-helper\\.exe/i.test(out)) return 'helper not running: ' + out;
      const fs = process.mainModule.require('fs');
      const path = process.mainModule.require('path');
      for (const f of ['updraft-helper.exe', 'live-engine/updraft-live.exe', 'whisper/cpu/Release/whisper-server.exe', 'whisper/models/ggml-base.en.bin']) {
        if (!fs.existsSync(path.join(process.resourcesPath, f))) return 'missing bundled ' + f;
      }
      return true;`,
  });
}

// ---- Step 17: transparency ----
checks.push({
  name: 'Window transparency: 0% by default; the 0-40% slider changes the window right away and is saved; text stays solid',
  run: `
    const $ = (s) => document.querySelector(s);
    const wait = async (fn, ms = 5000) => { const until = Date.now() + ms; while (Date.now() < until) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } return null; };
    const s0 = await window.settingsApi.get();
    if (s0.windowTransparency !== 0 || document.documentElement.dataset.glass !== 'off') return 'should start at 0%';
    if (s0.theme !== 'mocha') return 'the test copy should be on Mocha';
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '9', ctrlKey: true, bubbles: true }));
    const r = $('#transparency');
    if (r.type !== 'range' || r.min !== '0' || r.max !== '40' || r.disabled) return 'slider: ' + [r.type, r.min, r.max, r.disabled];
    // Dragging: the window changes before anything is saved.
    r.value = '30'; r.dispatchEvent(new Event('input'));
    if (document.documentElement.dataset.glass !== 'on' || document.documentElement.style.getPropertyValue('--t') !== '30%') return 'not shown right away';
    if ($('#transparency-value').textContent !== '30%') return 'value label: ' + $('#transparency-value').textContent;
    if (!(await wait(async () => (await window.settingsApi.get()).windowTransparency === 30))) return 'not saved';
    const bg = getComputedStyle(document.body).backgroundColor;
    if (!(bg.startsWith('rgba') || bg.startsWith('color(srgb'))) return 'body not see-through: ' + bg;
    // Text and buttons keep solid colours.
    const ink = getComputedStyle($('h1')).color;
    const btn = getComputedStyle($('#transparency-reset')).backgroundColor;
    if (/rgba\\(.*, 0(\\.\\d+)?\\)$/.test(ink) || /rgba\\(.*, 0(\\.\\d+)?\\)$/.test(btn)) return 'text or buttons went see-through: ' + ink + ' / ' + btn;
    // Other themes: the slider is off and the window solid.
    const theme = (v) => { $('#theme').value = v; $('#theme').dispatchEvent(new Event('change')); };
    theme('light');
    const light = await wait(() => r.disabled && document.documentElement.dataset.glass === 'off');
    theme('mocha');
    if (!light) return 'light theme should be solid';
    if (!(await wait(() => document.documentElement.dataset.glass === 'on' && !r.disabled))) return 'Mocha again: not see-through';
    window.__glassBg = bg;
    $('#settings-dialog').close();
    return true;`,
});
mainChecks.push({
  name: 'Window transparency: the main window gets a clear background; Reset makes it solid again; the pill stays solid',
  run: `
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // Skip windows still closing (the meeting note window was just closed by the check before).
    const open = (w) => !w.isDestroyed() && !w.webContents.isDestroyed();
    const win = electron.BrowserWindow.getAllWindows().find((w) => open(w) && w.webContents.getURL().endsWith('/static/app.html'));
    if (!win) return 'no main window';
    const see = win.getBackgroundColor();
    const pill = electron.BrowserWindow.getAllWindows().find((w) => open(w) && w.webContents.getURL().endsWith('/static/overlay.html'));
    const pillGlass = pill ? await pill.webContents.executeJavaScript('document.documentElement.dataset.glass || ""') : '';
    // Reset, as you'd click it in Settings.
    await win.webContents.executeJavaScript('document.dispatchEvent(new KeyboardEvent("keydown", { key: "9", ctrlKey: true, bubbles: true })); document.getElementById("transparency-reset").click(); true');
    await sleep(800);
    const saved = await win.webContents.executeJavaScript('window.settingsApi.get().then((s) => s.windowTransparency)');
    const solid = win.getBackgroundColor();
    await win.webContents.executeJavaScript('document.getElementById("settings-dialog").close(); true');
    if (saved !== 0) return 'Reset saved ' + saved;
    if (pillGlass) return 'the pill got transparency: ' + pillGlass;
    // Electron reports the clear colour without its alpha, as #000000.
    return see.toUpperCase().startsWith('#000000') && solid.toUpperCase() === '#181825' ? true : 'colours: ' + see + ' then ' + solid;`,
});

// Meeting checks (stale meetings, note window, Play on saved and live lines): see smoke-meetings.mjs.
mainChecks.push(...meetingChecks);
if (process.env.SMOKE_SPEAKERS_WAV) mainChecks.push(...speakerChecks);
mainChecks.push(...improvementChecks);
mainChecks.push(...clipboardChecks);
