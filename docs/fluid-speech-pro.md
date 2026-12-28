# Fluid Speech Pro: a faster engine for the pasted text

**Off by default.** Settings › Speaking › Speech engine: "Whisper (default)" or "Fluid Speech Pro (faster, new)".
Setting key: `speechEngine`, `'whisper'` (default) or `'parakeet'`.

## What it is
- A Parakeet TDT speech model (FastConformer, 0.63B), run by the live engine program (`live-engine --final`) through
  parakeet-rs 0.5.0 and ONNX Runtime. CUDA on a PC with an NVIDIA card and the NVIDIA speed files, CPU otherwise.
- Whisper stays loaded the whole time. It is the way back.
- Your Dictionary words are boosted inside the model ("hotwords") instead of being Whisper's prompt.

## When Whisper still does it
Each of these sends that one dictation to Whisper, and the log says why (never the words):

| Case | Why |
|---|---|
| Not downloaded (Speech Models page) | Nothing to run |
| Still loading, or not started yet | A dictation never waits for it |
| It failed to start | Tried again after 60 s, in the background |
| Longer than 30 s | The model card says it was tested up to 30 s. No splitting (simplest and safe) |
| Language is "Detect automatically", Japanese or Chinese | It knows 25 European languages only |
| It answered with an error | That dictation goes to Whisper |
| It crashed, or took over 15 s | That dictation goes to the already-loaded Whisper at once (no reload wait); Fluid restarts in the background for the next one |

## The model and its license
| | |
|---|---|
| Name | Fluid Speech Pro by FluidVoice (ONNX, int8) |
| Source | huggingface.co/FluidVoice-Labs/fluid-speech-pro-onnx, pinned to commit `fa588e9f` |
| Size | 801 MB |
| License | CC BY 4.0. Credit: "Fluid Speech Pro by FluidVoice. Built on NVIDIA Parakeet TDT 0.6B v3 and Moondream Parakeet Ultra." |
| Built on | NVIDIA Parakeet TDT 0.6B v3 (CC BY 4.0), Moondream Parakeet Ultra (CC BY 4.0) |
| Languages | 25 European: bg, hr, cs, da, nl, en, et, fi, fr, de, el, hu, it, lv, lt, mt, pl, pt, ro, sk, sl, es, sv, ru, uk |
| Where | `~\.updraft\live\fluid-speech-pro-onnx` (with LICENSE, NOTICE and LICENSE-NOTICE.txt) |

It is downloaded by you, on your computer. It is never in the installer or the repo. CC BY 4.0 allows any use,
paid or not, as long as the credit is given: it is in the notice file and in Settings › About › Credits.
parakeet-rs is MIT OR Apache-2.0.

Every file is SHA-256 pinned in `src/main/models/catalog.ts` and `scripts/setup-live.mjs` (`--fluid`).

## How to measure it
- Engine bench: `npm run bench -- --setting speechEngine=parakeet` (Fluid alone, no Whisper fallback, so failures
  show). Needs `npm run build:live` and `npm run setup:live -- --fluid`.
- Dictation Guard: switch `speechEngine` to `parakeet` in settings.json (or Settings) and measure as usual.

## Not checked yet
- Built and type-checked on Linux only; the Windows build is checked by the Windows live-engine check.
- Not run on real audio yet. Fluid has no voice detection like Whisper's: watch the noise-only clips.
- The int8 weights use ONNX Runtime's `MatMulNBits`; how fast that is on CUDA is a bench question.
