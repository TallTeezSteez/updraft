import assert from 'node:assert/strict';
import { constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { MeetingMeta } from '../shared/meetings';
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings';
import { OBSIDIAN_HINT, OBSIDIAN_MESSAGES, obsidianRow } from '../shared/obsidian';
import { cleanFolder, normalizeSettings } from '../main/settings';
import { MeetingController } from '../main/meetings/controller';
import { MeetingsFolderWatch } from '../main/meetings/folder-watch';
import { listMeetings, MY_NOTES_FILE, NOTES_FILE } from '../main/meetings/library';
import {
  EXPORT_RECORD_FILE,
  MAX_NAME,
  ObsidianExporter,
  durationText,
  exportMarkdown,
  exportStem,
  failureCode,
  folderProblem,
  numberedName,
  realFs,
  safeName,
  startExportGuard,
  TEMP_MAX_AGE_MS,
  TEMP_NAME,
  type ExportFs,
} from '../main/meetings/obsidian-export';
import { ObsidianService } from '../main/meetings/obsidian-ipc';
import { FakeAudio, FakeEngine, FakeNotes, fakeConvert, settings, sleep, tempDir, tone } from './helpers';

// Connectors step 7: Obsidian export. Saves each finished meeting's notes.md into a folder, off the meeting queue.

const STARTED = '2026-11-03T09:30:00.000Z';

function meta(patch: Partial<MeetingMeta> = {}): MeetingMeta {
  return {
    version: 1,
    title: 'Weekly sync',
    defaultTitle: false,
    app: 'Teams',
    startedAt: STARTED,
    endedAt: null,
    durationMs: 45 * 60_000,
    sampleRate: 16000,
    status: 'done',
    error: null,
    recovered: false,
    audioDeleted: false,
    tracks: { you: true, them: true },
    micLabel: null,
    speakers: { you: 'Jamie', them: 'Dana' },
    ...patch,
  };
}

/** A meeting folder with notes.md and my-notes.md. */
function meeting(root: string, id: string, notes = '# Weekly sync\n\n## Summary\n\nWe planned the week.\n', m: MeetingMeta = meta()): string {
  const folder = path.join(root, id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'meeting.json'), JSON.stringify(m));
  writeFileSync(path.join(folder, NOTES_FILE), notes);
  writeFileSync(path.join(folder, MY_NOTES_FILE), 'PRIVATE my notes');
  return folder;
}

function rig(t: { after(fn: () => void): void }, opts: { enabled?: boolean; fs?: ExportFs; busy?: () => boolean; makeVault?: boolean } = {}) {
  const dir = tempDir(t);
  const root = path.join(dir, 'Meetings');
  const vault = path.join(dir, 'Vault');
  const userData = path.join(dir, 'user-data');
  mkdirSync(root, { recursive: true });
  mkdirSync(userData, { recursive: true });
  if (opts.makeVault !== false) mkdirSync(vault, { recursive: true });
  const s = { obsidianExportEnabled: opts.enabled ?? true, obsidianFolder: vault as string | null };
  const logs: string[] = [];
  const exporter = new ObsidianExporter({
    settings: () => s,
    meetingsRoot: () => root,
    recordFile: path.join(userData, EXPORT_RECORD_FILE),
    fs: opts.fs,
    dictationBusy: opts.busy,
    busyPollMs: 10,
    log: (l) => logs.push(l),
  });
  return { dir, root, vault, userData, s, exporter, logs };
}

const vaultFiles = (vault: string) => readdirSync(vault).filter((f) => !f.startsWith('.')).sort();

// ---- Names ----

