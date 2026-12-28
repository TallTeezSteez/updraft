// Stage timing (measuring only): extra messages between main and the pill, sent only when UPDRAFT_STAGE_CSV is set.
// Never part of normal use; with the variable unset, nothing listens for or sends these.

export const PerfChannel = {
  /** Pill -> main: (state kind, renderer epoch ms) taken in the first animation frame after a state message. */
  Painted: 'perf:painted',
  /** Main -> pill: (seq) clock handshake, sent only after a dictation has finished. */
  Ping: 'perf:ping',
  /** Pill -> main: (seq, renderer epoch ms) the answer to Ping. */
  Pong: 'perf:pong',
} as const;

/** The environment variable that turns stage timing on; its value is the CSV file to append to. */
export const STAGE_CSV_ENV = 'UPDRAFT_STAGE_CSV';
