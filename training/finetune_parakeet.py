"""Fine-tune NVIDIA Parakeet TDT 0.6B v2 on your clips. One run, one folder, one .nemo at the end.

    python training\\finetune_parakeet.py --run r1
    python training\\finetune_parakeet.py --run r2 --epochs 10 --lr 2e-5 --freeze-encoder   # tiny data (< 1 h)

Recipe (from the best public one-speaker dictation tune, "Fritter", scaled to a 16 GB card):
  full fine-tune, AdamW, lr 3e-5, cosine with 10% warmup, bf16, batch 16 as 8 x 2 accumulation, 20 epochs,
  best checkpoint by val word errors. ~30–60 minutes on the 4080 for 3–5 hours of audio.
Keeps the stock tokenizer (English): no new vocab, so nothing about the output format changes.

Output: training\\runs\\<run>\\model.nemo (+ metrics.json). Export it with export_parakeet_onnx.py.
License: Parakeet TDT 0.6B v2 is CC-BY-4.0; the tune carries the same license and attribution.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import TRAIN_DIR  # noqa: E402

BASE = "nvidia/parakeet-tdt-0.6b-v2"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", required=True, help="a short name, e.g. r1")
    ap.add_argument("--base", default=BASE, help="HF id or a local .nemo to start from. Retrains start from stock, with all data (not tune-on-tune)")
    ap.add_argument("--epochs", type=int, default=20)
    ap.add_argument("--lr", type=float, default=3e-5)
    ap.add_argument("--batch", type=int, default=8)
    ap.add_argument("--accumulate", type=int, default=2)
    ap.add_argument("--freeze-encoder", action="store_true", help="train only the decoder/joint: safer with very little data")
    ap.add_argument("--manifests", default=str(TRAIN_DIR / "manifests"))
    args = ap.parse_args()

    import lightning.pytorch as pl
    import nemo.collections.asr as nemo_asr
    import torch
    from omegaconf import open_dict

    man = Path(args.manifests)
    train_m, val_m = man / "train.jsonl", man / "val.jsonl"
    if not train_m.exists():
        raise SystemExit(f"No manifest at {train_m}. Run build_manifest.py first.")
    run_dir = TRAIN_DIR / "runs" / args.run
    run_dir.mkdir(parents=True, exist_ok=True)
    if not torch.cuda.is_available():
        raise SystemExit("No CUDA GPU seen. This needs the 4080 (or WSL2 with the NVIDIA driver).")
    torch.set_float32_matmul_precision("high")

    print(f"Loading {args.base} ...")
    if args.base.endswith(".nemo"):
        model = nemo_asr.models.ASRModel.restore_from(args.base, map_location="cuda")
    else:
        model = nemo_asr.models.ASRModel.from_pretrained(args.base, map_location="cuda")

    ckpt = pl.callbacks.ModelCheckpoint(dirpath=str(run_dir / "ckpt"), monitor="val_wer", mode="min", save_top_k=1, filename="best-{epoch}-{val_wer:.4f}")
    trainer = pl.Trainer(
        accelerator="gpu", devices=1, precision="bf16-mixed", max_epochs=args.epochs,
        accumulate_grad_batches=args.accumulate, gradient_clip_val=1.0, log_every_n_steps=20,
        callbacks=[ckpt], logger=False, enable_progress_bar=True, check_val_every_n_epoch=1,
    )
    model.set_trainer(trainer)

    with open_dict(model.cfg):
        model.cfg.train_ds.manifest_filepath = str(train_m)
        model.cfg.train_ds.batch_size = args.batch
        model.cfg.train_ds.shuffle = True
        model.cfg.train_ds.max_duration = 20.5
        model.cfg.train_ds.min_duration = 0.5
        model.cfg.train_ds.num_workers = 4
        model.cfg.train_ds.pin_memory = True
        model.cfg.train_ds.is_tarred = False
        model.cfg.validation_ds.manifest_filepath = str(val_m)
        model.cfg.validation_ds.batch_size = args.batch
        model.cfg.validation_ds.shuffle = False
        model.cfg.validation_ds.num_workers = 2
        model.cfg.optim = {
            "name": "adamw", "lr": args.lr, "betas": [0.9, 0.98], "weight_decay": 1e-3,
            "sched": {"name": "CosineAnnealing", "warmup_ratio": 0.1, "min_lr": 1e-6},
        }
    model.setup_training_data(model.cfg.train_ds)
    model.setup_validation_data(model.cfg.validation_ds)
    model.setup_optimization(model.cfg.optim)

    # Memory: fuse loss + WER over small sub-batches so the joint network never holds the whole batch at once.
    model.joint.set_fuse_loss_wer(True, loss=model.loss, metric=model.wer)
    model.joint.set_fused_batch_size(4)
    if args.freeze_encoder:
        model.encoder.freeze()
        print("Encoder frozen: training decoder + joint only.")

    stats = json.loads((man / "stats.json").read_text()) if (man / "stats.json").exists() else {}
    print(f"Training {args.run}: {stats.get('train_minutes', '?')} min train, {stats.get('val_minutes', '?')} min val, {args.epochs} epochs")
    t0 = time.time()
    trainer.fit(model)
    mins = (time.time() - t0) / 60

    best = ckpt.best_model_path
    best_wer = float(ckpt.best_model_score) if ckpt.best_model_score is not None else None
    if best:
        print(f"Best checkpoint {best} (val_wer {best_wer})")
        model = model.__class__.load_from_checkpoint(best, map_location="cuda")
    out = run_dir / "model.nemo"
    model.save_to(str(out))
    metrics = {"run": args.run, "base": args.base, "epochs": args.epochs, "lr": args.lr, "batch": args.batch * args.accumulate,
               "freeze_encoder": args.freeze_encoder, "val_wer": best_wer, "minutes": round(mins, 1), "data": stats}
    (run_dir / "metrics.json").write_text(json.dumps(metrics, indent=1))
    print(f"Saved {out}  ({mins:.0f} min). Next: python training\\export_parakeet_onnx.py --run {args.run}")


if __name__ == "__main__":
    main()