test('file names: Windows-safe (illegal characters, reserved names, trailing dots and spaces), at most 120 characters', () => {
  assert.equal(safeName('Budget: Q4 / "draft" <v2>? | *final*'), 'Budget Q4 draft v2 final');
  assert.equal(safeName('Plan #3 [ops] ^x'), 'Plan 3 ops x');
  assert.equal(safeName('Notes...  '), 'Notes');
  assert.equal(safeName('...hidden'), 'hidden');
  assert.equal(safeName('tab\there\nnewline'), 'tab here newline');
  for (const reserved of ['CON', 'con', 'PRN', 'AUX', 'NUL', 'COM1', 'lpt9', 'COM¹', 'nul.md']) assert.equal(safeName(reserved), `_${reserved}`, reserved);
  assert.equal(safeName('Console'), 'Console');
  assert.equal(safeName(''), 'Meeting');
  assert.equal(safeName('???'), 'Meeting');
  const long = exportStem({ startedAt: STARTED, title: 'A very long meeting title '.repeat(20) });
  assert.ok(numberedName(long, 99).length <= MAX_NAME, `${numberedName(long, 99).length}`);
  assert.ok(!/[ .]$/.test(long));
  // An emoji at the cut is never split in half.
  const emoji = safeName('😀'.repeat(200));
  assert.equal(Array.from(emoji).length, 112);
  assert.ok(!/[\uD800-\uDBFF]$/.test(emoji));
  const d = new Date(STARTED);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  assert.equal(exportStem({ startedAt: STARTED, title: 'Weekly sync' }), `${day} Weekly sync`);
  assert.equal(numberedName('X', 1), 'X.md');
  assert.equal(numberedName('X', 3), 'X (3).md');
});

test('front matter: title, date, duration, app, updraft-id; speaker names are left out', () => {
  const md = exportMarkdown(meta({ title: 'Plan: "Q4"' }), '2026-11-03 09-30 Plan Q4', '# Plan\n\nBody\n');
  const d = new Date(STARTED);
  const p = (n: number) => String(n).padStart(2, '0');
  assert.equal(
    md,
    [
      '---',
      'title: "Plan: \\"Q4\\""',
      `date: ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`,
      'duration: "45 min"',
      'app: "Teams"',
      'updraft-id: "2026-11-03 09-30 Plan Q4"',
      '---',
      '',
      '# Plan',
      '',
      'Body',
      '',
    ].join('\n'),
  );
  assert.ok(!md.includes('Jamie') && !md.includes('Dana'));
  assert.ok(!exportMarkdown(meta({ app: null }), 'x', '').includes('app:'));
  assert.equal(durationText(20_000), '1 min');
  assert.equal(durationText(65 * 60_000), '1 h 5 min');
  assert.equal(durationText(120 * 60_000), '2 h');
});

test('failure codes are short and never hold a message', () => {
  assert.equal(failureCode(Object.assign(new Error('C:\\secret\\Budget.md'), { code: 'EACCES' })), 'no-permission');
  assert.equal(failureCode(Object.assign(new Error('x'), { code: 'ENOSPC' })), 'disk-full');
  assert.equal(failureCode(Object.assign(new Error('x'), { code: 'EWEIRD' })), 'EWEIRD');
  assert.equal(failureCode(Object.assign(new Error('x'), { code: 'not a code at all' })), 'failed');
  assert.equal(failureCode(new Error('Budget review notes')), 'failed');
});

// ---- Saving ----

test('a finished meeting is saved as "YYYY-MM-DD Title.md" with its notes', async (t) => {
  const r = rig(t);
  const folder = meeting(r.root, '2026-11-03 09-30 Weekly sync');
  await r.exporter.hook.onSaved(folder, meta());
  await r.exporter.idle();
  const name = `${exportStem(meta())}.md`;
  assert.deepEqual(vaultFiles(r.vault), [name]);
  const text = readFileSync(path.join(r.vault, name), 'utf8');
  assert.match(text, /^---\ntitle: "Weekly sync"\n/);
  assert.match(text, /updraft-id: "2026-11-03 09-30 Weekly sync"/);
  assert.ok(text.endsWith('We planned the week.\n'));
  assert.ok(!text.includes('PRIVATE'), 'my-notes.md is never copied');
  assert.equal(readdirSync(r.vault).length, 1, 'no temp file left behind');
  assert.equal(r.exporter.lastError, null);
});

test('a name clash adds " (2)", " (3)"; a file Updraft did not write is never overwritten', async (t) => {
  const r = rig(t);
  const name = `${exportStem(meta())}.md`;
  writeFileSync(path.join(r.vault, name), 'MY OWN NOTE');
  writeFileSync(path.join(r.vault, numberedName(exportStem(meta()), 2)), 'ANOTHER OWN NOTE');
  const folder = meeting(r.root, 'a');
  await r.exporter.hook.onSaved(folder, meta());
  await r.exporter.idle();
  assert.equal(readFileSync(path.join(r.vault, name), 'utf8'), 'MY OWN NOTE');
  assert.equal(readFileSync(path.join(r.vault, numberedName(exportStem(meta()), 2)), 'utf8'), 'ANOTHER OWN NOTE');
  assert.match(readFileSync(path.join(r.vault, numberedName(exportStem(meta()), 3)), 'utf8'), /We planned the week/);
  // A second meeting with the same title and day gets its own file.
  const other = meeting(r.root, 'b', '# Weekly sync\n\nSecond one.\n', meta({ startedAt: '2026-11-03T09:31:00.000Z' }));
  await r.exporter.hook.onSaved(other, meta({ startedAt: '2026-11-03T09:31:00.000Z' }));
  await r.exporter.idle();
  assert.equal(vaultFiles(r.vault).length, 4);
});

