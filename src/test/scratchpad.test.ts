import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ScratchpadStore } from '../main/scratchpad-store';
import { FakeCipher, tempDir } from './helpers';

// Step 16: Scratchpad.

test('notes are saved encrypted, newest change first, and survive a restart', (t) => {
  const dir = tempDir(t);
  const cipher = new FakeCipher();
  let now = Date.parse('2026-11-04T10:00:00Z');
  const store = new ScratchpadStore({ dir, cipher, now: () => now });
  const a = store.save(null, 'Bring up the van stock count');
  now += 60_000;
  const b = store.save(null, 'Idea: photo step at the end of a job');
  assert.deepEqual(store.view().notes.map((n) => n.id), [b.id, a.id]);
  now += 60_000;
  store.save(a.id, 'Bring up the van stock count on Thursday');
  assert.deepEqual(store.view().notes.map((n) => n.id), [a.id, b.id], 'editing moves it to the top');
  assert.ok(!readFileSync(path.join(dir, 'scratchpad.dat')).toString('utf8').includes('van stock'), 'encrypted on disk');
  const again = new ScratchpadStore({ dir, cipher });
  assert.equal(again.view().notes[0].text, 'Bring up the van stock count on Thursday');
  again.remove(b.id);
  assert.equal(new ScratchpadStore({ dir, cipher }).view().notes.length, 1);
});

test('without secure storage nothing is saved; an unreadable file is never overwritten', (t) => {
  const dir = tempDir(t);
  const cipher = new FakeCipher();
  cipher.ok = false;
  const off = new ScratchpadStore({ dir, cipher });
  assert.equal(off.view().available, false);
  assert.throws(() => off.save(null, 'x'), /secure storage/);

  cipher.ok = true;
  writeFileSync(path.join(dir, 'scratchpad.dat'), 'not encrypted json');
  const error = console.error;
  console.error = () => {};
  try {
    const broken = new ScratchpadStore({ dir, cipher });
    assert.equal(broken.view().available, false);
    assert.throws(() => broken.save(null, 'x'), /couldn't be read/);
    broken.remove('anything');
  } finally {
    console.error = error;
  }
  assert.equal(readFileSync(path.join(dir, 'scratchpad.dat'), 'utf8'), 'not encrypted json');
});
