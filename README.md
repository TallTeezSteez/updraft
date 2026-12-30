# Updraft

Updraft turns speech into text on your computer and pastes it wherever you are typing.

- Hold a key to speak and release it to paste your words.
- Double-tap the shortcut to dictate without holding it.
- See the words appear while you speak.
- Teach the app terms you use often.

![Updraft with sample data](docs/showcase/1.jpg)

## Get started

- **Download for Windows:** [Updraft-Setup.exe](https://github.com/TallTeezSteez/updraft/releases/latest/download/Updraft-Setup.exe). If Windows says "Windows protected your PC", click **More info**, then **Run anyway**. After that it updates itself.
- **Your voice stays on your computer.** Speech is turned into text on your PC, with no account and no subscription.

## What it does

- **Dictate anywhere:** hold the hotkey (Right Ctrl + F13 at first, change it in Settings) and talk. Double-tap for hands-free.
- **Live preview** of your words while you talk, if you want it
- **Dictionary and snippets,** so names and terms come out right and short phrases turn into whole paragraphs
- **Meetings:** records you and the call as two tracks, then writes the transcript on your PC
- **Clipboard history** with search, pins and a quick picker
- **History and insights,** kept on your PC and encrypted
- **Connectors:** let Claude, ChatGPT or Gemini read your meetings, if you turn it on

Optional extras use your own Claude key: cleaning up what you said, meeting notes, and rewriting selected text. They send text, never audio, and they're off until you add a key.

A graphics card from NVIDIA makes it faster, but it isn't needed. The Mac version is built from this code on an Apple Silicon Mac.

## Build it yourself

You need [Node.js](https://nodejs.org) 22 or newer and [Rust](https://rustup.rs). On Windows:

```powershell
npm.cmd install
node node_modules\electron\install.js
npm.cmd run build:helper
npm.cmd run setup:whisper
npm.cmd start
```

More: [how everything works](docs/guide.md) (including the Mac), [how it's built](ARCHITECTURE.md), [connectors](docs/connectors.md), [releasing](docs/releasing.md). Rules for coding agents: [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE). Updraft uses [whisper.cpp](https://github.com/ggml-org/whisper.cpp) and OpenAI's Whisper models (MIT), [Electron](https://www.electronjs.org) (MIT), IBM Plex (SIL Open Font License) and [Catppuccin](https://github.com/catppuccin/catppuccin) colors (MIT). Other speech models are downloaded only when you choose them and have their own licenses.
