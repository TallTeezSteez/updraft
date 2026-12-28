// Stage timing (measuring only): when UPDRAFT_STAGE_CSV is set, the pill reports when it reaches its first animation
// frame after each state message, and answers main's clock pings. Unset (normal use): nothing here runs.
import { ipcRenderer } from 'electron';
import { OverlayChannel } from '../shared/overlay-protocol';
import { PerfChannel, STAGE_CSV_ENV } from '../shared/perf-protocol';

declare const requestAnimationFrame: (callback: () => void) => number;

const epochNow = () => performance.timeOrigin + performance.now();

if (process.env[STAGE_CSV_ENV]) {
  // Registered before the page's own listener; both run in the same task, so this frame comes after the page applied it.
  ipcRenderer.on(OverlayChannel.State, (_event, state: { kind?: unknown }) => {
    const kind = String(state?.kind);
    requestAnimationFrame(() => ipcRenderer.send(PerfChannel.Painted, kind, epochNow()));
  });
  ipcRenderer.on(PerfChannel.Ping, (_event, seq: number) => ipcRenderer.send(PerfChannel.Pong, seq, epochNow()));
}
