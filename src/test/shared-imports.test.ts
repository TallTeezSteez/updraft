import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

// src/shared runs in the main process (CommonJS) and in the window (browser ES modules). Browsers need the real
// file name, so a value import between shared files must end in ".js" (type-only imports are erased and don't matter).

test('shared modules import each other with ".js", so the window can load them', () => {
  const dir = path.join(__dirname, '..', '..', 'src', 'shared');
  const bad: string[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    for (const line of readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/)) {
      const m = /^import\s+(?!type\s)(.*)\s+from\s+'(\.[^']*)'/.exec(line);
      if (m && !m[2].endsWith('.js')) bad.push(`${file}: ${line}`);
    }
  }
  assert.deepEqual(bad, []);
});
