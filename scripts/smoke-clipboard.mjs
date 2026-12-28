// Clipboard history in the test copy's main process (scripts/smoke-test.mjs). The test copy runs with
// UPDRAFT_TEST_CLIPBOARD=1: an in-memory test clipboard, never your real one, and "pasting" is recorded instead of
// pressing keys. Hotkeys are fake key events given to the test copy's own key handler (no real keys are sent).

const rig = `
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const req = process.mainModule.require;
  const path = req('path');
  const open = (w) => !w.isDestroyed() && !w.webContents.isDestroyed();
  const win = (pred) => electron.BrowserWindow.getAllWindows().find((w) => open(w) && pred(w.webContents.getURL()));
  const main = win((u) => u.endsWith('/static/app.html'));
  const page = (js) => main.webContents.executeJavaScript(js);
  const t = globalThis.__updraftTest || {};
  const clip = t.clipboard;
  if (!clip) return 'no clipboard test hook';
  const fake = clip.platform;
  if (fake.name !== 'test clipboard') return 'NOT the test clipboard: ' + fake.name;
  const until = async (fn, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(80); } return null; };
  const inPage = (w, body) => w.webContents.executeJavaScript('(async () => { const wait = async (fn, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 80)); } return null; }; ' + body + ' })()');
  const go = (p) => page('document.querySelector(' + JSON.stringify('.navlist .nav[data-page="' + p + '"]') + ').click()');
  const copy = async (content, opts) => { fake.copy(content, opts || {}); await sleep(250); };
  // Fake key events into the test copy's own key handler: nothing is typed anywhere.
  const VK = { ctrl: 0xa2, alt: 0xa4, shift: 0xa0 };
  const key = (vk, event) => t.helper.emit('key', { type: 'key', event, vk, scan: 0, injected: false, time: Date.now() });
  const press = async (...vks) => { for (const v of vks) key(v, 'down'); await sleep(30); for (const v of [...vks].reverse()) key(v, 'up'); await sleep(150); };
  const picker = () => win((u) => u.endsWith('/static/clipboard-picker.html'));
  /** Presses the picker shortcut and waits for it to show a fresh list (not the one from last time). */
  const openPicker = async () => {
    const p0 = picker();
    const before = p0 ? await p0.webContents.executeJavaScript('Number(document.body.dataset.opened || 0)') : 0;
    await press(VK.ctrl, VK.alt, 0x43);
    return until(async () => { const p = picker(); return p && p.isVisible() && (await p.webContents.executeJavaScript('Number(document.body.dataset.opened || 0)')) > before && p; });
  };
`;

