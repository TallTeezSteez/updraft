"""Build the training set: NeMo-style JSONL manifests (audio_filepath, duration, text) from the labeled capture
clips, plus an optional slice of public English so the model keeps hearing other voices.

    python training\\build_manifest.py --replay 0.1

Rules:
- Voice Test recordings are the exam. They are NEVER put in train or val. Any capture clip that was moved into the
  Voice Test (mine_jargon.py --exam) is dropped here too.
- 1 in 16 of your clips goes to val (picked by id hash, so it's stable between runs). Val picks the checkpoint; it
  isn't the exam either.
- --replay 0.1 adds about 10% (by minutes) of LibriSpeech-PC (punctuated, cased; CC-BY-4.0). First run downloads it
  (~350 MB for the slice used) into training\\replay\\. Use --replay 0 to skip.

Writes training\\manifests\\train.jsonl, val.jsonl and a stats.json.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import CAPTURE_DIR, INDEX_FILE, LABELS_FILE, TRAIN_DIR, latest_labels, read_jsonl, voice_test_dir, write_jsonl  # noqa: E402

MANIFESTS = TRAIN_DIR / "manifests"
REPLAY_DIR = TRAIN_DIR / "replay"


def exam_ids() -> set[str]:
    ids = {r["id"] for r in read_jsonl(CAPTURE_DIR / "exam-ids.jsonl")}  # picked by mine_jargon.py --exam
    f = voice_test_dir() / "samples.json"
    if not f.exists():
        return ids
    for s in json.loads(f.read_text(encoding="utf-8")):
        sid = str(s.get("id", ""))
        ids.add(sid[len("capture-"):] if sid.startswith("capture-") else sid)
    return ids


def is_val(cid: str) -> bool:
    return int(hashlib.sha1(cid.encode()).hexdigest(), 16) % 16 == 0


def replay_rows(minutes: float) -> list[dict]:
    """A slice of LibriSpeech-PC (train.clean.100) as 16 kHz WAVs, up to `minutes` of audio."""
    if minutes <= 0:
        return []
    import soundfile as sf
    from datasets import load_dataset

    REPLAY_DIR.mkdir(parents=True, exist_ok=True)
    cache = REPLAY_DIR / "manifest.jsonl"
    have = read_jsonl(cache)
    if sum(r["duration"] for r in have) / 60 >= minutes:
        rows, total = [], 0.0
        for r in have:
            if total / 60 >= minutes:
                break
            rows.append(r)
            total += r["duration"]
        return rows
    print(f"Downloading public replay audio ({minutes:.0f} min)...")
    ds = load_dataset("fixie-ai/librispeech_pc", "clean", split="train.100", streaming=True)
    rows, total = [], 0.0
    for i, ex in enumerate(ds):
        if total / 60 >= minutes:
            break
        a = ex["audio"]
        if a["sampling_rate"] != 16000:
            continue
        p = REPLAY_DIR / f"ls-{i:06d}.wav"
        if not p.exists():
            sf.write(p, a["array"], 16000, subtype="PCM_16")
        dur = len(a["array"]) / 16000
        rows.append({"audio_filepath": str(p), "duration": round(dur, 3), "text": ex["text"], "src": "replay"})
        total += dur
    write_jsonl(cache, rows)
    return rows


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--replay", type=float, default=0.1, help="share of public English by minutes (0.1 = 10%)")
    ap.add_argument("--max-seconds", type=float, default=20.5)
    args = ap.parse_args()

    clips = {c["id"]: c for c in read_jsonl(INDEX_FILE)}
    labels = [r for r in latest_labels(LABELS_FILE) if r["status"] in ("accepted", "reviewed") and r.get("text")]
    exam = exam_ids()
    train, val, dropped = [], [], 0
    for r in labels:
        c = clips.get(r["id"])
        if not c or r["id"] in exam or not Path(c["path"]).exists() or c["seconds"] > args.max_seconds:
            dropped += 1
            continue
        row = {"audio_filepath": c["path"], "duration": c["seconds"], "text": r["text"].strip(), "src": r["status"]}
        (val if is_val(r["id"]) else train).append(row)
    if not train:
        raise SystemExit("No training clips. Capture, label and review first.")
    if not val:  # tiny set: hold out the last few so checkpoint picking has something to score
        n = max(1, len(train) // 16)
        val, train = train[-n:], train[:-n]
    my_minutes = sum(r["duration"] for r in train) / 60
    rep = replay_rows(my_minutes * args.replay / max(1 - args.replay, 1e-6))
    train += rep
    MANIFESTS.mkdir(parents=True, exist_ok=True)
    write_jsonl(MANIFESTS / "train.jsonl", train)
    write_jsonl(MANIFESTS / "val.jsonl", val)
    stats = {
        "train_clips": len(train), "train_minutes": round(sum(r["duration"] for r in train) / 60, 1),
        "my_minutes": round(my_minutes, 1), "replay_minutes": round(sum(r["duration"] for r in rep) / 60, 1),
        "val_clips": len(val), "val_minutes": round(sum(r["duration"] for r in val) / 60, 1),
        "reviewed_clips": sum(1 for r in train if r["src"] == "reviewed"), "dropped": dropped, "exam_clips_excluded": len(exam),
    }
    (MANIFESTS / "stats.json").write_text(json.dumps(stats, indent=1))
    print(json.dumps(stats, indent=1))
    if my_minutes < 60:
        print("\nUnder an hour of your voice. It will run, but expect small gains until you have 2–5 hours.")


if __name__ == "__main__":
    main()
