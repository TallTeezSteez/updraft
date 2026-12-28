// Stage timing (UPDRAFT_STAGE_CSV): the recorder itself with fakes, a whole fake dictation through DictationController,
// and the pill probe. The variable is set before anything that reads it is loaded (node --test runs each file in its
// own process, so it doesn't leak into other tests).
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { LoopMonitor, StageDeps, StageRecorder } from '../main/perf/stages';

const dir = mkdtempSync(path.join(os.tmpdir(), 'updraft-stages-'));
const csv = path.join(dir, 'stages.csv');
process.env.UPDRAFT_STAGE_CSV = csv;
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

const load = () => import('../main/perf/stages');

function fakeLoop(): LoopMonitor & { enabled: boolean } {
  return {
    enabled: false,
    enable() {
      this.enabled = true;
    },
    disable() {
      this.enabled = false;
    },
    reset() {},
    max: 12_340_000,
    percentile: () => 5_000_000,
    count: 10,
  };
}

/** A recorder on a clock that only moves when the test says so; writes go to an array. */
async function rig(): Promise<{ rec: StageRecorder; clock: { t: number }; writes: string[]; timers: (() => void)[] }> {
  const { StageRecorder } = await load();
  const clock = { t: 1000 };
  const writes: string[] = [];
  const timers: (() => void)[] = [];
  const deps: StageDeps = {
    file: 'x.csv',
    now: () => clock.t,
    timeOrigin: 1_700_000_000_000,
    wallClock: () => Date.UTC(2026, 10, 7),
    append: async (_f, text) => void writes.push(text),
    hasContent: async () => false,
    loopMonitor: fakeLoop,
    later: (fn) => void timers.push(fn),
  };
  return { rec: new StageRecorder(deps), clock, writes, timers };
}

test('with the variable set, the shared recorder exists and writes to that file', async () => {
  const { stages } = await load();
  assert.ok(stages);
  assert.equal(stages.file, csv);
});

test('a fake dictation gives one row with every stage, in column order, as ms since key down', async () => {
  const { STAGES, CSV_HEADER } = await load();
  const { rec, clock, writes, timers } = await rig();
  rec.setSlim(() => true);
  rec.setClockSync(async () => ({ offset: 1_700_000_000_000 - 50, rttMs: 0.4 }));
  const id = rec.begin(); // key_down at t=1000
  const ui = rec.wrapUi({ show: () => {}, hide: () => {} });
  const paintEpoch = (mainT: number) => mainT + 1_700_000_000_000 - 50; // the pill's clock, 50 ms ahead of offset
  let t = 1000;
  const step = () => (clock.t = t += 10);
  for (const stage of STAGES.slice(1)) {
    step();
    if (stage.startsWith('overlay_show_')) ui.show({ kind: stage.slice('overlay_show_'.length) });
    else if (stage.startsWith('pill_paint_')) rec.painted(stage.slice('pill_paint_'.length), paintEpoch(clock.t));
    else if (stage === 'first_audio_chunk' || stage === 'mic_open' || stage === 'overlay_wave_open') rec.markRecording(stage);
    else {
      if (stage === 'wav_ready') rec.processing(id);
      rec.mark(id, stage);
    }
  }
  // Nothing is written when the dictation finishes: only after the grace timer.
  rec.finish(id, 'pasted', 2500);
  assert.equal(writes.length, 0);
  assert.equal(timers.length, 1);
  timers[0]();
  await rec.idle();
  assert.equal(writes[0], `${CSV_HEADER}\n`);
  const header = CSV_HEADER.split(',');
  const row = writes[1].trim().split(',');
  assert.equal(row.length, header.length);
  const cell = (name: string) => row[header.indexOf(name)];
  assert.equal(cell('dictation_id'), String(id));
  assert.equal(cell('started_at'), '2026-11-07T00:00:00.000Z');
  assert.equal(cell('outcome'), 'pasted');
  assert.equal(cell('slim_pill'), 'on');
  STAGES.forEach((stage, i) => assert.equal(cell(stage), String(i * 10), stage));
  assert.equal(cell('audio_ms'), '2500');
  assert.equal(cell('loop_delay_max_ms'), '12.3');
  assert.equal(cell('loop_delay_p99_ms'), '5');
  assert.equal(cell('ipc_main_to_pill'), '0');
  assert.equal(cell('clock'), 'handshake');
  assert.equal(cell('clock_rtt_ms'), '0.4');
});

