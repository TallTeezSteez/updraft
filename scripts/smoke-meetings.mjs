// Meeting checks run in the test copy's main process by scripts/smoke-test.mjs (after the page checks).
// A test recording where only You speak goes through the real meeting pipeline: the test copy's meeting recorder is
// swapped for a test WAV fed in real time (You) plus silence (Them). No microphone; every window is muted, so
// nothing is heard. Recording, live lines, saving, transcription and notes run as they do for you. Notes come from a
// stand-in that returns a title (like having a Claude key: the meeting and its folder are renamed); nothing is sent.

const rig = `
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fs = process.mainModule.require('fs');
  const path = process.mainModule.require('path');
  const open = (w) => !w.isDestroyed() && !w.webContents.isDestroyed();
  const win = (pred) => electron.BrowserWindow.getAllWindows().find((w) => open(w) && pred(w.webContents.getURL()));
  const main = win((u) => u.endsWith('/static/app.html'));
  const page = (js) => main.webContents.executeJavaScript(js);
  const noteWin = () => win((u) => u.includes('app.html?note='));
  const t = globalThis.__updraftTest || {};
  const controller = t.meetings;
  if (!controller) return 'no meetings test hook';
  const root = process.env.UPDRAFT_MEETINGS_DIR;
  const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(100); } return null; };
  const listed = async () => page('window.meetingsApi.list()');
  const goMeetings = 'document.querySelector(' + JSON.stringify('.navlist .nav[data-page="meetings"]') + ').click()';
  const inPage = (w, body) => w.webContents.executeJavaScript('(async () => { const wait = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } return null; }; ' + body + ' })()');
  // A meeting folder made the way the app makes them (meeting.json + transcript), written straight to disk.
  const fakeFolder = (name) => {
    const folder = path.join(root, name);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'meeting.json'), JSON.stringify({ version: 1, title: name, defaultTitle: false, app: null, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), durationMs: 60000, sampleRate: 16000, status: 'done', error: null, recovered: false, audioDeleted: true, tracks: { you: true, them: false }, micLabel: null }));
    fs.writeFileSync(path.join(folder, 'transcript.md'), '# ' + name + '\\n\\n**You** (00:00:01): hello\\n');
    return folder;
  };
`;

