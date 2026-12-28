// Stage timing (measuring only, UPDRAFT_STAGE_CSV set): counts main <-> pill messages, receives the pill's paint
// reports, and measures the pill's clock offset with a ping/pong after each dictation. Attached only when timing is on.
import { PerfChannel } from '../../shared/perf-protocol.js';
import type { ClockSync, StageRecorder } from './stages';

/** The parts of the pill's webContents used here (Electron's WebContents; tests pass a fake). */
export interface ProbedContents {
  send(channel: string, ...args: unknown[]): void;
  on?(event: 'ipc-message', listener: (event: unknown, channel: string, ...args: unknown[]) => void): unknown;
}

const PING_TIMEOUT_MS = 250;
const PINGS = 3;

export function attachPillProbe(contents: ProbedContents, recorder: StageRecorder, now: () => number = () => performance.now()): void {
  const send = contents.send.bind(contents);
  // Count what main sends the pill; the probe's own pings are not counted.
  contents.send = (channel: string, ...args: unknown[]) => {
    recorder.countToPill();
    send(channel, ...args);
  };
  const waiting = new Map<number, (epoch: number) => void>();
  contents.on?.('ipc-message', (_event, channel, ...args) => {
    if (channel === PerfChannel.Painted) {
      recorder.painted(String(args[0]), Number(args[1]));
    } else if (channel === PerfChannel.Pong) {
      waiting.get(Number(args[0]))?.(Number(args[1]));
    } else {
      recorder.countFromPill();
    }
  });
  let seq = 0;
  const ping = (): Promise<ClockSync | null> =>
    new Promise((resolve) => {
      const id = ++seq;
      const sent = now();
      const timer = setTimeout(() => {
        waiting.delete(id);
        resolve(null);
      }, PING_TIMEOUT_MS);
      waiting.set(id, (epoch) => {
        const back = now();
        clearTimeout(timer);
        waiting.delete(id);
        resolve(Number.isFinite(epoch) ? { offset: epoch - (sent + back) / 2, rttMs: back - sent } : null);
      });
      send(PerfChannel.Ping, id);
    });
  recorder.setClockSync(async () => {
    // A few round trips; the shortest one is the most accurate.
    let best: ClockSync | null = null;
    for (let i = 0; i < PINGS; i++) {
      const r = await ping();
      if (!r) break;
      if (!best || r.rttMs < best.rttMs) best = r;
    }
    return best;
  });
}
