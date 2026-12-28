// The local improvement system, checked in the test copy's main process by scripts/smoke-test.mjs.
// Voice Test "recordings" are Windows' offline voice reading each phrase straight to a WAV (no mic, nothing played
// aloud). The real speech engine of the test copy runs the checks. Dialogs that would ask you (export, import) are
// answered by the check itself, and every file goes to the test copy's own folders.

const rig = `
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const req = process.mainModule.require;
  const fs = req('fs');
  const path = req('path');
  const cp = req('child_process');
  const open = (w) => !w.isDestroyed() && !w.webContents.isDestroyed();
  const main = electron.BrowserWindow.getAllWindows().find((w) => open(w) && w.webContents.getURL().endsWith('/static/app.html'));
  const page = (js) => main.webContents.executeJavaScript(js);
  const t = globalThis.__updraftTest || {};
  const imp = t.improvement;
  if (!imp) return 'no improvement test hook';
  const userData = electron.app.getPath('userData');
  const vt = path.join(userData, 'voice-test');
  const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(100); } return null; };
  const inPage = (body) => main.webContents.executeJavaScript('(async () => { const wait = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } return null; }; ' + body + ' })()');
  const go = (p) => page('document.querySelector(' + JSON.stringify('.navlist .nav[data-page="' + p + '"]') + ').click()');
  // Windows' offline voice reads text straight to a 16 kHz WAV (nothing is played aloud).
  const speak = (text, file) => {
    const ps = "Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; " +
      "$f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono); " +
      "$s.SetOutputToWaveFile('" + file + "', $f); $s.Speak('" + text.replace(/'/g, "''") + "'); $s.SetOutputToNull(); $s.Dispose()";
    if (process.platform === 'darwin') cp.spawnSync('say', ['-o', file, '--file-format=WAVE', '--data-format=LEI16@16000', text], { stdio: 'ignore' });
    else cp.spawnSync('powershell', ['-NoProfile', '-Command', ps], { stdio: 'ignore' });
    const b = fs.readFileSync(file);
    let p = 12;
    while (p + 8 <= b.length) { const id = b.toString('ascii', p, p + 4); const size = b.readUInt32LE(p + 4); if (id === 'data') return b.subarray(p + 8, p + 8 + size); p += 8 + size + (size % 2); }
    return null;
  };
  const scratch = path.join(userData, '..', 'improvement-smoke');
  fs.mkdirSync(scratch, { recursive: true });
  // Answers Electron's own dialogs (export/import) for one call, and keeps what they said.
  const answerDialogs = async (answers, fn) => {
    const d = electron.dialog;
    const orig = { box: d.showMessageBox, save: d.showSaveDialog, open: d.showOpenDialog };
    const seen = [];
    d.showMessageBox = async (...a) => { const o = a[a.length - 1]; seen.push(o); return { response: answers.box ?? 1 }; };
    d.showSaveDialog = async (...a) => { seen.push(a[a.length - 1]); return { canceled: false, filePath: answers.save }; };
    d.showOpenDialog = async (...a) => { seen.push(a[a.length - 1]); return { canceled: false, filePaths: [answers.open] }; };
    try { return { result: await fn(), seen }; } finally { Object.assign(d, { showMessageBox: orig.box, showSaveDialog: orig.save, showOpenDialog: orig.open }); }
  };
`;