test('saving the same meeting again (retry, new notes, a rename) replaces only its own file, never adds one', async (t) => {
  const r = rig(t);
  const folder = meeting(r.root, '2026-11-03 09-30 Weekly sync');
  await r.exporter.hook.onSaved(folder, meta());
  await r.exporter.idle();
  const [first] = vaultFiles(r.vault);
  writeFileSync(path.join(folder, NOTES_FILE), '# Weekly sync\n\nNew notes.\n');
  await r.exporter.hook.onSaved(folder, meta());
  await r.exporter.idle();
  assert.deepEqual(vaultFiles(r.vault), [first]);
  assert.match(readFileSync(path.join(r.vault, first), 'utf8'), /New notes\./);
  // Renamed later (the folder moves, new title, same meeting): the export keeps its name and is replaced in place.
  rmSync(folder, { recursive: true });
  const renamed = meeting(r.root, '2026-11-03 09-30 Budget', '# Budget\n\nRenamed notes.\n', meta({ title: 'Budget' }));
  await r.exporter.hook.onSaved(renamed, meta({ title: 'Budget' }));
  await r.exporter.idle();
  assert.deepEqual(vaultFiles(r.vault), [first]);
  assert.match(readFileSync(path.join(r.vault, first), 'utf8'), /Renamed notes\./);
  // A new exporter (Updraft restarted) still knows the file from the record in userData.
  const again = new ObsidianExporter({ settings: () => r.s, meetingsRoot: () => r.root, recordFile: path.join(r.userData, EXPORT_RECORD_FILE), log: () => {} });
  await again.hook.onSaved(renamed, meta({ title: 'Budget' }));
  await again.idle();
  assert.deepEqual(vaultFiles(r.vault), [first]);
});

test('an export you edited in Obsidian is left alone: the new notes go to a new file', async (t) => {
  const r = rig(t);
  const folder = meeting(r.root, 'a');
  await r.exporter.hook.onSaved(folder, meta());
  await r.exporter.idle();
  const [first] = vaultFiles(r.vault);
  writeFileSync(path.join(r.vault, first), 'I CHANGED THIS');
  await r.exporter.hook.onSaved(folder, meta());
  await r.exporter.idle();
  assert.equal(readFileSync(path.join(r.vault, first), 'utf8'), 'I CHANGED THIS');
  assert.equal(vaultFiles(r.vault).length, 2);
});

test('two imports of the same recording (same start time) each keep their own file, also after a rename', async (t) => {
  const r = rig(t);
  const imported = meta({ title: 'Site visit', importedFile: 'original.m4a' });
  const a = meeting(r.root, '2026-11-03 09-30 Site visit', '# Site visit\n\nFirst import.\n', imported);
  const b = meeting(r.root, '2026-11-03 09-30 Site visit (2)', '# Site visit\n\nSecond import.\n', imported);
  await r.exporter.hook.onSaved(a, imported);
  await r.exporter.hook.onSaved(b, imported);
  await r.exporter.idle();
  const files = vaultFiles(r.vault);
  assert.equal(files.length, 2, 'the second import replaced the first one');
  const body = (f: string) => readFileSync(path.join(r.vault, f), 'utf8');
  const fileA = files.find((f) => body(f).includes('First import.'))!;
  const fileB = files.find((f) => body(f).includes('Second import.'))!;
  assert.ok(fileA && fileB && fileA !== fileB);
  // New notes for each: each replaces only its own file.
  writeFileSync(path.join(a, NOTES_FILE), '# Site visit\n\nFirst, again.\n');
  writeFileSync(path.join(b, NOTES_FILE), '# Site visit\n\nSecond, again.\n');
  await r.exporter.hook.onSaved(b, imported);
  await r.exporter.hook.onSaved(a, imported);
  await r.exporter.idle();
  assert.deepEqual(vaultFiles(r.vault), files);
  assert.match(body(fileA), /First, again\./);
  assert.match(body(fileB), /Second, again\./);
  // The second one is renamed (its folder moves): it still finds its own file, not the first one's.
  rmSync(b, { recursive: true });
  const moved = meeting(r.root, '2026-11-03 09-30 Roof', '# Roof\n\nSecond, renamed.\n', { ...imported, title: 'Roof' });
  await r.exporter.hook.onSaved(moved, { ...imported, title: 'Roof' });
  await r.exporter.idle();
  assert.deepEqual(vaultFiles(r.vault), files);
  assert.match(body(fileB), /Second, renamed\./);
  assert.match(body(fileA), /First, again\./);
});

