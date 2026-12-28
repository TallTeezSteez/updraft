"""Turn a tuned .nemo into ONNX files the Rust engine (parakeet-rs / ONNX Runtime) can load, plus an int8 copy for
machines without a GPU (the work PC).

    python training\\export_parakeet_onnx.py --run r1
    -> training\\runs\\r1\\onnx\\  encoder-model.onnx, decoder_joint-model.onnx, vocab.txt, tokenizer.model
       training\\runs\\r1\\onnx-int8\\ (same, weights int8; ~4x smaller, CPU-friendly)

Note for Round 2: parakeet-rs 0.4.x reads the istupakov layout (encoder-model.onnx, decoder_joint-model.onnx,
vocab.txt). If the engine wants different names, rename; the content is the same NeMo export.
"""
from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import TRAIN_DIR  # noqa: E402


def write_vocab(model, out: Path) -> None:
    """vocab.txt: one token per line, in id order, blank last (what the ONNX runtimes for Parakeet expect)."""
    sp = model.tokenizer.tokenizer  # SentencePiece
    toks = [sp.id_to_piece(i) for i in range(sp.get_piece_size())]
    (out / "vocab.txt").write_text("\n".join(toks + ["<blk>"]) + "\n", encoding="utf-8")
    # Also the raw SentencePiece model, for runtimes that take that instead.
    (out / "tokenizer.model").write_bytes(sp.serialized_model_proto())


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", default=None)
    ap.add_argument("--nemo", default=None, help="a .nemo path instead of --run")
    ap.add_argument("--no-int8", action="store_true")
    args = ap.parse_args()

    import nemo.collections.asr as nemo_asr
    import torch

    if not args.nemo and not args.run:
        raise SystemExit("Give --run or --nemo.")
    src = Path(args.nemo) if args.nemo else TRAIN_DIR / "runs" / args.run / "model.nemo"
    if not src.exists():
        raise SystemExit(f"Not found: {src}")
    out = src.parent / "onnx"
    out.mkdir(parents=True, exist_ok=True)

    model = nemo_asr.models.ASRModel.restore_from(str(src), map_location="cpu").eval()
    # Export runs on CPU in fp32: smallest chance of a bad graph. It's a one-off.
    with torch.no_grad():
        model.export(str(out / "model.onnx"), check_trace=False)  # writes encoder-model.onnx + decoder_joint-model.onnx
    write_vocab(model, out)
    files = sorted(p.name for p in out.iterdir())
    print(f"Exported to {out}: {files}")

    if args.no_int8:
        return
    from onnxruntime.quantization import QuantType, quantize_dynamic

    q = src.parent / "onnx-int8"
    q.mkdir(exist_ok=True)
    for name in ("encoder-model.onnx", "decoder_joint-model.onnx"):
        quantize_dynamic(str(out / name), str(q / name), weight_type=QuantType.QInt8, use_external_data_format=(out / name).stat().st_size > 1_900_000_000)
    for name in ("vocab.txt", "tokenizer.model"):
        shutil.copy(out / name, q / name)
    print(f"int8 copy for CPU machines: {q}")


if __name__ == "__main__":
    main()
