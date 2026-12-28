import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MeetingMeta } from '../shared/meetings';
import { matchesMeeting, meetingGroups, meetingStatusLabel, notesBody, parseTranscript, transcriptNotes } from '../shared/meeting-text';
import { notesMarkdown, transcriptMarkdown } from '../main/meetings/markdown';

const meta: MeetingMeta = {
  version: 1, title: 'Weekly sync', defaultTitle: false, app: 'Teams', startedAt: '2026-11-03T09:30:00.000Z', endedAt: null,
  durationMs: 600_000, sampleRate: 16_000, status: 'done', error: null, recovered: false, audioDeleted: true,
  tracks: { you: true, them: true }, micLabel: null,
};

test('the transcript side panel reads the lines Updraft wrote, with special characters intact', () => {
  const md = transcriptMarkdown(meta, [
    { track: 'you', start: 1, end: 3, text: 'Use the *R-32* unit, #2 [left] side.' },
    { track: 'them', start: 65, end: 70, text: '- 3. sounds good_ok' },
  ]);
  const rows = parseTranscript(md);
  assert.deepEqual(rows, [
    { who: 'You', time: '00:00:01', text: 'Use the *R-32* unit, #2 [left] side.' },
    { who: 'Them', time: '00:01:05', text: '- 3. sounds good_ok' },
  ]);
  assert.ok(transcriptNotes(md)[0].startsWith('"You" is your microphone'));
});

test('in-person recordings have times but no speakers', () => {
  const md = transcriptMarkdown({ ...meta, tracks: { room: true } }, [{ track: 'room', start: 12, end: 14, text: '1. First item' }]);
  assert.deepEqual(parseTranscript(md), [{ who: null, time: '00:00:12', text: '1. First item' }]);
});

test('the notes tab skips the title and date the panel already shows', () => {
  const md = notesMarkdown(meta, { title: 'x', summary: 'We met.', decisions: ['Ship it'], actionItems: [] }, 'claude-haiku-5-5');
  const body = notesBody(md);
  assert.ok(body.startsWith('## Summary'));
  assert.ok(!body.includes('**Date:**'));
});

test('row status labels', () => {
  assert.equal(meetingStatusLabel({ status: 'done', hasNotes: true, recovered: false }), 'Notes ready');
  assert.equal(meetingStatusLabel({ status: 'done', hasNotes: false, recovered: false }), 'Transcript only');
  assert.equal(meetingStatusLabel({ status: 'notes-failed', hasNotes: false, recovered: true }), 'Notes failed (recovered)');
});

test('search covers title, app and folder; folders are grouped ignoring case', () => {
  const m = { title: 'Vendor check-in', app: 'Zoom', group: 'Smith job', startedAt: '2026-11-02T13:00:00Z' };
  assert.ok(matchesMeeting(m, 'vendor'));
  assert.ok(matchesMeeting(m, 'ZOOM'));
  assert.ok(matchesMeeting(m, 'smith'));
  assert.ok(!matchesMeeting(m, 'install'));
  assert.ok(matchesMeeting(m, '  '));
  const groups = meetingGroups([
    m,
    { group: 'smith job', startedAt: '2026-11-04T08:00:00Z' },
    { group: 'Alpha', startedAt: '2026-11-01T08:00:00Z' },
    { group: null, startedAt: '2026-11-01T08:00:00Z' },
  ]);
  assert.deepEqual(groups, [
    { name: 'Alpha', count: 1, latest: '2026-11-01T08:00:00Z' },
    { name: 'Smith job', count: 2, latest: '2026-11-04T08:00:00Z' },
  ]);
});