test('new files are placed with an exclusive copy only (never a hard link), so a sync app never sees two names', async (t) => {
  const calls: { name: string; args: unknown[] }[] = [];
  const spy: ExportFs = Object.fromEntries(Object.entries(realFs).map(([k, fn]) => [k, (...a: unknown[]) => (calls.push({ name: k, args: a }), (fn as (...x: unknown[]) => unknown)(...a))])) as unknown as ExportFs;
  const r = rig(t, { fs: spy });
  writeFileSync(path.join(r.vault, `${exportStem(meta())}.md`), 'MINE');
  await r.exporter.hook.onSaved(meeting(r.root, 'a'), meta());
  await r.exporter.idle();
  assert.ok(!('link' in realFs));
  const copies = calls.filter((c) => c.name === 'copyFile');
  assert.equal(copies.length, 2, 'the first name was taken, the second was free');
  for (const c of copies) assert.equal(c.args[2], fsConstants.COPYFILE_EXCL);
  assert.equal(readFileSync(path.join(r.vault, `${exportStem(meta())}.md`), 'utf8'), 'MINE');
  assert.deepEqual(readdirSync(r.vault).filter((f) => f.startsWith('.')), [], 'temp file removed');
});

test("old temp files are swept from the vault once per session, before the first save; never from a meeting folder", async (t) => {
  const r = rig(t);
  const folder = meeting(r.root, 'a');
  const old = new Date(Date.now() - 2 * TEMP_MAX_AGE_MS);
  const stale = path.join(r.vault, '.updraft-0123456789ab.tmp');
  const fresh = path.join(r.vault, '.updraft-ba9876543210.tmp');
  const foreign = path.join(r.vault, '.updraft-notes.tmp');
  const inMeeting = path.join(folder, '.updraft-aaaaaaaaaaaa.tmp');
  for (const f of [stale, fresh, foreign, inMeeting]) writeFileSync(f, 'x');
  for (const f of [stale, foreign, inMeeting]) utimesSync(f, old, old);
  assert.ok(TEMP_NAME.test(path.basename(stale)) && !TEMP_NAME.test(path.basename(foreign)));
  await r.exporter.hook.onSaved(folder, meta());
  await r.exporter.idle();
  assert.equal(existsSync(stale), false, 'an old temp file was left');
  assert.equal(existsSync(fresh), true, 'a recent temp file (a save in progress?) was removed');
  assert.equal(existsSync(foreign), true, 'a file Updraft did not name was removed');
  assert.equal(existsSync(inMeeting), true, 'a file in a meeting folder was touched');
  // Once per session: a later leftover stays until next time.
  const later = path.join(r.vault, '.updraft-cccccccccccc.tmp');
  writeFileSync(later, 'x');
  utimesSync(later, old, old);
  await r.exporter.hook.onSaved(folder, meta());
  await r.exporter.idle();
  assert.equal(existsSync(later), true);
  assert.equal(vaultFiles(r.vault).length, 1);
});

test('off: nothing is queued, read or written', async (t) => {
  const calls: string[] = [];
  const spy: ExportFs = Object.fromEntries(Object.entries(realFs).map(([k, fn]) => [k, (...a: unknown[]) => (calls.push(k), (fn as (...x: unknown[]) => unknown)(...a))])) as unknown as ExportFs;
  const r = rig(t, { enabled: false, fs: spy });
  const folder = meeting(r.root, 'a');
  await r.exporter.hook.onSaved(folder, meta());
  await r.exporter.idle();
  assert.deepEqual(readdirSync(r.vault), []);
  assert.deepEqual(calls, []);
  assert.ok(!existsSync(path.join(r.userData, EXPORT_RECORD_FILE)));
  // No folder picked: also nothing.
  r.s.obsidianExportEnabled = true;
  r.s.obsidianFolder = null;
  await r.exporter.hook.onSaved(folder, meta());
  await r.exporter.idle();
  assert.deepEqual(calls, []);
});

