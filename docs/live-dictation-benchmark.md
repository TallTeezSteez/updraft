# Live dictation: which speech engine (test, 2026-11-04)

Goal: show words while you talk, on your RTX 4080 PC, and still work without NVIDIA. The text that is **pasted**
still comes from today's Whisper → cleanup → paste flow when you let go; this test is only about the preview.

## Result

**Chosen: NVIDIA Nemotron Speech Streaming (English, 0.6B, 560 ms chunks), run through ONNX Runtime with
[parakeet-rs](https://github.com/altunenes/parakeet-rs) on CUDA 13.** On the RTX 4080:

- Words show up a median **~300–370 ms** after they're said (90% within ~610–700 ms). Measured on recorded test
  audio fed at real speed.
- **0% word errors** on all three test sets, and the words on screen when you let go already matched the final
  text. It never rewrote a word.
- About **0.1 CPU core**, **~3.4 GB of GPU memory**, **~0.95 GB of RAM**. One 560 ms chunk takes 22–26 ms on the GPU.

**Without NVIDIA:** the same model on the CPU (through parakeet-rs, with ONNX Runtime's busy-waiting turned off) kept
up on this i9-14900K: median **~360–440 ms**, **0.55–0.65 CPU cores**, 2.5 GB RAM. The app only uses it when a
quick self-test at start-up shows the CPU keeps up. Otherwise it uses **overlapping Whisper pieces** with
`base.en`: median ~0.9–1.1 s, about 2.5–2.7 cores.

Why not the others:
- **sherpa-onnx's NVIDIA path works, but doesn't help.** Its Nemotron packages are int8 only, and ONNX Runtime's
  CUDA provider can't run int8 layers, so they bounce back to the CPU. It was *slower* than its own CPU mode:
  469 ms median and 2.3 cores, versus 375 ms on the CPU.
- **sherpa-onnx on the CPU** was accurate (0–0.6% errors) but used 2.1 cores with 2 threads and 5.7 with 4.
  ONNX Runtime busy-waits between chunks, and sherpa's API has no switch for it.
- **Overlapping Whisper pieces on the GPU** (large-v3-turbo every 500 ms) showed words ~130–170 ms sooner on
  short clean clips: 168 ms median versus 299 ms.
  - But it costs **~8× the CPU** (0.9 cores) and sometimes rewrites words (2 of 43 updates on real voices).
  - It needs a request every half second for the whole dictation.
  - Nemotron didn't fail, so it was kept; Whisper pieces are the fallback.
- **Parakeet TDT 0.6B v2** (the best Parakeet, not a streaming model, re-run on the growing audio every 500 ms)
  was accurate and quick (252 ms median), but used **7.3 CPU cores**, and its cost grows with every second you talk.

## What was measured

- **Audio** (nothing was played aloud; all files were written straight to disk):
  - **Synthetic:** 12 dictation-style clips (113 s), made with Windows' offline voices (David and Zira) at three
    speaking rates.
  - **Real voices:** 2 human recordings (23 s, read-aloud audiobook speech) that come with the sherpa-onnx
    Nemotron package.
  - **Long:** one 65 s dictation joined from six clips, to catch engines that slow down as you keep talking.
- **Real time:** each engine got the audio in 100 ms frames at real speed, as the app's recorder sends it, and
  every change to the live text was timestamped.
- **Word delay:** for each word, the time from the moment it was spoken (word timings from Parakeet TDT on the
  whole clip) to the first moment it appeared correctly on screen.
- **Errors:** word error rate of the final live text, and of the text on screen at the moment of release.
  Lower case, punctuation removed, numbers as words.
- **CPU:** process CPU time ÷ wall time, during the run only. "Cores busy" means 1.0 is one full core; this PC
  has 32 threads.
- **Memory:** peak working set. GPU memory is the GPU's total in use minus its idle baseline, because Windows
  doesn't report it per process.
- **Hardware:** RTX 4080 16 GB (driver 621), i9-14900K, Windows 11.

### Synthetic voices (12 clips, 113 s)

| Engine | Errors (final) | Errors (on screen at release) | Word delay median / 90% | First word | CPU cores | RAM | GPU mem |
|---|---|---|---|---|---|---|---|
| **Nemotron, parakeet-rs, CUDA** | 0.0% | 0.0% | **299 / 609 ms** | 388 ms | **0.11** | 955 MB | ~3.4 GB |
| Nemotron, parakeet-rs, CPU 4 threads | 0.0% | 0.0% | 355 / 651 ms | 457 ms | 0.65 | 2.5 GB | – |
| Nemotron int8, sherpa-onnx, CPU 2 threads | 0.6% | 0.6% | 375 / 672 ms | 565 ms | 2.11 | 752 MB | – |
| Nemotron int8, sherpa-onnx, CPU 4 threads | 0.6% | 0.6% | 362 / 664 ms | 541 ms | 5.73 | 752 MB | – |
| Nemotron int8 160 ms, sherpa-onnx, CPU 4 threads | 0.6% | 0.6% | 215 / 412 ms | 443 ms | 8.33 | 758 MB | – |
| Nemotron int8, sherpa-onnx, CUDA | 0.6% | 0.6% | 469 / 759 ms | 692 ms | 2.33 | 1.2 GB | ~0.4 GB |
| Whisper large-v3-turbo pieces, CUDA, every 500 ms | 0.0% | 0.0% | 168 / 458 ms | 317 ms | 0.86 | 500 MB | ~1.1 GB |
| Whisper base.en pieces, CPU, every 1 s | 0.0% | 0.0% | 911 / 1389 ms | 1258 ms | 2.49 | 268 MB | – |
| Parakeet TDT 0.6B v2, re-run every 500 ms, CPU | 0.0% | 0.0% | 252 / 606 ms | 304 ms | 7.30 | 906 MB | – |
| *Today's flow: Whisper turbo once, on release* | 0.0% | – | – | – | 0.07 | 498 MB | ~1.1 GB |

Today's flow takes **356 ms** (median) from release to final text with large-v3-turbo on the GPU, and 622 ms with
base.en on the CPU. Live dictation doesn't change this: the final text is still made the same way.

### Real voices (2 clips, 23 s)

| Engine | Errors | Word delay median / 90% | First word | CPU cores |
|---|---|---|---|---|
| **Nemotron, parakeet-rs, CUDA** | 0.0% | 371 / 698 ms | 515 ms | 0.09 |
| Nemotron, parakeet-rs, CPU (rerun) | 0.0% | 436 / 747 ms | 632 ms | 0.55 |
| Nemotron int8, sherpa-onnx, CPU (rerun) | 0.0% | 435 / 774 ms | 675 ms | 2.18 |
| Whisper turbo pieces, CUDA | 4.5% | 339 / 573 ms | 654 ms | 0.92 |
| Whisper base.en pieces, CPU | 4.5% (6.1% on screen at release) | 1070 / 1642 ms | 841 ms | 2.64 |
| *Whisper turbo once, on release* | 4.5% | – | – | 0.06 |

(Whisper's 4.5% is the same in its final text: it spells "for ever" and "dishonoured" differently from the reference.)

### Long dictation (65 s)

| Engine | Errors | Word delay median / 90% | CPU cores |
|---|---|---|---|
| **Nemotron, parakeet-rs, CUDA** | 0.0% | 350 / 696 ms | 0.06 |
| Nemotron, parakeet-rs, CPU (rerun) | 0.0% | 357 / 683 ms | 0.54 |
| Nemotron int8, sherpa-onnx, CPU (rerun) | 0.0% | 397 / 779 ms | 2.09 |
| Whisper turbo pieces, CUDA | 0.0% | 202 / 545 ms | 0.97 |
| Whisper turbo, re-reading all audio every 500 ms, CUDA | 0.0% | 356 / 704 ms | 1.52 (grows as you talk) |
| Whisper base.en pieces, CPU | 1.2% | 924 / 1501 ms | 2.72 |

**A busy PC:** in one 4-minute stretch, four CPU Nemotron runs (both libraries, real-voice and long sets) fell
2–5 s behind while something else on the PC was using the CPU. I couldn't tell what. They kept up every time they
were repeated, and the GPU runs never fell behind. So on a CPU-only PC under load, the preview can lag; what's
pasted is unaffected.

## Licenses checked

| Part | License | Notes |
|---|---|---|
| Nemotron Speech Streaming en 0.6B (NVIDIA) | NVIDIA Open Model License | Commercial use allowed, with attribution. setup:live writes the notice next to the model. |
| ONNX export used (huggingface.co/altunenes/parakeet-rs) | none stated by that repo | NVIDIA's weights, converted; still under NVIDIA's license. Pinned to commit 664cc742 and checked by SHA-256. A third-party conversion: worth knowing. |
| sherpa-onnx (k2-fsa) | Apache-2.0 | Its Nemotron int8 packages are NVIDIA's weights too. Tested, not used. |
| parakeet-rs | MIT or Apache-2.0 | Used in `live-engine/`. |
| ort (ONNX Runtime for Rust) and ONNX Runtime | MIT or Apache-2.0 / MIT | Linked into live-engine.exe. |
| Parakeet TDT 0.6B v2 (NVIDIA) | CC-BY-4.0 | Tested, not used. |
| whisper.cpp and Whisper models | MIT | Already used by the app. |
| NVIDIA CUDA 13 runtime, cuBLAS, cuFFT, NVRTC, cuDNN 9 | NVIDIA's EULAs (redistributable runtime libraries) | Downloaded on your PC by setup:live from NVIDIA's own PyPI packages, not shipped in the repo. |

FluidVoice was used for ideas only; none of its code is here.
