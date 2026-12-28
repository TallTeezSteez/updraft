// Dictation Guard only: logs main's event-loop delay (perf_hooks.monitorEventLoopDelay) so the bench keeper can see
// whether the Connectors page slows main down. Runs only when the test copy sets UPDRAFT_LOOP_DELAY_LOG=1; in normal
// use nothing here ever starts.
import { monitorEventLoopDelay, type ELDHistogram } from 'node:perf_hooks';

interface LoopDelaySnapshot {
  p50: number;
  p99: number;
  max: number;
  samples: number;
}

const ms = (ns: number) => Math.round((ns / 1e6) * 100) / 100;

export function snapshot(h: ELDHistogram): LoopDelaySnapshot {
  return { p50: ms(h.percentile(50)), p99: ms(h.percentile(99)), max: ms(h.max), samples: h.count };
}

/**
 * Starts two histograms: one logged and reset every `everyMs` ("[loop] ..." lines in main.log), and one for the whole
 * run that scripts/connectors-page-guard.mjs reads and resets through `globalThis.__updraftLoopDelay`.
 */
export function startLoopDelayLog(log: (line: string) => void = console.log, everyMs = 10_000): () => void {
  const interval = monitorEventLoopDelay({ resolution: 10 });
  const total = monitorEventLoopDelay({ resolution: 10 });
  interval.enable();
  total.enable();
  const timer = setInterval(() => {
    const s = snapshot(interval);
    log(`[loop] event-loop delay p50 ${s.p50} ms, p99 ${s.p99} ms, max ${s.max} ms (${everyMs / 1000} s)`);
    interval.reset();
  }, everyMs);
  timer.unref();
  (globalThis as { __updraftLoopDelay?: unknown }).__updraftLoopDelay = { snapshot: () => snapshot(total), reset: () => total.reset() };
  return () => {
    clearInterval(timer);
    interval.disable();
    total.disable();
  };
}
