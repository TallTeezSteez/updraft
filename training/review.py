"""Review the clips the two teachers disagreed on. Plays each one, shows both guesses, and takes your fix.

    python training\\review.py             # unsure clips only
    python training\\review.py --spot 20   # also re-check 20 random accepted clips (catches shared mistakes)

Keys:  Enter = take guess B    a = take guess A    r = replay    s = skip for now    d = drop (not speech / not you)
       type anything else = that is the correct text
"""
from __future__ import annotations

import argparse
import random
import sys
from pathlib import Path

import sounddevice as sd
import soundfile as sf

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import LABELS_FILE, latest_labels, write_jsonl  # noqa: E402


def play(path: str) -> None:
    data, sr = sf.read(path, dtype="float32")
    sd.play(data, sr)
    sd.wait()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--spot", type=int, default=0, help="also re-check this many accepted clips at random")
    ap.add_argument("--max", type=int, default=0, help="stop after this many (0 = all)")
    args = ap.parse_args()

    rows = latest_labels(LABELS_FILE)
    by_id = {r["id"]: r for r in rows}
    todo = [r for r in rows if r["status"] == "review"]
    if args.spot:
        acc = [r for r in rows if r["status"] == "accepted" and not r.get("checked")]
        todo += random.sample(acc, min(args.spot, len(acc)))
    if not todo:
        print("Nothing to review.")
        return
    paths = {}
    from common import INDEX_FILE  # noqa: E402

    for c in read_jsonl(INDEX_FILE):
        paths[c["id"]] = c["path"]

    n = 0
    print(f"{len(todo)} clips. Enter = B, a = A, r = replay, s = skip, d = drop, or type the right text.\n")
    try:
        for r in todo:
            p = paths.get(r["id"])
            if not p or not Path(p).exists():
                r["status"] = "dropped"
                continue
            while True:
                play(p)
                print(f"A: {r['a']}\nB: {r['b']}")
                ans = input("> ").strip()
                if ans == "r":
                    continue
                if ans == "s":
                    break
                if ans == "d":
                    r["status"], r["text"] = "dropped", ""
                elif ans == "a":
                    r["status"], r["text"] = "reviewed", r["a"]
                elif ans == "":
                    r["status"], r["text"] = "reviewed", r["b"]
                else:
                    r["status"], r["text"] = "reviewed", ans
                r["checked"] = True
                break
            n += 1
            print()
            if args.max and n >= args.max:
                break
    except (KeyboardInterrupt, EOFError):
        print("\nStopping; saving what's done.")
    write_jsonl(LABELS_FILE, [by_id[r["id"]] for r in rows])
    left = sum(1 for r in rows if r["status"] == "review")
    print(f"Saved. {left} still to review.")


if __name__ == "__main__":
    main()
