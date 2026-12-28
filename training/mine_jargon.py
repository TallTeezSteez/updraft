"""Find the words worth teaching: HVAC terms, model numbers, brand names, people, streets. Two steps:

  1. python training\\mine_jargon.py                 looks at every labeled clip, writes capture\\dictionary-candidates.json
                                                     (counts, example sentences). Open it and delete the junk lines.
  2. python training\\mine_jargon.py --make-import   turns what's left into capture\\import-<date>.updraft-voice.json,
                                                     which Updraft's Improvement -> Import accepts (words only).

Nothing is added to Updraft until you import the file, and the import only adds. Add --exam N to step 2 to also move
N random reviewed clips into the Voice Test (the exam); they're then kept out of training by build_manifest.py.
"""
from __future__ import annotations

import argparse
import base64
import json
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import CAPTURE_DIR, INDEX_FILE, LABELS_FILE, MODEL_NUMBER, append_jsonl, latest_labels, read_jsonl  # noqa: E402

STOP = {"i", "the", "a", "an", "and", "or", "to", "of", "in", "on", "for", "it", "is", "that", "this", "we", "you"}
WORD = re.compile(r"[A-Za-z][A-Za-z'&.-]*[A-Za-z]|[A-Za-z]")


def rarity(word: str) -> float:
    """0 = everyday word, higher = rarer. Uses wordfreq's zipf scale (7 = 'the', 3 = rare, 0 = unseen)."""
    from wordfreq import zipf_frequency

    return max(0.0, 5.0 - zipf_frequency(word.lower(), "en"))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--min-count", type=int, default=2)
    ap.add_argument("--min-rarity", type=float, default=2.0, help="2.0 = words rarer than about 1 in a million")
    ap.add_argument("--make-import", action="store_true", help="step 2: build the import file from the edited candidates")
    ap.add_argument("--exam", type=int, default=0, help="with --make-import: also move this many random reviewed clips into the Voice Test (the exam)")
    args = ap.parse_args()

    labels = [r for r in latest_labels(LABELS_FILE) if r["status"] in ("accepted", "reviewed") and r.get("text")]
    if not labels:
        raise SystemExit("No labeled clips yet. Run pseudo_label.py and review.py first.")
    cand_file = CAPTURE_DIR / "dictionary-candidates.json"
    if args.make_import:
        if not cand_file.exists():
            raise SystemExit("Run mine_jargon.py without --make-import first, then delete the junk from dictionary-candidates.json.")
        write_import(json.loads(cand_file.read_text(encoding="utf-8")), labels, args.exam)
        return
    counts: Counter[str] = Counter()
    seen_as: dict[str, Counter[str]] = defaultdict(Counter)
    examples: dict[str, list[str]] = defaultdict(list)
    for r in labels:
        text = r["text"]
        for m in MODEL_NUMBER.findall(text):
            key = m.upper()
            counts[key] += 1
            seen_as[key][m] += 1
            if len(examples[key]) < 2:
                examples[key].append(text)
        plain = MODEL_NUMBER.sub(" ", text)  # don't mine pieces of model numbers (FTXS, LVJU)
        for m in WORD.findall(plain):
            low = m.lower()
            if low in STOP or len(low) < 3 or rarity(low) < args.min_rarity:
                continue
            counts[low] += 1
            seen_as[low][m] += 1
            if len(examples[low]) < 2:
                examples[low].append(text)

    cands = []
    for key, n in counts.most_common():
        if n < args.min_count:
            continue
        spelling, _ = seen_as[key].most_common(1)[0]
        kind = "model number" if MODEL_NUMBER.fullmatch(spelling) else ("name" if spelling[0].isupper() else "term")
        cands.append({"word": spelling, "kind": kind, "count": n, "rarity": round(rarity(key), 2), "examples": examples[key]})
    cand_file.write_text(json.dumps(cands, indent=1, ensure_ascii=False), encoding="utf-8")
    print(f"{len(cands)} candidates -> {cand_file}")
    for c in cands[:30]:
        print(f"  {c['count']:3d}  {c['kind']:12s} {c['word']}")
    print("\nDelete the junk lines from that file, then run again with --make-import.")


def write_import(cands: list[dict], labels: list[dict], exam: int) -> None:
    """The import file: the words, plus (only with exam > 0) some reviewed clips as Voice Test samples. Reviewed clips
    are the best training data, so by default they stay in training; the ones moved to the exam are recorded in
    capture\\exam-ids.jsonl so build_manifest.py keeps them out of training from now on."""
    paths = {c["id"]: c for c in read_jsonl(INDEX_FILE)}
    already = {r["id"] for r in read_jsonl(CAPTURE_DIR / "exam-ids.jsonl")}
    samples = []
    if exam:
        import random

        pool = [r for r in labels if r["status"] == "reviewed" and r["id"] not in already]
        for r in random.sample(pool, min(exam, len(pool))):
            c = paths.get(r["id"])
            if not c or not Path(c["path"]).exists():
                continue
            samples.append({
                "id": f"capture-{r['id']}", "text": r["text"], "category": "mistake", "phraseId": None,
                "mic": c["mic"], "place": c["place"], "source": "mistake", "heard": r.get("a", ""),
                "createdAt": c["started_at"], "durationMs": int(c["seconds"] * 1000),
                "wav": base64.b64encode(Path(c["path"]).read_bytes()).decode("ascii"),
            })
            append_jsonl(CAPTURE_DIR / "exam-ids.jsonl", {"id": r["id"], "moved": datetime.now().isoformat(timespec="seconds")})
    imp = {
        "format": "updraft-voice-data", "version": 1, "exportedAt": datetime.now().isoformat(),
        "warning": "Made by training/mine_jargon.py. Contains your voice recordings.",
        "dictionary": {"vocabulary": [c["word"] for c in cands], "replacements": [], "snippets": []},
        "approvedCorrections": [], "names": [c["word"] for c in cands if c["kind"] == "name"], "samples": samples,
    }
    imp_path = CAPTURE_DIR / f"import-{datetime.now().strftime('%Y-%m-%d')}.updraft-voice.json"
    imp_path.write_text(json.dumps(imp), encoding="utf-8")
    print(f"Import file ({len(cands)} words, {len(samples)} reviewed clips) -> {imp_path}")
    print("In Updraft: Improvement -> Import that file. It only adds.")


if __name__ == "__main__":
    main()
