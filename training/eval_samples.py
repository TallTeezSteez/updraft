"""Score a model on the Voice Test (the exam), stock vs tuned, by category: like Improvement -> Run the check, but
for models the app can't load yet (a .nemo). For ggml Whisper files use the app's own bench instead.

    python training\\eval_samples.py --run r1                    # stock parakeet v2 vs runs\\r1\\model.nemo
    python training\\eval_samples.py --nemo path\\to\\model.nemo

Prints word errors, names, numbers per category and the worst misses, and writes runs\\<run>\\eval.json
(scores and text only; no audio). Delay here is batch time on the GPU, not the app's release-to-text, so don't
compare it with the bench's p50/p95.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import MODEL_NUMBER, NUMBER, TRAIN_DIR, normalize, voice_test_dir, wer  # noqa: E402


def load_samples() -> list[dict]:
    vt = voice_test_dir()
    f = vt / "samples.json"
    if not f.exists():
        raise SystemExit(f"No Voice Test recordings at {vt}. Record them in Updraft first.")
    out = []
    for s in json.loads(f.read_text(encoding="utf-8")):
        p = vt / "audio" / f"{s['id']}.wav"
        if p.exists():
            out.append({**s, "path": str(p)})
    return out


def names_in(text: str, known: set[str]) -> list[str]:
    toks = [t.strip(".,;:!?") for t in text.split()]
    return [t for t in toks if t.lower() in known or (t[:1].isupper() and len(t) > 2 and not MODEL_NUMBER.fullmatch(t))]


def score(samples: list[dict], hyps: list[str], known_names: set[str]) -> dict:
    by_cat: dict[str, dict] = defaultdict(lambda: {"samples": 0, "words": 0, "errors": 0, "names": 0, "name_errors": 0, "numbers": 0, "number_errors": 0})
    worst = []
    for s, h in zip(samples, hyps):
        e, n = wer(s["text"], h)
        c = by_cat[s["category"]]
        c["samples"] += 1
        c["words"] += n
        c["errors"] += e
        hn = normalize(h)
        for name in names_in(s["text"], known_names):
            c["names"] += 1
            c["name_errors"] += name.lower() not in hn.split()
        for num in NUMBER.findall(s["text"]) + MODEL_NUMBER.findall(s["text"]):
            c["numbers"] += 1
            c["number_errors"] += normalize(num) not in hn
        worst.append((e / max(n, 1), s["text"], h, s["category"]))
    worst.sort(reverse=True)
    total = {"samples": 0, "words": 0, "errors": 0, "names": 0, "name_errors": 0, "numbers": 0, "number_errors": 0}
    for c in by_cat.values():
        for k in total:
            total[k] += c[k]
    return {"total": total, "by_category": dict(by_cat), "worst": [{"wer": round(w, 2), "said": a, "heard": b, "category": cat} for w, a, b, cat in worst[:15]]}


def run_model(nemo_path: str | None, samples: list[dict]) -> tuple[list[str], float]:
    import nemo.collections.asr as nemo_asr

    if nemo_path:
        m = nemo_asr.models.ASRModel.restore_from(nemo_path, map_location="cuda").eval()
    else:
        m = nemo_asr.models.ASRModel.from_pretrained("nvidia/parakeet-tdt-0.6b-v2", map_location="cuda").eval()
    paths = [s["path"] for s in samples]
    m.transcribe(paths[:2], verbose=False)  # warm-up
    t0 = time.time()
    out = m.transcribe(paths, batch_size=8, verbose=False)
    if isinstance(out, tuple):
        out = out[0]
    secs = time.time() - t0
    return ([o.text if hasattr(o, "text") else str(o) for o in out], secs)


def fmt(r: dict) -> str:
    t = r["total"]
    lines = [f"  words {t['words']}  word errors {100 * t['errors'] / max(t['words'], 1):.2f}%  names missed {t['name_errors']}/{t['names']}  numbers missed {t['number_errors']}/{t['numbers']}"]
    for cat, c in sorted(r["by_category"].items()):
        lines.append(f"    {cat:12s} {100 * c['errors'] / max(c['words'], 1):5.1f}%  names {c['name_errors']}/{c['names']}  numbers {c['number_errors']}/{c['numbers']}  ({c['samples']} clips)")
    return "\n".join(lines)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run")
    ap.add_argument("--nemo")
    ap.add_argument("--no-stock", action="store_true", help="skip the stock run (use a saved one)")
    args = ap.parse_args()
    tuned = args.nemo or (str(TRAIN_DIR / "runs" / args.run / "model.nemo") if args.run else None)
    if not tuned:
        raise SystemExit("Give --run or --nemo.")
    samples = load_samples()
    names_file = voice_test_dir() / "state.json"
    known = set()
    if names_file.exists():
        try:
            known = {n.lower() for n in json.loads(names_file.read_text(encoding="utf-8")).get("names", [])}
        except Exception:
            pass
    print(f"{len(samples)} Voice Test clips")

    result = {"samples": len(samples)}
    stock_file = TRAIN_DIR / "eval-stock-parakeet-v2.json"
    if not args.no_stock or not stock_file.exists():
        hyps, secs = run_model(None, samples)
        result["stock"] = {**score(samples, hyps, known), "gpu_seconds": round(secs, 2)}
        stock_file.write_text(json.dumps(result["stock"], indent=1))
    else:
        result["stock"] = json.loads(stock_file.read_text())
    hyps, secs = run_model(tuned, samples)
    result["tuned"] = {**score(samples, hyps, known), "gpu_seconds": round(secs, 2), "model": tuned}

    print("\nSTOCK parakeet-tdt-0.6b-v2\n" + fmt(result["stock"]))
    print(f"\nTUNED {tuned}\n" + fmt(result["tuned"]))
    print("\nWorst misses (tuned):")
    for w in result["tuned"]["worst"][:8]:
        print(f"  [{w['category']}] said: {w['said']}\n            heard: {w['heard']}")
    s, t = result["stock"]["total"], result["tuned"]["total"]
    ds = 100 * (t["errors"] / max(t["words"], 1) - s["errors"] / max(s["words"], 1))
    verdict = "looks like a WIN: run the bench" if ds <= -0.3 and t["name_errors"] <= s["name_errors"] and t["number_errors"] <= s["number_errors"] else "no clear win: more data or a different recipe"
    print(f"\nWord errors changed by {ds:+.2f} points. {verdict}")
    out = Path(tuned).parent / "eval.json"
    out.write_text(json.dumps(result, indent=1))
    print(f"Saved {out}")


if __name__ == "__main__":
    main()
