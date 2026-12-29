# Updraft: rules for every agent

Updraft: hold a hotkey, talk, let go; the text appears at the cursor. Electron + TypeScript, a Rust helper and live engine on Windows, a Swift
helper on the Mac. `docs/dictation-path.md` is the one-page map; read `ARCHITECTURE.md` before changing anything on it.

## Working with the owner
"The owner" is the person this copy belongs to, and isn't a developer. Plain words, lead with the answer, keep it short. He doesn't open GitHub:
open the pull request, wait for the Windows check, and merge it once it passes. Ask before deleting, moving or overwriting anything outside the
change you were asked to make. Stop and ask for things only he can do, privacy decisions (like writing dictation audio to disk), spending money,
or deleting his data.

This repo is public. No names, addresses, company details, keys or paths with a user name, also in tests, commits and pull requests.

## Dictation never gets slower or worse
These count for every change that touches recording, speech-to-text, cleanup, Dictionary, paste, the pill or the live preview, and for anything new
that runs in the background.
1. **Measure first.** No speed or accuracy claim without a bench result (`docs/optimization/bench.md`).
2. **The baseline is sacred.** `docs/optimization/baseline-<machine>.json` is only replaced after a change is merged. Never edit numbers by hand.
3. **One change per experiment,** on its own branch.
4. **Keep only clear wins.** On the same machine, all of: word errors not above the baseline + 0.3 points; no more missed names or numbers; p95 delay
   from release to text not above the baseline + 5%; no text on the silent clips; typecheck and tests pass. An optimization also has to
   improve something.
5. **Keep a way back.** Engine and model swaps sit behind a setting, with the old path as the fallback.
6. **Same machine, same conditions.** Run `node scripts/bench-preflight.mjs` first (not on a locked screen, a busy GPU or with a game open), run the bench
   through `node scripts/bench-lock.mjs run ...`, three times, and use the middle result. Never ask the owner to stop using his PC for it: if it
   isn't quiet, say the change still needs its check.
7. **Log it** in `docs/optimization/scoreboard.md`: what was tried, the numbers, kept or dropped, and why.

In comments, "Dictation Guard" means that check: dictation measured with the new thing switched on and running.

## Privacy
Audio, dictated words, meetings and Voice Test recordings never go into the repo, the log or a cloud service. The log gets timings and counts only.
Anything sent to Claude is text, needs the owner's own key, and is off until he turns it on.

## New things
- New features sit behind a setting, off until the owner turns them on. A new screen or big visual change gets a picture he approves first.
- Ideas wait in `docs/ideas.md`.
- Check a new speech model's license before it ships, and write it in `docs/`. Downloads are checked by SHA-256: update the hash with the download.

## The code
- **Look:** `theme/` is a copy of the `theme/` folder in https://github.com/TallTeezSteez/app-team. Never edit it here: change it there, then copy the folder back. `static/app.css` is
  only Updraft's own parts, built from the theme's variables: no color, corner or shadow by hand. Pop-ups are `<ud-modal>` (`src/app/modal.ts`). The
  pill and live preview are on the dictation path and keep their own styles.
- Before every commit: `npm run typecheck`, `npm run lint`, `npm test`. `npm run knip` finds unused files and exports. Shared modules import each
  other with `.js`.
- Releases: Actions > Release (`docs/releasing.md`).
- Docs: short sentences, plain words, numbers in tables.