test('the GPU warm-up columns come last, so the older columns keep their places', async () => {
  const { CSV_HEADER, EXTRA_COLUMNS } = await load();
  const header = CSV_HEADER.split(',');
  assert.deepEqual(header.slice(-2), ['gpu_warm_sent', 'gpu_warm_done']);
  assert.equal(header[header.length - 3], EXTRA_COLUMNS[EXTRA_COLUMNS.length - 1]);
  const { rec, clock, writes, timers } = await rig();
  // Without the warm-up both cells are empty.
  rec.finish(rec.begin(), 'cancelled');
  // With it: ms since key down, like every stage.
  const id = rec.begin();
  clock.t += 2;
  rec.mark(id, 'gpu_warm_sent');
  clock.t += 210;
  rec.mark(id, 'gpu_warm_done');
  rec.finish(id, 'pasted');
  for (const fire of timers) fire();
  await rec.idle();
  const [off, on] = writes.slice(1).map((l) => l.trim().split(','));
  assert.equal(off.length, header.length);
  assert.deepEqual(off.slice(-2), ['', '']);
  assert.equal(on.length, header.length);
  assert.deepEqual(on.slice(-2), ['2', '212']);
});

test('pill paints convert with the pill timeOrigin fallback when the handshake fails', async () => {
  const { rec, clock, writes, timers } = await rig();
  rec.setClockSync(async () => null);
  const id = rec.begin();
  rec.shown('transcribing');
  clock.t += 30;
  rec.painted('transcribing', 1_700_000_000_000 + clock.t); // same wall clock
  rec.finish(id, 'empty');
  timers[0]();
  await rec.idle();
  const { CSV_HEADER } = await load();
  const header = CSV_HEADER.split(',');
  const row = writes[1].trim().split(',');
  assert.equal(row[header.indexOf('pill_paint_transcribing')], '30');
  assert.equal(row[header.indexOf('clock')], 'timeOrigin');
  assert.equal(row[header.indexOf('slim_pill')], 'off');
});

test('the event-loop and IPC window runs from key up to paste done only', async () => {
  const loops: ReturnType<typeof fakeLoop>[] = [];
  const { StageRecorder } = await load();
  const writes: string[] = [];
  const timers: (() => void)[] = [];
  const rec = new StageRecorder({
    file: 'x',
    now: () => 0,
    timeOrigin: 0,
    wallClock: () => 0,
    append: async (_f, t) => void writes.push(t),
    hasContent: async () => true,
    loopMonitor: () => {
      const l = fakeLoop();
      loops.push(l);
      return l;
    },
    later: (fn) => void timers.push(fn),
  });
  const id = rec.begin();
  rec.countToPill(); // before key up: not counted
  rec.mark(id, 'key_up');
  assert.equal(loops[0].enabled, true);
  rec.countToPill();
  rec.countToPill();
  rec.countFromPill();
  rec.mark(id, 'paste_done');
  assert.equal(loops[0].enabled, false);
  rec.countToPill(); // after paste: not counted
  rec.finish(id, 'pasted');
  timers[0]();
  await rec.idle();
  assert.equal(writes.length, 1, 'no header when the file already has content');
  const { CSV_HEADER } = await load();
  const header = CSV_HEADER.split(',');
  const row = writes[0].trim().split(',');
  assert.equal(row[header.indexOf('ipc_main_to_pill')], '2');
  assert.equal(row[header.indexOf('ipc_pill_to_main')], '1');
});

