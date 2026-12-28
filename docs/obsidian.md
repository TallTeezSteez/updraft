# Obsidian: save meeting notes to your vault

When a meeting is done, Updraft can save its AI notes as a Markdown file in a folder you pick, like your Obsidian
vault. It is off until you pick a folder. It doesn't need the Connectors switch.

## Turn it on

1. Open **Settings › Connectors**.
2. Under **Your accounts**, next to Obsidian, click **Pick folder**.
3. Pick your vault (or a folder inside it).

The row then says "Saving to <folder>". **Change** picks another folder. **Stop** turns it off.

## What gets saved

One file per meeting, named like `2026-11-03 Weekly sync.md`. It holds the meeting's AI notes (`notes.md`) with a
short header Obsidian shows as properties:

| Property | Example |
|---|---|
| title | Weekly sync |
| date | 2026-11-03T09:30 |
| duration | 45 min |
| app | Teams (left out when you started it by hand) |
| updraft-id | the meeting's folder name |

| | |
|---|---|
| My notes (`my-notes.md`) | Never read, never saved |
| Speaker names you typed | Left out |
| Transcript and audio | Not saved there |
| A meeting with no AI notes | Nothing is saved |
| Meetings from before you turned it on | Not saved (no backfill) |

## Your files are safe

| | |
|---|---|
| A file with the same name already there | Updraft adds " (2)", " (3)" and so on. It never overwrites a file it didn't write. |
| New notes for the same meeting (Retry, or new notes) | Updraft replaces its own earlier file. No duplicates. |
| You edited that file in Obsidian | Updraft leaves it alone and saves the new notes as a new file. |
| You rename the meeting later | The file in your vault keeps its name. |
| You import the same recording twice | Each meeting gets its own file. |
| Updraft stopped in the middle of a save | Its hidden `.updraft-….tmp` file is deleted the next time it saves (once per session, only if over an hour old, only in your vault folder). |
| Names | Safe for Windows and Mac: no `\ / : * ? " < > \|`, no `# ^ [ ]`, no names like CON, at most 120 characters. |
| The folder is gone (unplugged drive, typo) | Updraft doesn't make it. The row says "Last save failed (folder-missing)". |

Updraft keeps a small list of which file it saved for each meeting in its data folder (`obsidian-exports.json` in
`%APPDATA%\updraft`). That's how it knows which file is its own.

## Folders it won't use

- **A folder inside your meetings folder, or one that holds it.** Saving there would make the Meetings page re-read
  every meeting. Updraft says so and asks for another folder.
- **A cloud folder (OneDrive, Dropbox, iCloud)** works, but Updraft warns you once when you pick it: notes saved there
  are uploaded to that service.

## If something goes wrong

The row says "Last save failed (code)". The next save that works clears it.

| Code | What it means |
|---|---|
| folder-missing | The folder isn't there. Plug the drive back in, or click Change. |
| not-a-folder | The path is a file, not a folder. Click Change. |
| no-permission | Windows won't let Updraft write there. Pick another folder. |
| disk-full | The drive is full. |
| file-busy | Another program held the file. It saves again next time. |
| inside-meetings | The folder is inside the meetings folder. Click Change. |
| notes-unreadable | The meeting's notes file couldn't be read. |

Updraft's log only ever gets the code, never note text or titles.

## Does it slow down dictation?

No work happens on the dictation path.

- The meeting pipeline only hands the meeting over and moves on. It never waits for a save, so a slow OneDrive folder
  can't hold up the next meeting.
- Saves run one at a time, with Windows' background file calls, never blocking Updraft's main part.
- A save waits while you dictate (recording, transcribing or pasting), then runs.
- It reads `notes.md` by its own path (and, only to tell two imports of one recording apart, the other meeting's
  `meeting.json` by its path). It never opens a meeting folder itself. On Windows, opening a folder updates
  its "last opened" time, which made the Meetings page reload every meeting (see `docs/connectors.md`). A test checks
  that saving never sets that off.

**For the bench keeper (Dictation Guard).** A test copy started with `UPDRAFT_USER_DATA_DIR`, `UPDRAFT_MEETINGS_DIR`,
`UPDRAFT_LOOP_DELAY_LOG=1` and `UPDRAFT_OBSIDIAN_GUARD=<n>` saves the newest `n` finished meetings to the Obsidian
folder again every 2 seconds. Seed meetings with `scripts/connectors-page-guard.mjs --seed`, pick a OneDrive folder in
the test copy, then dictate and read the `[loop]` lines. The flag does nothing without the two test folders.

## Library and license

Hand-written, no new library.

## Drift (Nov 15, 2026)

When Drift is on this computer, the same notes also go to Drift on their own, with no folder to pick:

| What | Where in Drift |
|---|---|
| Meeting notes | `Notes/Meetings`, with an "Open in Updraft" link at the end |
| The meeting's open to-dos | A "To-dos - <title>" note in `Inbox` |
| Screen recording transcripts (and summary) | `Notes/Recordings` (the video stays where it is) |
| Screenshots (right-click › Send to Drift) | Picture in `Files/Screenshots`, page with its text in `Notes/Captures` |
| Scratchpad notes | Copied into `Inbox` once; Updraft's Scratchpad tab then hides |

Switch: **Settings › Connectors › Drift**. Same safety rules as above: new files only, never replaces one.
If your Obsidian folder is already inside Drift's notes folder, meetings go there once, not twice.
