"""Give every captured clip a text. Two different models transcribe it; where they agree (after normalizing), the text
is accepted. Where they don't, the clip goes to the review list for you.

    python training\\pseudo_label.py            # labels new clips in capture\\index.jsonl
    python training\\pseudo_label.py --all      # re-label the machine-labeled clips (your reviewed/dropped ones stay)

Teachers (both local, on the 4080):
  A: nvidia/parakeet-tdt-0.6b-v2 (NeMo)          - fast, no word list
  B: openai/whisper-large-v3 (transformers)      - takes your Dictionary words as a prompt
Your Dictionary replacements are applied to both outputs first, so "dakin" -> "Daikin" never counts as a disagreement.

Writes capture\\labels.jsonl: {"id", "text", "status": "accepted"|"review", "a", "b", "wer_ab"}.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import INDEX_FILE, LABELS_FILE, app_data_dir, append_jsonl, latest_labels, normalize, read_jsonl, wer, write_jsonl  # noqa: E402

AGREE_WER = 0.10  # at most 1 word in 10 different -> accepted (B's text wins: it has punctuation and your words)


def load_dictionary() -> tuple[list[str], list[tuple[str, str]]]:
    """Words and replacements from the app's settings.json (never the API key: that field is ignored)."""
    f = app_data_dir() / "settings.json"
    if not f.exists():
        return ([], [])
    s = json.loads(f.read_text(encoding="utf-8"))
    words = [w for w in s.get("vocabulary", []) if isinstance(w, str)]
    reps = [(r["from"], r["to"]) for r in s.get("replacements", []) if isinstance(r, dict) and r.get("from") and r.get("to")]
    return (words, reps)


def apply_replacements(text: str, reps: list[tuple[str, str]]) -> str:
    import re

    for frm, to in reps:
        pat = r"(?<![\w])" + r"[\s,]+".join(re.escape(w) for w in frm.split()) + r"(?![\w])"
        text = re.sub(pat, to, text, flags=re.IGNORECASE)
    return text


class TeacherA:
    name = "parakeet-tdt-0.6b-v2"

    def __init__(self):
        import nemo.collections.asr as nemo_asr

        self.m = nemo_asr.models.ASRModel.from_pretrained("nvidia/parakeet-tdt-0.6b-v2").cuda().eval()

    def transcribe(self, paths: list[str]) -> list[str]:
        out = self.m.transcribe(paths, batch_size=8, verbose=False)
        if isinstance(out, tuple):  # some NeMo versions return (best, all) for transducer models
            out = out[0]
        return [o.text if hasattr(o, "text") else str(o) for o in out]


class TeacherB:
    name = "whisper-large-v3"

    def __init__(self, words: list[str]):
        import torch
        from transformers import pipeline

        self.p = pipeline("automatic-speech-recognition", model="openai/whisper-large-v3", torch_dtype=torch.float16, device="cuda:0")
        self.prompt_ids = None
        if words:
            prompt = "Vocabulary: " + ", ".join(words[:120])
            self.prompt_ids = torch.tensor(self.p.tokenizer.get_prompt_ids(prompt), device="cuda:0")

    def transcribe(self, paths: list[str]) -> list[str]:
        kw = {"language": "en", "task": "transcribe"}
        if self.prompt_ids is not None:
            kw["prompt_ids"] = self.prompt_ids
        import soundfile as sf

        # Arrays, not paths: the pipeline would otherwise need ffmpeg on PATH to read files (often missing on Windows).
        audio = []
        for p in paths:
            data, sr = sf.read(p, dtype="float32")
            audio.append({"raw": data if data.ndim == 1 else data.mean(axis=1), "sampling_rate": sr})
        out = self.p(audio, batch_size=8, generate_kwargs=kw)
        texts = []
        for o in out:
            t = o["text"].strip()
            if t.lower().startswith("vocabulary:"):  # the prompt echoed back: not speech
                t = ""
            texts.append(t)
        return texts


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--batch", type=int, default=32)
    args = ap.parse_args()

    clips = read_jsonl(INDEX_FILE)
    labels = latest_labels(LABELS_FILE)
    if args.all:
        # Re-label the machine-labeled rows only. Anything you reviewed or dropped is yours and stays.
        keep = [r for r in labels if r["status"] in ("reviewed", "dropped")]
        write_jsonl(LABELS_FILE, keep)
        labels = keep
    done = {r["id"] for r in labels}
    todo = [c for c in clips if c["id"] not in done]
    if not todo:
        print("Nothing new to label.")
        return
    words, reps = load_dictionary()
    print(f"{len(todo)} clips to label, {len(words)} Dictionary words, {len(reps)} replacements")
    a, b = TeacherA(), TeacherB(words)

    accepted = review = 0
    for i in range(0, len(todo), args.batch):
        batch = todo[i : i + args.batch]
        paths = [c["path"] for c in batch]
        ta = [apply_replacements(t, reps) for t in a.transcribe(paths)]
        tb = [apply_replacements(t, reps) for t in b.transcribe(paths)]
        for c, x, y in zip(batch, ta, tb):
            errs, n = wer(x, y)
            rate = errs / max(n, 1)
            ok = n > 0 and rate <= AGREE_WER and normalize(y) != ""
            status = "accepted" if ok else "review"
            accepted += ok
            review += not ok
            append_jsonl(LABELS_FILE, {"id": c["id"], "text": y if ok else "", "status": status, "a": x, "b": y, "wer_ab": round(rate, 3)})
        print(f"  {min(i + args.batch, len(todo))}/{len(todo)}  accepted {accepted}  review {review}", end="\r")
    print(f"\nDone. Accepted {accepted}, {review} need your review (python training\\review.py).")


if __name__ == "__main__":
    main()