test('the pill probe counts messages both ways, skips its own, and measures the clock', async () => {
  const { StageRecorder } = await load();
  const { attachPillProbe } = await import('../main/perf/pill-probe');
  const { PerfChannel } = await import('../shared/perf-protocol');
  let mainNow = 100;
  const rec = new StageRecorder({
    file: 'x',
    now: () => mainNow,
    timeOrigin: 0,
    wallClock: () => 0,
    append: async () => {},
    hasContent: async () => true,
    loopMonitor: fakeLoop,
    later: () => {},
  });
  let listener: ((e: unknown, channel: string, ...args: unknown[]) => void) | null = null;
  const sent: string[] = [];
  const contents = {
    send(channel: string, ...args: unknown[]) {
      sent.push(channel);
      // The fake pill answers pings 2 ms later on a clock 5000 ms ahead.
      if (channel === PerfChannel.Ping) {
        mainNow += 1;
        const at = mainNow + 5000;
        mainNow += 1;
        listener?.(null, PerfChannel.Pong, args[0], at);
      }
    },
    on(_event: 'ipc-message', fn: (e: unknown, channel: string, ...args: unknown[]) => void) {
      listener = fn;
    },
  };
  attachPillProbe(contents, rec, () => mainNow);
  const counts = rec as unknown as { toPill: number; fromPill: number };
  contents.send('overlay:state', { kind: 'listening' });
  listener!(null, 'overlay:size', 10, 10);
  listener!(null, PerfChannel.Painted, 'listening', 1);
  assert.equal(counts.toPill, 1);
  assert.equal(counts.fromPill, 1);
  const sync = await (rec as unknown as { clockSync: () => Promise<{ offset: number; rttMs: number }> }).clockSync();
  assert.equal(sync.rttMs, 2);
  assert.equal(sync.offset, 5000);
  assert.equal(counts.toPill, 1, 'pings are not counted');
});

test('a whole fake dictation writes its row only after it has finished', async () => {
  const { stages, STAGES, CSV_HEADER, FLUSH_GRACE_MS } = await load();
  assert.ok(stages);
  const { DictationController } = await import('../main/dictation');
  const { captureConsole, dictationRig, drain, holdHotkey, sleep } = await import('./helpers');
  const rig = dictationRig({ cleanupEnabled: true });
  rig.stt.fallback = 'hello there';
  let fileAtPaste: boolean | null = null;
  const paste = rig.inserter.paste.bind(rig.inserter);
  rig.inserter.paste = async (text: string) => {
    fileAtPaste = existsSync(csv);
    return paste(text);
  };
  const gpuWarm = { keyDown: () => Promise.resolve(true), keyUp() {}, engineStarted() {}, engineFinished() {} };
  const controller = new DictationController({ ...rig.deps, ui: stages.wrapUi(rig.deps.ui), gpuWarm });
  await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings());
    await drain(controller);
  });
  assert.equal(rig.inserter.pastes.length, 1);
  assert.equal(fileAtPaste, false, 'nothing is written between release and paste');
  assert.equal(existsSync(csv), false, 'nor right after the dictation ends');
  await sleep(FLUSH_GRACE_MS + 50);
  await stages.idle();
  const [head, line, extra] = readFileSync(csv, 'utf8').split('\n');
  assert.equal(head, CSV_HEADER);
  assert.equal(extra, '');
  const header = CSV_HEADER.split(',');
  const row = line.split(',');
  const at = (s: string) => row[header.indexOf(s)];
  assert.equal(at('outcome'), 'pasted');
  // Every stage main sees is there (the recorder's own and the pill's paints need the real windows), and in order.
  const seen = STAGES.filter((s) => !['first_audio_chunk', 'mic_open', 'overlay_wave_open'].includes(s) && !s.startsWith('pill_paint_'));
  let last = -1;
  for (const s of seen) {
    assert.notEqual(at(s), '', `${s} is missing`);
    const v = Number(at(s));
    assert.ok(v >= last, `${s} (${v}) comes before the previous stage (${last})`);
    last = v;
  }
  assert.ok(Number(at('key_up')) >= 300, 'key up is after the 350 ms hold');
  // The GPU warm-up was asked to start at key down, and its (fake) first burst was done before key up.
  assert.notEqual(at('gpu_warm_sent'), '');
  assert.ok(Number(at('gpu_warm_sent')) <= Number(at('gpu_warm_done')));
  assert.ok(Number(at('gpu_warm_done')) < Number(at('key_up')));
});

