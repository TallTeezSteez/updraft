import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { clearLogs, startFileLog, stopFileLog } from '../main/log';
import { tempDir } from './helpers';

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

test('Clear log file empties main.log while the app is still writing to it, and deletes main.log.1', async (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, 'main.log.1'), 'old rotated log with a dictation: customer\n');
  const { file } = startFileLog(dir);
  t.after(() => stopFileLog());
  console.log('[dictation] something from before');
  await settle();
  assert.match(readFileSync(file, 'utf8'), /something from before/);

  // This matters on Windows, where emptying a file another stream has open can fail.
  clearLogs(dir);
  await settle();
  const cleared = readFileSync(file, 'utf8');
  assert.doesNotMatch(cleared, /something from before/);
  assert.match(cleared, /log cleared by user/);
  assert.equal(existsSync(path.join(dir, 'main.log.1')), false);

  console.log('[main] written after clearing');
  await settle();
  const after = readFileSync(file, 'utf8');
  assert.match(after, /written after clearing/);
  assert.equal(after.split('\n')[0].includes('log cleared by user'), true, 'the cleared line is first');
});

test('Clear log file works with no log stream open', (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, 'main.log'), 'old line with words\n');
  clearLogs(dir);
  const text = readFileSync(path.join(dir, 'main.log'), 'utf8');
  assert.doesNotMatch(text, /old line/);
  assert.match(text, /log cleared by user/);
});

test('stopFileLog restores console', async (t) => {
  const dir = tempDir(t);
  const original = console.log;
  startFileLog(dir);
  assert.notEqual(console.log, original);
  await stopFileLog();
  assert.equal(console.log, original);
});
