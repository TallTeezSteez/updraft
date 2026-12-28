# Releasing Updraft

**Windows:** this repo > **Actions > Release > Run workflow**. Leave the version blank for the next number. GitHub builds the installer, posts it,
downloads it again to check it, and changes the version file last.

**Mac** (optional, after Windows): on an Apple Silicon Mac, `git pull` and `npm run release`. It builds the version Windows just got.

The download links never change:
- https://github.com/TallTeezSteez/updraft/releases/latest/download/Updraft-Setup.exe
- https://github.com/TallTeezSteez/updraft/releases/latest/download/Updraft-Mac.dmg

Release notes come from `release-notes/<version>.md`, or what you type in the box. The app reads its version files from the `updates` branch
(`latest-windows.json`, `latest-mac.json`), and picks up a new version by itself once it's a day old.

Making your own version? Use your own keys (below), and change `RELEASES_REPO` in `src/main/updates/service.ts` and `REPO` in `scripts/release.mjs`.

## The signing keys

Every version file Updraft posts is signed. Updraft only updates **by itself** from a file signed with one of its two
built-in keys. The Check for updates button doesn't need a signature, so older version files still work with it.

### The two keys
| Key | Where it lives | Used for |
|---|---|---|
| **Daily** | `C:\Users\<you>\.updraft\release-keys\daily.pem` on the PC, `~/.updraft/release-keys/daily.pem` on the Mac | Signs every release. GitHub has it too, as the `UPDRAFT_RELEASE_KEY` secret (`scripts/give-release-key.ps1`) |
| **Backup** | Offline: a USB stick in a drawer. Not on either computer day to day | Only if the daily key is lost or leaked |

The app holds only the **public** halves (`src/main/updates/verify.ts`). They can't sign anything. The private
`.pem` files must never go in the repo, a chat, email, a cloud folder or a Claude run folder.

### What the release script does
- Checks for the daily key **first**, before it builds, changes or posts anything. Missing or wrong key: it stops
  and says so. Nothing is posted.
- Signs the version, the download link, the file name, its size, its fingerprint, the release notes and the release
  date. Release notes must stay under 5000 characters.
- Another key file can be used with `UPDRAFT_RELEASE_KEY=<path to .pem>` (for example, the backup key).
- A `--dry-run` without the key still works; its test version file just isn't signed.

### Copy the daily key to the Mac (by hand, once)
1. On the PC, copy `C:\Users\<you>\.updraft\release-keys\daily.pem` to a USB stick.
2. On the Mac, make the folder: `mkdir -p ~/.updraft/release-keys`
3. Copy `daily.pem` from the stick into `~/.updraft/release-keys/`, then: `chmod 600 ~/.updraft/release-keys/daily.pem`
4. Delete it from the stick (unless that stick is the offline backup).

### Keep the backup offline
1. Copy `backup.pem` (from `C:\Users\<you>\.updraft\release-keys\`) to a USB stick, ideally an encrypted one.
2. Delete `backup.pem` from the PC once the copy is safe. Keep the stick somewhere safe, away from the computers.
3. If the daily key is ever lost: release with `UPDRAFT_RELEASE_KEY=<stick>/backup.pem`, then make a new key pair,
   replace the lost key's public half in `verify.ts`, and ship that.

### Making a new key pair
Always with a small script that writes the private key straight into `.updraft\release-keys\` and prints only the
public half. Never paste a private key into a chat (Claude included), an email or a document.

## Testing automatic updates on this computer (Dictation Guard)
| Step | Command or setting |
|---|---|
| Build a test version | `npm run release -- <version> --dry-run` |
| Serve it, signed, dated 2 days ago | `node scripts/update-test-server.mjs release-test/<version> --sign` (add `--kbps 2000` for a slow download, `--paused` or `--fresh` to test the brakes) |
| Start the test copy | `UPDRAFT_UPDATE_FEED=http://127.0.0.1:8977`, `UPDRAFT_UPDATE_TEST=1`, `UPDRAFT_UPDATE_FIRST_CHECK_MS=5000`, and turn on Settings › About › Update automatically |

`UPDRAFT_UPDATE_TEST` only works with a feed on this computer. A development copy then downloads, but never installs.

## The pause switch
`"autoPaused": true` in a posted `latest-*.json` stops automatic updates for that system. It sits outside the
signature, so you can flip it on GitHub without the key. The button still offers the update.
