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

<!-- app-team:begin -->
## App team
This app uses the shared app team (repo app-team). This app's own rules win over the team's files, except on the owner's firm rules for all his apps: one family look, every feature free forever, nothing private in the code, and what waits for his go. An older rule here that says otherwise? Follow the firm rule and tell the Lead, who gets the old line fixed.
- "The owner" is the person this app belongs to. In the thread they talk to, you're the Lead: follow `.team/lead.md`. With a job card, you're a helper: follow `.team/rules.md` and the role it names, and skip the Lead's files.
- **All of this app's rules count for both Claude and Codex.** If `CLAUDE.md` holds more than a line that points here, those are rules too. Codex: read it, and when it's long, search it for the parts your job touches. New rules go in this file.
- **Team scripts** run as `.team/run.cmd X.py`, in PowerShell or Git Bash. It finds a Python even when `python` isn't there.
- **Start by getting the latest,** work on a branch, and push before you stop. The owner works from several computers.
- **Every agent keeps the board true.** New thread: read it with `.team/run.cmd board.py`. Before starting, find or create its issue and `--take "Job (#12)"`. Pick one up from another chat: `--take` with `--from`. Changed or stopping: `--update`. Finished: `--done`, in the same turn. Helpers only use `--note`. The exact lines are in `.team/board.md`. Only `docs/milestones.md` may also track goals. Follow `.team/showcase.md` for visible changes, proven milestones and screenshots.
- **One repo per app.** The board, directions and job issues are in this app's own repo, and that can be public: nothing private on them, no open security hole, nothing about money. The business page and server plan go in the owner's own notes, never on GitHub.
- **He never waits for tests.** A change goes to a preview link he can try within minutes, then you start his next job. Full checks run later, in one batch, before the main version: `.team/previews.md`.
- **Stop and ask first:** database changes, deleting data, sign-in, payments, who can see what, anything public, anything that costs money.
- **The owner's newest direction wins** over older docs, screens and your own memory. Before you change how something looks or works, run `.team/run.cmd directions.py WORD`. A new one? The Lead writes it there in the same turn (`.team/directions.md`).
- **One family look for every app:** `.team/family-look.md`. No fonts, text sizes or colors written by hand.
- **No personal info or keys** in code, commits, pull requests or sample data. Write "the owner", never a name.
- **Use the team's skills.** They are our set ways of doing a job, the same for Claude and Codex: a wish or change `brief`, a new app idea `team-idea-check`, building a new app `team-new-app`, one feature from screen to data `team-feature`, a bug `team-fix`, going public `team-launch`, servers and costs `team-scale`, a check or a messy app `team-review`, junk files `team-cleanup`. No skill button? Read `.agents/skills/<name>/SKILL.md`. Where a general add-on skill covers the same thing, like brainstorming, planning, branches or reviews, the team's way wins.
- No favourites between Claude and Codex. The Lead picks with `.team/lead.md`, `.team/models.md` and `.team/scoreboard.md`, and hands work over with `.team/handoff.md`.
- Plain words to app words: search `.team/word-book.md` and `.team/my-words.md`.
- Don't edit the team's files here. Change them in the app-team repo, then run its installer. `.team/my-words.md`, `.team/scoreboard.md` and `.team/app.json` are the exceptions.
<!-- app-team:end -->
