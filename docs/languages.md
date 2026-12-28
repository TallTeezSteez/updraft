# Spanish and other languages

Pick a language in **Settings → Dictation → Language**. English works exactly as before. Everything below is only
about the other languages (and "Detect automatically").

## The catch: some models are English only

| Model | Understands | Size |
| --- | --- | --- |
| Fast (base.en) | English only | 148 MB |
| Balanced (small.en) | English only | 488 MB |
| Accurate (large-v3-turbo-q5_0) | Spanish and about 100 other languages | 574 MB |
| **Fast, any language** (base) | Spanish and about 100 other languages | 148 MB |
| **Balanced, any language** (small) | Spanish and about 100 other languages | 488 MB |

The last two are new. They download on the **Speech Models** page.

## What Updraft does for you

| You have | Language is | What runs |
| --- | --- | --- |
| Any model | English | Your model, same as before |
| Accurate | Spanish | Accurate |
| Fast (base.en) | Spanish | Fast, any language. If that isn't downloaded: Balanced, any language, then Accurate |
| Balanced (small.en) | Spanish | Balanced, any language. If not: Fast, any language, then Accurate |
| Only English models | Spanish | Your English model, and Settings tells you to download "Fast, any language" |

- Settings shows a line under Language saying which model is used, or what to download.
- The speech engine and live preview restart when you change the language or finish a download.
- **Live preview:** the English Nemotron live engine is English only, so for other languages the live box uses the
  "any language" Whisper models instead. Unless you turn on the switch below.
- Meetings follow the same rules.

## Live preview in other languages (new, off by default)

Settings → Speaking → **Live dictation in other languages** (setting `livePreviewOtherLanguages`). With it on, and
Language set to anything but English, the live box uses **NVIDIA Nemotron 3.5 ASR Streaming** (multilingual) instead
of Whisper pieces. Download "Live Preview, other languages" on the Speech Models page first (or
`npm run setup:live -- --languages`).

| Language is | Switch | Live box uses |
| --- | --- | --- |
| English | on or off | The English Nemotron, same as before |
| Spanish, French, German, ... | off | Whisper pieces, same as before |
| Spanish, French, German, ... | on, downloaded | Nemotron 3.5 in that language (GPU first, then the CPU if it keeps up, then Whisper pieces) |
| Detect automatically | on, downloaded | Nemotron 3.5, picking the language itself |
| A language Nemotron 3.5 doesn't have | on | Whisper pieces |

- It's only the preview. The pasted text still comes from the speech model when you let go.
- Japanese and Chinese are sent as `ja-JP` and `zh-CN`; most others by their two-letter code.
- NVIDIA's card calls 32 languages ready to use (19 "transcription-ready", 13 "broad coverage"); others run but less well.

| File (folder `nemotron-3.5-asr-streaming-0.6b-onnx`) | SHA-256 | Bytes |
| --- | --- | --- |
| config.json | d538922d70151e2a0bc1153d8e02cdf341d8d059d1e33ab4365cdb1a958c3fcc | 2,995 |
| tokenizer.model | ce3895e40806f02a26c3a225161b96ef682d6c0054bae32a245dec4258d7d291 | 406,554 |
| decoder_joint.onnx | a4258dfb3a4c5c15ef3ff7e52483bf9b4fcf721ae5a8d2dac777178e8fa39252 | 97,653,235 |
| encoder.onnx | 487519292b5b12178442dabc9ad5803f859354680ec929140d4027dceb16a20d | 4,161,952 |
| encoder.onnx.data | 1cdddec47b0570170183716dff74df8ca827facb41b11302ebdd479616171988 | 2,495,361,024 |

From the parakeet-rs export (`altunenes/parakeet-rs`, pinned commit 664cc742), run by parakeet-rs 0.5.0
(MIT OR Apache-2.0). The model is NVIDIA's, under the **OpenMDW License 1.1** (https://openmdw.ai/license/1-1/),
the same license as Speaker Labels. It allows use and sharing, paid or not. A LICENSE-NOTICE.txt is written next to it.

## Licenses

Both new models are OpenAI Whisper weights converted by whisper.cpp, under the **MIT license**, the same as Fast and
Balanced. They download from the same pinned Hugging Face commit (`ggerganov/whisper.cpp`, 5359861c), SHA-256 checked:

| File | SHA-256 | Bytes |
| --- | --- | --- |
| ggml-base.bin | 60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe | 147,951,465 |
| ggml-small.bin | 1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b | 487,601,967 |

## Not measured yet

The bench only has English clips, so there are no Spanish speed or accuracy numbers yet. Nemotron 3.5 hasn't been run on real
audio here yet either (built and checked on Linux; the Windows build is checked by the Windows live-engine check). English numbers don't change:
nothing in the English path changed.
