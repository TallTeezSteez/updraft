// Is Updraft recording or dictating right now? Automatic updates ask before a download starts, before an install,
// and when you quit; busy means skip and try again later. Every recorder Updraft has is listed here, and a test keeps
// it that way. Each one is read when asked (meetings are made after this is wired), and one that
// can't be read counts as busy, so a doubt never lets an update through.

export interface BusySources {
  /** A dictation is recording, transcribing or pasting (the live preview only runs inside one). */
  dictation(): boolean;
  /** Live dictation's engine is loading (heavy; the preview itself runs inside a dictation). */
  liveStarting(): boolean;
  /** Meeting recording: null until meetings are set up. A paused meeting can still be resumed, so it counts. */
  meeting(): { recording: boolean; paused: boolean } | null | undefined;
  /** The Voice Test / improvement check recorder. */
  voiceTest(): boolean;
}

/** What the Updates panel says when you click to install while something is busy. */
export function busyMessage(reason: string, mac: boolean): string {
  const then = mac ? 'then install the update.' : 'then restart to update.';
  if (reason.startsWith('meeting')) return `Finish your meeting first, ${then}`;
  if (reason.startsWith('Voice Test')) return `Finish the Voice Test first, ${then}`;
  if (reason.startsWith('dictation') || reason.startsWith('live')) return `Finish your dictation first, ${then}`;
  return `Updraft is busy right now. Try again in a moment.`;
}

/** What's busy, in a few words for the log, or null when nothing is. */
export function busyReason(s: BusySources): string | null {
  const checks: Array<[string, () => boolean]> = [
    ['dictation', () => s.dictation()],
    ['live dictation starting', () => s.liveStarting()],
    ['meeting recording', () => {
      const m = s.meeting();
      return !!m && (m.recording || m.paused);
    }],
    ['Voice Test recording', () => s.voiceTest()],
  ];
  for (const [name, check] of checks) {
    try {
      if (check()) return name;
    } catch {
      return `${name} (couldn't tell)`;
    }
  }
  return null;
}