export const improvementChecks = [
  {
    name: 'Voice Test: phrases (HVAC, Daikin, names, numbers, punctuation, sentences) are recorded with their mic and place, apart from history',
    run: `${rig}
      // The mic is a stand-in: each "recording" is the phrase on screen, read by Windows' offline voice.
      const realMic = imp.deps.mic;
      globalThis.__realMic = realMic;
      let n = 0;
      imp.deps.mic = {
        busy: () => false,
        start: async () => {},
        cancel: async () => {},
        stop: async () => {
          const text = await page('document.getElementById("vt-phrase").textContent');
          const pcm = speak(text, path.join(scratch, 'take-' + (n++) + '.wav'));
          return { pcm, sampleRate: 16000, durationMs: pcm.length / 32, peak: 0.3 };
        },
      };
      await go('voicetest');
      const cats = await inPage(\`
        await wait(() => document.getElementById('vt-phrase').textContent.length > 5);
        const m = document.getElementById('vt-mic'), p = document.getElementById('vt-place');
        m.value = 'Headset'; m.dispatchEvent(new Event('change'));
        p.value = 'Truck'; p.dispatchEvent(new Event('change'));
        document.getElementById('vt-name').value = 'Brenda Okafor';
        document.getElementById('vt-name-form').requestSubmit();
        await wait(() => document.getElementById('vt-names').textContent.includes('Brenda Okafor'));
        return [...new Set((await window.voiceApi.view()).phrases.map((x) => x.category))];\`);
      for (const c of ['hvac', 'daikin', 'names', 'numbers', 'punctuation', 'sentences']) if (!cats.includes(c)) return 'no ' + c + ' phrases: ' + cats;
      // Record 12 phrases: Record, then Stop and save.
      for (let i = 0; i < 12; i++) {
        const ok = await inPage(\`
          const b = document.getElementById('vt-rec');
          await wait(() => !b.disabled && b.textContent === 'Record');
          b.click();
          await wait(() => b.textContent === 'Stop and save' && !b.disabled);
          b.click();
          return await wait(async () => (await window.voiceApi.view()).samples.length === ${'${i + 1}'}, 15000);\`);
        if (!ok) return 'recording ' + (i + 1) + ' was not saved';
      }
      const v = await page('window.voiceApi.view()');
      if (!v.samples.every((s) => s.mic === 'Headset' && s.place === 'Truck')) return 'labels: ' + JSON.stringify(v.samples.map((s) => [s.mic, s.place]));
      if (new Set(v.samples.map((s) => s.phraseId)).size !== 12) return 'the same phrase was recorded twice';
      if (fs.readdirSync(path.join(vt, 'audio')).length !== 12) return 'audio files: ' + fs.readdirSync(path.join(vt, 'audio')).length;
      if (fs.existsSync(path.join(userData, 'history')) && fs.readdirSync(path.join(userData, 'history')).some((f) => /voice/i.test(f))) return 'Voice Test data went into history';
      return true;`,
  },
  {
    name: 'Run check: word errors, names, numbers, punctuation, delay, worst misses, and scores for each mic and place',
    run: `${rig}
      // A Dictionary word in the test copy, so names are scored ("Order a Daikin FTXS18LVJU wall mount." was read).
      await page('window.settingsApi.update({ vocabulary: ["Daikin"] })');
      const r = await inPage(\`
        document.getElementById('vt-check').click();
        const card = await wait(() => document.querySelector('#vt-result .report'), 240000);
        if (!card) return 'no report';
        return { text: card.textContent, captions: [...card.querySelectorAll('caption')].map((c) => c.textContent) };\`);
      if (typeof r === 'string') return r;
      for (const w of ['word errors', 'numbers right', 'punctuation marks right', 'typical delay']) if (!r.text.includes(w)) return 'report lacks "' + w + '": ' + r.text.slice(0, 300);
      if (!/of [1-9]\\d* names right/.test(r.text)) return 'names not scored: ' + r.text.slice(0, 200);
      for (const c of ['By mic', 'By place', 'By kind of phrase']) if (!r.captions.includes(c)) return 'no table ' + c;
      if (process.env.SMOKE_SHOTS) fs.writeFileSync(path.join(process.env.SMOKE_SHOTS, 'voice-test.png'), (await main.webContents.capturePage()).toPNG());
      const last = imp.improvementView().lastCheck;
      if (!last || last.score.samples !== 12) return 'not saved: ' + JSON.stringify(last && last.score);
      globalThis.__firstWer = last.score.wer;
      console.log('[smoke] voice check: ' + (last.score.wer * 100).toFixed(1) + '% word errors, names ' + (last.score.names - last.score.nameErrors) + '/' + last.score.names + ', numbers ' + (last.score.numbers - last.score.numberErrors) + '/' + last.score.numbers + ', delay ' + last.score.delayMedianMs + ' ms, worst: ' + JSON.stringify(last.worst.slice(0, 2).map((w) => [w.expected, w.heard])));
      return true;`,
  },
  {
    name: 'Improvement page: current models, last score and date, score history; the monthly reminder only shows a card',
    run: `${rig}
      await go('improvement');
      const r = await inPage(\`
        await wait(() => document.querySelector('#imp-history tbody tr'));
        return { setup: document.getElementById('imp-setup').textContent, last: document.getElementById('imp-last').textContent, rows: document.querySelectorAll('#imp-history tbody tr').length, reminder: !document.getElementById('imp-reminder').hidden };\`);
      if (!/Dictation model/.test(r.setup) || !/large-v3-turbo|base\\.en/.test(r.setup) || !/Live preview/.test(r.setup)) return 'setup: ' + r.setup;
      if (!/Last checked/.test(r.last)) return 'last check: ' + r.last.slice(0, 200);
      if (r.rows !== 1) return 'history rows ' + r.rows;
      if (r.reminder) return 'reminder shown right after a check';
      // A month later: a card on Home and on Improvement, and nothing runs.
      const checks = imp.deps.store.checks().length;
      imp.deps.store.setState({ lastCheckAt: new Date(Date.now() - 31 * 86400000).toISOString() });
      imp.deps.notify();
      const due = await inPage(\`
        await wait(() => !document.getElementById('imp-reminder').hidden);
        return [!document.getElementById('imp-reminder').hidden, !document.getElementById('home-improve').hidden, !document.getElementById('imp-dot').hidden];\`);
      if (due.join() !== 'true,true,true') return 'reminder: ' + due;
      await sleep(1500);
      if (imp.deps.store.checks().length !== checks) return 'the reminder ran a check by itself';
      const later = await inPage(\`document.getElementById('imp-reminder-later').click(); return await wait(() => document.getElementById('imp-reminder').hidden && document.getElementById('home-improve').hidden);\`);
      return later ? true : 'Remind me later did not hide it';`,
  },
  {
    name: 'Compare other models on this PC: before and after side by side, nothing changed; switch, then one-click rollback',
    run: `${rig}
      // 12 recordings are there (10 needed). Compare, after the confirmation.
      const before = JSON.stringify(await page('window.settingsApi.get().then((s) => [s.whisperModel, s.language])'));
      const r = await inPage(\`
        document.getElementById('imp-compare').click();
        await wait(() => document.getElementById('confirm').open);
        document.getElementById('confirm-ok').click();
        const t = await wait(() => document.querySelector('#imp-comparison tbody tr:nth-child(2)'), 300000);
        if (!t) return 'no comparison';
        return [...document.querySelectorAll('#imp-comparison tbody tr')].map((tr) => tr.textContent);\`);
      if (typeof r === 'string') return r;
      if (!/^Now: /.test(r[0]) || !r.some((x) => /Model base\\.en/.test(x))) return 'table: ' + JSON.stringify(r);
      const after = JSON.stringify(await page('window.settingsApi.get().then((s) => [s.whisperModel, s.language])'));
      if (after !== before) return 'comparing changed a setting: ' + before + ' -> ' + after;
      if (process.env.SMOKE_SHOTS) fs.writeFileSync(path.join(process.env.SMOKE_SHOTS, 'improvement.png'), (await main.webContents.capturePage()).toPNG());
      const c = imp.improvementView().comparison;
      console.log('[smoke] comparison: now ' + (c.current.score.wer * 100).toFixed(1) + '%; ' + c.candidates.map((x) => x.label + ' ' + (x.result.score.wer * 100).toFixed(1) + '% ' + (x.better ? 'better' : x.reason)).join('; '));
      // Switch (as the Switch button does), check the engine really runs it, then roll back with one click.
      const i = c.candidates.findIndex((x) => x.setup.model === 'base.en');
      const from = t.stt.modelName;
      await imp.switchTo(i);
      if (t.stt.modelName !== 'base.en') return 'switched, but the engine runs ' + t.stt.modelName;
      const rb = await inPage(\`
        await wait(() => document.querySelector('#imp-rollback .improllback'));
        const b = document.querySelector('#imp-rollback .improllback');
        const label = b.textContent;
        const kept = [...document.querySelectorAll('#imp-models .hrow')].some((r) => r.textContent.includes('${'${from}'}') && r.textContent.includes('Kept for rollback'));
        b.click();
        await wait(() => !document.querySelector('#imp-rollback .improllback'), 60000);
        return { label, kept };\`);
      if (!rb.kept) return 'the old model is not marked as kept';
      if (!(await until(async () => t.stt.modelName === from, 60000))) return 'rollback: engine runs ' + t.stt.modelName;
      await until(async () => { try { await t.stt.start(); return true; } catch { return false; } }, 60000);
      return true;`,
  },
  {
    name: 'Speech models: removed only when you click Remove and confirm; the model in use has no Remove',
    run: `${rig}
      const models = path.join(process.env.UPDRAFT_WHISPER_DIR, 'models');
      fs.mkdirSync(models, { recursive: true });
      const dummy = path.join(models, 'ggml-smoke-dummy.bin');
      fs.writeFileSync(dummy, 'not a real model');
      imp.deps.notify();
      const r = await inPage(\`
        await wait(() => [...document.querySelectorAll('#imp-models .hrow')].some((r) => r.textContent.includes('smoke-dummy')));
        const rows = [...document.querySelectorAll('#imp-models .hrow')];
        const inUse = rows.find((r) => r.textContent.includes('In use'));
        const row = rows.find((r) => r.textContent.includes('smoke-dummy'));
        const removeInUse = inUse && [...inUse.querySelectorAll('button')].some((b) => b.textContent === 'Remove');
        [...row.querySelectorAll('button')].find((b) => b.textContent === 'Remove').click();
        await wait(() => document.getElementById('confirm').open);
        document.getElementById('confirm-ok').click();
        return { removeInUse, gone: !!(await wait(() => ![...document.querySelectorAll('#imp-models .hrow')].some((r) => r.textContent.includes('smoke-dummy')))) };\`);
      if (r.removeInUse) return 'the model in use can be removed';
      if (!r.gone || fs.existsSync(dummy)) return 'not removed';
      return true;`,
  },
  {
    name: 'Save This Mistake (after you confirm) and Fix text; a repeated fix becomes a suggestion, added only when approved',
    run: `${rig}
      const hist = t.history;
      const dict = t.dictation;
      // Two recent dictations, as if just dictated: in history, with their audio held in memory.
      const mk = (id, text) => {
        const pcm = speak(text, path.join(scratch, id + '.wav'));
        hist.record({ id, at: new Date().toISOString(), app: 'OUTLOOK.EXE', text, words: text.split(' ').length, audioMs: pcm.length / 32, outcome: 'pasted' });
        const h = Buffer.alloc(44);
        h.write('RIFF', 0, 'ascii'); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8, 'ascii'); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36, 'ascii'); h.writeUInt32LE(pcm.length, 40);
        dict.recentAudio.set(id, { wav: Buffer.concat([h, pcm]), app: 'OUTLOOK.EXE', at: Date.now(), text });
      };
      mk('11111111-aaaa-4aaa-8aaa-000000000001', 'order the dakin unit for the miller job');
      mk('11111111-aaaa-4aaa-8aaa-000000000002', 'the dakin quote is ready');
      const before = (await page('window.voiceApi.view()')).samples.length;
      await go('home');
      const saved = await inPage(\`
        const row = await wait(() => [...document.querySelectorAll('#history-list .hrow')].find((r) => r.textContent.includes('order the dakin unit')));
        const btn = [...row.querySelectorAll('button')].find((b) => b.textContent === 'Save mistake');
        if (!btn) return 'no Save mistake button';
        btn.click();
        await wait(() => document.getElementById('mistake-dialog').open);
        if (!document.getElementById('mk-heard').textContent.includes('order the dakin unit')) return 'dialog does not show what it heard';
        document.getElementById('mk-text').value = 'Order the Daikin unit for the Miller job.';
        document.getElementById('mk-mic').value = 'AirPods';
        document.getElementById('mk-place').value = 'Office';
        document.getElementById('mk-save').click();
        return await wait(async () => (await window.voiceApi.view()).samples.some((s) => s.source === 'mistake'));\`);
      if (saved !== true) return 'Save mistake: ' + saved;
      const m = (await page('window.voiceApi.view()')).samples.find((s) => s.source === 'mistake');
      if (m.text !== 'Order the Daikin unit for the Miller job.' || m.heard !== 'order the dakin unit for the miller job' || m.mic !== 'AirPods' || m.place !== 'Office') return 'saved as ' + JSON.stringify(m);
      if ((await page('window.voiceApi.view()')).samples.length !== before + 1) return 'wrong number of samples';
      // Cancel saves nothing.
      const cancelled = await inPage(\`
        const row = await wait(() => [...document.querySelectorAll('#history-list .hrow')].find((r) => r.textContent.includes('the dakin quote is ready')));
        [...row.querySelectorAll('button')].find((b) => b.textContent === 'Save mistake').click();
        await wait(() => document.getElementById('mistake-dialog').open);
        document.getElementById('mk-cancel').click();
        await new Promise((r) => setTimeout(r, 500));
        return (await window.voiceApi.view()).samples.length;\`);
      if (cancelled !== before + 1) return 'Cancel saved a sample';
      // Fix text on the other one: the second "dakin" -> "Daikin" makes a suggestion.
      const fixed = await inPage(\`
        const row = [...document.querySelectorAll('#history-list .hrow')].find((r) => r.textContent.includes('the dakin quote is ready'));
        [...row.querySelectorAll('button')].find((b) => b.textContent === 'Fix text').click();
        await wait(() => document.getElementById('prompt').open);
        document.getElementById('prompt-input').value = 'The Daikin quote is ready.';
        document.getElementById('prompt-ok').click();
        return true;\`);
      const dictBefore = await page('window.settingsApi.get().then((s) => s.replacements.length)');
      await go('improvement');
      const ok = await inPage(\`
        const row = await wait(() => [...document.querySelectorAll('#imp-suggestions .suggestion')].find((r) => r.textContent.includes('"dakin" with "Daikin"')));
        if (!row) return 'no suggestion: ' + document.getElementById('imp-suggestions').textContent;
        if ((await window.settingsApi.get()).replacements.some((r) => r.from === 'dakin')) return 'added before approval';
        row.querySelector('.approve').click();
        return await wait(async () => (await window.settingsApi.get()).replacements.some((r) => r.from === 'dakin' && r.to === 'Daikin'));\`);
      if (ok !== true) return 'approve: ' + ok;
      if (!fixed || (await page('window.settingsApi.get().then((s) => s.replacements.length)')) !== dictBefore + 1) return 'Dictionary not updated';
      const corr = fs.readFileSync(path.join(vt, 'corrections.json'), 'utf8');
      if (/quote is ready/.test(corr)) return 'corrections kept the whole dictation';
      return true;`,
  },
  {
    name: 'Library: play, edit and delete one; Export warns about voice recordings; deleted samples are not exported; Import brings them back',
    run: `${rig}
      await go('voicetest');
      const lib = await inPage(\`
        document.querySelector('[data-vt-tab=library]').click();
        await wait(() => document.querySelectorAll('#vt-list .vtrow').length > 0);
        const rows = () => [...document.querySelectorAll('#vt-list .vtrow')];
        const n = rows().length;
        const play = rows()[0].querySelector('.vtplay');
        play.click();
        const played = await wait(() => play.dataset.status === 'playing', 5000);
        // Edit the text.
        const edit = [...rows()[0].querySelectorAll('button')].find((b) => b.textContent === 'Edit');
        edit.click();
        await wait(() => document.getElementById('prompt').open);
        document.getElementById('prompt-input').value = 'Edited by the check.';
        document.getElementById('prompt-ok').click();
        const edited = await wait(() => rows().some((r) => r.textContent.includes('Edited by the check.')));
        // Delete one.
        const id = rows()[1].dataset.id;
        rows()[1].querySelector('.vtdelete').click();
        await wait(() => document.getElementById('confirm').open);
        document.getElementById('confirm-ok').click();
        const deleted = await wait(() => !rows().some((r) => r.dataset.id === id) && rows().length === n - 1);
        return { n, played: !!played, edited: !!edited, deleted: !!deleted, id };\`);
      if (!lib.played || !lib.edited || !lib.deleted) return 'library: ' + JSON.stringify(lib);
      if (fs.existsSync(path.join(vt, 'audio', lib.id + '.wav'))) return 'deleted audio still on disk';
      // Export: the warning comes first, then where to save.
      const file = path.join(scratch, 'export.updraft-voice.json');
      const ex = await answerDialogs({ box: 1, save: file }, () => page('window.voiceApi.exportData()'));
      const warn = ex.seen[0];
      if (!warn || !/voice recordings/.test(warn.message + warn.detail)) return 'no voice-recordings warning: ' + JSON.stringify(warn);
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data.format !== 'updraft-voice-data' || !/voice recordings/.test(data.warning)) return 'export file: ' + data.format;
      if (data.samples.length !== lib.n - 1 || data.samples.some((s) => s.id === lib.id)) return 'export has ' + data.samples.length + ' samples (deleted one included?)';
      if (!data.dictionary.replacements.some((r) => r.from === 'dakin')) return 'export lacks the Dictionary';
      if (!data.approvedCorrections.length) return 'export lacks approved corrections';
      // Delete all, then import: everything comes back.
      const all = await inPage(\`
        document.getElementById('vt-delete-all').click();
        await wait(() => document.getElementById('confirm').open);
        document.getElementById('confirm-ok').click();
        return await wait(async () => (await window.voiceApi.view()).samples.length === 0);\`);
      if (!all) return 'Delete all did not delete';
      if (fs.existsSync(path.join(vt, 'audio')) && fs.readdirSync(path.join(vt, 'audio')).length) return 'audio left after Delete all';
      const im = await answerDialogs({ box: 1, open: file }, () => page('window.voiceApi.importData()'));
      if (!im.result || im.result.samples !== lib.n - 1) return 'import: ' + JSON.stringify(im.result);
      const back = (await page('window.voiceApi.view()')).samples.length;
      fs.rmSync(scratch, { recursive: true, force: true });
      imp.deps.mic = globalThis.__realMic;
      return back === lib.n - 1 ? true : 'after import: ' + back;`,
  },
];
