# The bench

The bench is a ruler. It says how many words the speech engine gets wrong and how fast it is, on this PC.
It never changes how Updraft dictates.

## What it measures
| Thing | What it means |
|---|---|
| Word errors | Words wrong out of all words, in %. Uses the same scoring as Improvement, Run the check. |
| Missed names, numbers | Dictionary words and numbers that did not come out exactly right. |
| Punctuation | Commas, periods and question marks that were missing. |
| p50 / p95 delay | The middle and the slow-end time the engine takes per clip. |
| Silent clips | Six made-up clips with no speech: silence, room noise, pink noise, fan, typing, cough. Any text out of them is a failure. It must be 0. |
| Real dictation (optional) | Timings from the app's log of your actual dictations, by step. |

## How to run it
Close games and heavy apps first. Same PC and same mic set every time.

    npm run bench -- --label baseline

It runs 3 times and reports the middle run. First you need Voice Test recordings (Updraft, Improvement, Voice Test).
Without them, use `--extra <folder>` with WAV files and a same-name `.txt` holding the correct text.

Useful options:
| Option | What it does |
|---|---|
| `--label <name>` | Names the result. |
| `--runs 3` | How many times to run it. |
| `--model <name or path>` | Try another speech model. |
| `--setting key=value` | Change a setting for this run only (model, language, threads, vocabulary). Repeat it for more. |
| `--compare <baseline.json>` | Prints KEEP, DROP or INCONCLUSIVE against a saved baseline. |
| `--field-days 14` | Adds the summary of real dictation timings from the log. |

## Where results go
- The result file: `<data folder>/bench/<date>-<label>.json`. Data folder: Windows `%APPDATA%\updraft`, Mac `~/Library/Application Support/updraft`.
- It holds scores and timings only. No audio, no words.
- A second file ending `.local-worst.json` holds the worst misses with words from your recordings. Keep it local. Never put it in the repo.
- Only the bench keeper copies a result into `docs/optimization/` as the baseline.

## Reading the verdict
KEEP only if nothing got worse and something got clearly better (rules in AGENTS.md). INCONCLUSIVE means the runs varied
more than the difference being judged, so run it again with more runs.

## About the timing line
Each dictation writes one `[timing] {...}` line to the log: numbers and the engine name only, never your words.
The paste step only answers after the clipboard-restore wait, so `releaseToTextMsEstimate` is `releaseToDoneMs` minus
that wait. It is an estimate.