test('a missing vault folder is not created; it fails with a short code and never throws', async (t) => {
  const r = rig(t, { makeVault: false });
  const folder = meeting(r.root, 'a', '# Weekly sync\n\nSECRET NOTE TEXT\n');
  await r.exporter.hook.onSaved(folder, meta());
  await r.exporter.idle();
  assert.equal(existsSync(r.vault), false);
  assert.equal(r.exporter.lastError, 'folder-missing');
  assert.deepEqual(r.logs, ['[obsidian] save failed (folder-missing)']);
  // The row says so.
  assert.equal(obsidianRow({ enabled: true, folder: r.vault, lastError: r.exporter.lastError }).status, 'Last save failed (folder-missing)');
});

test('a failing write is caught, logged as a code only (never note text), and the next save clears it', async (t) => {
  let fail = true;
  const failing: ExportFs = {
    ...realFs,
    writeFile: async (f, d) => {
      if (fail && !f.endsWith(`${EXPORT_RECORD_FILE}.tmp`)) throw Object.assign(new Error(`EACCES: ${f} ${d}`), { code: 'EACCES' });
      return realFs.writeFile(f, d);
    },
  };
  const r = rig(t, { fs: failing });
  const folder = meeting(r.root, 'a', '# Weekly sync\n\nSECRET NOTE TEXT\n');
  await assert.doesNotReject(r.exporter.hook.onSaved(folder, meta()));
  await r.exporter.idle();
  assert.equal(r.exporter.lastError, 'no-permission');
  for (const l of r.logs) assert.ok(!l.includes('SECRET') && !l.includes('Weekly') && !l.includes(r.vault), l);
  fail = false;
  await r.exporter.hook.onSaved(folder, meta());
  await r.exporter.idle();
  assert.equal(r.exporter.lastError, null);
  assert.equal(vaultFiles(r.vault).length, 1);
});

test('a meeting without AI notes is skipped (not a failure)', async (t) => {
  const r = rig(t);
  const folder = path.join(r.root, 'no-notes');
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, MY_NOTES_FILE), 'PRIVATE');
  writeFileSync(path.join(folder, 'transcript.md'), 'A transcript is never saved there.');
  await r.exporter.hook.onSaved(folder, meta());
  await r.exporter.idle();
  assert.deepEqual(readdirSync(r.vault), []);
  assert.equal(r.exporter.lastError, null);
});

test('a vault inside the meetings folder is refused at save time too', async (t) => {
  const r = rig(t);
  r.s.obsidianFolder = path.join(r.root, 'vault');
  mkdirSync(r.s.obsidianFolder);
  await r.exporter.hook.onSaved(meeting(r.root, 'a'), meta());
  await r.exporter.idle();
  assert.equal(r.exporter.lastError, 'inside-meetings');
  assert.deepEqual(readdirSync(r.s.obsidianFolder), []);
});

// ---- Privacy and the meeting folder ----

test('reads notes.md by its path only: never my-notes.md, never the meeting folder itself', async (t) => {
  const touched: string[] = [];
  const spy: ExportFs = Object.fromEntries(
    Object.entries(realFs).map(([k, fn]) => [k, (...a: unknown[]) => (a.filter((x) => typeof x === 'string').forEach((p) => touched.push(`${k} ${p}`)), (fn as (...x: unknown[]) => unknown)(...a))]),
  ) as unknown as ExportFs;
  const r = rig(t, { fs: spy });
  const folder = meeting(r.root, '2026-11-03 09-30 Weekly sync');
  await r.exporter.hook.onSaved(folder, meta());
  await r.exporter.hook.onSaved(folder, meta());
  await r.exporter.idle();
  await r.exporter.hook.onSaved(folder, meta());
  await r.exporter.idle();
  const inMeetings = touched.filter((c) => c.includes(r.root));
  assert.ok(inMeetings.length > 0);
  for (const c of inMeetings) assert.equal(c, `readFile ${path.join(folder, NOTES_FILE)}`);
  assert.ok(!touched.some((c) => c.includes(MY_NOTES_FILE)));
});

