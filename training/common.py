"""Shared bits for the voice-tuning scripts: folders, text normalizing, WER, manifest I/O.

Nothing in here needs a GPU or NeMo, so capture and review stay light.
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

HOME = Path(os.environ.get("USERPROFILE") or Path.home())


def pick_folder(new: Path, old: Path) -> Path:
    """The new folder if it's there; else the old one if it's there (the app hasn't moved it yet); else the new one."""
    if new.exists():
        return new
    if old.exists():
        return old
    return new


# Same rule as the app (src/main/folder-rule.ts). ~/.updraft being there proves nothing (it holds the release key
# on a computer that makes releases), so each piece is picked on its own.
OLD_DOT = HOME / ".wisper-clone"
NEW_DOT = HOME / ".updraft"


def dot_piece(name: str) -> Path:
    """One piece of ~/.updraft ("capture", "training"), or of ~/.wisper-clone if that piece hasn't moved yet.
    An empty new piece doesn't count while the old one is there."""
    new, old = NEW_DOT / name, OLD_DOT / name
    if new.exists() and not (old.exists() and new.is_dir() and not any(new.iterdir())):
        return new
    if old.exists():
        return old
    return new


CAPTURE_DIR = dot_piece("capture")
TRAIN_DIR = dot_piece("training")
MODELS_DIR = CAPTURE_DIR / "models"
CLIPS_DIR = CAPTURE_DIR / "clips"
INDEX_FILE = CAPTURE_DIR / "index.jsonl"          # one line per kept clip
LABELS_FILE = CAPTURE_DIR / "labels.jsonl"        # one line per labeled clip (accepted or reviewed)
ENROLL_FILE = CAPTURE_DIR / "enrollment.json"     # your voice print (a list of numbers, not audio)

SPEAKER_MODEL = MODELS_DIR / "wespeaker_en_voxceleb_CAM++.onnx"
SPEAKER_MODEL_URL = (
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/"
    "wespeaker_en_voxceleb_CAM++.onnx"
)


# Files and folders only Updraft itself puts in its app data folder. Must match APP_DATA_MARKERS in
# src/main/folder-rule.ts (src/test/data-folders.test.ts checks it).
APP_DATA_MARKERS = ("settings.json", "history", "clipboard", "voice-test", "models-setup.json", "mac-dictation-key.json")


def pick_app_data(new: Path, old: Path) -> Path:
    """The new folder once it holds Updraft's own files; the old one while it's still there; else the new one."""
    if any((new / name).exists() for name in APP_DATA_MARKERS):
        return new
    if old.exists():
        return old
    return new


def app_data_dir() -> Path:
    """The app's data folder (settings, voice-test). Windows: %APPDATA%\\updraft; Mac: Application Support."""
    if sys.platform == "win32":
        base = Path(os.environ["APPDATA"])
    elif sys.platform == "darwin":
        base = HOME / "Library" / "Application Support"
    else:
        base = HOME / ".config"
    return pick_app_data(base / "updraft", base / "wisper-clone")


def follow_move(p: str) -> str:
    """A clip path saved before ~/.wisper-clone became ~/.updraft: the new place once the clip is there."""
    old = str(OLD_DOT)
    if not (p == old or p.startswith(old + os.sep) or p.startswith(old + "/")):
        return p
    moved = str(NEW_DOT) + p[len(old):]
    if os.path.exists(p):
        return p
    if os.path.exists(moved):
        return moved
    return moved if not OLD_DOT.exists() and NEW_DOT.exists() else p


def voice_test_dir() -> Path:
    return app_data_dir() / "voice-test"


def ensure_dirs() -> None:
    for d in (CAPTURE_DIR, TRAIN_DIR, MODELS_DIR, CLIPS_DIR):
        d.mkdir(parents=True, exist_ok=True)


def read_jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    out = []
    with path.open("r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                row = json.loads(line)
                if isinstance(row, dict):
                    for key in ("path", "audio_filepath"):
                        if isinstance(row.get(key), str):
                            row[key] = follow_move(row[key])
                out.append(row)
    return out


def append_jsonl(path: Path, row: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(row, ensure_ascii=False) + "\n")


def write_jsonl(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    tmp.replace(path)


def latest_labels(path: Path) -> list[dict]:
    """labels.jsonl may hold several rows per clip (re-labeling appends); the last row wins."""
    by_id: dict[str, dict] = {}
    for r in read_jsonl(path):
        by_id[r["id"]] = r
    return list(by_id.values())


# --- text ---------------------------------------------------------------------------------------------------

_PUNCT = re.compile(r"[^\w\s'$%.,:-]")                 # drop punctuation, keep $ % and the marks numbers use
_NUM_MARKS = re.compile(r"(?<!\d)[.,:]|[.,:](?!\d)")      # ...but a . , : counts only between two digits (4,850 6:30 3.5)


def normalize(text: str) -> str:
    """Lower-case, drop punctuation (except inside numbers/model numbers), squeeze spaces. Same spirit as the app's scorer."""
    t = text.lower().replace("’", "'")
    t = _PUNCT.sub(" ", t)
    t = _NUM_MARKS.sub(" ", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t


def wer(ref: str, hyp: str) -> tuple[int, int]:
    """(errors, words) between two normalized strings, by Levenshtein on words."""
    r, h = normalize(ref).split(), normalize(hyp).split()
    if not r:
        return (len(h), 0)
    prev = list(range(len(h) + 1))
    for i, rw in enumerate(r, 1):
        cur = [i] + [0] * len(h)
        for j, hw in enumerate(h, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (rw != hw))
        prev = cur
    return (prev[-1], len(r))


MODEL_NUMBER = re.compile(r"\b(?=[A-Z0-9-]{5,}\b)(?=[A-Z-]*\d)(?=[\d-]*[A-Z])[A-Z0-9-]+\b")  # FTXS18LVJU, DZ6VSA3610, R-410A
NUMBER = re.compile(r"\$?\d[\d,]*(?:\.\d+)?%?")