// Speaker labels, with the real speaker engine: added when SMOKE_SPEAKERS_WAV (a 16 kHz recording of several people,
// e.g. a compressed call) and SMOKE_SPEAKERS_REF (its reference: [{ start, end, speaker }]) are given, and
// SMOKE_LIVE_DIR holds the speaker model. "Them" is that recording, fed faster than real time; "You" is the test voice.
export const speakerChecks = [
  {
    name: 'Speaker labels: off by default; on, a call keeps You and splits Them into Speaker 1, 2, 3 that match who spoke',
    run: `${rig}
      const before = await page('window.settingsApi.get()');
      if (before.meetingSpeakerLabels !== false) return 'Speaker labels should be off by default';
      if (!before.speakerEngine) return 'the test copy did not find the speaker model in its live folder';
      const box = await page('[document.getElementById("meeting-speakers")?.checked, document.getElementById("meeting-speakers-status")?.textContent]');
      if (box[0] !== false) return 'the Settings checkbox is not there, or is on';
      await page('window.settingsApi.update({ meetingSpeakerLabels: true, meetingLiveTranscript: false })');
      const read = (f) => { const b = fs.readFileSync(f); let p = 12; while (p + 8 <= b.length) { const id = b.toString('ascii', p, p + 4); const size = b.readUInt32LE(p + 4); if (id === 'data') return b.subarray(p + 8, p + 8 + size); p += 8 + size + (size % 2); } return null; };
      const them = read(process.env.SMOKE_SPEAKERS_WAV);
      const you = read(process.env.SMOKE_YOU_ONLY_WAV).subarray(0, 32000 * 6);
      const real = controller.deps.audio;
      const realNotes = controller.deps.notes;
      controller.deps.notes = { model: 'test notes', generate: async () => ({ title: 'Crew call', summary: 'Three people on the call.', decisions: [], actionItems: [] }) };
      let timer = null;
      let fedAll = () => {};
      const fed = new Promise((r) => (fedAll = r));
      controller.deps.audio = {
        async start(_o, onChunk) {
          let at = 0;
          // Faster than real time: 300 ms of audio every 20 ms (Windows timers run late, so it's checked, not assumed).
          timer = setInterval(() => {
            for (let k = 0; k < 3 && at < them.length; k++) {
              const c = them.subarray(at, at + 3200);
              const y = at < you.length ? you.subarray(at, at + 3200) : Buffer.alloc(0);
              at += 3200;
              onChunk('you', y.length === c.length ? y : Buffer.concat([y, Buffer.alloc(c.length - y.length)]), 0.2);
              onChunk('them', c, 0.2);
            }
            if (at >= them.length) fedAll();
          }, 20);
          return { sampleRate: 16000, micLabel: 'Test WAV', systemAudio: true, warning: null };
        },
        async stop() { clearInterval(timer); },
      };
      try {
        await controller.start('Teams');
        await fed;
        await sleep(1500);
        await controller.stop();
      } finally {
        controller.deps.audio = real;
      }
      const m = await until(async () => (await listed()).find((x) => x.title === 'Crew call' && x.status === 'done'), 240000);
      controller.deps.notes = realNotes;
      await page('window.settingsApi.update({ meetingLiveTranscript: true })');
      if (!m) return 'the call was not transcribed: ' + JSON.stringify((await listed()).map((x) => [x.title, x.status, x.error]));
      if (Math.abs(m.durationMs / 1000 - them.length / 32000) > 2) return 'recorded ' + m.durationMs / 1000 + ' s of a ' + (them.length / 32000).toFixed(1) + ' s call';
      globalThis.__speakersId = m.id;
      if (!m.autoSpeakers) return 'no speaker labels were made (see the test log for [speakers])';
      const md = fs.readFileSync(path.join(root, m.id, 'transcript.md'), 'utf8');
      if (/\\*\\*Them\\*\\*/.test(md)) return 'Them is still in the transcript';
      if (!/^\\*\\*You\\*\\* \\(/m.test(md)) return 'You is missing';
      if (!/labels can be wrong/.test(md)) return 'transcript.md does not say the labels can be wrong';
      const rows = JSON.parse(fs.readFileSync(path.join(root, m.id, 'transcript.json'), 'utf8')).rows;
      const auto = rows.filter((r) => r.speaker);
      const people = new Set(auto.map((r) => r.speaker));
      // Compare with who really spoke, turn by turn: each real turn is read off the transcript line that covers most
      // of it. A line that lumps several people together gets their turns wrong, so this checks the line breaks too.
      const ref = JSON.parse(fs.readFileSync(process.env.SMOKE_SPEAKERS_REF, 'utf8'));
      const overlap = (a, b) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
      const pairs = ref.map((turn) => { const best = auto.map((r) => [r, overlap(r, turn)]).sort((a, b) => b[1] - a[1])[0]; return best && best[1] > 0 ? [best[0].speaker, turn.speaker] : [null, turn.speaker]; });
      const votes = {};
      for (const [s, real] of pairs) if (s) { votes[s] ??= {}; votes[s][real] = (votes[s][real] ?? 0) + 1; }
      const map = Object.fromEntries(Object.entries(votes).map(([s, v]) => [s, Object.entries(v).sort((a, b) => b[1] - a[1])[0][0]]));
      const right = pairs.filter(([s, real]) => s && map[s] === real).length;
      globalThis.__speakerAccuracy = right + '/' + pairs.length + ' turns right, ' + auto.length + ' lines, ' + people.size + ' speakers';
      console.log('[smoke] speaker labels: ' + globalThis.__speakerAccuracy);
      if (people.size !== 3) return 'expected 3 speakers, found ' + people.size + ' (' + globalThis.__speakerAccuracy + ')';
      if (right / pairs.length < 0.9) return 'labels match who spoke on only ' + globalThis.__speakerAccuracy;
      return true;`,
  },
  {
    name: 'Speaker labels: shown with the "can be wrong" note and Play on every line; rename, move a line and merge from the label',
    run: `${rig}
      const id = globalThis.__speakersId;
      if (!id) return 'no labeled test meeting';
      await page(goMeetings);
      const r = await inPage(main, \`
        const id = ${'${JSON.stringify(id)}'};
        await wait(() => document.querySelector('#list .meetrow[data-id="' + id + '"]'));
        document.querySelector('#list .meetrow[data-id="' + id + '"]').click();
        document.getElementById('side-tab-transcript').click();
        await wait(() => document.querySelectorAll('#side-doc .whobtn').length > 0, 8000);
        const lines = document.querySelectorAll('#side-doc .line').length;
        const plays = document.querySelectorAll('#side-doc .lineplay').length;
        const note = document.querySelector('#side-doc .autonote')?.textContent ?? '';
        // Play a Speaker line (muted).
        const sp = [...document.querySelectorAll('#side-doc .line')].find((l) => l.querySelector('.whobtn'));
        const lp = sp.querySelector('.lineplay');
        lp.querySelector('button').click();
        const played = await wait(() => lp.dataset.status === 'playing', 8000);
        lp.querySelector('button').click();
        // Rename Speaker 1 to Dana from its label.
        const dlg = document.getElementById('speaker-dialog');
        const s1 = () => [...document.querySelectorAll('#side-doc .whobtn')].filter((b) => b.dataset.speaker === 'S1');
        const n1 = s1().length;
        s1()[0].click();
        if (!dlg.open) return 'the speaker dialog did not open';
        document.getElementById('speaker-name').value = 'Dana';
        document.getElementById('speaker-rename').click();
        const renamed = await wait(() => s1().length === n1 && s1().every((b) => b.textContent === 'Dana'), 6000);
        // Move one line of the speaker with the most lines (A) to another speaker (B), then merge B into A.
        const s = (k) => [...document.querySelectorAll('#side-doc .whobtn')].filter((b) => b.dataset.speaker === k).length;
        const keys = [...new Set([...document.querySelectorAll('#side-doc .whobtn')].map((b) => b.dataset.speaker))];
        const A = keys.sort((x, y) => s(y) - s(x) || x.localeCompare(y))[0];
        // B keeps Dana's name unless there's no one else: never Speaker 1 when there are 3 speakers.
        const B = keys.find((k) => k !== A && k !== 'S1') ?? keys.find((k) => k !== A);
        const [ca, cb] = [s(A), s(B)];
        [...document.querySelectorAll('#side-doc .whobtn')].find((b) => b.dataset.speaker === A).click();
        document.querySelector('#speaker-move button[value="move:' + B + '"]').click();
        const moved = await wait(() => s(A) === ca - 1 && s(B) === cb + 1, 6000);
        [...document.querySelectorAll('#side-doc .whobtn')].find((b) => b.dataset.speaker === B).click();
        document.querySelector('#speaker-merge button[value="merge:' + A + '"]').click();
        const merged = await wait(() => s(B) === 0 && s(A) === ca + cb, 6000);
        return { lines, plays, note, played: !!played, renamed: !!renamed, moved: !!moved, merged: !!merged, gone: B, counts: [A, ca, B, cb], after: document.querySelectorAll('#side-doc .line').length, playsAfter: document.querySelectorAll('#side-doc .lineplay').length };\`);
      if (typeof r === 'string') return r;
      if (!/automatic and can be wrong/.test(r.note)) return 'no "can be wrong" note: ' + JSON.stringify(r);
      if (r.plays !== r.lines) return 'Play on ' + r.plays + ' of ' + r.lines + ' lines';
      if (!r.played) return 'a Speaker line did not play';
      if (!r.renamed) return 'rename did not show on every Speaker 1 line';
      if (!r.moved) return 'moving a line did not change its label';
      if (!r.merged) return 'merge did not move every line';
      if (r.after !== r.lines || r.playsAfter !== r.lines) return 'lines or Play changed after fixing labels: ' + JSON.stringify(r);
      if (process.env.SMOKE_SHOTS) {
        await page('document.querySelector("#side-doc .whobtn")?.scrollIntoView({ block: "center" })');
        await sleep(300);
        fs.writeFileSync(path.join(process.env.SMOKE_SHOTS, 'speaker-labels.png'), (await main.webContents.capturePage()).toPNG());
      }
      // The files agree: the merged speaker is gone from transcript.md and transcript.json, and the lines line up.
      const md = fs.readFileSync(path.join(root, id, 'transcript.md'), 'utf8');
      const rows = JSON.parse(fs.readFileSync(path.join(root, id, 'transcript.json'), 'utf8')).rows;
      const gone = 'Speaker ' + r.gone.slice(1);
      if (new RegExp('\\\\*\\\\*' + gone + '\\\\*\\\\*').test(md) || rows.some((x) => x.speaker === r.gone)) return gone + ' is still in the files';
      if (md.split('\\n').filter((l) => /^\\*\\*.+?\\*\\* \\(\\d\\d:\\d\\d:\\d\\d\\): /.test(l)).length !== rows.length) return 'transcript.md and transcript.json no longer line up';
      const meta = JSON.parse(fs.readFileSync(path.join(root, id, 'meeting.json'), 'utf8'));
      if (r.gone !== 'S1' && meta.speakers?.others?.S1 !== 'Dana') return 'the name was not saved';
      // The meeting note window shows the same labels, the note, and Play.
      await page('window.meetingsApi.popOutNote(' + JSON.stringify(id) + ')');
      const note = await until(noteWin, 5000);
      if (!note) return 'no meeting note window';
      const n = await inPage(note, \`
        await wait(() => document.getElementById('note-title').textContent === 'Crew call');
        document.querySelector('[data-note-tab=transcript]').click();
        await wait(() => document.querySelectorAll('#note-transcript .whobtn').length > 0, 8000);
        return { note: !!document.querySelector('#note-transcript .autonote'), dana: [...document.querySelectorAll('#note-transcript .whobtn')].some((b) => b.textContent === 'Dana'), lines: document.querySelectorAll('#note-transcript .liveline').length, plays: document.querySelectorAll('#note-transcript .lineplay').length, themBox: document.getElementById('note-name-them').hidden };\`);
      await new Promise((resolve) => { note.once('closed', resolve); note.close(); });
      if (!n.note || !n.dana || n.plays !== n.lines || !n.themBox) return 'meeting note window: ' + JSON.stringify(n);
      await page('window.settingsApi.update({ meetingSpeakerLabels: false })');
      return true;`,
  },
];

