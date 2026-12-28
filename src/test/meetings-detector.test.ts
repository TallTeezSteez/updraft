import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MeetingDetector, meetingAppFor } from '../main/meetings/detector';
import type { MicUser } from '../main/platform';
import { filetimeToMs, parseRegQuery } from '../main/platform/win/mic-usage';

const REG_OUTPUT = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone
    Value    REG_SZ    Allow

HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone\\MSTeams_8wekyb3d8bbwe
    Value    REG_SZ    Allow
    LastUsedTimeStart    REG_QWORD    0x1dd4c8e2a3b4c00
    LastUsedTimeStop    REG_QWORD    0x0

HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone\\NonPackaged

HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone\\NonPackaged\\C:#Users#me#AppData#Roaming#Zoom#bin#Zoom.exe
    LastUsedTimeStart    REG_QWORD    0x1dd4c8e2a3b4c00
    LastUsedTimeStop    REG_QWORD    0x1dd4c8e3a3b4c00
`;

test('parses Windows microphone-use records', () => {
  const users = parseRegQuery(REG_OUTPUT);
  assert.equal(users.length, 2);
  assert.deepEqual(users.map((u) => [u.app, u.inUse]), [
    ['MSTeams_8wekyb3d8bbwe', true],
    ['C:#Users#me#AppData#Roaming#Zoom#bin#Zoom.exe', false],
  ]);
  assert.equal(users[0].since, filetimeToMs(0x1dd4c8e2a3b4c00n));
});

test('recognizes Teams (new and classic) and Zoom, nothing else', () => {
  assert.equal(meetingAppFor('MSTeams_8wekyb3d8bbwe'), 'teams');
  assert.equal(meetingAppFor('C:#Users#me#AppData#Local#Microsoft#Teams#current#Teams.exe'), 'teams');
  assert.equal(meetingAppFor('C:#Program Files#Zoom#bin#Zoom.exe'), 'zoom');
  assert.equal(meetingAppFor('C:#Program Files#Google#Chrome#Application#chrome.exe'), null);
  assert.equal(meetingAppFor('C:#Wisper#node_modules#electron#dist#electron.exe'), null);
});

function harness(opts: { ignored?: string[]; recording?: boolean } = {}) {
  let now = 1_000_000;
  let users: MicUser[] = [];
  const prompts: string[] = [];
  const released: string[] = [];
  const detector = new MeetingDetector(
    async () => users,
    {
      prompt: (id) => prompts.push(id),
      released: (id) => released.push(id),
      isIgnored: (id) => (opts.ignored ?? []).includes(id),
      isRecording: () => opts.recording ?? false,
    },
    { thresholdMs: 30_000, pollMs: 5_000, now: () => now },
  );
  return {
    detector,
    prompts,
    released,
    set(list: MicUser[]) {
      users = list;
    },
    advance(ms: number) {
      now += ms;
    },
    get now() {
      return now;
    },
  };
}

test('asks once after 30 s of Teams using the mic, never before', async () => {
  const h = harness();
  h.set([{ app: 'MSTeams_8wekyb3d8bbwe', inUse: true, since: h.now }]);
  for (let s = 0; s < 25; s += 5) {
    await h.detector.tick();
    h.advance(5000);
  }
  assert.deepEqual(h.prompts, []);
  h.advance(5000);
  await h.detector.tick();
  assert.deepEqual(h.prompts, ['teams']);
  h.advance(60_000);
  await h.detector.tick();
  assert.deepEqual(h.prompts, ['teams'], 'only one prompt per call');
});

test('a short mic check (under 30 s) does not prompt; a new call prompts again', async () => {
  const h = harness();
  h.set([{ app: 'C:#Zoom#Zoom.exe', inUse: true, since: h.now }]);
  await h.detector.tick();
  h.advance(10_000);
  h.set([{ app: 'C:#Zoom#Zoom.exe', inUse: false, since: h.now - 10_000 }]);
  await h.detector.tick();
  assert.deepEqual(h.prompts, []);
  assert.deepEqual(h.released, ['zoom']);
  h.set([{ app: 'C:#Zoom#Zoom.exe', inUse: true, since: h.now }]);
  await h.detector.tick();
  h.advance(31_000);
  await h.detector.tick();
  assert.deepEqual(h.prompts, ['zoom']);
});

test('ignored apps and an active recording never prompt', async () => {
  const ignored = harness({ ignored: ['teams'] });
  ignored.set([{ app: 'MSTeams_8wekyb3d8bbwe', inUse: true, since: ignored.now - 60_000 }]);
  await ignored.detector.tick();
  assert.deepEqual(ignored.prompts, []);

  const recording = harness({ recording: true });
  recording.set([{ app: 'MSTeams_8wekyb3d8bbwe', inUse: true, since: recording.now - 60_000 }]);
  await recording.detector.tick();
  assert.deepEqual(recording.prompts, []);
});

test('a call already running when the app starts prompts right away', async () => {
  const h = harness();
  h.set([{ app: 'MSTeams_8wekyb3d8bbwe', inUse: true, since: h.now - 10 * 60_000 }]);
  await h.detector.tick();
  assert.deepEqual(h.prompts, ['teams']);
});

test('a failing registry read is survived', async () => {
  let calls = 0;
  const d = new MeetingDetector(
    async () => {
      calls++;
      throw new Error('access denied');
    },
    { prompt: () => assert.fail('no prompt'), released: () => {}, isIgnored: () => false, isRecording: () => false },
  );
  await d.tick();
  await d.tick();
  assert.equal(calls, 2);
});
