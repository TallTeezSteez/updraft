// Send to Drift (Nov 15, 2026): finding Drift's notes folder and the files Updraft adds there.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { actionLines, findDriftRoot, inboxNote, moveScratchpadToDrift, writeNew } from '../main/drift-folder';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { normalizeSettings } from '../main/settings';

function place(): { appData: string; documents: string; root: string } {
  const base = mkdtempSync(path.join(tmpdir(), 'updraft-drift-'));
  const appData = path.join(base, 'AppData');
  const documents = path.join(base, 'Documents');
  mkdirSync(appData, { recursive: true });
  mkdirSync(documents, { recursive: true });
  return { appData, documents, root: path.join(documents, 'Drift') };
}

test('Send to Drift is on by default, off only when switched off; Scratchpad not moved yet', () => {
  assert.equal(DEFAULT_SETTINGS.sendToDrift, true);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, sendToDrift: undefined as unknown as boolean }).sendToDrift, true);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, sendToDrift: false }).sendToDrift, false);
  assert.equal(DEFAULT_SETTINGS.scratchpadMovedToDrift, false);
});

test('no Drift on this computer = null; the default folder counts only with Inbox and Notes in it', () => {
  const p = place();
  assert.equal(findDriftRoot(p), null);
  mkdirSync(path.join(p.root, 'Notes'), { recursive: true });
  assert.equal(findDriftRoot(p), null);
  mkdirSync(path.join(p.root, 'Inbox'));
  assert.equal(findDriftRoot(p), p.root);
});

test("Drift's own setting wins when it points at a real folder", () => {
  const p = place();
  const other = path.join(p.documents, 'Elsewhere');
  mkdirSync(other);
  mkdirSync(path.join(p.appData, 'Drift'));
  writeFileSync(path.join(p.appData, 'Drift', 'drift-config.json'), JSON.stringify({ notesFolder: other }));
  assert.equal(findDriftRoot(p), other);
  writeFileSync(path.join(p.appData, 'Drift', 'drift-config.json'), JSON.stringify({ notesFolder: path.join(p.documents, 'Gone') }));
  assert.equal(findDriftRoot(p), null);
});

test('writeNew never replaces a file', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'updraft-drift-new-'));
  writeFileSync(path.join(dir, 'A.md'), 'mine');
  assert.equal(await writeNew(dir, 'A', '.md', 'new'), 'A (2).md');
  assert.equal(readFileSync(path.join(dir, 'A.md'), 'utf8'), 'mine');
});

test('action items: only the open "- [ ]" lines from the Action items part', () => {
  const notes = '# T\n\n## Summary\n\nx\n\n## Action items\n\n- [ ] Order the coil — **Owner:** You\n- [ ] Call Jake — **Owner:** not clear\n\n---\n\n_Notes written by ..._\n';
  assert.deepEqual(actionLines(notes), ['- [ ] Order the coil — **Owner:** You', '- [ ] Call Jake — **Owner:** not clear']);
  assert.deepEqual(actionLines('## Action items\n\n_No action items._\n'), []);
  const page = inboxNote('Weekly sync', '2026-11-15 Weekly sync.md', ['- [ ] A']);
  assert.match(page, /From \[\[2026-11-15 Weekly sync\]\]\./);
  assert.match(page, /- \[ \] A/);
});

test('Scratchpad: every note copied into the Inbox; null without Drift', async () => {
  const p = place();
  assert.equal(await moveScratchpadToDrift(p, [{ text: 'x', createdAt: '' }]), null);
  mkdirSync(path.join(p.root, 'Inbox'), { recursive: true });
  mkdirSync(path.join(p.root, 'Notes'));
  assert.equal(await moveScratchpadToDrift(p, [{ text: 'Buy filters for the van', createdAt: 'c' }, { text: '  ', createdAt: '' }]), 1);
  assert.deepEqual(readdirSync(path.join(p.root, 'Inbox')), ['Scratchpad - Buy filters for the van.md']);
});
