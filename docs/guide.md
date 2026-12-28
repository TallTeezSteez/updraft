# How Updraft works

Hold a hotkey, talk, release: text appears where your cursor is. See [ARCHITECTURE.md](../ARCHITECTURE.md).
(Updraft was called Wisper before. Up to 0.7.7 its data folders had the old names: `%APPDATA%\wisper-clone`,
`%USERPROFILE%\.wisper-clone` and `Wisper Clone Meetings`. The first start of a newer version renames them once to
`%APPDATA%\updraft`, `%USERPROFILE%\.updraft` and `Updraft Meetings`, so settings, the Claude key, history, logs,
meetings and speech models carry straight over. If a folder is in use, the old one keeps working and the move is tried
again next start. The startup log says what moved.)

**Install:** run `Updraft-Setup-<version>.exe` (see [Installing Updraft](#installing-updraft)). It installs `Updraft.exe`
for your Windows account only (no admin), with Start menu and desktop shortcuts and an Uninstall entry.

**Status:** milestones 1–6 — hold the hotkey (default **Right Ctrl + F13**), speak, release: the text is typed into
the app you're focused on. A small pill at the bottom of the screen shows *Listening* (with a level meter),
*Transcribing*, *Polishing*, then the pasted text. Transcription runs locally with whisper.cpp (CUDA on NVIDIA
GPUs, CPU otherwise); audio never leaves your machine. Pressing another key mid-hold cancels.

**Hands-free:** double-tap the hotkey (two quick taps) and it keeps listening without being held; the pill says
*Hands-free · tap to stop*. Tap the hotkey once more to stop and paste, or press **Esc** to cancel. Other keys
don't interrupt it. Recording starts on the first tap, so nothing at the start is lost. A single quick tap does
nothing. Turn it off in Settings → *Double-tap for hands-free*.

The app lives in the system tray. Click the icon (or right-click → *Open Updraft*) to open the main window:

- **Sidebar:** Home, Meetings, Insights, Dictionary, Snippets, Style, Transforms, Scratchpad (Ctrl+1 to Ctrl+8), and
  Settings at the bottom (Ctrl+9). The button at the top left collapses the sidebar; the sun button switches between
  light and dark.
- **Home** shows your hotkey, four ready tiles (Microphone, Speech model, Hotkey, Claude key), your dictations,
  word counts (today, and this week from Monday), the latest meetings, and a Stop button while a meeting records.
  When the microphone, speech engine or keyboard helper needs attention, a **Finish setup** card appears in the
  sidebar; clicking an item opens the Settings section that fixes it. The Claude key is optional and never keeps
  that card open.
- **Settings** opens as a pop-up with sections: General, Dictation, AI cleanup, Meetings, Pasting, Privacy, About.
  Esc closes it. Settings save to `%APPDATA%\updraft\settings.json`.
- **Closing the window hides it.** Dictation, the meeting hotkey and detection keep working; quit from the tray.
- **Themes:** Mocha (default), Follow Windows, Light, Dark (Settings → General → Theme).
- **Window transparency** (Settings → General): a slider from 0% to 40% for the Catppuccin Mocha theme, 0% by
  default, with a Reset button. The desktop shows through the main window while Updraft is the window in front
  (Windows 11).
  - The window changes as you drag, and the setting is saved.
  - Text, buttons and cards stay solid, and the pill, live box, meeting bar and meeting note window never change.
  - Older Light, Medium and Strong settings become 12%, 24% and 38%.

### The pill

Between dictations the pill stays at the bottom centre of the monitor your mouse is on, with two buttons: **mic**
starts hands-free dictation, **record** starts or stops a meeting. While you dictate it shows the levels and *tap to
stop*; clicking it stops and pastes. Clicking the pill never moves your cursor or takes focus. Turn the idle pill off
in Settings → General → *Show the pill when idle*. If you switch apps while dictating, the text is copied rather than
pasted into the other app, and the pill says so.

The window opens on Home the first time you run the app.

### Live dictation (off by default)

Settings → Dictation → **Live dictation** shows your words in a small box just above the pill while you talk. The
words can still correct themselves. The box never takes focus and lets every click through. When you let go, the
usual flow (Whisper → AI cleanup → dictionary → paste) makes the text that's pasted, exactly as with it off; the
box shows the last words dimmed until that's done.

It's made on this PC, and the engine is picked when you turn it on (Settings shows which one and why):

1. **NVIDIA GPU:** NVIDIA's Nemotron Speech Streaming model on CUDA. Words show about 0.3–0.4 s after you say them;
   it uses about 0.1 CPU core and 3.4 GB of GPU memory.
2. **No NVIDIA, or its runtime missing:** the same model on the CPU, if a quick self-test shows it keeps up (about
   0.6 cores on an i9-14900K).
3. **Otherwise:** overlapping Whisper pieces with the speech engine you already have (slower, about 1 s).

Nemotron needs a one-time download (about 2.5 GB, plus about 1.4 GB of NVIDIA runtime on a GPU PC):
`npm.cmd run setup:live`. Without it, live dictation uses Whisper pieces. The comparison behind this choice is in
[docs/live-dictation-benchmark.md](live-dictation-benchmark.md).

### Dictation history

Each finished dictation is listed on Home: its text, time and the app it went into, grouped by day, with search.

- **Copy** puts it on the clipboard. **Paste again** hides Updraft and pastes into whichever app comes to the front
  (normally the one you were using just before opening Updraft). If no real app is there, or the paste fails, it copies
  the text instead and the pill says *Copied. Press Ctrl+V to paste*. **Delete** removes one entry.
- **Didn't paste** marks a dictation that was blocked (an app running as administrator) or failed to paste.
- **Transcription failed** marks one the speech engine couldn't handle. Its audio is held **in memory only** so
  **Retry** can run; it's dropped after a successful retry, after 24 hours, or when Updraft quits. Audio is never
  written to disk for history.
- **Stored on this PC only**, in `%APPDATA%\updraft\history\`, one file per day, encrypted with your Windows
  account (DPAPI, like the saved API key). Other Windows accounts and copies taken off this PC can't read it;
  programs running as you could. If your Windows profile is reset, old history can't be read (the files are kept).
- **Kept 30 days** by default. Settings → Privacy → *Keep history for* (1, 7, 30, 90, 365 days, or until you delete)
  takes effect straight away. Turning *Keep dictation history* off asks whether to delete what's already there
  (Esc counts as Keep).
- Text you copy goes on the normal Windows clipboard, so it can show up in clipboard history (Win+V) like any copy.

### Dictionary, Snippets and Style

- **Dictionary** (Ctrl+4): **Words** (names and terms, the old vocabulary list) help speech recognition, cleanup and
  meeting notes spell them right. **Replacements** swap what it heard for what you meant. Import a `.txt`/`.csv` list.
- **Snippets** (Ctrl+5): say a trigger, get the whole text.
- Replacements and snippets are applied to every dictation on this PC, after any AI cleanup.
- **Style** (Ctrl+6): a tone (Formal, Clear, Casual) for personal messages, work messages, email and other apps.
  It works through AI cleanup, so it does nothing while cleanup is off.

### Insights

Insights (Ctrl+3) counts your usage on this PC: words per minute, fixes made, total words, which apps you dictate
into, a streak calendar, words you use most, and filler words removed. Counts are kept (encrypted, no words) only
while history is on, and deleting all history clears them.

### Transforms

Off by default; uses Claude. Select text in any app and press and let go of a transform's hotkey (Clean it up
Ctrl+Alt+1, Shorten it Ctrl+Alt+2, Make it a prompt Ctrl+Alt+3, or your own): Updraft copies the selection, has Claude
rewrite it, pastes it back and restores your clipboard. Or run one on every dictation. It never runs in terminals.

### Scratchpad

Quick notes (Ctrl+8): type, or hold your hotkey and talk into the note box. Saved on this PC, encrypted.

### Meetings

Records a meeting as two tracks: your microphone ("You") and the computer's audio ("Them", everyone else on the
call). Start and stop it with the **meeting hotkey** (default **Ctrl+Alt+M**), the tray menu, or *Record meeting* on
the Meetings page (tray → *Meetings...*). While it records, a red *Recording meeting* bar with a timer and a Stop
button sits in the bottom-right corner. Dictation keeps working during a meeting: it has its own hotkey, recorder
and speech engine.

- **Detection:** when the Teams or Zoom desktop app has used the microphone for 30 seconds, a prompt asks
  *"Teams meeting started. Record it?"* with **Record**, **Ignore** and **Ignore for Teams**. Nothing is recorded
  unless you click Record. Undo "Ignore for..." in Settings → Meetings. Detection reads Windows' record of which
  apps use the mic; it never listens to anything. Browser meetings aren't detected.
- **Safe for long meetings:** audio streams to disk every second in 5-minute files, so a crash loses at most a
  second or two. A meeting interrupted by a crash or a quit is transcribed the next time the app starts.
- **Transcription** happens after the meeting, locally, with the same whisper.cpp engine (a second copy at low
  priority, so dictation stays fast). Progress shows on the Meetings page. On a CPU with `base.en`, a 2-hour
  meeting takes roughly 10-30 minutes; with an NVIDIA GPU (CUDA build) it's much faster.
- **Notes:** with *Write notes with Claude* on (default), each meeting's transcript text (never audio) is sent to
  Anthropic's API for a title, summary, decisions and action items with owners, if a Claude key is found (saved in
  Settings, or set in `ANTHROPIC_API_KEY`). The model is a setting (default Claude Haiku 5.5). If there's no key or the call fails, the transcript is still saved and the meeting shows *Retry notes*.
- **Files:** each meeting gets a folder, e.g. `2026-11-03 09-30 Install schedule review`, in the folder chosen in
  Settings (default `C:\Users\<you>\Updraft Meetings`, which stays on this PC), holding `transcript.md`,
  `notes.md` and `meeting.json`. Documents isn't the default because Windows often syncs it to OneDrive. If the chosen
  folder syncs to OneDrive, Dropbox, Google Drive or iCloud, Updraft asks first and shows a warning.
  `transcript.json` holds the same lines with their exact start and end times.
- **Play buttons:** each transcript line (in the side panel and the meeting note) has play/pause and a progress bar.
  It plays only that line's track (You, Them or the room) and time range; starting another line stops the current
  one. Meetings from before this version, or whose audio is gone, open as before with no play buttons.
  **Live lines** in the meeting note have Play too while you record, from the audio already saved to disk; a line
  said a moment ago waits a second or two, then turns on by itself. While recording, the note reminds you that your
  speakers can be picked up by the recording (headphones avoid that).
- **Meetings folder changes** made in File Explorer (a meeting folder deleted, added or renamed) show up on their own.
  Delete on a meeting whose folder is already gone just takes it off the list.
- **Keep meeting audio** (Settings → Meetings): 7 days, **30 days (default)**, 90 days, Forever or Never. Kept audio
  is stored **unencrypted** in the meeting's `audio` folder on this PC. Expired audio is deleted at start, once a
  day and when you change the setting (it asks first if that deletes anything); the transcript and notes stay. Audio
  is always kept if transcription fails (*Retry transcription*), or if no speech was found. If you had "Keep meeting
  audio" turned on before this version, it's set to Forever.
- **Speaker labels** (Settings → Meetings, off by default): after each meeting, the other people are told apart by
  voice on this PC: Speaker 1, 2, 3 instead of Them. You stays You. For in-person recordings (imported or from
  iPhone), the one microphone is split. Click a label to rename that speaker, move that one line to another
  speaker, or merge two speakers. Play works on every line. Only the label on each line is saved; no voice
  fingerprint is kept, so each meeting starts fresh. If it can't run, the transcript keeps You and Them. The speaker
  model is NVIDIA Nemotron-3 Diarization (Sortformer v3, OpenMDW-1.1, 402 MB), installed with
  `npm.cmd run setup:live -- --speakers`. It runs on an NVIDIA GPU (an hour of audio in about 4 s), or on the CPU
  (about 40 s).
- Use a headset if you can: with speakers, your mic also picks up the other people.
- **Meetings page:** Record, Import and Phone upload; a Today card; **Past notes** with search and **Folders** (group
  meetings by job, team or project; only a label in `meeting.json`, nothing on disk moves). Click a meeting for its
  side panel: Rename, Copy, Delete, Show in folder, its folder, and the Notes / Transcript tabs.
- **Started by mistake?** A recording under 20 seconds asks Keep or Discard before it's transcribed (no answer keeps it).
- **Open in note window** (the icon beside each past meeting on the Meetings page, and a button in its side panel)
  opens that meeting in the same meeting note window used while recording: My notes, Transcript, Summary and Ask
  anything. When a recording stops, the meeting bar offers **Open meeting** for the same window.
- **Meeting note:** beside the window while recording (or popped out, also from the meeting bar's *Notes* button).
  *My notes* (saved to `my-notes.md`, never sent anywhere), a **live transcript** while you record (a preview made on
  this PC; turn it off in Settings → Meetings), and the *Summary*. **Stop** there pauses for a minute so you can
  **Resume** the same meeting. Name "You" and "Them" and every line updates.
- **Ask anything** in the meeting note sends that meeting's transcript and notes, with your question, to Anthropic
  using your Claude key. It's off without a key.

### Recordings from your phone (in-person meetings)

Record with **Voice Memos** on the iPhone, then get the file to the PC one of two ways. It's transcribed locally and
appears in the Meetings list like any other meeting, with times on each line but no You/Them labels (everyone was on
one microphone).

- **From iPhone...** on the Meetings page shows a QR code. With the phone on the same Wi-Fi, scan it with the
  camera, then pick the recording on the page that opens (in Voice Memos first: tap the recording → ••• → *Save to
  Files*). The file goes straight to this PC over the local network; nothing touches the cloud. The page only
  exists while that panel is open (it closes when you leave the Meetings page or close the window, and after 30
  minutes unused), uses a secret link, and only answers devices on the local network. The first time, Windows may
  ask whether to allow Updraft (it may show as Electron) on networks: allow
  *Private networks*. Company or guest Wi-Fi that keeps devices apart will block it; use the next option instead.
- **Import recording...** picks any audio or video file already on the PC (copied by cable, email, etc.). The
  original is copied, never moved or changed.

Reading `.m4a`, `.mp3` and other formats needs **ffmpeg**: `npm.cmd run setup:whisper -- --ffmpeg-only` downloads
version 9.0.2 (about 115 MB, SHA-256 verified) to `%USERPROFILE%\.updraft\ffmpeg`. Without it, only 16 kHz mono
WAV files import; anything else stops with a message and its audio is kept, so *Retry transcription* works once
ffmpeg is installed.

`npm.cmd test` runs the automated tests. `UPDRAFT_LONG_TEST=1` adds a simulated 2-hour meeting,
`UPDRAFT_WHISPER_TEST=1` transcriptions with the real engine, and `scripts\live-test.ps1` drives the real app
(it plays speech out loud and presses the hotkeys). `node scripts\smoke-test.mjs` (after `npm.cmd run build`) starts a
throwaway test copy under `%TEMP%\updraft-smoke` (its own settings and data, no Claude key, mic closed) and checks every
page through Chrome's debugging protocol; it never touches your real Updraft.

### Optional AI cleanup

Turn on *Polish transcripts with Claude* in Settings to remove filler words, fix punctuation, apply self-corrections
("at 3, no, 4pm" → "at 4pm") and match the style of the app you're typing into. It's off by default. When on, the
**transcript text** (not audio) and the destination app's name are sent to Anthropic's API using your API key
(stored encrypted with your Windows account, or `ANTHROPIC_API_KEY`). Default cleanup model: Claude Opus 5.5 at low effort (meeting notes default to Claude Haiku 5.5);
Haiku 5.5 is faster and cheaper. If cleanup fails or takes over 10 s, the raw transcript is pasted instead.

### Microphone

*Keep microphone open* (on by default) keeps the mic running between dictations and includes the 300 ms before
you pressed the hotkey, so the first word is never clipped. The Windows mic-in-use indicator stays on while it's
enabled; turn it off to open the mic only while the hotkey is held.

### Pasting

Text goes in by clipboard swap: the helper saves your clipboard, puts the text on it, sends Ctrl+V, then restores
the old contents (unless something else changed the clipboard meanwhile). Dictated text is flagged to stay out of
Win+V history and cloud clipboard. If you're still holding a modifier, the helper waits up to 1 s, then releases it
before pasting. Windows blocks input into apps running as administrator; for those the text is left on the
clipboard for you to paste with Ctrl+V.

### Clipboard

A clipboard manager. Ideas came from [Ditto](https://github.com/sabrogden/Ditto): pinned ("sticky") clips, a quick-paste
window, Ctrl+1–9, plain-text paste, per-clip shortcuts, ignored apps, size limits and expiry. No code is taken from it.

- **Clipboard page:** keeps what you copy or cut in any app: text, links, images and copied file paths.
  - Newest first, with the app and time. Copying the same thing again moves it to the top.
  - A **Pinned** section on top: pin, unpin, reorder (↑ ↓), name an item, and give it its own global shortcut.
  - **Instant search.**
  - On each item: **Paste** (into the app you were using), **Paste as plain text** for text, **Copy**, **Pin**,
    **Delete** and **Phone**.
  - **Clear history** keeps pinned items and asks first.
- **Quick picker:** **Ctrl+Alt+C**, which you can change in Settings → Clipboard, opens a small picker over your app.
  Pinned items come first; start typing to search.
  - Up and Down move through the list. Enter pastes, Shift+Enter pastes as plain text, Ctrl+1–9 paste the first nine,
    Ctrl+P pins or unpins, and Esc closes it.
  - Shortcuts that clash with Updraft's are refused. Ones Windows reserves (Win key combos, Alt+F4...) or that every
    app uses (Ctrl+C...) get a warning.
- **Phone:** shows a QR code for a page this PC serves on your Wi-Fi only (no cloud, no app).
  - On the phone you can copy the item you offered, or send text or a photo (JPEG or PNG) into your clipboard history.
    It lands on the PC's clipboard, ready to paste.
  - The link has a random secret, only local-network devices are answered, and it closes when you close it or after
    15 minutes.
- **Privacy:**
  - Kept on this PC only, encrypted with Windows DPAPI in `%APPDATA%\updraft\clipboard`, apart from dictation
    history.
  - Never sent to Claude, the cloud or any connector.
  - Not kept: Updraft's own dictation pastes, text copied because you switched apps during a dictation, Transforms'
    copying, copies apps mark private (password managers), and apps you ignore. Common password managers are ignored
    by default.
- **Settings → Clipboard:**
  - Clipboard history on or off (on by default).
  - **Pause capture**, also in the tray menu.
  - **Keep history** for 30 days, 90 days (default), 1 year or forever. Pinned items never expire.
  - Apps to ignore, and the picker shortcut.
- **Fast:** Windows tells the helper when something is copied, so nothing is polled and idle costs nothing.
  - Copies are read once and saved in batches.
  - Text over 200,000 characters, images over 15 MB or 40 megapixels (size read from the image header first), and
    over 500 files are skipped.
  - At most 2,000 unpinned items are kept.
- The Windows-specific code is in `src/main/clipboard/windows.ts` (plus the helper), behind an interface a Mac or Linux
  version can implement. Tests and the throwaway test copy use an in-memory test clipboard, never your real one.

### Voice Test and Improvement (local only)

Updraft can measure how well it hears you, and help fix what it gets wrong. Nothing is sent or downloaded, and nothing
changes unless you click. Full steps: [docs/improvement-check.md](improvement-check.md).

- **Voice Test page:** read short phrases aloud. They cover HVAC terms, Daikin model numbers, names you add, numbers,
  punctuation and everyday sentences.
  - Each recording is labeled with the mic and place (AirPods, Headset, Office, Home, Truck...).
  - Recordings are kept in `%APPDATA%\updraft\voice-test`, separate from dictation history and unencrypted.
  - The **Library** lets you play, edit, delete one recording, or delete all of them.
- **Run check:** runs every recording through your current model and Dictionary on a separate, low-priority engine
  (no Claude), and reports:
  - word errors, names, numbers and punctuation;
  - delay after you stop talking;
  - the worst misses;
  - scores for each mic, place and kind of phrase.
- **Improvement page:**
  - your current models, the last score and date, and the history of past scores;
  - a monthly reminder card, which only reminds you and runs nothing by itself;
  - **Compare other models on this PC:** before and after results side by side. **Switch** appears only when a
    candidate clearly wins;
  - **one-click rollback**, with the old model kept until you remove it;
  - **Dictionary suggestions** from corrections you made twice, added only when you approve them;
  - **Export / Import** to move your Dictionary, approved corrections and recordings to another PC. Exports warn that
    they contain voice recordings.
- **Home → Your dictations:**
  - **Fix text** keeps only the words you changed, for suggestions.
  - **Save mistake** keeps that dictation's audio and your corrected text as a Voice Test sample, after you confirm.
    The audio is held in memory for 2 hours, then dropped.
- **Dictionary words reach every engine that can take them:** final dictation, meeting transcripts and the live
  Whisper fallback (as Whisper's prompt). The live Nemotron preview can't take a word list, so your Dictionary is
  applied to its text on this PC.

## Installing Updraft

`npm.cmd run dist` builds the installer, `release\Updraft-Setup-<version>.exe` (and `release\win-unpacked\`, the same
app unpacked). The installer:

- installs `Updraft.exe` for your account (default `%LOCALAPPDATA%\Programs\Updraft`; you can choose another
  folder), with **Start menu and desktop shortcuts** named Updraft, and **Updraft** in Settings → Apps (uninstall
  from there);
- bundles the keyboard/paste helper, the live dictation engine, and a CPU speech engine with `base.en`. Your own
  `%USERPROFILE%\.updraft\whisper` install (CUDA engine, bigger models) is used first when it's there;
- keeps your data in `%APPDATA%\updraft` and your meetings folder; uninstalling never deletes them;
- isn't code-signed (no paid certificate). The first time, Windows SmartScreen says "Windows protected your PC":
  click **More info**, then **Run anyway**.

Windows shows the app as **Updraft** in Task Manager, Apps, startup settings and app history; its helpers show as
`updraft-helper.exe`, `updraft-live.exe` and `whisper-server.exe`. Start with Windows keeps its old entry name, so it
never starts twice; turning it on in the installed Updraft points that entry at `Updraft.exe`.

Building it needs everything in Setup below, plus Visual Studio Build Tools (C++). The first run downloads
electron-builder's NSIS tools and the CPU speech engine (SHA-256 checked).

## Setup (macOS)

The Mac version is being built in phases on Apple Silicon. Dictation and the main app work now; meetings' computer
audio and the installable app are still to come. Prerequisites: Node.js 22+, Apple's Command Line Tools and CMake. Data uses the same names as on
Windows: `~/Library/Application Support/updraft`, `~/.updraft` and `~/Updraft Meetings` (moved once from the old
`wisper-clone` names, as on Windows).

```sh
npm install
node node_modules/electron/install.js
npm run build:helper:mac   # builds helper/target/release/updraft-helper from helper/mac (Swift)
npm run setup:whisper      # builds whisper.cpp v1.9.5 with Metal and ffmpeg 9.0.2, downloads large-v3-turbo-q5_0, all SHA-256 verified
npm run start:mac
```

`start:mac` opens Electron as its own app, so macOS asks for Microphone and Accessibility for it rather than for your
terminal. The prompts say "Electron" until there's a real Updraft.app. The default hotkey is **Right Option**.

The engine is built to run on any Apple Silicon Mac without developer tools or Homebrew: not tuned to this Mac's chip,
with Metal's GPU code built in, and setup fails if the program needs anything that doesn't come with macOS.
ffmpeg is built the same way, with only what reading recordings needs.

What's different from Windows:

- **Claude key:** kept in the macOS Keychain as `Updraft Claude key`, not in `settings.json`. Keychain may ask to allow
  `updraft-helper` after a rebuild; click *Always Allow*. History, notes and clipboard items are encrypted with a key
  Electron keeps in Keychain.
- **Open at Login** (Settings → General): starts quietly in the menu bar, with no window or Dock icon until you open it.
  It's a launch agent, `~/Library/LaunchAgents/com.tallteezsteez.updraft.login.plist`, there only while the setting is on.
- **Window transparency:** macOS's blur (vibrancy) behind the window; the same slider sets how much shows through. It
  stays while another app is in front, and is off when *Reduce transparency* is on in System Settings.
- **Clipboard:** macOS has no "something was copied" signal, so the helper checks a change counter twice a second. It
  skips copies marked private by the common `org.nspasteboard` markers. The app shown as the source is the one in front.
- **Shortcuts:** Cmd+1 to Cmd+9 for pages, Cmd+Enter to save, and Cmd+1–9 and Cmd+P in the quick picker. Hotkeys you
  set, like Control+Option+M, stay as they are.
- **Meetings:** computer audio comes from Apple's Core Audio tap in the helper (macOS 14.2 or newer; older Macs record
  your mic only). macOS asks for *System Audio Recording*, under Privacy & Security → Screen & System Audio Recording. Screen
  Recording isn't needed. The two tracks start aligned, and gaps such as switching to AirPods are filled with silence.
- **Meeting detection:** the helper reads which apps are using the mic, never any sound, and offers to record Teams or Zoom.
- **Live dictation and speaker labels:** there's no NVIDIA GPU, so Nemotron and the speaker model run on the CPU.
  `npm run build:live:mac` builds the engine (needs Rust), and `npm run setup:live` and `npm run setup:live -- --speakers`
  download the models (2.5 GB and 402 MB, SHA-256 verified). The engine needs macOS 14.0 or newer. Without it, live dictation
  uses Whisper pieces on Metal with `base.en`.
- `scripts/smoke-test.mjs` runs on a Mac too, through `scripts/smoke-mac.mjs`.
- `scripts/smoke-mac-start.mjs` starts Updraft the way macOS does, with the real clipboard code, and checks it finished
  starting. Run it after changes to startup: the page checks use a fake clipboard, so they can't catch a failure there.

### Updraft.app and the .dmg

`npm run dist:mac` builds `release/mac-arm64/Updraft.app` and `release/Updraft-<version>-arm64.dmg`, for Apple Silicon. Building
needs everything in Setup above, plus Rust. The result needs no developer tools or Homebrew: the helper, the speech engine, the
Fast model (`base.en`), voice detection, ffmpeg and the live engine program are inside. Other models download on the Speech Models
page. It's signed with Updraft's own certificate, not by Apple, so Gatekeeper still warns on a first install from the internet.

**It needs macOS 13.3 or newer**, because that's what the speech engine needs. Some features need more, and an older Mac gets
a notice once plus a note in Settings:

| Feature | Needs |
|---|---|
| Dictation, the main app, recording your mic, Whisper live preview | macOS 13.3 |
| Nemotron live dictation, speaker labels | macOS 13.4 |
| Recording computer audio, offering to record Teams and Zoom | macOS 14.2 |

### If a hotkey doesn't respond

The log (menu bar icon → *Open log file*) has the helper's view: `key tap:` lines give Accessibility, Input Monitoring and Secure
Input, and once per tap it notes whether an ordinary key and a modifier key have arrived, never which ones. Modifiers arriving
without ordinary keys means macOS is withholding them. While a password box or dialog is active, *Secure Input* does this to every
app, and the log names who holds it. Because this app isn't signed by Apple, a new build can leave a permission switch on for
the old build; `tccutil reset Accessibility com.tallteezsteez.updraft` and `tccutil reset ListenEvent com.tallteezsteez.updraft`
clear it, and macOS then asks again.

### Releasing, updates and speech models

- **Check for updates** (Settings → About) contacts GitHub only when clicked, reads `latest-mac.json` or `latest-windows.json` from
  this repo's `updates` branch, and installs nothing without you. Windows downloads, verifies and installs after you
  confirm. A Mac downloads, verifies and opens the .dmg, then shows what to drag where.
- **Releasing:** [releasing.md](releasing.md).
- **Testing an update without posting:** `node scripts/update-test-server.mjs release-test/<version>`, then start the older copy
  with `UPDRAFT_UPDATE_FEED=http://127.0.0.1:8977`. Only an address on this computer is accepted.
- **Speech Models** (a page in the sidebar) downloads everything but Fast, which comes with the installer, and checks each file's
  SHA-256. Nemotron and the speaker model are never in an installer, and on Windows with an NVIDIA card it adds the speed files.
- **Mac signature:** `node scripts/mac-signing.mjs` manages a free self-signed certificate in `~/.updraft-signing`, so every build
  has the same identity. **Never put that folder in the repo or any synced folder.** `backup <folder>` writes an encrypted backup
  and refuses iCloud, Google Drive, OneDrive, Dropbox, Desktop, Documents and the repo. `restore <backup.dmg>` puts it back.

### Open items on a Mac

- Meeting detection hasn't been tried with a real Teams or Zoom call.
- A long real call (10 minutes or more) hasn't been recorded, so any drift between the You and Them tracks is unmeasured.

### Dictating with the microphone key (optional, off by default)

Settings → General → *Dictate with the microphone key (F5)*. Apps can't read that key, so this asks macOS to report it
as a regular F5 (`hidutil`, from `0xC000000CF` to `0x70000003E`) and makes F5 your hotkey. It asks first and shows how
to undo it. A login item, `com.tallteezsteez.updraft.dictation-key`, applies it again after each restart.

- While it's your hotkey, the helper keeps F5 from other apps. With Command, Control or Option held, F5 passes through.
- If Updraft isn't running, the key acts as a plain F5, because the remap belongs to macOS.
- Turning it off removes the remap and the login item, restores your earlier hotkey, and gives the key back to Apple
  Dictation. Other `hidutil` remaps you have are kept.

To undo it by hand, with no other remaps in place:

```sh
hidutil property --set '{"UserKeyMapping":[]}'
launchctl bootout gui/$(id -u)/com.tallteezsteez.updraft.dictation-key
rm ~/Library/LaunchAgents/com.tallteezsteez.updraft.dictation-key.plist
```

(`launchctl` reports an error if the login item hasn't run since you turned this on. That's fine.)

## Setup (Windows)

Prerequisites: Node.js 22+ and a Rust toolchain.

```powershell
npm.cmd install
node node_modules\electron\install.js   # npm blocks install scripts by default; this fetches the Electron binary
npm.cmd run build:helper                 # builds helper\target\release\updraft-helper.exe
npm.cmd run setup:whisper                # downloads whisper.cpp + a model (~1.2 GB with CUDA) + ffmpeg, SHA-256 verified
npm.cmd start
```

For **live dictation** with Nemotron (optional; otherwise it uses Whisper pieces):

```powershell
npm.cmd run build:live    # builds live-engine\target\release\live-engine.exe (needs Visual Studio Build Tools, C++)
npm.cmd run setup:live    # Nemotron model (~2.5 GB) + NVIDIA's CUDA 13 runtime on a GPU PC (~1.4 GB), SHA-256 verified
```

`setup:live` installs to `%USERPROFILE%\.updraft\live`. `--cpu` skips the NVIDIA runtime. The Rust parts need
the MSVC toolchain: `rustup toolchain install stable-x86_64-pc-windows-msvc` (the scripts call it explicitly, so
your default toolchain doesn't change).

`setup:whisper` installs to `%USERPROFILE%\.updraft\whisper` (outside the project so it doesn't sync to
OneDrive). With an NVIDIA GPU it picks the CUDA build and `large-v3-turbo-q5_0`; otherwise the CPU build and
`base.en`. Options: `--cpu`, `--model small.en`. It also installs the Silero voice-detection model (864 KB), so
Whisper only transcribes stretches that contain speech: background noise, hum or music produce no text instead of
phantom phrases like "Thank you." If that model is missing, the app logs a warning and runs without it.

### Launching without a terminal

- **Start with Windows** (Settings → General) adds a sign-in entry, so the app starts quietly in the tray.
- **Create shortcuts** (Settings → General) adds *Updraft* to the Start Menu and Desktop. Older versions made
  shortcuts named *Updraft*; those are left alone and still work, so delete them yourself if you don't want both.
- Both run Electron directly on this folder, so they use whatever is in `dist/`: after changing code, run
  `npm.cmd run build` (or `npm.cmd start` once). Launching it while it's already running just opens the window.
- Without a terminal, output goes to `%APPDATA%\updraft\logs\main.log` (tray menu → *Open log file*).
  The log records timings, word counts, the target app and errors, **never your dictated words**. Older versions
  did write dictated text there: Settings → Privacy → *Clear log file* empties it (after asking).

Quit from the tray icon's menu (*Quit Updraft*), or Ctrl+C in the terminal if you started it with
`npm.cmd start`. `npm.cmd start -- --settings` opens Settings at launch, and `-- --meetings` opens Meetings
(both also work while the app is already running).

**Credits:** the Mocha theme uses colours from the [Catppuccin](https://github.com/catppuccin/palette) Mocha palette
(MIT license, `static/licenses/`). Fonts are IBM Plex Sans and IBM Plex Mono (SIL Open Font License, `static/fonts/`).

Environment variables override saved settings for one run (handy for testing; they're never saved):

| Env var | Effect |
|---|---|
| `UPDRAFT_HOTKEY` | Hold-to-talk combo, e.g. `RAlt`, `Ctrl+Shift+Space`, `F24`, `Ctrl+Win` |
| `UPDRAFT_LANGUAGE` | Spoken language code, or `auto` to detect |
| `UPDRAFT_MODEL` | Model name (`base.en`, `small.en`, `large-v3-turbo-q8_0`, ...) or a `.bin` path |
| `UPDRAFT_SAVE_RECORDINGS=1` | Also keep a WAV of each dictation in `recordings/` |
| `UPDRAFT_PASTE=0` | Don't paste transcripts (the pill still shows them) |
| `UPDRAFT_PASTE_RESTORE_MS` | How long the target app gets to read the clipboard before it's restored (default `250`) |
| `UPDRAFT_LOG_KEYS=1` | Log every key transition |
| `UPDRAFT_ACCEPT_INJECTED=1` | Accept synthesized keys (automated testing only) |
| `UPDRAFT_TEST_AUDIO` | Path to a mono 16-bit WAV used instead of the mic's audio (automated testing only) |
| `UPDRAFT_MEETINGS_DIR` | Save meetings here for this run instead of the folder in Settings (automated testing only) |
| `UPDRAFT_USER_DATA_DIR` | Use this folder for settings and logs, so a test copy can run beside the real app (automated testing only) |
| `UPDRAFT_WHISPER_DIR` | Use this speech-engine folder instead of `%USERPROFILE%\.updraft\whisper` (testing) |
| `UPDRAFT_FFMPEG` | Path to `ffmpeg.exe` for importing recordings (testing) |

If recordings come out silent, check *Settings → Privacy & security → Microphone → Let desktop apps access your microphone*.

> Use `npm.cmd` rather than `npm` if PowerShell's execution policy blocks `npm.ps1`.

## Layout

```
src/main/index.ts           app entry; wires helper -> key state -> dictation, tray, main window
src/main/dictation.ts       hold-to-talk state machine; transcribe -> clean up -> paste queue
src/main/settings.ts        settings store (JSON + env overrides, encrypted API key)
src/main/main-window.ts     the main window (sidebar, Home, Meetings, Settings pop-up); close = hide
src/main/settings-ipc.ts    IPC behind the Settings pop-up
src/main/app-ipc.ts         IPC for navigation, version, log file, Clear log file
src/main/fs-atomic.ts       write-to-temp-then-rename file saves
src/main/history/           dictation history: store (encrypted day files), service (rules), ipc, paste-again, cipher
src/main/hotkey-capture.ts  records a new hotkey from the helper's key stream
src/main/overlay.ts         the floating status pill
src/main/tray.ts            tray icon and menu
src/main/icon.ts            app icon pixels + .ico writer
src/main/launch.ts          start-with-Windows entry and Start Menu/Desktop shortcuts
src/main/log.ts             mirrors console output to the log file
src/main/cleanup.ts         optional Claude cleanup pass (Anthropic SDK)
src/main/helper.ts          spawns helper.exe, parses JSON lines, restarts it on crash
src/main/keys.ts            key names, hotkey parsing/matching, held-key tracking
src/main/recorder.ts        drives the hidden recorder window, collects PCM
src/main/stt/               speech-to-text provider interface + whisper.cpp server provider
src/main/wav.ts             WAV header encoder
src/main/config.ts          fixed tuning constants and test switches
src/main/meetings/          meeting recording: setup (wiring), controller (record -> transcribe -> notes pipeline),
                            capture (hidden recorder window), track-writer (chunked audio on disk), transcriber,
                            notes (Claude), markdown, library (meeting folders), detector, meeting-bar, meetings-ipc,
                            audio-import (ffmpeg -> room track), phone-upload (local Wi-Fi upload page + QR code)
src/main/platform/          OS-specific code; win/mic-usage.ts reads which apps use the mic (a Mac version adds mac/)
src/meeting-recorder/       hidden window: mic + computer audio ("loopback") -> two aligned 16 kHz tracks
src/meeting-bar/            renderer code for the prompt/recording bar
src/app/                    renderer code for the main window: main (navigation), home, meetings-page, note-panel
                            (meeting note), insights-page, dictionary-page (Dictionary and Snippets), style-page,
                            transforms-page, scratchpad-page, settings-popup, markdown, dom
src/main/note-window.ts     the popped-out meeting note window
src/main/meetings/live.ts   live meeting transcript (preview); meetings/ask.ts: Ask anything (Claude)
src/main/selection.ts       Transforms on selected text: release-to-fire hotkeys, Ctrl+C helper, copy/rewrite/paste flow
src/main/transformer.ts     Transforms' Claude call; clipboard-snapshot.ts saves and restores the clipboard
src/main/scratchpad-store.ts, history/insights-store.ts   encrypted Scratchpad notes and Insights totals
src/main/pill-layout.ts     where the pill sits
src/shared/dictionary.ts, style.ts, transforms.ts, insights.ts, meeting-text.ts, scratchpad.ts   shared rules and types
scripts/smoke-test.mjs      throwaway test copy + page checks (smoke-checks.mjs)
src/shared/readiness.ts     rules for Home's ready tiles and the Finish setup card (used by the page and the tests)
src/test/                   automated tests (node --test)
src/preload/                preload scripts exposing each window's IPC (app.ts for the main window)
src/recorder/               hidden window: getUserMedia + AudioWorklet -> 16 kHz PCM16, pre-roll buffer
src/overlay/                renderer code for the pill
static/                     HTML pages for the windows; app.html/app.css, bundled fonts and licenses
src/shared/                 message and settings types shared across processes
scripts/setup-whisper.mjs   downloads + verifies the whisper.cpp engine and model
helper/src/main.rs          Rust: WH_KEYBOARD_LL hook, stdio JSON protocol, paste worker
helper/src/clipboard.rs     clipboard snapshot / write / restore
helper/src/input.rs         SendInput: Ctrl+V, modifier release, Win-key Start-menu mask
helper/src/target.rs        foreground app + admin (elevation) detection
helper/mac/                 Swift: the same helper for macOS (event tap, Command+V, clipboard), same JSON messages
src/main/platform/mac/      macOS: permissions, default hotkey, the optional microphone-key remap
```

## Known gaps

- The Start-menu mask for Win-based hotkeys (an unassigned-key tap while Win is held) suppressed Start in
  isolated tests, and Ctrl+Win didn't open Start even without it, but the mask isn't fully verified end to end.
- Pasting into an admin window (expected: blocked, text left on the clipboard) hasn't been tested.
- AI cleanup hasn't been run against the live API yet (no key on the dev machine); its error paths are tested.
  The same goes for Ask anything, Style and Transforms.
- Automatic speaker labels (Speaker 1, 2, 3) are optional and off by default, and can be wrong. On a long meeting one
  person can come out as two speakers partway through (fix it with Merge). They were tested on recorded speech
  (LibriSpeech, AMI), not on your own calls.
- Transforms' Ctrl+C step uses a small PowerShell helper (from when the Rust helper couldn't be rebuilt on this PC; it now builds with the MSVC toolchain). It was tested
  in a test window only, not yet in Outlook, Teams, Excel or Chrome.
- The idle pill also shows over full-screen apps; turn it off in Settings if that gets in the way.
