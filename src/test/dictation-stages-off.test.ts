// Stage timing is off unless UPDRAFT_STAGE_CSV is set: then it must cost the dictation path one null check per site.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

delete process.env.UPDRAFT_STAGE_CSV;

test('without UPDRAFT_STAGE_CSV there is no stage recorder and a dictation runs as before', async () => {
  const { stages } = await import('../main/perf/stages');
  assert.equal(stages, null);
  const { DictationController } = await import('../main/dictation');
  const { captureConsole, dictationRig, drain, holdHotkey } = await import('./helpers');
  const rig = dictationRig();
  rig.stt.fallback = 'hello there';
  const controller = new DictationController(rig.deps);
  const lines = await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await drain(controller);
  });
  assert.equal(rig.inserter.pastes.length, 1);
  assert.equal(lines.some((l) => l.startsWith('[stages]')), false);
  assert.equal((controller as unknown as { stageId: number }).stageId, 0);
});

test('every use of stage timing on the dictation path is behind a single null check', () => {
  const root = path.join(__dirname, '..', '..', 'src');
  for (const file of ['main/dictation.ts', 'main/recorder.ts', 'main/overlay.ts', 'main/index.ts']) {
    const lines = readFileSync(path.join(root, file), 'utf8').split(/\r?\n/);
    /** Indent of an open `if (stages ...) {` block: everything inside it is already behind the check. */
    let guardedIndent: string | null = null;
    for (const line of lines) {
      if (guardedIndent !== null) {
        if (line === `${guardedIndent}}`) guardedIndent = null;
        continue;
      }
      const block = /^(\s*)if \(stages( &&[^)]*)?\) \{$/.exec(line);
      if (block) {
        guardedIndent = block[1];
        continue;
      }
      if (!/\bstages\b/.test(line) || /^\s*(import|\/\/|\/\*|\*)/.test(line)) continue;
      assert.match(line, /\bstages\?\.|if \(stages( &&|\))|stages \?/, `${file}: unguarded stage timing: ${line.trim()}`);
    }
  }
});
