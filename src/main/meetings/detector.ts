import { MEETING_APPS } from '../../shared/settings';
import type { MicUser } from '../platform';

export type MeetingAppId = (typeof MEETING_APPS)[number]['id'];

/** How each meeting app shows up in Windows' microphone records, or as a bundle id on a Mac. */
const MATCHERS: Record<MeetingAppId, RegExp> = {
  // New Teams is a Store app (MSTeams_...); classic Teams and some installs are desktop exes.
  teams: /^MSTeams_|#ms-teams\.exe$|#Teams\.exe$|^com\.microsoft\.teams/i,
  zoom: /#Zoom\.exe$|^us\.zoom\./i,
};

export function meetingAppFor(micApp: string): MeetingAppId | null {
  for (const app of MEETING_APPS) if (MATCHERS[app.id].test(micApp)) return app.id;
  return null;
}

export interface DetectorHooks {
  /** The app has held the mic long enough: ask the user. Never start recording from here. */
  prompt(appId: MeetingAppId): void;
  /** The app let go of the mic: withdraw any open prompt for it. */
  released(appId: MeetingAppId): void;
  isIgnored(appId: MeetingAppId): boolean;
  isRecording(): boolean;
}

/**
 * Polls which apps are using the mic. When Teams or Zoom has held it for `thresholdMs`, asks once;
 * it asks again only after the app lets go of the mic and takes it again (a new call).
 */
export class MeetingDetector {
  private readonly active = new Map<MeetingAppId, { since: number; handled: boolean }>();
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private failures = 0;

  constructor(
    private readonly readMicUsers: () => Promise<MicUser[]>,
    private readonly hooks: DetectorHooks,
    private readonly opts: { thresholdMs: number; pollMs: number; now?: () => number } = { thresholdMs: 30_000, pollMs: 5_000 },
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.opts.pollMs);
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const id of this.active.keys()) this.hooks.released(id);
    this.active.clear();
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const users = await this.readMicUsers();
      this.failures = 0;
      this.update(users);
    } catch (err) {
      if (this.failures++ === 0) console.warn(`[detector] could not read microphone use: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.busy = false;
    }
  }

  private update(users: MicUser[]): void {
    const now = (this.opts.now ?? Date.now)();
    const inUse = new Map<MeetingAppId, number>();
    for (const u of users) {
      const id = u.inUse ? meetingAppFor(u.app) : null;
      if (id) inUse.set(id, Math.min(inUse.get(id) ?? Infinity, u.since > 0 && u.since <= now ? u.since : now));
    }
    for (const id of [...this.active.keys()]) {
      if (inUse.has(id)) continue;
      this.active.delete(id);
      this.hooks.released(id);
    }
    for (const [id, since] of inUse) {
      let state = this.active.get(id);
      if (!state) {
        state = { since, handled: false };
        this.active.set(id, state);
      }
      if (state.handled || now - state.since < this.opts.thresholdMs) continue;
      state.handled = true; // one prompt per call, whatever the answer
      if (this.hooks.isRecording() || this.hooks.isIgnored(id)) continue;
      this.hooks.prompt(id);
    }
  }
}