test("saving never fires the Meetings page's folder watch (the stall on main)", async (t) => {
  const r = rig(t);
  const folders: string[] = [];
  // Meetings 0 and 1 share a start time (two imports of one recording), so the second save reads the first's
  // meeting.json to tell them apart: that must not fire the watch either.
  const start = (i: number) => `2026-11-01T10:${String(Math.max(1, i)).padStart(2, '0')}:00Z`;
  for (let i = 0; i < 12; i++) folders.push(meeting(r.root, `2026-11-01 10-${String(i).padStart(2, '0')} Meeting ${i}`, `# Meeting ${i}\n\nNotes.\n`, meta({ startedAt: start(i), title: `Meeting ${i}` })));
  await sleep(600);
  let changes = 0;
  const watch = new MeetingsFolderWatch(() => r.root, () => changes++, { debounceMs: 20, retryMs: 60_000 });
  watch.start();
  t.after(() => watch.stop());
  await sleep(300);
  changes = 0;
  for (let round = 0; round < 2; round++) {
    for (const f of folders) await r.exporter.hook.onSaved(f, meta({ startedAt: JSON.parse(readFileSync(path.join(f, 'meeting.json'), 'utf8')).startedAt, title: path.basename(f) }));
    await r.exporter.idle();
  }
  await sleep(400);
  assert.equal(vaultFiles(r.vault).length, 12);
  assert.equal(changes, 0, 'an Obsidian save made the Meetings page reload every meeting on main');
  // Control: the watch is live (a new meeting folder fires it).
  mkdirSync(path.join(r.root, 'new meeting'));
  await sleep(400);
  assert.ok(changes > 0, 'the watch never fired, so the check above proves nothing');
});

// ---- Off the meeting pipeline ----

/** fs/promises, but every call takes `ms` first (a slow OneDrive folder). */
function slowFs(ms: number, started: { n: number }): ExportFs {
  return Object.fromEntries(
    Object.entries(realFs).map(([k, fn]) => [
      k,
      async (...a: unknown[]) => {
        started.n++;
        await sleep(ms);
        return (fn as (...x: unknown[]) => Promise<unknown>)(...a);
      },
    ]),
  ) as unknown as ExportFs;
}

test('onSaved returns at once and does no file work in its turn, even with a slow folder', async (t) => {
  const started = { n: 0 };
  const r = rig(t, { fs: slowFs(300, started) });
  const folder = meeting(r.root, 'a');
  const t0 = Date.now();
  await r.exporter.hook.onSaved(folder, meta());
  assert.ok(Date.now() - t0 < 50, `${Date.now() - t0} ms`);
  assert.equal(started.n, 0, 'no file call before the hook returned');
  await r.exporter.idle();
  assert.equal(vaultFiles(r.vault).length, 1);
});

test("a slow export never delays the meeting pipeline (the next meeting isn't held up)", async (t) => {
  const started = { n: 0 };
  const r = rig(t, { fs: slowFs(400, started) });
  const audio = new FakeAudio();
  let idle: () => void = () => {};
  const controller = new MeetingController({
    audio,
    convertImport: fakeConvert,
    createEngine: () => new FakeEngine(),
    notes: new FakeNotes(),
    settings: () => settings(),
    root: () => r.root,
    systemAudio: true,
    hooks: [r.exporter.hook],
    onState: (s) => {
      if (!s.job && s.queued === 0 && !s.recording) idle();
    },
    onListChanged: () => {},
  });
  t.after(() => void controller.shutdown());
  await controller.start(null);
  audio.play({ you: tone(30), them: tone(30) });
  const done = new Promise<void>((res) => (idle = res));
  await controller.stop();
  await done;
  const finishedAt = Date.now();
  assert.equal(listMeetings(r.root)[0].status, 'done');
  // The pipeline finished while the export had barely started (each of its file calls takes 400 ms).
  assert.equal(r.exporter.counts.saved, 0, 'the meeting queue waited for the export');
  await r.exporter.idle();
  assert.ok(Date.now() - finishedAt >= 1000, 'the export ran after the pipeline was done');
  assert.equal(r.exporter.counts.saved, 1);
  const [file] = vaultFiles(r.vault);
  assert.match(readFileSync(path.join(r.vault, file), 'utf8'), /Install schedule review/);
});

