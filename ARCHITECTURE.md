# Updraft — Architecture

Hold a hotkey, talk, release; cleaned-up text appears wherever the cursor is.
Windows first. Electron + TypeScript app, plus a small native helper.

```
 ┌──────────────────────────── Electron app ─────────────────────────────┐
 │                                                                       │
 │  Recorder window (hidden)        Main process              Overlay    │
 │  ┌───────────────────┐  IPC     ┌──────────────────────┐   window     │
 │  │ getUserMedia      │ chunks   │ Dictation controller │  (pill UI:   │
 │  │ AudioWorklet      ├─────────►│  state machine       ├─► listening/ │
 │  │ 16 kHz mono PCM16 │          │ STT client (stream)  │   thinking)  │
 │  └─────────▲─────────┘          │ Cleanup client (LLM) │              │
 │            │ start/stop         │ Settings, history    │              │
 │            └────────────────────┤                      │              │
 │                                 └───▲──────────┬───────┘              │
 └─────────────────────────────────────┼──────────┼──────────────────────┘
                     key events (JSON) │          │ paste / context requests
                                       │          ▼  (JSON lines on stdio)
                              ┌────────┴──────────────────┐
                              │ helper.exe (Rust)         │
                              │  WH_KEYBOARD_LL hook      │
                              │  clipboard + SendInput    │
                              │  UI Automation: focused   │
                              │  app + text-box context   │
                              └───────────────────────────┘
                                       │ audio stream          │ text
                                       ▼                       ▼
                              Streaming STT service     Cleanup LLM (optional)
```

## Why this split

| Concern | Lives in | Reason |
|---|---|---|
| Global hold-to-talk hotkey | Helper | Electron's `globalShortcut` can't detect key *release* or modifier-only combos (e.g. Ctrl+Win). A low-level hook can. |
| Mic capture | Electron renderer | Web Audio is the easiest reliable capture path; AudioWorklet gives raw PCM with low latency. |
| Transcription + cleanup | Main process → cloud (or local) | Keeps API keys out of the renderer; one place to handle retries and fallbacks. |
| Text insertion | Helper | Clipboard swap + simulated Ctrl+V works in almost every app; needs Win32 `SendInput`. |

A separate helper process (not a Node native addon) avoids rebuilding addons for every
Electron upgrade, and a crash in the hook can't take down the app — main just restarts it.

## Components

### 1. Helper (`helper/`, Rust, `windows` crate)
Single small `.exe`, spawned by main, talks newline-delimited JSON over stdin/stdout.

- **Keyboard hook**: `SetWindowsHookExW(WH_KEYBOARD_LL)` on a dedicated thread with a message loop.
  Emit every press/release; main owns shortcut matching. Optionally *swallow* the hotkey keys
  so they don't leak into the target app.
- **Paste**: save clipboard → write text (plain + optional HTML) → `SendInput` Ctrl+V →
  wait ~150–300 ms → restore the original clipboard. Release any held modifiers first
  (the user is often still holding the hotkey).
- **Context** (later milestone): UI Automation for the focused app name/exe, window title,
  and focused text field contents/selection, used to improve cleanup.

Protocol sketch:
```jsonc
// helper → main
{"type":"key","event":"down","vk":162,"t":123456}
{"type":"pasteResult","id":"p1","ok":true}
// main → helper
{"type":"paste","id":"p1","text":"Hello there."}
{"type":"getContext","id":"c1"}
```

### 2. Recorder window (`src/recorder/`)
Hidden `BrowserWindow`, created at startup and kept alive so the mic opens instantly.

- `getUserMedia({audio:{channelCount:1, echoCancellation:false, noiseSuppression:false, autoGainControl:false}})`
- `AudioContext({sampleRate:16000})` → AudioWorklet that converts Float32 → Int16 and posts ~100 ms frames.
- Frames go to main via `ipcRenderer.send('audio:chunk', ArrayBuffer)`.
- Also report an RMS level for the overlay's waveform.

Raw PCM16 at 16 kHz is ~32 KB/s — fine for streaming; add Opus only if bandwidth matters.

### 3. Main process (`src/main/`)
**Dictation state machine** — the core of the app:

