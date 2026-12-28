# The dictation path — one-page map

Read this instead of `ARCHITECTURE.md` when you only need to know *what is on the dictation path* and *where the
time goes*. Builders and the reviewer still read the full `ARCHITECTURE.md` before changing code.

## The path, start to finish
```
 key down ─► helper (hook) ─► main: dictation.ts ─► recorder window (mic, 16 kHz PCM)
          └► gpu-warm.ts wakes the GPU (gpuWarmOnKeyDown, default on)
 key up   ─► stt/engine-switch.ts ─► stt/whisper-server.ts (whisper.cpp, CUDA on the PC) ─► cleanup.ts (optional LLM)
          │   or, with speechEngine 'parakeet' (off by default): stt/parakeet.ts ─► live-engine --final (Fluid Speech Pro)
          ─► Dictionary / text fixes (dictation.ts) ─► helper: clipboard swap + paste ─► overlay pill updates
```
Live dictation (words appear while you talk) is a separate path: `main/live/`, `live-engine/`, `static/live.html` (other
languages can use Nemotron 3.5 with `livePreviewOtherLanguages`, off by default).
Fluid Speech Pro (`speechEngine: 'parakeet'`): any dictation it can't do goes to Whisper, which stays loaded
(`docs/fluid-speech-pro.md`).

## Files that count as "the dictation path"
Any change to one of these is an optimization (`/optimize-round`), never a feature or tune-up.

| Area | Files |
|---|---|
| Hotkey, paste, foreground app | `helper/` (Rust, Windows), the Swift helper (Mac), `src/main/helper.ts`, `keys.ts`, `hotkey-capture.ts` |
| State machine | `src/main/dictation.ts` |
| Mic | `src/main/recorder.ts`, `src/recorder/` |
| Speech-to-text | `src/main/stt/`, `src/main/gpu-warm.ts`, `gpu-warm-window.ts`, `src/main/models/` |
| Cleanup and fixes | `src/main/cleanup.ts`, `transformer.ts`, `selection.ts` |
| Clipboard | `src/main/clipboard/`, `clipboard-snapshot.ts` |
| Pill / overlay | `src/overlay/`, `src/main/overlay.ts`, `pill-layout.ts` |
| Live dictation | `src/main/live/`, `live-engine/`, `static/live.html` |
| Startup | `src/main/index.ts`, `launch.ts`, `data-folders.ts` (anything that runs at app start can delay the first dictation) |

Anything that runs **in the background** (timers, file watchers, camera, screen capture, a preloaded model, a server)
is not on this list but still steals from dictation. Treat it as on-path for the Dictation Guard.

## Where the time goes (gaming PC, Nov 2026)
| Step | Typical | Notes |
|---|---|---|
| Key press → mic open | 1–3 ms | Already tiny. |
| Release → speech-to-text done | 60–130 ms engine; 130–350 ms in the real app | The GPU clock is the big lever (see S-R1, gpu warm). |
| Cleanup (if on) | 300–600 ms | Off for most dictations. |
| Paste | ~50 ms | Plus the clipboard-restore wait. |
| **Release → text, p95, real app** | **~390 ms** | Current guard limit: baseline + 5%. |

The current numbers live in `docs/optimization/scoreboard.md` (top table). Never quote a number from this page as a
result; it is a map, not a measurement.

## Known traps (each one cost a wasted run)
- A GPU held by something else (Ollama, a game) or the Windows session **locked** ruins the run. Run the pre-flight first.
- Sync work on the main thread after a meetings-folder change (fixed by `meetingsListSingleFlight`).
- A transparent, animated window during transcription can contend for the GPU (slim pill, #59).
- The engine bench sends clips back to back, so it can't see GPU-clock or main-thread effects; those need real-app
  timings (`[timing]` log lines, `--field-days`).