test('saves wait while a dictation is recording, transcribing or pasting', async (t) => {
  let busy = true;
  const r = rig(t, { busy: () => busy });
  await r.exporter.hook.onSaved(meeting(r.root, 'a'), meta());
  await sleep(150);
  assert.deepEqual(readdirSync(r.vault), [], 'saved during a dictation');
  busy = false;
  await r.exporter.idle();
  assert.equal(vaultFiles(r.vault).length, 1);
});

test('the same meeting queued many times while one save runs is saved once more, not many times', async (t) => {
  const started = { n: 0 };
  const r = rig(t, { fs: slowFs(30, started) });
  const folder = meeting(r.root, 'a');
  for (let i = 0; i < 20; i++) await r.exporter.hook.onSaved(folder, meta());
  assert.equal(r.exporter.queued, 1);
  await r.exporter.idle();
  assert.equal(r.exporter.counts.saved, 1);
});

test('guard flag: re-queues the newest meetings on a timer (test copy only), reading meeting.json by path', async (t) => {
  const r = rig(t);
  for (let i = 0; i < 3; i++) meeting(r.root, `2026-11-0${i + 1} 10-00 M${i}`, `# M${i}\n`, meta({ startedAt: `2026-11-0${i + 1}T10:00:00Z`, title: `M${i}` }));
  // Like the guard's seeded meetings: a transcript, no AI notes (it stands in, for the guard only).
  const seeded = path.join(r.root, '2026-11-03 10-00 M2');
  rmSync(path.join(seeded, NOTES_FILE));
  writeFileSync(path.join(seeded, 'transcript.md'), '# M2\n\nSeeded transcript.\n');
  const stop = startExportGuard({ exporter: r.exporter, root: () => r.root, count: 2, everyMs: 50 });
  t.after(stop);
  await sleep(300);
  stop();
  await r.exporter.idle();
  assert.equal(vaultFiles(r.vault).length, 2);
  assert.ok(r.exporter.counts.saved >= 2);
  assert.ok(vaultFiles(r.vault).some((f) => readFileSync(path.join(r.vault, f), 'utf8').includes('Seeded transcript.')));
  assert.ok(!vaultFiles(r.vault).some((f) => f.includes('M0')), 'only the newest 2');
});

// ---- Picking the folder ----

/** `pick` and `realpath` may use the rig's own folders: {dir} and {root} are filled in. */
function service(t: { after(fn: () => void): void }, opts: { pick: string | null; synced?: string | null; useSynced?: boolean; realpath?: (p: string, root: string) => Promise<string> }) {
  const dir = tempDir(t);
  const root = path.join(dir, 'Meetings');
  const fill = (p: string | null) => p && p.replace('{dir}', dir).replace('{root}', root);
  let s: Settings = { ...DEFAULT_SETTINGS };
  const asked: string[] = [];
  let cleared = 0;
  const svc = new ObsidianService({
    store: { get: () => s, update: (p) => (s = { ...s, ...p }) },
    exporter: { lastError: 'old', clearError: () => void cleared++ },
    meetingsRoot: () => root,
    syncedBy: () => opts.synced ?? null,
    chooseFolder: async () => fill(opts.pick),
    confirmSynced: async (svcName) => (asked.push(svcName), opts.useSynced ?? false),
    realpath: async (p) => (opts.realpath ? opts.realpath(p, root) : p),
  });
  return { svc, root, dir, get: () => s, asked, cleared: () => cleared };
}

test('pick: a folder inside the meetings folder, or holding it, is refused', async (t) => {
  const root = path.join(path.sep, 'Users', 'w', 'Meetings');
  assert.equal(folderProblem(path.join(root, 'vault'), root), 'inside-meetings');
  assert.equal(folderProblem(root, root), 'inside-meetings');
  assert.equal(folderProblem(path.dirname(root), root), 'contains-meetings');
  assert.equal(folderProblem(path.join(path.dirname(root), 'Vault'), root), null);
  // "Meetings2" is next to "Meetings", not inside it.
  assert.equal(folderProblem(`${root}2`, root), null);
  const inside = service(t, { pick: path.join('{root}', 'vault') });
  const r = await inside.svc.pick();
  assert.equal(!r.ok && r.reason, 'refused');
  assert.equal(!r.ok && r.message, OBSIDIAN_MESSAGES.insideMeetings);
  assert.equal(inside.get().obsidianExportEnabled, false);
  // A folder holding the meetings folder (its parent).
  const holds = service(t, { pick: '{dir}' });
  const h = await holds.svc.pick();
  assert.equal(!h.ok && h.message, OBSIDIAN_MESSAGES.containsMeetings);
  assert.equal(holds.get().obsidianExportEnabled, false);
  // A link that leads into the meetings folder is refused by its real path.
  const other = path.join(path.sep, 'Elsewhere', 'Vault');
  const linked = service(t, { pick: other, realpath: async (p, root) => (p === other ? path.join(root, 'v') : p) });
  const l = await linked.svc.pick();
  assert.equal(!l.ok && l.reason, 'refused');
  assert.equal(linked.get().obsidianExportEnabled, false);
});