```
idle ──hotkey down──► recording ──hotkey up──► transcribing ──► cleaning ──► pasting ──► idle
  ▲                      │ Esc / too short (<300 ms)                 │ error         │
  └──────────────────────┴───────────────────────────────────────────┴───────────────┘
```
- Hold mode (down=start, up=stop) and toggle mode (tap to start, tap to stop).
- Remember the foreground window at hotkey-down; paste goes there even if focus wandered.
- Discard silent/very short recordings instead of pasting nothing.
- Pause music and videos (`pauseMediaWhileDictating`, off by default): `shared/media-pause.ts` tells the helper to
  pause what's playing at key-down (after the mic is asked to open, never awaited), to stop pausing at key-up, and to
  play again only what it paused once the dictation is done and no newer one is going. Windows: media sessions
  (`helper/src/media.rs`); Mac: Music and Spotify by AppleScript. Details: `docs/pause-media.md`.
- GPU warm-up (`gpuWarmOnKeyDown`, off by default, Windows, never with live dictation): an optional hook
  (`main/gpu-warm.ts`) starts a throwaway WebGPU workload in a hidden window at key-down when the engine has been idle
  1.5 s, and stops it at key-up, before the audio is sent, or when any dictation request starts. 

**STT client** — streaming, opened at hotkey-down so the transcript is nearly done at release.
Put it behind an interface so providers are swappable:
```ts
interface SttProvider {
  start(opts: { language?: string; vocabulary?: string[] }): SttSession;
}
interface SttSession {
  sendAudio(pcm16: ArrayBuffer): void;
  finish(): Promise<string>;   // final transcript
  abort(): void;
}
```
Options: a hosted streaming STT API (lowest effort, best accuracy), or local
`whisper.cpp` / faster-whisper for offline and privacy (batch on release; slower on CPU).

**Speech engine choice** (`stt/engine-switch.ts`, setting `speechEngine`, `'whisper'` by default): `SpeechEngineSwitch`
is the `stt` the dictation controller gets. With `'whisper'` it passes every request to whisper-server, as before.
With `'parakeet'` it uses Fluid Speech Pro (`stt/parakeet.ts`) for a dictation only when it is installed, already
loaded, the Language is one of its 25, and the audio is 16 kHz and at most 30 s; anything else, or any error, goes to
Whisper for that dictation, which stays loaded. Fluid Speech Pro loads in the background (never on a dictation),
a failed start is retried after 60 s; after a crash or a 15 s timeout that dictation goes straight to Whisper and
Fluid Speech Pro restarts in the background. Dictionary words go as
hotwords with each request. Details and license: `docs/fluid-speech-pro.md`.
- **`live-engine --final`** (same program as the live preview): parakeet-rs `ParakeetTDT` on the int8 ONNX export,
  CUDA or CPU, same CUDA-really-loaded check. Newline JSON: `transcribe` (id, base64 PCM, hotwords) → `ready`,
  `result` (id, text, ms), `error`. It rebuilds the hotword boost only when the list changes, writes nothing to disk
  and logs no text.

**Cleanup client** — optional LLM pass: remove filler words, fix punctuation, apply
self-corrections ("at 3, no, 4pm" → "at 4pm"), format lists. Prompt includes the target
app name and the user's custom dictionary. A fast small model such as Claude Haiku 5.5
(`claude-haiku-5-5`) keeps this under ~500 ms. Fall back to the raw transcript if it fails or times out.

**Persistence** (as built):
- **Settings:** `settings.json` in `%APPDATA%\updraft` (`main/settings.ts`), written atomically
  (`main/fs-atomic.ts`). The Anthropic API key is encrypted with Electron `safeStorage` (Windows DPAPI) inside that
  file, never in plain text.
- **Dictation history:** `main/history/history-store.ts`, one file per local day in `%APPDATA%\updraft\history`,
  encrypted with `safeStorage`. Synchronous like the settings store, loaded on first use, auto-deleted by file name
  (default 30 days). Unreadable files are kept and never overwritten; if secure storage isn't available, nothing is
  saved. `history-service.ts` holds the rules (outcomes, Paste again, Retry, settings changes) without Electron, so it
  is unit-tested; `history-ipc.ts` only binds it to IPC.
- **Failed dictation audio** is held in memory only (`DictationController`, at most 10, 24 hours) for Retry, which
  runs through the dictation queue. Audio is never written to disk for history.
- **Log:** `main/log.ts` mirrors the console to `logs\main.log`. It records timings, word counts, the target app and
  errors, never dictated text. Settings → Privacy → *Clear log file* empties it.

