import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PasteResultMessage, PasteTarget } from '../shared/helper-protocol';
import { ADMIN_MESSAGE, COPIED_MESSAGE, pasteAgain, type PasteAgainDeps } from '../main/history/paste-again';

const OWN_PID = 100;

function rig(target: PasteTarget | null, paste: Partial<PasteResultMessage> = { ok: true }) {
  const events: string[] = [];
  const deps: PasteAgainDeps = {
    hideWindow: () => void events.push('hide'),
    wait: async (ms) => void events.push(`wait ${ms}`),
    foreground: async () => (events.push('foreground'), target),
    paste: async (text) => (events.push(`paste ${JSON.stringify(text)}`), { type: 'pasteResult', id: 'x', ok: false, target, ...paste } as PasteResultMessage),
    copy: (text) => void events.push(`copy ${JSON.stringify(text)}`),
    notify: (text) => void events.push(`notify ${text}`),
    ownPid: OWN_PID,
    restoreDelayMs: 250,
    focusDelayMs: 150,
  };
  return { deps, events };
}

const app = (exe: string, pid = 5, elevated: boolean | null = false): PasteTarget => ({ exe, pid, elevated });

test('hides, waits, then pastes the text plus a space when another app is in front', async () => {
  const { deps, events } = rig(app('notepad.exe'));
  assert.equal(await pasteAgain('hello there', deps), 'pasted');
  assert.deepEqual(events, ['hide', 'wait 150', 'foreground', 'paste "hello there "']);
});

test('copies instead when nothing real is in front', async () => {
  for (const target of [null, app('electron.exe', OWN_PID), app('Explorer.EXE'), app('unknown')]) {
    const { deps, events } = rig(target);
    assert.equal(await pasteAgain('hello', deps), 'copied');
    assert.deepEqual(events.slice(3), ['copy "hello"', `notify ${COPIED_MESSAGE}`]);
    assert.ok(!events.some((e) => e.startsWith('paste')), 'never pastes after copying');
  }
});

test('an admin app: no second copy (the helper already left the text on the clipboard)', async () => {
  const { deps, events } = rig(app('notepad.exe', 5, true), { ok: false, blocked: 'elevated' });
  assert.equal(await pasteAgain('hello', deps), 'blocked-admin');
  assert.ok(!events.some((e) => e.startsWith('copy')));
  assert.equal(events.at(-1), `notify ${ADMIN_MESSAGE}`);
});

test('any other paste failure copies and says so', async () => {
  const { deps, events } = rig(app('notepad.exe'), { ok: false, error: 'SendInput failed' });
  assert.equal(await pasteAgain('hello', deps), 'copied');
  assert.deepEqual(events.slice(-2), ['copy "hello"', `notify ${COPIED_MESSAGE}`]);
});

test('elevated unknown (null) still tries to paste', async () => {
  const { deps, events } = rig(app('mmc.exe', 5, null));
  assert.equal(await pasteAgain('hello', deps), 'pasted');
  assert.ok(events.includes('paste "hello "'));
});
