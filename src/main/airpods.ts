// AirPods gestures (Mac only, off by default: Settings › Speaking). The Swift helper reads the AirPods' head motion
// (HeadGestures.swift) only while this is on and sends three gestures:
//   jaw   (you start talking)  -> start hands-free dictation, when nothing is recording or being transcribed
//   nod                        -> stop and paste the recording in progress
//   shake                      -> scrap the recording in progress
// Idea from github.com/joeblau/subvox (MIT). Electron-free so the rules are unit-tested.

export interface AirpodsDeps {
  helper: {
    headMotion(on: boolean): void;
    on(event: 'headGesture', listener: (gesture: 'jaw' | 'nod' | 'shake') => void): unknown;
  };
  dictation: {
    readonly capturing: boolean;
    readonly busy: boolean;
    toggleHandsFree(): void;
    cancelFromGesture(): void;
  };
  enabled(): boolean;
  platform?: NodeJS.Platform;
}

export class AirpodsGestures {
  private sentOn: boolean | null = null;

  constructor(private readonly deps: AirpodsDeps) {
    deps.helper.on('headGesture', (g) => this.gesture(g));
  }

  private get on(): boolean {
    return (this.deps.platform ?? process.platform) === 'darwin' && this.deps.enabled();
  }

  /** At start, when the helper (re)starts, and when the setting changes. `force` resends after a helper restart. */
  apply(force = false): void {
    const on = this.on;
    if (!force && on === this.sentOn) return;
    // Nothing is ever sent to the Windows helper, and nothing at all while it has never been on.
    if ((this.deps.platform ?? process.platform) !== 'darwin') return;
    if (!on && this.sentOn === null) return;
    this.sentOn = on;
    this.deps.helper.headMotion(on);
  }

  gesture(g: 'jaw' | 'nod' | 'shake'): void {
    if (!this.on) return;
    const d = this.deps.dictation;
    if (g === 'jaw') {
      if (!d.busy) d.toggleHandsFree();
    } else if (g === 'nod') {
      if (d.capturing) d.toggleHandsFree();
    } else if (g === 'shake') {
      if (d.capturing) d.cancelFromGesture();
    }
  }
}