test('slim pill: the wave opening is marked, and what main sends the pill is counted', async () => {
  const { stages } = await load();
  assert.ok(stages);
  const { Overlay } = await import('../main/overlay');
  const sent: string[] = [];
  const win = {
    webContents: { send: (channel: string) => void sent.push(channel) },
    visible: false,
    setBounds() {},
    showInactive() {
      this.visible = true;
    },
    hide() {
      this.visible = false;
    },
    isVisible() {
      return this.visible;
    },
    isDestroyed: () => false,
    setAlwaysOnTop() {},
    moveTop() {},
    setVisibleOnAllWorkspaces() {},
    setIgnoreMouseEvents() {},
    loadFile: async () => {},
  };
  const overlay = new Overlay(
    { idle: () => null, slim: () => true, slimWaveDelayMs: 0 },
    { createWindow: () => win, cursorDisplay: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }), cursorPoint: () => ({ x: -1000, y: -1000 }), on: () => {}, pagePath: () => 'x' },
  );
  await overlay.init();
  const probe = stages as unknown as { toPill: number; runs: Map<number, { marks: Map<string, number> }> };
  const counted = probe.toPill;
  const already = sent.length;
  const id = stages.begin();
  overlay.show({ kind: 'listening' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(probe.runs.get(id)?.marks.has('overlay_wave_open'), 'overlay_wave_open marked');
  assert.ok(sent.slice(already).includes('overlay:state'));
  assert.equal(probe.toPill - counted, sent.length - already);
  stages.finish(id, 'cancelled');
});

// ---- The speech engine's own timings (whisper-server's log) ----

const processing = (samples: number) =>
  `operator (): processing 'audio.wav' (${samples} samples, 6.2 sec), 4 threads, 1 processors, lang = en, task = transcribe, timestamps = 0 ...`;
const vadLine = (ms: number) => `whisper_vad_detect_speech_no_reset: vad time = ${ms} ms processing 98880 samples`;
const PRINT = [
  'whisper_print_timings:     load time =   812.11 ms',
  'whisper_print_timings:     fallbacks =   0 p /   0 h',
  'whisper_print_timings:      mel time =     4.20 ms',
  'whisper_print_timings:   sample time =    11.00 ms /    40 runs (     0.28 ms per run)',
  'whisper_print_timings:   encode time =    61.50 ms /     1 runs (    61.50 ms per run)',
  'whisper_print_timings:   decode time =     2.10 ms /     2 runs (     1.05 ms per run)',
  'whisper_print_timings:   batchd time =   120.30 ms /    38 runs (     3.17 ms per run)',
  'whisper_print_timings:   prompt time =     0.00 ms /     1 runs (     0.00 ms per run)',
  'whisper_print_timings:    total time =   205.60 ms',
];