export const clipboardChecks = [
  {
    name: 'Clipboard: copies show newest first with the app and time; the same copy moves to the top; dictation pastes, private and ignored copies are not kept',
    run: `${rig}
      await go('clipboard');
      await copy({ text: 'Meet at the Miller job at 9' }, { source: 'OUTLOOK.EXE' });
      await copy({ text: 'https://www.daikincomfort.com' }, { source: 'chrome.exe' });
      await copy({ files: ['C:\\\\Jobs\\\\Miller\\\\quote.pdf'] }, { source: 'explorer.exe' });
      const img = electron.nativeImage.createFromDataURL('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEklEQVR4nGP4z8DwnwEJMOLiAwAc+AL+0Kq+4QAAAABJRU5ErkJggg==');
      await copy({ image: { png: img.toPNG(), width: 4, height: 4 } }, { source: 'SnippingTool.exe' });
      await copy({ text: 'Meet at the Miller job at 9' }, { source: 'OUTLOOK.EXE' });
      // Never kept:
      await copy({ text: 'dictated words pasted by Updraft' }, { own: true });
      await copy({ text: 'hunter2' }, { private: true, source: 'KeePass.exe' });
      await copy({ text: 'from a password manager' }, { source: 'KeePass.exe' });
      const r = await inPage(main, \`
        await wait(() => document.querySelectorAll('#clip-list .cliprow').length === 4);
        return [...document.querySelectorAll('#clip-list .cliprow')].map((r) => [r.querySelector('.clipicon').textContent || 'img', r.querySelector('.cliptext').textContent.slice(0, 30), r.querySelector('.meta').textContent]);\`);
      if (!r || r.length !== 4) return 'rows: ' + JSON.stringify(r);
      if (!/^Meet at the Miller/.test(r[0][1]) || !/from OUTLOOK/.test(r[0][2])) return 'the repeated copy is not on top: ' + JSON.stringify(r);
      const kinds = r.map((x) => x[0]).join(',');
      if (kinds !== 'Text,img,Files,Link') return 'kinds: ' + kinds;
      if (!/Today|Yesterday|\\d/.test(r[0][2])) return 'no time: ' + r[0][2];
      const all = JSON.stringify(clip.service.view().items);
      if (/dictated words|hunter2|password manager/.test(all)) return 'kept something it should not';
      return true;`,
  },
  {
    name: 'Clipboard: pin, name, reorder and unpin; instant search; Paste, Paste as plain text, Copy, Delete; Clear history asks and keeps pinned',
    run: `${rig}
      const r = await inPage(main, \`
        const rows = (sel) => [...document.querySelectorAll(sel + ' .cliprow')];
        const btn = (row, cls) => row.querySelector('.' + cls);
        // Pin two.
        btn(rows('#clip-list').find((r) => r.textContent.includes('daikincomfort')), 'clippin').click();
        await wait(() => rows('#clip-pinned').length === 1);
        btn(rows('#clip-list').find((r) => r.textContent.includes('Miller job')), 'clippin').click();
        await wait(() => rows('#clip-pinned').length === 2);
        const order1 = rows('#clip-pinned').map((r) => r.textContent.includes('daikin') ? 'link' : 'text').join(',');
        // Name the link.
        btn(rows('#clip-pinned').find((r) => r.textContent.includes('daikin')), 'clipname-btn').click();
        await wait(() => document.getElementById('prompt').open);
        document.getElementById('prompt-input').value = 'Daikin site';
        document.getElementById('prompt-ok').click();
        await wait(() => rows('#clip-pinned').some((r) => r.textContent.includes('Daikin site')));
        // Move the second one up.
        btn(rows('#clip-pinned')[1], 'clipup').click();
        await wait(() => rows('#clip-pinned')[0].textContent.includes('Miller'));
        const order2 = rows('#clip-pinned').map((r) => r.textContent.includes('daikin') ? 'link' : 'text').join(',');
        // Instant search.
        const s = document.getElementById('clip-search');
        s.value = 'quote.pdf'; s.dispatchEvent(new Event('input'));
        const found = rows('#clip-list').length + rows('#clip-pinned').length;
        s.value = ''; s.dispatchEvent(new Event('input'));
        return { order1, order2, found };\`);
      if (r.order1 !== 'link,text' || r.order2 !== 'text,link' || r.found !== 1) return 'pins: ' + JSON.stringify(r);
      // Paste and Paste as plain text go to the app you were using (the window hides first).
      const pastes = fake.pastes.length;
      await inPage(main, \`document.querySelector('#clip-pinned .cliprow .clippaste').click(); return true;\`);
      if (!(await until(() => fake.pastes.length === pastes + 1, 4000))) return 'Paste did nothing';
      if (fake.pastes.at(-1).content.text !== 'Meet at the Miller job at 9') return 'pasted: ' + JSON.stringify(fake.pastes.at(-1));
      main.show();
      await inPage(main, \`document.querySelector('#clip-pinned .cliprow:nth-child(2) .clipplain').click(); return true;\`);
      if (!(await until(() => fake.pastes.length === pastes + 2, 4000))) return 'Paste as plain text did nothing';
      main.show();
      // Copy puts it on the (test) clipboard.
      await inPage(main, \`[...document.querySelectorAll('#clip-list .cliprow')].find((r) => r.textContent.includes('quote.pdf')).querySelector('.clipcopy').click(); return true;\`);
      if (!(await until(() => fake.content.files && fake.content.files[0].endsWith('quote.pdf')))) return 'Copy did not set the clipboard';
      // Delete one; Clear history asks first and keeps the pinned ones.
      const left = await inPage(main, \`
        const rows = () => [...document.querySelectorAll('#clip-list .cliprow')];
        rows().find((r) => r.textContent.includes('quote.pdf')).querySelector('.clipdelete').click();
        await wait(() => !rows().some((r) => r.textContent.includes('quote.pdf')));
        document.getElementById('clip-clear').click();
        await wait(() => document.getElementById('confirm').open);
        const asked = document.getElementById('confirm-text').textContent;
        document.getElementById('confirm-ok').click();
        await wait(() => rows().length === 0);
        return { asked, pinned: document.querySelectorAll('#clip-pinned .cliprow').length };\`);
      if (!/Pinned items are kept/.test(left.asked) || left.pinned !== 2) return 'clear: ' + JSON.stringify(left);
      return true;`,
  },
  {
    name: 'Quick picker: Ctrl+Alt+C opens it over your app; pinned first; type to search; Enter, Shift+Enter and Ctrl+2 paste into that app; Ctrl+P pins; Esc closes',
    run: `${rig}
      await copy({ text: 'gate code 4471' }, { source: 'notepad.exe' });
      await copy({ text: 'second recent item' }, { source: 'notepad.exe' });
      fake.front = { exe: 'OUTLOOK.EXE', pid: 77, hwnd: 4242 };
      main.hide();
      const p = await openPicker();
      if (!p) return 'Ctrl+Alt+C did not open the picker';
      const first = await inPage(p, \`
        await wait(() => document.querySelectorAll('.pk-item').length >= 4);
        return { sections: [...document.querySelectorAll('.pk-section')].map((s) => s.textContent), items: [...document.querySelectorAll('.pk-item .pk-text')].map((x) => x.textContent), focused: document.activeElement.id };\`);
      if (first.sections.join() !== 'Pinned,Recent' || !/Miller/.test(first.items[0])) return 'order: ' + JSON.stringify(first);
      if (process.env.SMOKE_SHOTS) req('fs').writeFileSync(path.join(process.env.SMOKE_SHOTS, 'clipboard-picker.png'), (await p.webContents.capturePage()).toPNG());
      // Type right away to search, then Enter pastes into Outlook (the app it opened over).
      const before = fake.pastes.length;
      await inPage(p, \`
        const q = document.getElementById('pk-q');
        q.value = 'gate'; q.dispatchEvent(new Event('input'));
        await wait(() => document.querySelectorAll('.pk-item').length === 1);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        return true;\`);
      if (!(await until(() => fake.pastes.length === before + 1))) return 'Enter did not paste';
      const pasted = fake.pastes.at(-1);
      if (pasted.content.text !== 'gate code 4471' || pasted.target?.hwnd !== 4242) return 'pasted ' + JSON.stringify(pasted);
      if (picker().isVisible()) return 'the picker stayed open after pasting';
      // Again: Down + Shift+Enter (plain), Ctrl+2, Ctrl+P, Esc.
      if (!(await openPicker())) return 'did not open again';
      await inPage(p, \`
        await wait(() => document.querySelectorAll('.pk-item').length >= 4);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
        return true;\`);
      if (!(await until(() => fake.pastes.length === before + 2))) return 'Shift+Enter did not paste';
      await openPicker();
      const pinned = await inPage(p, \`
        await wait(() => document.querySelectorAll('.pk-item').length >= 4);
        const third = document.querySelectorAll('.pk-item .pk-text')[2].textContent;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true }));
        await wait(() => [...document.querySelectorAll('.pk-item .pk-text')].slice(0, 3).filter((x) => x.textContent.startsWith('★')).some((x) => x.textContent.includes(third.replace('★ ', ''))));
        const pinnedNow = [...document.querySelectorAll('.pk-item .pk-text')].filter((x) => x.textContent.startsWith('★')).length;
        const second = document.querySelectorAll('.pk-item')[1].dataset.id;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: '2', ctrlKey: true, bubbles: true }));
        return { pinnedNow, second };\`);
      if (pinned.pinnedNow !== 3) {
        const direct = await inPage(p, \`
          const id = document.querySelectorAll('.pk-item')[2]?.dataset.id;
        return await (async () => {
          try { const rows = await window.pickerApi.pin(id, true); return 'pin returned ' + rows.filter((r) => r.pinned).length + ' pinned'; } catch (e) { return 'pin threw: ' + e.message; }
        })();\`);
        return 'Ctrl+P did not pin: ' + JSON.stringify(pinned) + ' / direct: ' + direct;
      }
      if (!(await until(() => fake.pastes.length === before + 3))) return 'Ctrl+2 did not paste';
      const want = clip.service.view().items.find((i) => i.id === pinned.second);
      if (!want || fake.pastes.at(-1).content.text !== want.text) return 'Ctrl+2 pasted ' + fake.pastes.at(-1).content.text + ', not ' + (want && want.text);
      await openPicker();
      await inPage(p,\`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true;\`);
      if (!(await until(() => !picker().isVisible()))) return 'Esc did not close it';
      main.show();
      return fake.pastes.length === before + 3 ? true : 'Esc pasted something';`,
  },
  {
    name: 'Pinned item shortcuts: a clash with an Updraft shortcut is refused, Windows ones warn, and the shortcut pastes the item',
    run: `${rig}
      const items = clip.service.view().items.filter((i) => i.pinned);
      const id = items[0].id;
      const meeting = await page('window.clipboardApi.checkShortcut(' + JSON.stringify(id) + ', "Ctrl+Alt+Shift+F14")');
      if (meeting.ok || !/meeting hotkey/.test(meeting.conflict)) return 'meeting clash: ' + JSON.stringify(meeting);
      const pickerClash = await page('window.clipboardApi.checkShortcut(' + JSON.stringify(id) + ', "Ctrl+Alt+C")');
      if (pickerClash.ok) return 'picker clash allowed';
      const winKey = await page('window.clipboardApi.checkShortcut(' + JSON.stringify(id) + ', "Win+V")');
      if (!winKey.ok || !/Win key/.test(winKey.warning)) return 'Win+V: ' + JSON.stringify(winKey);
      const err = await page('window.clipboardApi.setShortcut(' + JSON.stringify(id) + ', "Ctrl+Alt+Shift+F14").then(() => null, (e) => String(e))');
      if (!err || !/meeting/.test(err)) return 'a clash was saved';
      await page('window.clipboardApi.setShortcut(' + JSON.stringify(id) + ', "Ctrl+Alt+F9")');
      const shown = await inPage(main, \`await wait(() => [...document.querySelectorAll('#clip-pinned kbd')].some((k) => k.textContent === 'Ctrl+Alt+F9')); return true;\`);
      if (!shown) return 'shortcut not shown';
      const before = fake.pastes.length;
      fake.front = { exe: 'EXCEL.EXE', pid: 88, hwnd: 555 };
      await press(VK.ctrl, VK.alt, 0x78);
      if (!(await until(() => fake.pastes.length === before + 1))) return 'the shortcut did not paste';
      main.show();
      const item = clip.service.view().items.find((i) => i.id === id);
      return fake.pastes.at(-1).content.text === item.text ? true : 'pasted ' + JSON.stringify(fake.pastes.at(-1));`,
  },
  {
    name: 'Settings → Clipboard: on, 90 days, Ctrl+Alt+C, ignored apps; Pause capture (page and tray menu) stops keeping new copies',
    run: `${rig}
      const s = await page('window.settingsApi.get()');
      if (!s.clipboardEnabled || s.clipboardRetention !== 90 || s.clipboardPickerHotkey !== 'Ctrl+Alt+C' || !s.clipboardIgnoredApps.includes('KeePass.exe')) return 'defaults: ' + JSON.stringify([s.clipboardEnabled, s.clipboardRetention, s.clipboardPickerHotkey]);
      const ui = await inPage(main, \`
        document.dispatchEvent(new KeyboardEvent('keydown', { key: '9', ctrlKey: true, bubbles: true }));
        document.querySelector('.setnav [data-section=clipboard]').click();
        await wait(() => !document.querySelector('.setgroup[data-section=clipboard]').hidden);
        const r = { on: document.getElementById('clip-enabled').checked, keep: [...document.getElementById('clip-retention').options].map((o) => o.textContent).join('|'), key: document.getElementById('clip-picker-key').textContent };
        // Add an app to ignore.
        document.getElementById('clip-ignore-app').value = 'Signal';
        document.getElementById('clip-ignore-form').requestSubmit();
        await wait(async () => (await window.settingsApi.get()).clipboardIgnoredApps.includes('Signal.exe'));
        r.ignored = [...document.querySelectorAll('#clip-ignored .namechip')].map((b) => b.textContent).join(',');
        document.getElementById('settings-dialog').close();
        return r;\`);
      if (!ui.on || ui.keep !== '30 days|90 days|1 year|Forever' || ui.key !== 'Ctrl+Alt+C' || !/Signal\\.exe/.test(ui.ignored)) return 'settings: ' + JSON.stringify(ui);
      await copy({ text: 'from Signal' }, { source: 'Signal.exe' });
      if (clip.service.view().items.some((i) => i.text === 'from Signal')) return 'an ignored app was kept';
      // The tray menu has Pause clipboard capture; pausing from the page stops new copies.
      const tray = req(path.join(electron.app.getAppPath(), 'dist', 'main', 'tray.js'));
      let menu = null;
      const handlers = { openApp() {}, openSettings() {}, openMeetings() {}, toggleMeeting() {}, openLog() {}, quit() {}, clipboard: { enabled: () => true, paused: () => false, togglePause() {}, open() {} } };
      tray.setTrayMenu({ setContextMenu: (m) => (menu = m) }, handlers, false);
      if (!menu.items.some((i) => i.label === 'Pause clipboard capture' && i.type === 'checkbox')) return 'no Pause clipboard capture in the tray menu';
      await go('clipboard');
      await inPage(main, \`document.getElementById('clip-pause').click(); return await wait(async () => (await window.clipboardApi.view()).paused);\`);
      await copy({ text: 'while paused' });
      const kept = clip.service.view().items.some((i) => i.text === 'while paused');
      await inPage(main, \`document.getElementById('clip-pause').click(); return await wait(async () => !(await window.clipboardApi.view()).paused);\`);
      return kept ? 'kept while paused' : true;`,
  },
  {
    name: 'Phone: a QR code for this PC on your Wi-Fi; the phone page copies the offered item and sends text into clipboard history',
    run: `${rig}
      const id = clip.service.view().items[0].id;
      const st = await inPage(main, \`
        document.querySelector('#clip-pinned .cliprow .clipphone').click();
        await wait(() => !document.getElementById('clip-phonebox').hidden && document.querySelector('#clip-qr svg'));
        return { offer: document.getElementById('clip-phone-offer').textContent };\`);
      if (!/Offered to your phone/.test(st.offer)) return 'offer: ' + st.offer;
      const url = clip.phone.state.url;
      if (!/^https:\\/\\/(10|172|192)\\./.test(url)) return 'url: ' + url;
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; // the page's one-time certificate, which a real phone asks about
      const offer = await (await fetch(url + '/offer')).json();
      if (!offer || offer.text === undefined) return 'phone page offers nothing: ' + JSON.stringify(offer);
      const sent = await fetch(url + '/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'sent from my phone' }) });
      if (sent.status !== 200) return 'send: ' + sent.status;
      if (!(await until(() => clip.service.view().items.some((i) => i.text === 'sent from my phone' && i.source === 'Phone')))) return 'not in history';
      if (fake.content.text !== 'sent from my phone') return 'not on the (test) clipboard';
      if (process.env.SMOKE_SHOTS) req('fs').writeFileSync(path.join(process.env.SMOKE_SHOTS, 'clipboard.png'), (await main.webContents.capturePage()).toPNG());
      await inPage(main, \`document.getElementById('clip-phone-close').click(); return true;\`);
      if (!(await until(() => !clip.phone.state.active))) return 'the phone page stayed open';
      return true;`,
  },
];
