// Send to Drift: the clip list (pure) and the local-only list_drift_clips tool.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DRIFT_CLIPS_MAX, addDriftClip, driftClipsSince, parseDriftClips, pruneDriftClips } from '../shared/drift-clips';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { normalizeSettings } from '../main/settings';
import { LOCAL_ONLY_TOOL_NAMES, UnknownToolError, callTool, localTools, setDriftClipsFile } from '../main/connectors/tools';
import type { MeetingIndex } from '../main/connectors/index-cache';

const NOW = Date.parse('2026-11-13T18:00:00Z');

test('Send to Drift is off by default and only a real true turns it on', () => {
  assert.equal(DEFAULT_SETTINGS.driftClipsEnabled, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, driftClipsEnabled: 'yes' as unknown as boolean }).driftClipsEnabled, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, driftClipsEnabled: true }).driftClipsEnabled, true);
});

test('adding a clip trims it, moves a repeat to the newest and keeps the list capped', () => {
  let l = addDriftClip([], { text: '  hello  ', from: 'brave' }, NOW, 'a');
  l = addDriftClip(l, { text: 'second', from: 'code' }, NOW + 1000, 'b');
  l = addDriftClip(l, { text: 'hello', from: 'brave' }, NOW + 2000, 'c');
  assert.deepEqual(l.map((c) => c.text), ['second', 'hello']);
  assert.equal(addDriftClip(l, { text: '   ', from: 'x' }, NOW, 'd').length, 2);
  let big: ReturnType<typeof addDriftClip> = [];
  for (let i = 0; i < DRIFT_CLIPS_MAX + 20; i++) big = addDriftClip(big, { text: `t${i}`, from: '' }, NOW + i, `id${i}`);
  assert.equal(big.length, DRIFT_CLIPS_MAX);
  assert.equal(big.at(-1)?.text, `t${DRIFT_CLIPS_MAX + 19}`);
});

test('old clips drop off, "since" filters, a broken file reads as empty', () => {
  const old = { id: 'o', at: new Date(NOW - 40 * 86_400_000).toISOString(), text: 'old', from: '' };
  const fresh = { id: 'f', at: new Date(NOW).toISOString(), text: 'fresh', from: '' };
  assert.deepEqual(pruneDriftClips([old, fresh], NOW).map((c) => c.id), ['f']);
  assert.deepEqual(driftClipsSince([fresh, old], old.at).map((c) => c.id), ['f']);
  assert.deepEqual(driftClipsSince([fresh, old], null).map((c) => c.id), ['o', 'f']);
  assert.deepEqual(parseDriftClips('{nope'), []);
  assert.deepEqual(parseDriftClips('[{"id":1}]'), []);
});

test('list_drift_clips: local only, listed once something was sent, reads the file', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'drift-'));
  const file = path.join(dir, 'drift-clips.json');
  setDriftClipsFile(file);
  assert.ok(LOCAL_ONLY_TOOL_NAMES.has('list_drift_clips'));
  assert.ok(!localTools(false, false).some((t) => t.name === 'list_drift_clips'));
  const index = {} as MeetingIndex;
  assert.deepEqual(((await callTool(index, 'list_drift_clips', {})).result as { clips: unknown[] }).clips, []);
  writeFileSync(file, JSON.stringify(addDriftClip([], { text: 'Wind is everything', from: 'brave' }, NOW, 'x')));
  assert.ok(localTools(false, false).some((t) => t.name === 'list_drift_clips'));
  const out = await callTool(index, 'list_drift_clips', { since: '2026-01-01T00:00:00Z' });
  assert.equal(out.count, 1);
  await assert.rejects(callTool(index, 'list_drift_clips', {}, undefined, {} as never), UnknownToolError);
  setDriftClipsFile(null);
});