test("engine timings: the pinned build's block (VAD only) is matched to its request; earlier lines are ignored", async () => {
  const { WhisperTimings, whisperCells, WHISPER_COLUMNS } = await import('../main/perf/whisper-timings');
  const w = new WhisperTimings();
  w.output(`${vadLine(99)}\n`); // nothing open yet
  const block = w.request(98880);
  w.output(`${vadLine(77)}\n`); // before our "processing" line: an earlier request's
  w.output(`${processing(98880)}\r\nwhisper_full: VAD is enabled\r\n${vadLine(13.64)}\r\n`);
  w.answered(block);
  w.output(`${processing(32000)}\n${vadLine(5)}\n`); // the next request
  w.close(block);
  const cells = whisperCells(block, (n) => (n === undefined ? '' : String(n)));
  assert.deepEqual(Object.fromEntries(WHISPER_COLUMNS.map((c, i) => [c, cells[i]])), {
    w_vad_ms: '13.64',
    w_mel_ms: '',
    w_sample_ms: '',
    w_encode_ms: '',
    w_decode_ms: '',
    w_batchd_ms: '',
    w_prompt_ms: '',
    w_total_ms: '',
  });
});

test('engine timings: a build that prints whisper_print_timings fills every column; lines split across chunks are fine', async () => {
  const { WhisperTimings, whisperCells } = await import('../main/perf/whisper-timings');
  const w = new WhisperTimings();
  const block = w.request(1000);
  const text = [processing(1000), vadLine(3.5), ...PRINT, ''].join('\n');
  for (let i = 0; i < text.length; i += 17) w.output(Buffer.from(text.slice(i, i + 17)));
  assert.deepEqual(whisperCells(block, (n) => String(n)), ['3.5', '4.2', '11', '61.5', '2.1', '120.3', '0', '205.6']);
});

test('engine timings: a wrong sample count, a resend after a crash, or a repeated line give empty cells, never numbers', async () => {
  const { WhisperTimings, whisperCells } = await import('../main/perf/whisper-timings');
  const empty = Array(8).fill('');
  const cells = (b: Parameters<typeof whisperCells>[0]) => whisperCells(b, (n) => String(n));

  let w = new WhisperTimings();
  let block = w.request(1000);
  w.output(`${processing(999)}\n${vadLine(3)}\n`);
  assert.deepEqual(cells(block), empty, 'another request (sample count differs)');

  w = new WhisperTimings();
  block = w.request(1000);
  w.output(`${processing(1000)}\n${vadLine(3)}\n${processing(1000)}\n${vadLine(4)}\n`);
  w.answered(block);
  assert.deepEqual(cells(block), empty, 'asked twice before the answer (resend)');

  w = new WhisperTimings();
  block = w.request(1000);
  w.output(`${processing(1000)}\n${vadLine(3)}\n${vadLine(4)}\n`);
  assert.deepEqual(cells(block), empty, 'the same timing twice');

  w = new WhisperTimings();
  block = w.request(1000);
  assert.deepEqual(cells(block), empty, 'the engine printed nothing');
});

test('engine timings and the pill experiment reach the CSV row; the experiment is empty by default', async () => {
  const { CSV_HEADER } = await load();
  const header = CSV_HEADER.split(',');
  for (const c of ['w_vad_ms', 'w_total_ms', 'exp_pill']) assert.ok(header.includes(c), c);
  const { rec, writes, timers } = await rig();
  const id = rec.begin();
  rec.mark(id, 'stt_request_sent');
  rec.engineRequest(id, 500);
  rec.engineOutput(`${processing(500)}\n${vadLine(8.25)}\n`);
  rec.mark(id, 'stt_response_received');
  rec.setExperiment('hide');
  const id2 = rec.begin();
  rec.finish(id, 'pasted');
  rec.finish(id2, 'cancelled');
  timers.forEach((t) => t());
  await rec.idle();
  const rows = writes.slice(1).map((l) => l.trim().split(','));
  const first = rows.find((r) => r[0] === String(id))!;
  const second = rows.find((r) => r[0] === String(id2))!;
  assert.equal(first[header.indexOf('w_vad_ms')], '8.25');
  assert.equal(first[header.indexOf('exp_pill')], '');
  assert.equal(second[header.indexOf('w_vad_ms')], '');
  assert.equal(second[header.indexOf('exp_pill')], 'hide', 'the experiment in force at key down');
});
