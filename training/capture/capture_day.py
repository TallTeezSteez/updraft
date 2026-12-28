"""All-day capture: the mic stays on, speech gets cut into short clips at pauses, and a clip is kept only if the
voice gate says it's you. Everything else is dropped the moment it's heard and never written anywhere.

    python training\\capture\\capture_day.py --mic "Desk mic" --place Office
    Enter = pause / resume.   Ctrl+C = stop.   --hours 9 stops on its own.

Kept clips: ~/.updraft/capture/clips/<date>/<time>.wav (16 kHz mono) + a line in capture/index.jsonl.
Nothing here is encrypted, like the app's kept meeting audio. Delete the folder to delete it all.

What it is NOT: it's not dictation, it doesn't paste, and it's not wired into the app. It's a standalone tool so the
dictation path isn't touched (AGENTS.md).
"""
from __future__ import annotations

import argparse
import queue
import sys
import threading
import time
from datetime import datetime
from pathlib import Path

import numpy as np
import sounddevice as sd
import soundfile as sf

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import CLIPS_DIR, INDEX_FILE, append_jsonl, ensure_dirs  # noqa: E402
from capture.speaker_gate import SAMPLE_RATE, SpeakerGate  # noqa: E402

FRAME = 512  # samples per VAD step at 16 kHz (32 ms), what Silero v5 expects
MIN_CLIP_S = 1.2
MAX_CLIP_S = 19.5  # + 0.3 s pre-roll stays under the 20.5 s training cap
END_SILENCE_S = 0.7
PRE_ROLL_S = 0.3


class Segmenter:
    """Turns a stream of 32 ms frames into speech clips using Silero VAD."""

    def __init__(self, threshold: float = 0.5):
        from silero_vad import load_silero_vad

        self.model = load_silero_vad(onnx=True)
        self.threshold = threshold
        self.buf: list[np.ndarray] = []
        self.pre: list[np.ndarray] = []
        self.in_speech = False
        self.silence = 0.0
        self.speech_s = 0.0

    def push(self, frame: np.ndarray) -> np.ndarray | None:
        import torch

        p = float(self.model(torch.from_numpy(frame), SAMPLE_RATE).item())
        talking = p >= self.threshold
        step = FRAME / SAMPLE_RATE
        if not self.in_speech:
            self.pre.append(frame)
            if len(self.pre) > int(PRE_ROLL_S / step):
                self.pre.pop(0)
            if talking:
                self.in_speech, self.buf, self.silence, self.speech_s = True, list(self.pre), 0.0, 0.0
            return None
        self.buf.append(frame)
        self.speech_s += step
        self.silence = 0.0 if talking else self.silence + step
        done = self.silence >= END_SILENCE_S or self.speech_s >= MAX_CLIP_S
        if not done:
            return None
        clip = np.concatenate(self.buf)
        self.in_speech, self.buf, self.pre = False, [], []
        self.model.reset_states()
        return clip if (len(clip) / SAMPLE_RATE - self.silence) >= MIN_CLIP_S else None


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--mic", default="Desk mic", help="label, same words as the Voice Test page (AirPods, Headset, Desk mic...)")
    ap.add_argument("--place", default="Office")
    ap.add_argument("--device", type=int, default=None, help="input device number (python -m sounddevice lists them)")
    ap.add_argument("--hours", type=float, default=10.0, help="stop after this many hours")
    ap.add_argument("--threshold", type=float, default=0.6, help="voice-gate strictness; higher keeps less")
    args = ap.parse_args()
    ensure_dirs()

    gate = SpeakerGate(threshold=args.threshold)
    if gate.enrolled is None:
        raise SystemExit("No enrollment yet. Run training\\capture\\capture_enroll.py first.")
    seg = Segmenter()
    q: queue.Queue[np.ndarray] = queue.Queue()
    paused = {"on": False}

    def on_audio(indata, frames, t, status):  # noqa: ARG001
        if not paused["on"]:
            q.put(indata[:, 0].copy())

    def watch_keys():
        for _ in sys.stdin:
            paused["on"] = not paused["on"]
            print("  PAUSED (Enter to resume)" if paused["on"] else "  listening again")

    threading.Thread(target=watch_keys, daemon=True).start()
    day = datetime.now().strftime("%Y-%m-%d")
    out_dir = CLIPS_DIR / day
    out_dir.mkdir(parents=True, exist_ok=True)
    kept = rejected = 0
    kept_s = 0.0
    stop_at = time.time() + args.hours * 3600
    print(f"Capturing ({args.mic}, {args.place}). Only your voice is kept. Enter = pause, Ctrl+C = stop.")

    pending = np.zeros(0, dtype=np.float32)
    try:
        with sd.InputStream(samplerate=SAMPLE_RATE, channels=1, dtype="float32", blocksize=FRAME, device=args.device, callback=on_audio):
            while time.time() < stop_at:
                try:
                    chunk = q.get(timeout=0.5)
                except queue.Empty:
                    continue
                pending = np.concatenate([pending, chunk])
                while len(pending) >= FRAME:
                    frame, pending = pending[:FRAME], pending[FRAME:]
                    clip = seg.push(frame)
                    if clip is None:
                        continue
                    me, score = gate.is_me(clip)
                    if not me:
                        rejected += 1  # gone; never written anywhere
                        continue
                    now = datetime.now()
                    cid = now.strftime("%Y%m%d-%H%M%S-%f")[:-3]
                    path = out_dir / f"{cid}.wav"
                    sf.write(path, clip, SAMPLE_RATE, subtype="PCM_16")
                    secs = len(clip) / SAMPLE_RATE
                    kept += 1
                    kept_s += secs
                    append_jsonl(INDEX_FILE, {
                        "id": cid, "path": str(path), "seconds": round(secs, 2), "mic": args.mic, "place": args.place,
                        "started_at": now.isoformat(timespec="seconds"), "speaker_score": round(score, 3),
                    })
                    print(f"  kept {kept} ({kept_s/60:.1f} min)  rejected {rejected}  last {secs:.1f}s score {score:.2f}", end="\r")
    except KeyboardInterrupt:
        pass
    print(f"\nDone. Kept {kept} clips, {kept_s/60:.1f} minutes of you. Rejected {rejected} clips of other sounds/voices.")
    print(f"Clips: {out_dir}")


if __name__ == "__main__":
    main()
