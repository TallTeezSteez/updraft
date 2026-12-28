"""Fine-tune Whisper large-v3-turbo on your clips with LoRA (small adapter, fits the 4080 easily), then merge it
into a full model so whisper.cpp can use it. Works with the app you have today: the result is a normal ggml file.

    python training\\finetune_whisper.py --run w1
    then: training\\export_whisper_ggml.ps1 -Run w1

Why LoRA: full fine-tuning turbo (0.8B) needs more than 16 GB with Adam. LoRA on the attention layers trains
~1–2% of the weights, keeps the stock behaviour for everything else, and is the standard way to adapt Whisper.
Output: training\\runs\\<run>\\whisper-merged\\ (HF format) + metrics.json.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import TRAIN_DIR, read_jsonl, wer  # noqa: E402

BASE = "openai/whisper-large-v3-turbo"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", required=True)
    ap.add_argument("--epochs", type=int, default=4)
    ap.add_argument("--lr", type=float, default=1e-4)
    ap.add_argument("--batch", type=int, default=8)
    ap.add_argument("--accumulate", type=int, default=2)
    ap.add_argument("--rank", type=int, default=32)
    ap.add_argument("--manifests", default=str(TRAIN_DIR / "manifests"))
    args = ap.parse_args()

    import librosa
    import torch
    from datasets import Dataset
    from peft import LoraConfig, get_peft_model
    from transformers import (Seq2SeqTrainer, Seq2SeqTrainingArguments, WhisperForConditionalGeneration, WhisperProcessor)

    man = Path(args.manifests)
    rows = read_jsonl(man / "train.jsonl")
    val_rows = read_jsonl(man / "val.jsonl")
    if not rows:
        raise SystemExit("No manifest. Run build_manifest.py first.")
    run_dir = TRAIN_DIR / "runs" / args.run
    run_dir.mkdir(parents=True, exist_ok=True)

    processor = WhisperProcessor.from_pretrained(BASE, language="english", task="transcribe")
    model = WhisperForConditionalGeneration.from_pretrained(BASE, torch_dtype=torch.float32).cuda()
    model.generation_config.language = "english"
    model.generation_config.task = "transcribe"
    model.generation_config.forced_decoder_ids = None
    model.config.use_cache = False
    lora = LoraConfig(r=args.rank, lora_alpha=2 * args.rank, lora_dropout=0.05, target_modules=["q_proj", "k_proj", "v_proj", "out_proj", "fc1", "fc2"])
    model = get_peft_model(model, lora)
    model.print_trainable_parameters()

    def prep(ex):
        audio, _ = librosa.load(ex["audio_filepath"], sr=16000)
        feats = processor.feature_extractor(audio, sampling_rate=16000).input_features[0]
        labels = processor.tokenizer(ex["text"]).input_ids
        return {"input_features": feats, "labels": labels}

    train_ds = Dataset.from_list(rows).map(prep, remove_columns=list(rows[0].keys()))
    val_ds = Dataset.from_list(val_rows).map(prep, remove_columns=list(val_rows[0].keys())) if val_rows else None

    class Collator:
        def __call__(self, feats):
            x = processor.feature_extractor.pad([{"input_features": f["input_features"]} for f in feats], return_tensors="pt")
            y = processor.tokenizer.pad([{"input_ids": f["labels"]} for f in feats], return_tensors="pt")
            labels = y["input_ids"].masked_fill(y["attention_mask"].ne(1), -100)
            if (labels[:, 0] == processor.tokenizer.bos_token_id).all():
                labels = labels[:, 1:]
            x["labels"] = labels
            return x

    targs = Seq2SeqTrainingArguments(
        output_dir=str(run_dir / "hf"), per_device_train_batch_size=args.batch, per_device_eval_batch_size=args.batch,
        gradient_accumulation_steps=args.accumulate, learning_rate=args.lr, warmup_ratio=0.1, num_train_epochs=args.epochs,
        bf16=True, logging_steps=20, eval_strategy="epoch" if val_ds else "no", save_strategy="epoch", save_total_limit=1,
        load_best_model_at_end=bool(val_ds), metric_for_best_model="eval_loss", greater_is_better=False,
        remove_unused_columns=False, label_names=["labels"], report_to=[], dataloader_num_workers=2,
    )
    trainer = Seq2SeqTrainer(model=model, args=targs, train_dataset=train_ds, eval_dataset=val_ds, data_collator=Collator(), processing_class=processor.feature_extractor)
    t0 = time.time()
    trainer.train()
    mins = (time.time() - t0) / 60

    merged = model.merge_and_unload()
    out = run_dir / "whisper-merged"
    merged.save_pretrained(str(out), safe_serialization=True)
    processor.save_pretrained(str(out))

    # A quick val word-error number with the merged model (greedy), so the run has a score before the bench.
    val_wer = None
    if val_rows:
        merged = merged.cuda().eval().half()
        errs = words = 0
        for r in val_rows[:200]:
            audio, _ = librosa.load(r["audio_filepath"], sr=16000)
            feats = processor.feature_extractor(audio, sampling_rate=16000, return_tensors="pt").input_features.cuda().half()
            with torch.no_grad():
                ids = merged.generate(feats, language="en", task="transcribe", max_new_tokens=200)
            hyp = processor.tokenizer.batch_decode(ids, skip_special_tokens=True)[0]
            e, n = wer(r["text"], hyp)
            errs += e
            words += n
        val_wer = round(errs / max(words, 1), 4)
    (run_dir / "metrics.json").write_text(json.dumps({"run": args.run, "base": BASE, "lora_rank": args.rank, "epochs": args.epochs,
                                                      "lr": args.lr, "val_wer": val_wer, "minutes": round(mins, 1)}, indent=1))
    print(f"Saved {out} ({mins:.0f} min, val word errors {val_wer}). Next: training\\export_whisper_ggml.ps1 -Run {args.run}")


if __name__ == "__main__":
    main()
