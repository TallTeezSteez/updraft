# Pause music and videos while I dictate

Settings › Speaking › **Pause music and videos while I dictate**. Off by default (setting `pauseMediaWhileDictating`).

When it's on, whatever is playing pauses when you press the hotkey. Once your text is in (or the dictation is
cancelled or fails), only what Updraft paused starts again.

## How it works

| Step | What happens |
|---|---|
| Key down | The app sends one message to the helper, after the mic has been asked to open. Nothing waits for it. |
| Key up | The helper stops pausing for that dictation, even if Windows was slow to answer. |
| Text in, cancelled or failed | The helper plays again only the players it paused, and only if they're still paused. |
| Two dictations overlap | Nothing plays again until the newest one is done. |

- Decision rules: `src/shared/media-pause.ts` (tested in `src/test/media-pause.test.ts`).
- Windows: `helper/src/media.rs`. It uses Windows' media sessions (the ones in the volume pop-up). It works with
  Spotify, browsers, the Media Player app and any app that shows up there. The helper starts its media thread only
  on the first media message, so it costs nothing while the setting is off.
- Mac: `helper/mac/Media.swift`. It only knows **Music and Spotify**, through AppleScript. A player that isn't open is
  never started. The first time, macOS asks whether Updraft may control each player. Browsers and videos keep
  playing on a Mac.

## Limits

| Limit | Why |
|---|---|
| Mac: only Music and Spotify | macOS has no public way to pause any app. |
| Mac: a permission question the first time | macOS asks before one app controls another. Until you allow it, nothing pauses. |
| Windows: apps not in the volume pop-up aren't paused | Some games and older players don't report to Windows. |
| If you press play yourself while dictating, it keeps playing | Updraft only plays again what is still paused. |

## Library and license

| What | License | Where |
|---|---|---|
| `windows` crate 0.62 (Microsoft's Rust bindings for Windows), features `Foundation` and `Media_Control` | MIT OR Apache-2.0 | https://github.com/microsoft/windows-rs |
| AppleScript (`/usr/bin/osascript`), part of macOS | Comes with macOS; nothing is bundled | - |

The idea came from FluidVoice (GPLv3). None of its code was looked at or used; this is Updraft's own.
