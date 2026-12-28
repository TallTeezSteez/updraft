// Hold Space to mute (hands-free), setting `holdSpaceMute`, off by default. The rules are in shared/space-mute.ts;
// this ties them to the helper (which keeps Space from apps), the recorder (which leaves muted audio out) and the pill.
import type { KeyMessage } from '../shared/helper-protocol';
import type { OverlayState } from '../shared/overlay-protocol';
import { SPACE_TAP_MAX_MS, SPACE_VK, SpaceMuteGate } from '../shared/space-mute.js';

/** A piece of recorded audio and its peak level. */
export interface AudioPiece {
  pcm: Buffer;
  peak: number;
}

/** Sits between the microphone and the recording (Recorder.audioGate). */
export interface AudioGate {
  /** A piece arrived: what to keep now, in order. */
  pass(piece: AudioPiece): AudioPiece[];
  /** The recording is ending: anything kept that hasn't gone out yet. */
  flush(): AudioPiece[];
}

export interface SpaceMuteDeps {
  enabled: () => boolean;
  /** Keys the helper keeps from other apps; [] stops. */
  swallowKeys(vks: number[]): void;
  /** Types one space in the app in front (a tap). */
  tapSpace(): void;
  setAudioGate(gate: AudioGate | null): void;
  show(state: OverlayState): void;
  now?: () => number;
}

/** What DictationController calls: hands-free started, and the recording ended. */
export interface HandsFreeHooks {
  begin(): void;
  end(): void;
}

export class HoldSpaceMute implements HandsFreeHooks {
  private gate: SpaceMuteGate<AudioPiece> | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: SpaceMuteDeps) {}

  /** A hands-free dictation started. Does nothing with the setting off. */
  begin(): void {
    if (this.gate || !this.deps.enabled()) return;
    const gate = new SpaceMuteGate<AudioPiece>();
    this.gate = gate;
    this.deps.setAudioGate({ pass: (piece) => gate.audio(piece, this.now()), flush: () => gate.flush() });
    this.deps.swallowKeys([SPACE_VK]);
  }

  /** The recording ended (any way). Space goes back to normal. */
  end(): void {
    const gate = this.gate;
    if (!gate) return;
    this.gate = null;
    this.clearTimer();
    this.deps.swallowKeys([]);
    this.deps.setAudioGate(null);
    const { mutes, mutedMs } = gate.finish(this.now());
    // Numbers only, never words.
    if (mutes) console.log(`[dictation] hold Space: muted ${mutes} time${mutes === 1 ? '' : 's'}, ${mutedMs} ms in all`);
  }

  /** Every key transition from the helper (repeats already folded away). */
  onKey(msg: KeyMessage): void {
    const gate = this.gate;
    if (!gate) return;
    const now = this.now();
    if (msg.spaceFirst) {
      // The helper typed the tap's space just before this key.
      const wasMuted = gate.muted;
      gate.typed(now);
      this.clearTimer();
      if (wasMuted) this.showPill(false);
      return;
    }
    if (msg.vk !== SPACE_VK) return;
    if (msg.event === 'down') {
      if (msg.swallowed && gate.down(now)) {
        this.clearTimer();
        this.timer = setTimeout(() => this.check(), SPACE_TAP_MAX_MS + 1);
      }
      return;
    }
    if (!gate.pressed) return;
    const wasMuted = gate.muted;
    const { tap } = gate.up(now);
    this.clearTimer();
    if (tap) this.deps.tapSpace();
    if (wasMuted) this.showPill(false);
  }

  private check(): void {
    this.timer = null;
    if (this.gate?.tick(this.now())) this.showPill(true);
  }

  private showPill(muted: boolean): void {
    this.deps.show({ kind: 'listening', handsFree: true, ...(muted ? { muted: true } : {}) });
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}
