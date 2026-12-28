"""Teach the voice gate what you sound like. Reads about 60 seconds of you talking, in short pieces, and saves a
voice print (numbers only, no audio) to ~/.updraft/capture/enrollment.json.

Run it once per mic you use: every run is added to the print (nothing is replaced), so a second mic broadens it.
"""
from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path

import numpy as np
import sounddevice as sd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import ensure_dirs  # noqa: E402
from capture.speaker_gate import SAMPLE_RATE, SpeakerGate  # noqa: E402

PROMPTS = [
    "Check the superheat and subcooling on the condenser before you call it done.",
    "Order a Daikin FTXS18LVJU wall mount and an RXS24LVJU outdoor unit for the Miller job.",
    "The quote comes to four thousand eight hundred fifty with two years of labor.",
    "Suction pressure is one eighteen and head pressure is three forty.",
    "Pull a vacuum to five hundred microns before you release the R-32.",
    "Set the thermostat to seventy-two degrees at six thirty in the morning.",
    "Thanks for the update, that works for me. Let me know when the parts come in.",
    "Measure the static pressure across the air handler and the return plenum.",
]


def record(seconds: float, device: int | None) -> np.ndarray:
    audio = sd.rec(int(seconds * SAMPLE_RATE), samplerate=SAMPLE_RATE, channels=1, dtype="float32", device=device)
    sd.wait()
    return audio[:, 0]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--device", type=int, default=None, help="input device number (python -m sounddevice lists them)")
    ap.add_argument("--seconds", type=float, default=7.0, help="seconds per prompt")
    args = ap.parse_args()
    ensure_dirs()
    gate = SpeakerGate()

    print("Read each line out loud the way you normally talk. Recording starts right after the countdown.\n")
    embeddings = []
    for i, p in enumerate(PROMPTS, 1):
        print(f"[{i}/{len(PROMPTS)}] {p}")
        for n in (3, 2, 1):
            print(f"   {n}...", end="", flush=True)
            time.sleep(0.7)
        print(" go")
        pcm = record(args.seconds, args.device)
        if np.abs(pcm).max() < 0.01:
            print("   (too quiet, skipped; check the mic)")
            continue
        embeddings.append(gate.embed(pcm))
    if len(embeddings) < 4:
        raise SystemExit("Not enough usable takes. Check the mic and try again.")
    total = SpeakerGate.save_enrollment(embeddings, note=f"{len(embeddings)} prompts, {args.seconds}s each")
    sims = [float(np.dot(e, embeddings[0])) for e in embeddings[1:]]
    print(f"\nSaved ({total} takes in the print so far). Your takes match each other at {min(sims):.2f}–{max(sims):.2f} (gate threshold 0.6).")
    if min(sims) < 0.6:
        print("One take sat under the threshold: a noisy room or a very different tone. Fine for now; re-run if the gate drops you.")


if __name__ == "__main__":
    main()