test('pick: a good folder turns saving on; a cloud folder asks once, and "Choose another" saves nothing', async (t) => {
  const good = service(t, { pick: path.join(path.sep, 'Vault') });
  const ok = await good.svc.pick();
  assert.equal(ok.ok, true);
  assert.equal(good.get().obsidianExportEnabled, true);
  assert.equal(good.get().obsidianFolder, path.join(path.sep, 'Vault'));
  assert.equal(good.cleared(), 1);
  assert.deepEqual(good.asked, []);
  const cloud = service(t, { pick: path.join(path.sep, 'OneDrive', 'Vault'), synced: 'OneDrive', useSynced: false });
  const no = await cloud.svc.pick();
  assert.equal(!no.ok && no.reason, 'cancelled');
  assert.deepEqual(cloud.asked, ['OneDrive']);
  assert.equal(cloud.get().obsidianExportEnabled, false);
  const yes = service(t, { pick: path.join(path.sep, 'OneDrive', 'Vault'), synced: 'OneDrive', useSynced: true });
  assert.equal((await yes.svc.pick()).ok, true);
  assert.equal(yes.asked.length, 1);
  // Cancelled picker: nothing changes.
  const cancel = service(t, { pick: null });
  assert.equal(!(await cancel.svc.pick()).ok, true);
  assert.equal(cancel.get().obsidianExportEnabled, false);
  // Stop turns it off and keeps the folder for next time.
  const v = good.svc.stop();
  assert.equal(v.enabled, false);
  assert.equal(good.get().obsidianFolder, path.join(path.sep, 'Vault'));
});

test('the row: Pick folder when off; "Saving to" with Change and Stop when on; failures say so', () => {
  assert.deepEqual(obsidianRow({ enabled: false, folder: null, lastError: null }), { status: OBSIDIAN_HINT, buttons: [{ label: 'Pick folder', action: 'pick' }], failed: false });
  assert.deepEqual(obsidianRow({ enabled: false, folder: 'D:\\Vault', lastError: null }).buttons.map((b) => b.label), ['Pick folder']);
  const on = obsidianRow({ enabled: true, folder: 'D:\\Vault', lastError: null });
  assert.equal(on.status, 'Saving to D:\\Vault');
  assert.deepEqual(on.buttons.map((b) => b.label), ['Change', 'Stop']);
  const failed = obsidianRow({ enabled: true, folder: 'D:\\Vault', lastError: 'disk-full' });
  assert.equal(failed.status, 'Last save failed (disk-full)');
  assert.equal(failed.failed, true);
});

// ---- Settings ----

test('settings: off with no folder by default; the folder must be a full path', () => {
  assert.equal(DEFAULT_SETTINGS.obsidianExportEnabled, false);
  assert.equal(DEFAULT_SETTINGS.obsidianFolder, null);
  const abs = path.resolve('Vault');
  const n = normalizeSettings({ ...DEFAULT_SETTINGS, obsidianExportEnabled: 'yes' as unknown as boolean, obsidianFolder: abs });
  assert.equal(n.obsidianExportEnabled, false);
  assert.equal(n.obsidianFolder, abs);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, obsidianExportEnabled: true }).obsidianExportEnabled, true);
  for (const bad of ['Vault', 'relative\\path', '', '   ', 42, {}, ['C:\\x'], `${abs}\0x`]) assert.equal(cleanFolder(bad), null, String(bad));
  assert.equal(cleanFolder(`  ${abs}  `), abs);
  assert.equal(cleanFolder(null), null);
});
