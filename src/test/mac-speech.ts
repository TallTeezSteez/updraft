import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { decodeWav } from '../main/wav';

/** Test speech from the Mac's built-in voice, in the format the speech engine takes. */
export function speakOnMac(text: string, file: string): Buffer {
  const r = spawnSync('say', ['-o', file, '--file-format=WAVE', '--data-format=LEI16@16000', text], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr || 'say failed');
  return decodeWav(readFileSync(file)).pcm;
}
