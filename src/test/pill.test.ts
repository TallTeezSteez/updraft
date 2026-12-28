import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HistoryEntry } from '../shared/history';
import { DictationController } from '../main/dictation';
import { PILL_BOTTOM_MARGIN, PILL_MAX_WIDTH, pillBounds, sameRect } from '../main/pill-layout';
import { captureConsole, dictationRig, drain, sleep } from './helpers';

// Step 8: the redesigned pill.

test('the pill sits at the bottom centre of the monitor, sized to what it shows', () => {
  const work = { x: 0, y: 0, width: 2560, height: 1080 };
  assert.deepEqual(pillBounds(work, { width: 96, height: 46 }), { x: 1232, y: 1080 - 46 - PILL_BOTTOM_MARGIN, width: 96, height: 46 });
  // Monitors left of and above the main one have negative coordinates (this PC has both).
  assert.deepEqual(pillBounds({ x: -1920, y: 0, width: 1920, height: 1080 }, { width: 96, height: 46 }).x, -1008);
  assert.deepEqual(pillBounds({ x: 337, y: -720, width: 1281, height: 720 }, { width: 96.4, height: 46 }), { x: 929, y: -720 + 720 - 46 - PILL_BOTTOM_MARGIN, width: 97, height: 46 });
  assert.equal(pillBounds(work, { width: 2000, height: 46 }).width, PILL_MAX_WIDTH, 'a long message never covers the screen');
  assert.equal(pillBounds({ x: 0, y: 0, width: 300, height: 100 }, { width: 400, height: 46 }).width, 300, 'never wider than the monitor');
  assert.ok(sameRect({ x: 1, y: 2, width: 3, height: 4 }, { x: 1, y: 2, width: 3, height: 4 }));
  assert.ok(!sameRect(null, { x: 1, y: 2, width: 3, height: 4 }));
});

test("the pill's mic button starts hands-free dictation; a second click stops it and pastes", async () => {
  const rig = dictationRig();
  const controller = new DictationController(rig.deps);
  await captureConsole(async () => {
    controller.toggleHandsFree();
    assert.deepEqual(rig.ui.shown.at(-1), { kind: 'listening', handsFree: true });
    await sleep(350);
    controller.toggleHandsFree();
    await drain(controller);
  });
  assert.deepEqual(rig.inserter.pastes, ['hello world ']);
});

test('clicking the listening pill stops a held dictation too', async () => {
  const rig = dictationRig();
  const controller = new DictationController(rig.deps);
  await captureConsole(async () => {
    controller.toggleHandsFree();
    await sleep(350);
    controller.stopFromPill();
    await drain(controller);
  });
  assert.equal(rig.inserter.pastes.length, 1);
});

test('if you switch apps while dictating, the text is copied, not pasted, and the pill says so', async () => {
  const copied: string[] = [];
  const recorded: HistoryEntry[] = [];
  const rig = dictationRig({}, { copyText: (t) => void copied.push(t), history: { record: (e) => recorded.push(e) } });
  rig.inserter.target = { exe: 'OUTLOOK.EXE', pid: 10, elevated: false };
  const controller = new DictationController(rig.deps);
  const lines = await captureConsole(async () => {
    controller.toggleHandsFree();
    await sleep(350);
    rig.inserter.target = { exe: 'chrome.exe', pid: 11, elevated: false };
    controller.toggleHandsFree();
    await drain(controller);
  });
  assert.deepEqual(rig.inserter.pastes, [], 'nothing pasted into the other app');
  assert.deepEqual(copied, ['hello world ']);
  assert.deepEqual(rig.ui.shown.at(-1), { kind: 'info', text: 'You switched apps: press Ctrl+V to paste' });
  assert.equal(recorded[0].outcome, 'not-pasted', "Home shows it as Didn't paste");
  assert.equal(recorded[0].app, 'OUTLOOK.EXE', 'recorded against the app you started in');
  assert.ok(lines.some((l) => /OUTLOOK.EXE -> chrome.exe/.test(l)));
});

test('the same app in front at the end pastes as usual; an unknown app is not a reason to copy', async () => {
  for (const later of [{ exe: 'OUTLOOK.EXE', pid: 10, elevated: false }, null]) {
    const copied: string[] = [];
    const rig = dictationRig({}, { copyText: (t) => void copied.push(t) });
    rig.inserter.target = { exe: 'OUTLOOK.EXE', pid: 10, elevated: false };
    const controller = new DictationController(rig.deps);
    await captureConsole(async () => {
      controller.toggleHandsFree();
      await sleep(350);
      rig.inserter.target = later;
      controller.toggleHandsFree();
      await drain(controller);
    });
    assert.equal(copied.length, 0);
    assert.equal(rig.inserter.pastes.length, 1);
  }
});
