import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { speakerLabel } from '../shared/meetings';
import { createMeeting, createImportedMeeting, listMeetings, readMeta, setMeetingSpeakers } from '../main/meetings/library';
import { tempDir } from './helpers';

// Step 13: naming "You" and "Them". (Automatic Speaker 1, 2, 3 failed test 11 and is left off.)

test('names are saved in meeting.json, cleaned, and the files keep You and Them', (t) => {
  const root = tempDir(t);
  const folder = createMeeting(root, { title: 'Call', app: 'Teams', startedAt: new Date(), sampleRate: 16_000 });
  writeFileSync(path.join(folder, 'transcript.md'), '**Them** (00:00:01): hi\n');
  setMeetingSpeakers(folder, { you: '  Jamie ', them: 'Dana   Lee', ...({ extra: 'x' } as object) });
  assert.deepEqual(readMeta(folder).speakers, { you: 'Jamie', them: 'Dana Lee' });
  assert.deepEqual(listMeetings(root)[0].speakers, { you: 'Jamie', them: 'Dana Lee' });
  assert.equal(readFileSync(path.join(folder, 'transcript.md'), 'utf8'), '**Them** (00:00:01): hi\n');
  setMeetingSpeakers(folder, { you: '', them: '   ' });
  assert.deepEqual(listMeetings(root)[0].speakers, {}, 'clearing a box goes back to You / Them');
  assert.equal(listMeetings(root)[0].inPerson, false);
});

test('labels: the typed name, or You / Them', () => {
  assert.equal(speakerLabel('you', { you: 'Jamie' }), 'Jamie');
  assert.equal(speakerLabel('Them', { them: 'Dana' }), 'Dana');
  assert.equal(speakerLabel('them', {}), 'Them');
  assert.equal(speakerLabel('You', undefined), 'You');
  assert.equal(speakerLabel('Room', { you: 'x' }), 'Room');
});

test('imported recordings are marked in person (no You / Them to name)', (t) => {
  const root = tempDir(t);
  const src = path.join(root, 'memo.m4a');
  writeFileSync(src, 'audio');
  createImportedMeeting(path.join(root, 'meetings'), { file: src, move: false, title: 'In-person meeting', startedAt: new Date(), sampleRate: 16_000 });
  assert.equal(listMeetings(path.join(root, 'meetings'))[0].inPerson, true);
});
