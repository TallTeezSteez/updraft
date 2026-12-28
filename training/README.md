# Updraft voice tuning

Teach the speech models your voice, your mics and your words. Everything runs on the gaming PC (RTX 4080).
Nothing here touches the dictation path. The tuned models get in the same way as any other model: behind a setting,
measured by the bench, kept only if they win (AGENTS.md).

## The loop

```
 1. Updraft: Settings > Dictation > Improvement > Capture my voice (or capture_day.py)
                       mic on all day; keeps only YOUR voice, as short clips       -> ~/.updraft/capture/
 2. pseudo_label.py    two models transcribe each clip; agree = accepted, else review
 3. review.py          play the rest, fix the text (10 min a day is plenty)
 4. mine_jargon.py     finds HVAC terms, model numbers, names -> Dictionary candidates
 5. build_manifest.py  accepted + reviewed clips -> train / val manifests (+ public replay); Voice Test stays out
 6. finetune_parakeet.py  or  finetune_whisper.py       one run, ~1 hour on the 4080
 7. export_parakeet_onnx.py / export_whisper_ggml.ps1    model files an engine can load
 8. eval_samples.py    same scoring as the app's Voice Test, stock vs tuned
 9. npm run bench ...  (Whisper: today. Parakeet: once Round 2 plumbing is in)   -> KEEP or DROP
```

Steps 1–4 can run every day. Steps 5–9 run when there's new data worth a retrain (about every 2–5 hours of new
accepted audio).

## Folders (all outside the repo)

| What | Where |
|---|---|
| Captured clips, index, enrollment | `%USERPROFILE%\.updraft\capture\` |
| Manifests, training runs, checkpoints | `%USERPROFILE%\.updraft\training\` |
| Voice Test recordings (the app's own) | `%APPDATA%\updraft\voice-test\` |
| Tuned Whisper (ggml) | `%USERPROFILE%\.updraft\whisper\ggml-large-v3-turbo-tuned-<run>-q5_0.bin`; the app's model list doesn't show it yet, so it's used through `npm run bench -- --model <path>` until a round puts it behind a setting |
| Tuned Parakeet (ONNX, + int8 copy) | `%USERPROFILE%\.updraft\training\runs\<run>\onnx\` and `onnx-int8\`; loads in the app after Round 2's loader |

Audio and text never go in the repo and never leave the PC. The repo gets scores and timings only.

## One-time setup (gaming PC, PowerShell)

```powershell
cd C:\Users\<you>\Developer\updraft
py -3.11 -m venv .venv-train
.\.venv-train\Scripts\Activate.ps1
pip install --upgrade pip
pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu128
pip install -r training\requirements.txt
```

NeMo on Windows is the part most likely to fight you. If `pip install nemo_toolkit[asr]` fails, use WSL2 (Ubuntu) with
the same commands; the 4080 is visible from WSL2 and the capture folder is at `/mnt/c/Users/<you>/.updraft/`.
Capture and review run fine on Windows either way (they don't need NeMo).

Speaker model for the voice gate (one file, 29 MB): the app's "Download the voice check" button puts it in
`%USERPROFILE%\.updraft\capture\models\`, where these scripts find it too. The app and the scripts make
the same voice print (same method, tested equal) and share `capture\enrollment.json`.

## Day to day

```powershell
# Easiest: in Updraft, Improvement > Capture my voice: download the voice check, teach it your voice, turn it on.
# Same thing from a terminal instead:
python training\capture\capture_enroll.py
python training\capture\capture_day.py --mic "Desk mic"

# evening: label, review, mine words
python training\pseudo_label.py
python training\review.py            # plays each unsure clip; type the fix or Enter to accept
python training\mine_jargon.py       # writes capture\dictionary-candidates.json: open it, delete the junk lines
python training\mine_jargon.py --make-import   # turns what's left into capture\import-<date>.updraft-voice.json
```

Import the words into Updraft: Improvement → Import, pick `capture\import-<date>.updraft-voice.json`. It only adds
Dictionary words (and names); nothing is replaced. Add `--exam 20` to the second command to also move 20 reviewed clips
into the Voice Test as exam material; they're then kept out of training.

## Retrain

```powershell
python training\build_manifest.py --replay 0.1          # 10% public English so it doesn't forget general speech
python training\finetune_parakeet.py --run r1            # ~30–60 min; writes training\runs\r1\
python training\export_parakeet_onnx.py --run r1
python training\eval_samples.py --run r1                 # stock vs tuned on your Voice Test, by category
```

Whisper (works with today's app and bench, PC and Mac):

```powershell
python training\finetune_whisper.py --run w1
training\export_whisper_ggml.ps1 -Run w1                 # -> ggml-large-v3-turbo-tuned-w1-q5_0.bin
npm run bench -- --label tuned-w1 --model <that file> --runs 3 --compare docs\optimization\baseline-gaming-pc.json
```

## Rules that keep it honest
- The Voice Test is the exam. **Never** put Voice Test recordings in the training manifest (`build_manifest.py`
  refuses). If the tuned model has heard the exam, its score means nothing.
- A fine-tune counts as an engine swap: setting, fallback, bench, scoreboard. Same as everything else.
- Keep the stock model. Tuning on one voice makes other voices slightly worse (seen in public one-speaker tunes);
  Meetings keeps using stock.
- Capture, labeling and training all load the CPU or GPU. Stop them before any bench run (same machine, same conditions).
- Labels come from models first and you second. If you don't review, the model learns the teachers' mistakes on
  exactly the words you care about. `review.py` is the cheapest ten minutes in this whole plan.

## Licenses
| Part | License |
|---|---|
| Parakeet TDT 0.6B v2 (and the tune) | CC-BY-4.0 |
| Whisper large-v3 / large-v3-turbo (and the tune) | MIT |
| NVIDIA NeMo | Apache-2.0 |
| Silero VAD | MIT |
| ONNX Runtime (Python) / ONNX Runtime Web (in the app) | MIT |
| kaldi-native-fbank | Apache-2.0 |
| WeSpeaker CAM++ speaker model | CC-BY-4.0 (confirm before shipping) |
| LibriSpeech-PC (replay audio) | CC-BY-4.0 |
| wordfreq | MIT code; its word data is CC-BY-SA-4.0 (used at mining time only, nothing ships) |

## Status
Written Nov 7, 2026 in a cloud session. **Not yet run on a GPU.** First run on the gaming PC will surface
install and version problems; fix them in this folder and note them here.
