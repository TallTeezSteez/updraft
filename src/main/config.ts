// Fixed tuning constants and test switches. User-facing options live in settings.ts.
import os from 'node:os';
import { cleanRemoteBaseUrl } from './connectors/protocol';

export const config = {
  /** Accept synthesized key events; only for automated testing. */
  acceptInjectedKeys: process.env.UPDRAFT_ACCEPT_INJECTED === '1',
  /** Log every key transition, not just dictation events. */
  logKeys: process.env.UPDRAFT_LOG_KEYS === '1',
  /** 16-bit PCM WAV used instead of the mic's audio for each dictation; only for automated testing. */
  testAudioFile: process.env.UPDRAFT_TEST_AUDIO || null,
  /** Lets the throwaway test copy reach live dictation from its debugger (globalThis.__updraftTest); testing only. */
  exposeTestHooks: process.env.UPDRAFT_EXPOSE_TEST_HOOKS === '1',
  /** Clipboard history uses an in-memory test clipboard, never the real one (the throwaway test copy); testing only. */
  testClipboard: process.env.UPDRAFT_TEST_CLIPBOARD === '1',
  /** Logs main's event-loop delay every 10 s (Dictation Guard for the Connectors page, the test copy only). */
  loopDelayLog: process.env.UPDRAFT_LOOP_DELAY_LOG === '1',
  /**
   * Dictation Guard for Obsidian (the test copy only: UPDRAFT_USER_DATA_DIR and UPDRAFT_MEETINGS_DIR must be set too):
   * saves this many of the newest meetings to the Obsidian folder again every 2 s. 0 (the default) is off.
   */
  obsidianGuardMeetings: Math.max(0, Math.min(1000, Math.floor(Number(process.env.UPDRAFT_OBSIDIAN_GUARD) || 0))),
  obsidianGuardAllowed: Boolean(process.env.UPDRAFT_USER_DATA_DIR && process.env.UPDRAFT_MEETINGS_DIR),
  /**
   * Connectors web access with a local web address (http://127.0.0.1:<port> or http://localhost:<port>) instead of
   * the saved one, to try sign-in on this PC before Tailscale is set up. The test copy only (UPDRAFT_USER_DATA_DIR).
   */
  connectorsRemoteTestBase: process.env.UPDRAFT_USER_DATA_DIR ? cleanRemoteBaseUrl(process.env.UPDRAFT_CONNECTORS_REMOTE_TEST_BASE, { allowLocalHttp: true }) : null,
  /** Shorter holds are taps: discarded, or the first half of a double tap. */
  minRecordingMs: 300,
  /** After a tap, a second press within this window starts hands-free dictation. */
  doubleTapWindowMs: 400,
  /** Safety net in case a key-up is lost (e.g. Win+L locks the screen mid-hold). */
  maxRecordingMs: 5 * 60_000,
  /** Recordings quieter than this peak (about -60 dBFS) are treated as silence and not transcribed. */
  silencePeak: 0.001,
  whisperThreads: 4,
  /**
   * The meeting engine is a second whisper.cpp process at below-normal priority, so dictation stays
   * fast while a long meeting transcribes. It gets half the CPU's threads (at least 2, at most 8).
   */
  meetingWhisperThreads: Math.max(2, Math.min(8, Math.floor(os.availableParallelism() / 2))),
  /** Generous: on a slow CPU a minute of audio can take a while with a large model. */
  meetingWhisperTimeoutMs: 10 * 60_000,
  /** Teams or Zoom must hold the mic this long before we offer to record. */
  meetingDetectThresholdMs: 30_000,
  meetingDetectPollMs: 5_000,
  /** A meeting recording shorter than this asks "Started by mistake?" (Keep or Discard) before it's transcribed. */
  meetingMistakeBelowMs: 20_000,
  /** The live meeting preview's engine. Two low-priority threads kept up with a 30-minute call in test 11. */
  liveWhisperThreads: 2,
  /** Meetings folder for this run instead of the saved setting; only for automated testing. */
  meetingsDirOverride: process.env.UPDRAFT_MEETINGS_DIR || null,
  /** Give up on AI cleanup after this long and paste the raw transcript instead. */
  cleanupTimeoutMs: 10_000,
  /** How often history auto-delete runs (it also runs at start and when the setting changes). */
  historySweepMs: 86_400_000,
  /** How often expired meeting audio is deleted (it also runs at start and when the setting changes). */
  meetingAudioSweepMs: 86_400_000,
  /** Audio of a failed transcription is held in memory for Retry this long, at most. */
  failedAudioMaxAgeMs: 86_400_000,
  /** At most this many failed recordings are held for Retry; the oldest is dropped first. */
  failedAudioMaxCount: 10,
  /** After hiding the window for Paste again, wait this long for Windows to bring the previous app forward. */
  pasteAgainFocusDelayMs: 150,
};