### 4. Overlay window (`src/overlay/`, `main/overlay.ts`, `main/pill-layout.ts`)
Small frameless, transparent, always-on-top, `focusable:false` pill at the bottom centre of the monitor under the
mouse. It never activates, so clicking it leaves the target app's focus and selection alone (gap-report test 7). Its
window is resized to exactly the pill (the page reports its size), so there are no click-through margins.
States: idle (hands-free and meeting buttons, if "Show the pill when idle" is on; follows the mouse between
monitors) → listening (levels, click to stop) → transcribing/polishing → done/info/error → idle.
**Slim pill** (setting `slimPill`, off by default): the page no longer sizes the window. Each state has one fixed size,
with the 46×7 line on the same screen pixels in all of them: one 144×62 idle window for the line and the 112×30 hover
pill (it never resizes on hover), 78×20 for the wave while dictating, and a fixed 440×46 window for the done/info/error
text that lets clicks through. The idle window lets clicks through (`setIgnoreMouseEvents(true)`, no `forward`:
on Windows that is a system-wide low-level mouse hook, and every mouse event on the gaming PC would pass through
Updraft). Instead main polls the cursor position every 50 ms, only while the idle line is on screen, opens the pill
within 8 px of the line and closes it only after the mouse has been more than 6 px off it for 80 ms
(`shared/pill-hover.ts`), and catches clicks only while it's open. It has two buttons, Dictate and Meeting (the Screen record and Screenshot
buttons, the wide four-button pill and the `overlay:options` / `overlay:menu` messages were removed Nov 18, 2026). From key release until the text is in
(transcribing, polishing) the pill keeps the wave's window and holds still: no resize, no level updates, no shape
change. Only the flat bars pulse gently (opacity, 0.7 s, like today's dot; off with reduced motion): a fully frozen
pill let the GPU idle down and made speech-to-text ~10 ms slower. The switch to the text window comes after the paste. The line, pill and wave are one
shape that morphs in width, height and corners (crisp border, no cross-fade blink); the page talks to main over
`overlay:hover` (main tells the page to open or close the hover pill) and `overlay:mode` (slim on/off, applied only between dictations).
The hotkey press only sets a timer; the wave opens 60 ms later, after the mic has opened, and a dictation stays on the
monitor it started on.
Dictation remembers the app in front when it starts; if another is in front when the text is ready, it copies
instead of pasting (`DictationController.copyIfAppChanged`).

### 4a. Live dictation (`main/live/`, `live-engine/`, `static/live.html`)
Off by default. A preview only: `DictationController` tells `LiveDictation` when recording begins, ends (`save` or
not) and when the dictation is done (`LiveHooks`); `Recorder.onAudio` hands it each 100 ms chunk. The text that's
pasted is still made by `stt.transcribe` on release. Anything the preview throws is caught.
- **Engine choice** (`live/choose.ts`, when it's turned on):
  1. Nemotron on CUDA if there's an NVIDIA GPU, the model and NVIDIA's runtime. Language other than English:
     Nemotron 3.5 multilingual (`live-engine --lang <code>`) in its place, only with `livePreviewOtherLanguages` on
     (off by default) and its model downloaded; otherwise straight to Whisper pieces, as before
     (`docs/languages.md`).
  2. Otherwise Nemotron on the CPU if its self-test keeps up (median chunk < 50% of its length, slowest < 80%).
  3. Otherwise `WhisperPiecesEngine`.
- **`live-engine.exe`** (Rust, parakeet-rs 0.5.0, ONNX Runtime statically linked): newline JSON on stdio (`start`,
  base64 `audio`, `stop`, `cancel` → `ready`, `text`, `final`, `error`).
  - It refuses CUDA unless the CUDA provider actually loaded, because parakeet-rs would quietly use the CPU.
  - It turns off ONNX Runtime's busy-waiting.
  - It writes nothing to disk and logs no text.
- **Whisper pieces** (`live/whisper-pieces.ts`):
  - It re-transcribes the audio since the last committed point every 0.5 s (GPU) or 1 s (CPU), on its own
    low-priority whisper-server.
  - Once that window passes 12 s, it commits up to the last pause that's at least 2.5 s old, using loudness rather
    than Whisper's timestamps.
  - So no request covers more than about 20 s of audio.
- **The box** (`live/live-overlay.ts`): `focusable: false`, `setIgnoreMouseEvents(true)`, always on top, centred
  just above the pill (`liveBounds`). It shows the end of the text (`tailOf`) and stays up, dimmed, after you let
  go until the dictation finishes (8 s at most).
- Why Nemotron, and the numbers: `docs/live-dictation-benchmark.md`.

### 4b. Text pipeline after speech-to-text (`main/dictation.ts`)
transcript → Write numbers as digits (optional, `writeNumbersAsDigits`, English only, `shared/spoken-numbers.ts`:
"seventy two degrees" → "72 degrees"; Dictionary phrases with number words are left for the Dictionary) →
Claude cleanup (optional; with the Style tone for the app's kind, `shared/style.ts`) → Transforms
"run after every dictation" (optional, `main/transformer.ts`) → Dictionary replacements and Snippets
(`shared/dictionary.ts`, local) → paste. History records counts (cleaned, replaced, snippets, fillers) for Insights.

### 4c. Transforms on selected text (`main/selection.ts`)
A transform's hotkey fires when released (`ReleaseHotkeys`). `runOnSelection`: snapshot the clipboard
(`main/clipboard-snapshot.ts`, every format), press Ctrl+C (`CopyKeys`: a long-lived hidden PowerShell process using
SendInput, because the Rust helper can't be rebuilt on the dev PC), rewrite with Claude, paste with the helper, restore
the clipboard. Refuses in terminals; copies instead of pasting if the app in front changed.

### 5. Main window (`main/main-window.ts`, `src/app/`, `static/app.html`)
One window. Closing it hides it to the tray.
- **Sidebar:** Home, Meetings, Insights, Dictionary, Snippets, Style, Transforms, Scratchpad (each button carries its
  page and Ctrl+number); Settings pinned at the bottom, opening as a pop-up `<dialog>`. Plain TypeScript and DOM code,
  no framework, compiled by `tsconfig.renderer.json`. Shared modules must import each other with `.js` (tested).
- **Meetings page** (`app/meetings-page.ts`): Past notes and Folders (a `group` label in `meeting.json`), a details
  side panel (rename, delete, folder, Notes/Transcript), and "Started by mistake?" (`MeetingController.askIfShorterThanMs`).
- **Meeting note** (`app/note-panel.ts`): a third column beside the pages, or the same page in note-only mode in
  `main/note-window.ts` (`app.html?note=<id>`). My notes → `my-notes.md`. Stop there calls `MeetingController.pause()`
  (Resume for 60 s; new chunk files after the saved ones, tracks padded to stay aligned). Live lines come from
  `meetings/live.ts` (a third low-priority base.en engine, 2 threads, cut at pauses; preview only, never saved).
  Ask anything: `meetings/ask.ts` (transcript + notes, prompt-cached). Speaker names: `speakers` in `meeting.json`.
- **Insights** (`history/insights-store.ts`, `shared/insights.ts`): encrypted running totals (counts, no words) plus
  top words from the history kept. **Scratchpad** (`scratchpad-store.ts`): encrypted notes.
- **Transparency:** Windows 11 acrylic (`backgroundMaterial`) behind the main window when the level is above Off; the
  page sets panel opacity per level (`data-glass`). Windows shows it only while the window is active (test 17).
- **Home:** hotkey heading, ready tiles, dictation history (search, Copy, Paste again, Retry, Delete), word counts,
  latest meetings. The tiles are computed in the page by `shared/readiness.ts` from the page's mic list and an
  `AppStatus` (speech engine state, keyboard helper, recorder mic error, key source) pushed by `main/app-ipc.ts`.
- **IPC:** one preload (`preload/app.ts`) exposes `settingsApi`, `meetingsApi`, `historyApi`, `appApi`, `insightsApi`
  and `scratchpadApi` (the popped-out meeting note uses the same preload; meetings events go to both windows).
  Handlers live in `main/settings-ipc.ts`, `main/meetings/meetings-ipc.ts`, `main/history/history-ipc.ts` and
  `main/app-ipc.ts`. Requests to open a page (tray, shortcut, second launch, `--settings`/`--meetings`) are kept by
  `MainWindow` until the page asks for them, so none is lost while it loads.
- **Paste again** (`main/history/paste-again.ts`) hides the window and pastes into whichever app comes to the front,
  or copies and notifies when that's the desktop, taskbar, Updraft itself or unknown.
- **Themes:** Mocha (default; Catppuccin Mocha palette, MIT), Follow Windows, Light, Dark. Windows' own window buttons
  are drawn over the title bar (`titleBarOverlay`) and tinted per theme. Fonts are bundled (IBM Plex, SIL OFL).

### 6. Name, icon and the installed app (`shared/app-identity.ts`, `main/icon.ts`, `scripts/package.mjs`)
- **Name:** `app.setName('Updraft')` and AppUserModelID `com.tallteezsteez.updraft` (taskbar, notifications,
  installer shortcuts). `userData` is always set
  explicitly to `%APPDATA%\updraft` (never left to the product name). History entries from before the rename
  ("Wisper") show as Updraft (`displayAppName`).
- **Data folder move (`main/data-folders.ts`, `main/folder-rule.ts`):** up to 0.7.7 the folders were `wisper-clone`,
  `.wisper-clone` and `Wisper Clone Meetings`. At the very top of startup, before the single-instance lock and the
  log, the installed app moves each old folder that's still there (renames on the same drive: instant, nothing
  copied). A new-named folder being there proves nothing (`~\.updraft` holds the release key; a stray
  `%APPDATA%\updraft` can hold only graphics caches), so every rule goes by where the data is:
  - **App data** moves whole, never file by file (saved keys are tied to the folder's own `Local State`). A new
    folder with none of Updraft's own files (`APP_DATA_MARKERS`) is a stray: removed if empty, otherwise renamed to
    `updraft-set-aside`, then the real folder takes the name. Real data under both names: the new one is used, the
    old one is left alone.
  - **`~\.wisper-clone`** moves whole if `~\.updraft` isn't there; otherwise each piece inside (`whisper`, `live`,
    `capture`, `training`) moves on its own, a piece already at the new place is left alone, and the old folder is
    removed once empty.
  - **Meetings folders** move whole; both names there: the new one is used.
  - A rename that fails (a file open) leaves that folder or piece in use where it is; it's tried again next start.
    Mac/Linux: skipped while an older copy is still running (its `SingletonLock`).
  - Only the installed app moves folders (`app.isPackaged`); development and test copies just pick, so a dev run
    can't move data out from under an older installed version. Everything (engines, live, voice capture, the
    bench, setup scripts, training) picks the same way: `pickAppData` (new once it holds Updraft's files, else old
    if there, else new) and `dotPiece` (per piece: new if there, else old if there, else new). The scripts and
    `training/common.py` keep their own copies of the rule; a test keeps the scripts' copy in step.
  - Full paths saved before the move (voice-capture `index.jsonl`, a meetings folder chosen in Settings) are read
    through `followMove`, which goes by where the file is.
- **At run time** the installed app looks for the speech engine in `%USERPROFILE%\.updraft\whisper` first, then
  `resources\whisper` (`setBundledWhisperDir`): your CUDA engine and models win, and the bundled ones fill gaps.
  The helper and live engine are found in `resources\` under their new names.
- Not signed. Start with Windows keeps the Run value name `WisperClone`, so the app never starts twice; the
  installed app rewrites that value to `Updraft.exe`.

## Latency budget (release → text appears)
| Step | Target |
|---|---|
| Final transcript after release (streaming) | 200–500 ms |
| LLM cleanup | 300–600 ms |
| Paste | ~50 ms |
| **Total** | **< ~1 s** |

The big win is streaming during recording; batch-only STT adds the whole clip's processing time.

## Gotchas to plan for
- **Elevated apps**: a non-admin process can't hook or `SendInput` into admin windows (UIPI). Detect and show a notice.
- **Clipboard races**: some apps read the clipboard lazily; restore too early and they paste the old content. Make the delay configurable.
- **Held modifiers**: if Ctrl is still down when Ctrl+V is sent, apps see odd combos. Send key-ups first.
- **Password fields**: skip context capture on them; consider refusing to paste.
- **Mic warm-up**: keeping the stream open avoids clipped first words, but shows the Windows mic-in-use indicator constantly. Offer a setting.
- **Privacy**: be explicit about what context is sent to cloud services.

## Project layout
```
Updraft/
  package.json            TypeScript built with plain tsc (no bundler)
  src/
    main/                 index.ts, dictation.ts (state machine), helper.ts (spawn + JSON IPC),
                          main-window.ts, settings-ipc.ts, app-ipc.ts, history/, meetings/,
                          stt/ (provider interface + whisper.cpp server), cleanup.ts
    app/                  main window page: main, home, meetings-page, settings-popup, dom
    recorder/             recorder.ts, pcm-worklet.ts
    overlay/              pill UI
    shared/               IPC message types, readiness rules
  static/                 HTML pages; app.html/app.css, bundled fonts and licenses
  helper/                 Cargo.toml, src/main.rs (hook, paste, foreground app)
```
Planned but not built yet: streaming STT, UI Automation text-box context,
an installer.

## Meetings mode

Separate from dictation end to end, so neither can block or break the other:

| | Dictation | Meetings |
|---|---|---|
| Trigger | hold-to-talk hotkey | toggle hotkey, tray, the Meetings page, or the Teams/Zoom prompt |
| Capture | `recorder` window (default session) | `meeting-recorder` window (own session): mic + Windows loopback in one AudioContext, so the tracks stay sample-aligned |
| Storage | memory | `TrackWriter`: flushed every second to 5-minute WAV chunks per track |
| Speech engine | whisper-server, 4 threads, warm | second whisper-server, half the cores, below-normal priority, timestamps on; started per job, stopped when idle |

**Play buttons** (`meetings/playback.ts`, `shared/line-player.ts`, `app/line-audio.ts`): after transcription,
`transcript.json` stores every transcript row with its track and exact start/end. A row's play button asks main for
that track's PCM between those times (`readTrackRange`, reading only the overlapping chunk files) as a WAV, which the
window plays with Web Audio. One `LinePlayer` per window: starting a line stops the current one; a late load never
plays. Rows play only when `transcript.json` matches `transcript.md` row for row and the audio is still there, so
older meetings open as before. **Keep meeting audio** (7/30/90 days, Forever, Never; default 30) is enforced by
`sweepMeetingAudio` at start, daily and on change; it only touches finished meetings with a transcript, never one the
pipeline is using, a failed one, or one with no speech found.

Pipeline (`meetings/controller.ts`), state saved in each folder's `meeting.json` so every step resumes after a crash:
`recording -> recorded -> transcribing -> notes -> done`, or `transcription-failed` (audio kept) /
`notes-failed` (transcript kept), both retryable. The transcriber cuts each track into one-minute windows, skips
silent ones, and sends each stretch of speech separately: whisper.cpp's voice detection removes silences before
timestamping, so sending a whole window would put remarks at the wrong time and mis-order You/Them.

Seams for later work:
- **Custom word list:** `Settings.vocabulary` already reaches both engines and the notes prompt.
- **Note templates:** implement `NotesGenerator` (`meetings/notes.ts`) or extend its prompt/schema.
- **Search across meetings:** `meetings/library.ts` is the single place that lists and reads meetings.
- **Cloud folder, Tagged board:** add a `MeetingSavedHook` (`meetings/controller.ts`), called once a meeting is done.
  The controller awaits hooks inside its queue, so a hook must only queue its own work and return. The first one is
  the Obsidian export (`meetings/obsidian-export.ts`, `docs/obsidian.md`): its own one-at-a-time queue, async file
  calls, waits while a dictation runs, and reads `notes.md` by path only (never opens a meeting folder).
- **"What did I miss?":** needs transcription during the meeting; the finished 5-minute chunk files are on disk to feed it.
- **Browser extension:** call `Meetings.toggle()` / show the prompt from a localhost endpoint in `meetings/setup.ts`.
- **Mac wording:** text is written for Windows; `shared/platform-words.ts` swaps what doesn't apply, applied only to Updraft's
  own messages (`say()` in `app/platform.ts`, and a pass over the static page at load), never to your dictations or notes.
- **Mac:** `platform/` holds OS-specific code (`win/`, `mac/`); `Platform.systemAudioCapture` gates loopback. The Mac helper
  (`helper/mac/`, Swift) speaks the same JSON messages and reports keys under Windows' numbers (Option = Alt, Command =
  Win), so hotkey matching and saved hotkeys stay shared. Its event tap only listens unless a key must be hidden from apps
  (`swallowKeys`, for the optional microphone-key remap), because an active tap that stalls slows the whole keyboard.

## Milestones
1. **Skeleton**: Electron app + Rust helper spawned over stdio; log key events.
2. **Record**: hotkey hold → recorder captures PCM → save a WAV to verify.
3. **Transcribe**: stream to one STT provider; print transcript.
4. **Paste**: helper clipboard-swap paste into Notepad, then Chrome, Slack, VS Code. *(done; tested in a WinForms text box)*
5. **Overlay + settings**: pill UI, hotkey/mic picker, API key storage. *(done: tray icon, settings window, warm mic with pre-roll)*
6. **Cleanup**: LLM pass with app-aware prompt and custom dictionary. *(done: opt-in, Claude via the Anthropic SDK)*
7. **Polish**: toggle mode, error recovery (helper restart, STT fallback), installer.
8. **Main window**: one window with sidebar, Settings pop-up, encrypted dictation history on Home, ready tiles.
   *(done)*