export const meetingChecks = [
  // ---- 1. Stale meetings ----
  {
    name: 'Stale meetings: a folder deleted in File Explorer drops out of the list by itself; Delete on a vanished one gives no error',
    run: `${rig}
      const row = (id) => 'document.querySelector(' + JSON.stringify('#list .meetrow[data-id="' + id + '"]') + ')';
      const NAME = '2026-11-04 08-00 Deleted in Explorer';
      await page(goMeetings);
      await sleep(500);
      // Added in File Explorer: shows up without anything being clicked.
      const a = fakeFolder(NAME);
      if (!(await until(async () => page('!!' + row(NAME)), 6000))) return 'a new folder did not show up by itself';
      // Open it in the side panel, then delete its folder outside the app.
      await page(row(NAME) + '.click()');
      fs.rmSync(a, { recursive: true, force: true });
      if (!(await until(async () => page('!' + row(NAME) + ' && document.getElementById("meetside").hidden'), 6000))) return 'the deleted meeting is still listed (or its panel still open)';
      // Listed, then its folder vanishes, and Delete is pressed before the list catches up.
      const b = fakeFolder('2026-11-04 08-30 Stale delete');
      await until(async () => (await listed()).some((m) => m.id === '2026-11-04 08-30 Stale delete'));
      fs.rmSync(b, { recursive: true, force: true });
      const err = await page('window.meetingsApi.remove("2026-11-04 08-30 Stale delete").then(() => null, (e) => String(e))');
      if (err) return 'Delete on a vanished meeting failed: ' + err;
      return (await listed()).some((m) => m.id === '2026-11-04 08-30 Stale delete') ? 'still listed' : true;`,
  },
  // ---- 3 and 4: the You-only recording, with live lines ----
  {
    name: 'You-only test recording: live lines in the meeting note get Play (a brand-new one waits, then turns on), with the headphones note',
    run: `${rig}
      const wav = fs.readFileSync(process.env.SMOKE_YOU_ONLY_WAV);
      let p = 12, pcm = null;
      while (p + 8 <= wav.length) { const id = wav.toString('ascii', p, p + 4); const size = wav.readUInt32LE(p + 4); if (id === 'data') { pcm = wav.subarray(p + 8, p + 8 + size); break; } p += 8 + size + (size % 2); }
      const real = controller.deps.audio;
      globalThis.__realNotes = controller.deps.notes;
      controller.deps.notes = { model: 'test notes', generate: async () => ({ title: 'Install review', summary: 'We went over the installs.', decisions: [], actionItems: [] }) };
      let timer = null;
      controller.deps.audio = {
        async start(_o, onChunk) {
          let at = 0;
          timer = setInterval(() => {
            if (at >= pcm.length) return;
            const c = pcm.subarray(at, at + 3200); at += 3200;
            let peak = 0; for (let i = 0; i + 1 < c.length; i += 2) peak = Math.max(peak, Math.abs(c.readInt16LE(i)) / 32768);
            onChunk('you', c, peak);
            onChunk('them', Buffer.alloc(c.length), 0);
          }, 100);
          return { sampleRate: 16000, micLabel: 'Test WAV (You only)', systemAudio: true, warning: null };
        },
        async stop() { clearInterval(timer); },
      };
      const startedAt = Date.now();
      let result = true;
      try {
        await controller.start('Teams');
        const id = controller.state.recording.id;
        globalThis.__youOnlyFirstId = id;
        // As in real use: the meeting note window is open while you record, and stays open.
        await page('window.meetingsApi.popOutNote(' + JSON.stringify(id) + ')');
        const note = await until(noteWin, 5000);
        if (!note) throw new Error('no meeting note window');
        globalThis.__noteWinId = note.id;
        await until(async () => inPage(note, 'return !!document.querySelector("[data-note-tab=transcript].on")'), 5000);
        // Live lines appear while recording, each with Play; the newest waits until it's saved, then turns on.
        let sawWaiting = false, sawReady = false, tip = false;
        const seen = await until(async () => {
          const s = await inPage(note, 'const ls = [...document.querySelectorAll("#note-transcript .liveline")]; return { n: ls.length, play: ls.filter((l) => l.querySelector(".lineplay")).length, waiting: ls.filter((l) => l.querySelector(".playbtn")?.disabled).length, tip: !!document.querySelector("#note-transcript .playtip") && /Headphones avoid that/.test(document.querySelector("#note-transcript .playtip").textContent) };');
          if (s.waiting) sawWaiting = true;
          if (s.n - s.waiting >= 2) sawReady = true;
          if (s.tip) tip = true;
          if (s.play !== s.n) throw new Error('a live line has no Play: ' + JSON.stringify(s));
          return sawReady && s.n >= 2 ? s : null;
        }, pcm.length / 32 + 8000);
        if (!seen) throw new Error('no live lines with Play while recording');
        if (process.env.SMOKE_SHOTS) fs.writeFileSync(path.join(process.env.SMOKE_SHOTS, 'live-lines.png'), (await note.webContents.capturePage()).toPNG());
        if (!tip) throw new Error('no headphones note while recording');
        // A line that was waiting turns on by itself: every line but the newest is playable now.
        const first = await inPage(note, 'const b = document.querySelector("#note-transcript .liveline .playbtn"); return !b.disabled;');
        if (!first) throw new Error('the oldest live line is still waiting');
        globalThis.__sawWaiting = sawWaiting;
        // Play the first live line (muted), then the second: the first stops.
        const play = await inPage(note, \`
          const st = (i) => document.querySelectorAll('#note-transcript .lineplay')[i]?.dataset.status;
          const btn = (i) => document.querySelectorAll('#note-transcript .lineplay')[i].querySelector('button');
          btn(0).click();
          const a = await wait(() => st(0) === 'playing', 4000);
          btn(1).click();
          const b = await wait(() => st(1) === 'playing' && st(0) === 'idle', 4000);
          btn(1).click();
          return [!!a, !!b];\`);
        if (!play[0]) throw new Error('a live line did not play');
        if (!play[1]) throw new Error('starting another live line did not stop the first');
        // Recording carries on undisturbed: wait for the rest of the test audio.
        await sleep(Math.max(0, pcm.length / 32 + 800 - (Date.now() - startedAt)));
        // Stopped from the meeting note, as you do: paused for Resume, then transcribed.
        const bar = t.meetingBar;
        const shownOnBar = [];
        const show = bar.show.bind(bar);
        bar.show = (s) => { shownOnBar.push(s); show(s); };
        try {
          await controller.pause();
        } finally {
          bar.show = show;
        }
        const saved = shownOnBar.find((s) => s.kind === 'saved');
        if (!saved || saved.id !== id) throw new Error('meeting bar after stopping: ' + JSON.stringify(shownOnBar.map((s) => s.kind)));
        await sleep(400);
        controller.finishPaused();
      } catch (err) {
        result = err.message;
      } finally {
        controller.deps.audio = real;
      }
      return result;`,
  },
  {
    name: 'You-only test recording: saved, transcribed, and every saved line has Play (side panel, beside, note window)',
    run: `${rig}
      const m = await until(async () => (await listed()).find((x) => x.title === 'Install review' && x.status === 'done'), 120000);
      controller.deps.notes = globalThis.__realNotes;
      if (!m) return 'the recording was not transcribed: ' + JSON.stringify((await listed()).map((x) => [x.title, x.status]));
      if (!m.hasAudio || !m.hasTimedTranscript) return 'not playable: ' + JSON.stringify(m);
      globalThis.__youOnlyId = m.id;
      // Playing live lines during the recording didn't disturb it: the whole test audio was saved and transcribed.
      const md = await page('window.meetingsApi.read(' + JSON.stringify(m.id) + ', "transcript")');
      for (const w of ['install review', 'thermostat', 'supplier', 'second crew', 'next week']) if (!md.toLowerCase().includes(w)) return 'transcript is missing "' + w + '": ' + md.slice(0, 300);
      if (/\\*\\*Them\\*\\*/.test(md)) return 'only You spoke, but the transcript has Them lines';
      // The Meetings page side panel.
      await page(goMeetings);
      const side = await inPage(main, \`
        await wait(() => document.querySelector('#list .meetrow[data-id="${'${m.id}'}"]'));
        document.querySelector('#list .meetrow[data-id="${'${m.id}'}"]').click();
        document.getElementById('side-tab-transcript').click();
        await wait(() => document.querySelectorAll('#side-doc .line').length > 0 && document.querySelectorAll('#side-doc .lineplay').length > 0, 6000);
        const n = [document.querySelectorAll('#side-doc .line').length, document.querySelectorAll('#side-doc .lineplay').length];
        const el = document.querySelector('#side-doc .lineplay');
        if (el) {
          el.querySelector('button').click();
          n.push(await wait(() => el.dataset.status === 'playing' && 'playing', 10000) || el.dataset.status, document.getElementById('toast')?.textContent ?? '');
          if (n[2] !== 'playing') {
            // Where the time goes: fetching the line's audio, then decoding it.
            const t0 = performance.now();
            const wav = await window.meetingsApi.lineAudio("${'${m.id}'}", 0);
            const t1 = performance.now();
            const ctx = new AudioContext();
            const buf = wav ? await ctx.decodeAudioData(wav) : null;
            n.push('fetch ' + Math.round(t1 - t0) + ' ms (' + (wav ? wav.byteLength : 0) + ' bytes), decode ' + Math.round(performance.now() - t1) + ' ms (' + (buf ? buf.duration.toFixed(1) : '-') + ' s)', 'status now ' + el.dataset.status);
          }
          el.querySelector('button').click();
        }
        return n;\`);
      if (!(side[0] > 0) || side[1] !== side[0]) return 'side panel: lines ' + side[0] + ', Play ' + side[1];
      if (side[2] !== 'playing') return 'side panel Play did not play: ' + side.slice(2).join(' | ');
      // The meeting note beside the window.
      const beside = await inPage(main, \`
        document.getElementById('side-note').click();
        await wait(() => !document.getElementById('notepanel').hidden);
        document.querySelector('[data-note-tab=transcript]').click();
        await wait(() => document.querySelectorAll('#note-transcript .lineplay').length > 0, 6000);
        const r = [document.querySelectorAll('#note-transcript .liveline').length, document.querySelectorAll('#note-transcript .lineplay').length];
        document.getElementById('note-close').click();
        return r;\`);
      if (!(beside[0] > 0) || beside[1] !== beside[0]) return 'meeting note beside: lines ' + beside[0] + ', Play ' + beside[1];
      // The note window, open since the recording started (it followed the rename).
      const note = noteWin();
      if (!note) return 'the meeting note window closed';
      const kept = await inPage(note, \`
        document.querySelector('[data-note-tab=transcript]').click();
        await wait(() => document.querySelectorAll('#note-transcript .lineplay').length > 0 && !document.querySelector('#note-transcript .playtip'), 8000);
        return [document.querySelectorAll('#note-transcript .liveline').length, document.querySelectorAll('#note-transcript .lineplay').length, document.getElementById('note-title').textContent];\`);
      if (!(kept[0] > 0) || kept[1] !== kept[0]) return 'note window: ' + JSON.stringify(kept);
      if (kept[2] !== 'Install review') return 'note window title: ' + kept[2];
      return true;`,
  },
  // ---- 2. Same meeting window ----
  {
    name: 'Open in note window (row and side panel) and Open meeting reuse the same meeting note window, with all four parts',
    run: `${rig}
      const id = globalThis.__youOnlyId;
      const firstId = globalThis.__noteWinId;
      if (!id) return 'no test meeting';
      // From the side panel.
      await inPage(main, \`document.getElementById('side-notewin').click(); return true;\`);
      await sleep(1200);
      let note = noteWin();
      if (!note) return 'side panel button opened no window';
      if (note.id !== firstId) return 'a new window instead of the one used while recording';
      const parts = await inPage(note, \`
        await wait(() => document.getElementById('note-title').textContent === 'Install review');
        const tabs = [...document.querySelectorAll('[data-note-tab]')].filter((b) => !b.hidden).map((b) => b.textContent.trim());
        return { tabs, ask: !!document.getElementById('note-ask'), title: document.getElementById('note-title').textContent, mode: document.body.classList.contains('note-mode') };\`);
      for (const tab of ['My notes', 'Transcript', 'Summary']) if (!parts.tabs.includes(tab)) return 'missing tab ' + tab + ': ' + JSON.stringify(parts);
      if (!parts.ask || !parts.mode) return 'not the meeting note window: ' + JSON.stringify(parts);
      // From the row's button on the Meetings page, for another meeting: the same window switches to it.
      const other = (await listed()).find((m) => /Install team sync/.test(m.title));
      await inPage(main, \`document.querySelector('#list .meetrow[data-id="\${other.id}"]').parentElement.querySelector('.notewin').click(); return true;\`);
      await sleep(1500);
      note = noteWin();
      if (!note || note.id !== firstId) return 'row button: not the same window';
      const t2 = await inPage(note, \`await wait(() => document.getElementById('note-title').textContent === 'Install team sync'); return document.getElementById('note-title').textContent;\`);
      if (t2 !== 'Install team sync') return 'row button opened ' + t2;
      // "Open meeting" on the meeting bar after a recording: back to the recorded meeting, same window.
      const bar = t.meetingBar;
      bar.show({ kind: 'saved', id: globalThis.__youOnlyFirstId, text: 'Meeting saved. Transcribing on this PC...' });
      const barWin = win((u) => u.endsWith('/static/meeting-bar.html'));
      await barWin.webContents.executeJavaScript('document.getElementById("open-meeting").click()');
      await sleep(1500);
      note = noteWin();
      if (!note || note.id !== firstId) return 'Open meeting: not the same window';
      const t3 = await inPage(note, \`await wait(() => document.getElementById('note-title').textContent === 'Install review'); return document.getElementById('note-title').textContent;\`);
      if (t3 !== 'Install review') return 'Open meeting opened ' + t3;
      if (bar.kind) return 'the meeting bar should hide after Open meeting';
      await new Promise((resolve) => { note.once('closed', resolve); note.close(); });
      return true;`,
  },
  {
    name: 'The Meetings page still works as before: clicking a row opens its side panel with notes and transcript',
    run: `${rig}
      return inPage(main, \`
        const rows = document.querySelectorAll('#list .meetrow');
        if (rows.length !== 2) return 'rows: ' + rows.length;
        const old = [...rows].find((r) => /Install team sync/.test(r.textContent));
        old.click();
        if (document.getElementById('meetside').hidden) return 'side panel did not open';
        if (!(await wait(() => /We went over the installs/.test(document.getElementById('side-doc').textContent)))) return 'notes not shown';
        document.getElementById('side-tab-transcript').click();
        if (!(await wait(() => document.querySelectorAll('#side-doc .line').length === 2))) return 'transcript not shown';
        document.getElementById('side-close').click();
        return true;\`);`,
  },
];
