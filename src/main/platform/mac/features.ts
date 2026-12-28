// What needs a newer macOS than the app as a whole (13.3, which is what the speech engine needs). Each check takes the Darwin
// version macOS reports, because that's what can be read at run time: macOS 14.2 is Darwin 23.2, and 13.4 is Darwin 22.5.

function atLeast(release: string, major: number, minor: number): boolean {
  const [a, b] = release.split('.').map(Number);
  return a > major || (a === major && b >= minor);
}

/** The Core Audio tap, and the list of which apps are using the mic. */
export function hasAudioTap(release: string): boolean {
  return atLeast(release, 23, 2);
}

/** The live engine (Nemotron and speaker labels): its ONNX Runtime is built for macOS 13.4. */
export function hasLiveEngine(release: string): boolean {
  return atLeast(release, 22, 5);
}

/** What this Mac can't do, in plain words, for Settings and a one-time notice. Empty on a current Mac. */
export function macLimits(release: string): string[] {
  const limits: string[] = [];
  if (!hasAudioTap(release)) {
    limits.push('Recording computer audio needs macOS 14.2 or newer. On this Mac, meetings record your microphone only.');
    limits.push('Offering to record Teams and Zoom calls needs macOS 14.2 or newer. Start meetings yourself with the meeting hotkey.');
  }
  if (!hasLiveEngine(release)) {
    limits.push('Nemotron live dictation and speaker labels need macOS 13.4 or newer. Live dictation uses Whisper instead, and meetings keep You and Them.');
  }
  return limits;
}

/** The version to judge by. Automated tests can name an older one, to see those messages without an older Mac. */
export function darwinRelease(actual: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.UPDRAFT_EXPOSE_TEST_HOOKS === '1' && env.UPDRAFT_TEST_DARWIN_RELEASE ? env.UPDRAFT_TEST_DARWIN_RELEASE : actual;
}
