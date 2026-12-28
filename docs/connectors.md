# Connectors: let Claude Code read your meetings

Connectors lets Claude Code on this PC search your Updraft meetings. It can read transcripts and AI notes. It can't
change or delete anything. It is off until you turn it on.

## Turn it on

The easy way: **Settings › Connectors**.

1. Turn on **Let AI apps search my meetings**.
2. Next to Claude Code, click **Connect**.
3. Read what it will be able to see, then click **Allow**. Updraft sets up Claude Code for you.
4. Start a new Claude Code chat.

The tray's **Connectors (Claude Code)** check mark is the same switch as the page's. They always agree.

If Updraft can't find Claude Code, the page says so and offers **Copy setup** instead. Or use the tray:

1. Right-click the Updraft icon in the tray.
2. Click **Connectors (Claude Code)**. A check mark appears.
3. Click **Copy Claude Code setup**.
4. Open a terminal, paste, and press Enter.

The pasted line looks like this (your key is different):

```
claude mcp add --scope user --transport http updraft http://127.0.0.1:47821/mcp --header "Authorization: Bearer <key>"
```

It works in every folder you use Claude Code in.

Now ask Claude Code things like "What did we decide in Tuesday's budget meeting?"

## What Claude Code can do

| Tool | What it does |
|---|---|
| `list_recent_meetings` | Lists meetings, newest first (50 at most) |
| `search_meetings` | Finds meetings with all your words in the title, transcript or AI notes (20 at most) |
| `get_transcript` | One meeting's transcript (100,000 characters per call) |
| `get_meeting_notes` | One meeting's AI notes (100,000 characters per call) |

Every tool only reads, the two dictation tools below too. There is no tool to edit, rename or delete.

## Dictation history

Off by default. Under **Let AI apps search my meetings** there's a second switch: **Also let them search my
dictation history**. It's greyed out while Connectors is off. Turn it on and the AI apps on this PC get two more tools:

| Tool | What it does |
|---|---|
| `search_dictations` | Finds dictations with all your words, newest first (20 at most) |
| `list_recent_dictations` | Lists dictations, newest first (50 at most) |

| | |
|---|---|
| What it reads | Your dictations from Home's history: time, app, word count and text (2,000 characters each at most). Never failed dictations, audio or anything older than **Keep history for** |
| How far back | The last 7 days unless the AI app asks for other days. 31 days at most per call |
| Who can use it | Only apps on this PC (Claude Code, Gemini CLI, Claude Desktop). Web and phone AIs never get these tools |
| History off on Home | Nothing is kept, so there's nothing to search. The page says "History is off on Home, so there's nothing to search." |
| After you flip it | AI apps need a new chat to see the change |

**Where the text goes.** The page says it under the switch: "When an AI app finds a dictation, its text goes to that
app's AI company (like Anthropic or Google), the same as text you paste into a chat. Web and phone AIs never see your
dictations."

**The approval sheet.** While the switch is on, Connect for an app on this PC adds a ✓ line: "Search and read your
dictations from the last 31 days at most". While it's off, the ✕ list says your dictation history isn't shared.

**It stays out of dictation's way.**

| | |
|---|---|
| Main's time | Updraft's main part reads the encrypted history files and decrypts at most about 10 ms per 100 ms |
| While you dictate | Nothing is decrypted while a dictation runs, nor in the half second after one |
| What it opens | Only the day files in the asked days, newest first |
| Kept between calls | Nothing |

**The read log shows counts only.** A search shows as "Searched dictations", a list as "Listed dictations", and the
Meeting column says how many dictations were returned ("3 dictations"). The log keeps only how many: never the text,
the times or the search words.

## Clipboard history

Off by default (`connectorsClipboardEnabled`). Below the dictation switch there's a third one: **Also let them search
my clipboard history**. It's greyed out while Connectors is off. Turn it on and the AI apps on this PC get two more
tools:

| Tool | What it does |
|---|---|
| `search_clipboard` | Finds things you copied with all your words, newest first (20 at most) |
| `list_recent_clipboard` | Lists things you copied, newest first (50 at most). With an `id`, just that one item in full |

| | |
|---|---|
| What it reads | Text, links and pictures from clipboard history: time, app and text (500 characters each in a list, 20,000 for one item). Never copied files, deleted items or anything past **Keep history** |
| Pictures | A list or search sends at most 2 small previews. One item by `id` sends the picture made smaller (1024 px, 200 KB at most). Pictures up to 8 MB (40 megapixels; a full 4K or 5K screenshot fits) are sent; bigger ones are "too big to share" and only their size is sent. (Before Nov 13 the limit was 1 megapixel / 1 MB.) |
| Secrets | Text that looks like a password, key, token, card number or a fresh 6-8 digit code shows as "[hidden: looks like a secret]". This isn't perfect |
| Links | A link's part after "?" is cut when it carries a token, key, code or signature (search doesn't look at the cut part). Webhook links (Slack, Discord, Teams, Zapier, Telegram) are hidden |
| One item by `id` | Only items from the last 31 days, like a list |
| How far back | The last 7 days unless the AI app asks for other days. 31 days at most per call |
| Who can use it | Only apps on this PC (Claude Code, Gemini CLI, Claude Desktop). Web and phone AIs never get these tools |
| Clipboard history off | Nothing is kept, so there's nothing to search. The page says so |
| After you flip it | AI apps need a new chat to see the change |

**The warning.** The page says it under the switch: "AI apps on this PC can then read anything you copied in the last
31 days at most, including passwords copied from Chrome, Edge or other apps that don't hide them. Text that looks like
a password, key or code is hidden, but not perfectly. Copied text could also try to trick an AI app, so treat its
answers with care. What it reads goes to that app's AI company. Web and phone AIs never see your clipboard."

**It stays out of dictation's way.** The same care as dictation history: nothing runs while a dictation does, nor in
the half second after one, and at most about 10 ms of main's time per 100 ms. Search only looks at the first 8,000
characters of each item. Sending one picture: Updraft reads it in one short step that waits its turn, then a separate worker thread decodes
it and makes it smaller (Updraft's main thread doesn't do that work any more).

**The read log shows counts only.** "Searched clipboard" or "Listed clipboard", and how many items were returned
("3 clipboard items"). The log keeps only how many: never the text, the ids or the search words.

**Needs one line in Updraft's startup file.** The Connectors code gets clipboard history from `src/main/index.ts`
(`clipboard: { service: () => clip?.service, busy: () => dictation.busy }`). Without that line the switch is hidden.

## What stays private

| | |
|---|---|
| My notes (`my-notes.md`) | Never read, never searched |
| Who can connect | Only programs on this PC (127.0.0.1), with the key |
| Web pages | Refused, even with the key |
| Cloud-only files (OneDrive, iCloud) | Not read, so not downloaded. Shown as "not on this PC" |
| The key | Encrypted on this PC. Kept out of clipboard history and Windows cloud clipboard when copied |
| Claude Code's settings | Updraft never opens them (`~/.claude.json`). It only runs `claude mcp add` and `claude mcp remove` for its own entry, `updraft` |
| Gemini CLI's settings | Updraft never opens them (`~/.gemini/settings.json`). It only runs `gemini mcp add` and `gemini mcp remove` for its own entry, `updraft` |

## How Connect works

Connect runs Claude Code's own command, with no command prompt or shell in between:

```
claude mcp add --scope user --transport http updraft http://127.0.0.1:47821/mcp --header "Authorization: Bearer <key>"
```

| | |
|---|---|
| Windows | `claude.exe` from Claude Code's installer (`%USERPROFILE%\.local\bin`, or anywhere on PATH). An npm install is run as its JavaScript file, with Updraft itself as Node (or `node.exe` from PATH). |
| Mac | `claude` in `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` or on PATH. An npm install is run with the `node` found there. |
| Not found | The page says so and offers Copy setup. |
| Time limit | 15 seconds, then it's stopped and the page says so. |

**The key is on the command line for a moment.** While `claude mcp add` or `gemini mcp add` runs (usually under 2
seconds), the key is in its command line, which other programs running as you could see. That's the same as pasting
the setup yourself. The key is never in Updraft's log, and no message Updraft shows or logs includes it, even when
something fails.

**Each app then keeps the key in its own settings.** Claude Code keeps it in `~/.claude.json` and Gemini CLI in
`~/.gemini/settings.json`, as plain text, so it can connect later. Updraft never opens those files. Disconnect takes
the entry out; Disconnect all or Make a new key makes a copied key stop working at once.

After a Connect, `connectors-clients.json` in Updraft's data folder notes the app, the time and a one-way fingerprint
of the key (never the key). That's how the page knows "Connected" without opening Claude Code's settings. If the key
changes (tray's Make a new key, or Disconnect all), the page says "Key changed: Connect again".

**Disconnect** runs `claude mcp remove --scope user updraft`. **Disconnect all** first makes a new key, so the old one
is refused at once, then removes Updraft's entry from each app Updraft set up (Claude Code and Gemini CLI). Anything
that didn't work is listed.

Every run is hidden, starts in your home folder, and runs at below-normal priority so it never slows dictation.

## Gemini CLI

Gemini CLI connects the same way: **Settings › Connectors**, **Connect** next to Gemini CLI, **Allow**. Updraft runs:

```
gemini mcp add --scope user --transport http updraft http://127.0.0.1:47821/mcp --header "Authorization: Bearer <key>" --header "User-Agent: gemini-cli"
```

| | |
|---|---|
| Checked with | Gemini CLI 0.67.0 (npm `@google/gemini-cli`, Apache-2.0), in a throwaway home folder on Windows |
| Windows | `gemini.exe` on PATH if there is one. An npm install (`%APPDATA%\npm`, or any folder on PATH with `gemini.cmd`) is run as `node_modules\@google\gemini-cli\bundle\gemini.js` with a `node.exe` found there or on PATH |
| Mac | `gemini` in `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` or on PATH, run with the `node` found there |
| Node | Must be 20 or newer. Older ones are skipped |
| Never Updraft as Node | Under Electron, Gemini CLI reads its own arguments wrong ("Unknown arguments: scope, transport, header"). So a real `node` is needed |
| Not found | The page says so and offers Copy setup, with the `gemini` command |
| Disconnect | `gemini mcp remove --scope user updraft`. Done only if Gemini CLI exits with 0 **and** says `Server "updraft" removed from user settings.` or `Server "updraft" not found in user settings.` Anything else is shown as a failure and the page keeps "Connected" |
| Read log name | Connect gives Gemini CLI the User-Agent `gemini-cli`, so its reads show as "Gemini CLI" |

**What the real check saw** (Gemini CLI 0.67.0, a throwaway install and home folder, never your real one):

| | |
|---|---|
| Entry it writes | `"updraft": { "url": "http://127.0.0.1:47821/mcp", "type": "http", "headers": { "Authorization": "Bearer <key>", "User-Agent": "gemini-cli" } }` under `mcpServers` |
| Add, again | Replaces Updraft's entry ("updated in user settings"), so there's no separate remove step |
| Time per run | About 1 second |
| What reaches Updraft | User-Agent `gemini-cli`, MCP protocol `2025-06-18` (Updraft accepts it), client name `mcp-test-client` for `gemini mcp list` |
| Broken settings file | Gemini CLI stops with code 52; Updraft reports it |

**Gemini CLI only uses Updraft in folders you trust.** In a folder Gemini CLI doesn't trust, it turns off every MCP
server, Updraft's too, and `gemini mcp list` shows "Disabled". Gemini CLI asks you to trust a folder the first time
you use it there.

## The read log

Each time Claude Code reads, one line goes into `connectors-reads.jsonl` in Updraft's data folder
(`%APPDATA%\updraft`). Each line holds the time, the program's name, the tool, and a short code for each meeting.
It never holds titles, search words or text.

**Settings › Connectors › What AI apps read** shows the last 30 days, newest first, with a filter per app. The page
matches each short code to a meeting folder in your meetings folder to show its title (on screen only). A code with no
meeting left shows "Meeting deleted". **Clear log** deletes the log and its older half (`.old`).

App names in the log are what each app says it is (its User-Agent). They're labels, not proof: any program on this PC
that has the key could send any name. The page says so under the log.

## If something goes wrong

| You see | What to do |
|---|---|
| "Port 47821 is in use by another program" | Another program has Updraft's port. Connectors stays off and makes a new key, so the old one stops working. Close that program, turn Connectors off and on, then click Connect again. |
| Claude Code says "Unauthorized" | The key changed. Click Connect again on the Connectors page. |
| Gemini CLI shows Updraft as "Disabled" | Gemini CLI doesn't trust the folder you're in. Trust the folder in Gemini CLI, then start a new chat. |
| "Make a new key" | Use it if you think someone saw your key. The old key stops working at once. Click Connect again. |
| Something looks wrong | Click **Disconnect all**. Every AI app loses access until you click Connect again. |

## Does it slow down dictation?

It runs in its own process at low priority. It reads changed files at most every 30 seconds, 20 files at a time, and
keeps about 50 MB of text at most. The bench keeper checks it with `scripts/connectors-hammer.mjs` during the
Dictation Guard.

Connectors never opens a meeting folder itself, only files inside it and the meetings folder's list. On Windows,
opening a folder updates its "last opened" time. The Meetings page watches the meetings folder, so it took that as a
change and re-read every meeting on Updraft's main thread: with 500 meetings, a 0.3 to 0.6 second stall per read, in
the first half minute of use. Fixed in step 3. The guard tests it.

The Connectors page does its work only when you open it or click something. Reading the log happens in a short-lived
helper thread, so Updraft's main part never stalls; the answer is kept until the log changes.

The bench keeper checks the page with `scripts/connectors-page-guard.mjs`. On a test copy started with
`UPDRAFT_LOOP_DELAY_LOG=1`, it:

1. `--seed`: adds 500 made-up meetings and a 2 MB read log;
2. opens or refreshes the Connectors page every 2 seconds while you dictate;
3. prints main's event-loop delay (p50, p99, max) for the run. `[loop]` lines also go into the test copy's main.log
   every 10 seconds.

On Windows the delay never reads below about 15 ms (the system timer), so compare a branch with main, not with zero.
Nothing extra runs in normal use.

## Claude Desktop

Claude Desktop connects through a small extension, `updraft.mcpb`, that comes with Updraft. Nothing is installed until
you click Connect and then Install in Claude Desktop.

1. **Settings › Connectors**, next to Claude Desktop, click **Connect**, then **Allow**.
2. Updraft copies your key (kept out of clipboard history) and hands Claude Desktop the extension:
   - if `.mcpb` files open in Claude Desktop, its installer opens: paste the key, click **Install**;
   - if not (the Microsoft Store Claude Desktop doesn't link `.mcpb` files), Updraft shows `updraft.mcpb` in a folder
     window and opens Claude Desktop. There: **Settings › Desktop app › Extensions › Manage** (or **Settings ›
     Extensions**) **› Advanced settings › Install Extension…**, pick `updraft.mcpb`, paste the key, click **Install**.
3. Back in Updraft, click **Done, I clicked Install**. The row says "Waiting for first use".
4. Start a new chat in Claude Desktop and ask about a meeting. The row then says "Connected".

Claude Desktop may warn that the extension isn't verified. That's expected: it isn't in Anthropic's directory. It
comes with Updraft and only talks to Updraft on this PC.

If Claude Desktop isn't found, the page says so and opens nothing. Updraft looks for:

| | |
|---|---|
| Windows | The Microsoft Store app (`%LOCALAPPDATA%\Microsoft\WindowsApps\claude-desktop.exe`, `%LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc`) or the older installer (`%LOCALAPPDATA%\AnthropicClaude`) |
| Mac | `/Applications/Claude.app` or `~/Applications/Claude.app` |

**Disconnect** forgets the connection in Updraft. Then, in Claude Desktop: **Settings › Extensions** (or **Settings ›
Desktop app › Extensions**) **› Updraft › Remove**. **Disconnect all** makes a new key, so the extension stops working at
once even before you remove it.

### How it works

| | |
|---|---|
| The extension | `updraft.mcpb`: a zip with `manifest.json` (spec 0.3) and a small relay (`desktop-relay.ts`). Made at package time and kept next to the app (outside `app.asar`), never with a key in it |
| The key | Claude Desktop asks for it on Install and keeps it in Credential Manager (Windows) or Keychain (Mac). It reaches the relay in the `UPDRAFT_KEY` environment variable |
| The relay | Run by Claude Desktop's own Node. It passes each message to `http://127.0.0.1:47821/mcp` with the key and the name `updraft-desktop-relay`, never an Origin header. 30 seconds and 2 MB per answer at most |
| Updraft off | Claude Desktop is told "Updraft isn't running or Connectors is off" |
| Opening the file | Windows: opened only if the registry links `.mcpb` to an app (checked with `reg.exe`, no shell), so Windows' "pick an app" box never appears. Mac: opened; if nothing opens it, the folder-window way. Claude Desktop is opened with `claude://claude.ai/new`, on Windows only if that link is registered (so a left-behind folder after an uninstall never brings up "get an app") |
| The port | Always 47821. Nothing in the environment can point the relay, or the key, anywhere else |
| The read log | Reads show as "Claude Desktop" |

Why not the other ways: Claude Desktop's own custom connectors (Settings › Connectors › Add) are called from Anthropic's
cloud, so they can't reach this PC's 127.0.0.1. And `claude_desktop_config.json` only starts local programs; there's
no documented way to give it a web address.

Checked on 2026-11-07 against Anthropic's docs:

| What | Source |
|---|---|
| Custom connectors connect "from Anthropic's cloud infrastructure, rather than from your local device", Claude Desktop included | https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp |
| `claude_desktop_config.json` entries are `command` and `args` (a local program) | https://modelcontextprotocol.io/docs/develop/connect-local-servers |
| Manifest spec, current version 0.3; `server.type` node; `user_config` with `sensitive`; `${user_config.KEY}` in `env`; `compatibility.platforms` | https://github.com/modelcontextprotocol/mcpb/blob/main/MANIFEST.md |
| Opening a `.mcpb` with Claude for Windows and Mac shows an install dialog | https://github.com/modelcontextprotocol/mcpb (README), https://www.anthropic.com/engineering/desktop-extensions |
| The manual Install Extension… steps; Claude Desktop has Node built in; sensitive values are kept in Keychain or Credential Manager | https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop |
| Desktop extensions run locally, for tools on your computer | https://support.claude.com/en/articles/11725091-when-to-use-desktop-and-web-connectors |

Found on the gaming PC: the Microsoft Store Claude Desktop (4.23118) registers only the `claude://` link, no `.mcpb`
file type. That's why Updraft checks first instead of just opening the file.

## Web access: claude.ai, the Claude phone app and ChatGPT (step 6a)

These apps run in the cloud, so they can't reach `127.0.0.1`. Web access gives Updraft a web address they can sign in
to. Step 6a built the sign-in and the server. Step 6b (below) puts the web address online with Tailscale Funnel.
Until every Tailscale step is done, the page says "Not set up yet. Finish the Tailscale steps above."

| | |
|---|---|
| Setting | **Let web apps connect** (`connectorsRemoteEnabled`), off by default. Works only while **Let AI apps search my meetings** is on |
| Web address | `connectorsRemoteBaseUrl`, https only (like `https://<pc>.<tailnet>.ts.net`; the only ports allowed are none (443), and the fallbacks 8443 and 10000). Set from Tailscale's own answer (step 6b), never taken from a request |
| Where it runs | The Connectors worker, on its own port **47822**, `127.0.0.1` only. Nothing listens unless both switches are on and a web address is set |
| Phone app | Uses the connectors you add on claude.ai, so it's one row: **claude.ai and Claude phone app** |
| ChatGPT | Read-only search on Pro (step 6c, below). Its sign-in hasn't been tried yet, so its approval says so |

### Connect a web app

1. Turn on **Let web apps connect**.
2. Click **Connect a web app**. Updraft listens for 5 minutes (the page counts down) and shows a **pairing word**,
   like `K7QM-4XR2`.
3. In claude.ai (or ChatGPT), add a custom connector with Updraft's web address plus `/mcp`.
4. A sign-in page opens and asks for the pairing word. Type the word your PC shows and click **Continue**.
5. The page shows "Allow Claude to read your meetings?", what it can and can't read, where it sends you back to,
   and "Type this code into Updraft on your PC: 1234".
6. A tray balloon says "A web app wants to connect". No window jumps to the front. Open **Settings › Connectors**:
   under **A web app wants to connect**, type the code from your browser and click **Allow**.
7. The browser moves on by itself. The app is listed under **Connected web apps**.

**Two checks: a word, then a code.**

| | |
|---|---|
| The pairing word | Only someone who can see your PC knows it, so nobody else can even start a sign-in. A new one for every Connect a web app; it stops working when the countdown ends |
| What it looks like | 8 letters and digits (40 bits). No look-alikes: no I, L, O or U. Capitals or not, dashes and spaces don't matter, and O counts as 0 and I or L as 1, so it's easy to read out and type on a phone |
| From outside | The sign-in page looks exactly the same whether or not Updraft is waiting, so nobody can tell. A wrong word gets "That pairing word didn't work", takes no place and uses up no limit |
| The code | The PC never shows it; only your browser does. So if a stranger's request arrives at the same moment as yours, typing your code approves only yours. The stranger's request can't be approved and runs out after 2 minutes |
| Only your browser | The waiting page only answers the browser that typed the word (a private cookie: `__Host-`, Secure, HttpOnly). Someone who copies the page's address gets "This sign-in is over" |
| Only from its own form | The word must come from Updraft's own form: the browser sends the page's own address as its Origin (the form page uses Referrer-Policy `same-origin` for that; every other page sends nothing). From another site, or `Origin: null`, it's refused |
| Reloading is safe | After the right word the browser is sent on to the waiting page, so reloading never sends the form again or makes a second request |
| Wrong words seen | While Updraft waits, the PC says how many wrong pairing words were tried ("3 wrong pairing words were tried. If that wasn't you, someone else knows your web address."). A warning only: it never blocks anything |
| Checked in a real browser | Chromium (Electron 45, on the gaming PC, 2026-11-07): the form sends the right Origin, the code page shows, a reload makes no second request, and Allow sends the browser back to claude.ai with a code |

| | |
|---|---|
| Waiting at once | Up to 3 requests, each with its own code (4 digits, random, never the same as another waiting one). A 4th gets "Other sign-ins are waiting. If you didn't start them, someone else knows your web address." The PC shows the same warning when more than one waits |
| After the countdown | A request that came in before the end can still be approved until its 2 minutes are up |
| Wrong code | Says only how many tries are left, never which requests exist |
| 3 wrong codes | Updraft stops waiting and refuses every request. Click Connect a web app to start again |
| Slow answer | If Updraft's Connectors part takes over 3 seconds to check a code, the page says "Still checking…" and shows the answer when it comes. It never asks you to try again while it may have worked |
| **Deny all** | Refuses every waiting request and stops waiting |
| After Allow | Updraft stops waiting: one web app per click |

### How web access stays safe

| | |
|---|---|
| Nobody can ask uninvited | A sign-in needs the pairing word, which only works for 5 minutes after you click Connect a web app. Checked again after the app's file is fetched. Each request waits 2 minutes |
| You approve on the PC | Only in Updraft, by typing the code your browser shows. The PC never shows codes, and the tray balloon never has one. One app per click |
| Only known apps | No open sign-up. An app proves who it is with a small file on its own website: only `claude.ai`, `claude.com` and `chatgpt.com`, https only |
| Fetching that file safely | Updraft refuses private, home-network, loopback and Tailscale (100.64.x) addresses, follows no redirects, reads 16 KB at most and waits 5 seconds at most |
| Sent back only where allowed | The return address must be in the app's file **and** in Updraft's own list: `https://claude.ai/api/mcp/auth_callback` (checked against claude.ai's real file) and `https://chatgpt.com/connector_platform_oauth_redirect` (not tried yet) |
| Codes | Need PKCE (S256). Work once, for 60 seconds, only for the app and return address they were made for |
| Apps that send a secret | Claude sends no secret. ChatGPT's app file says it sends one (in the `Authorization: Basic` header or in the form). Updraft accepts that, but **never checks, keeps, logs or sends back the secret**. Updraft never gave any app a secret (there's no open sign-up), so there's nothing to check it against, and refusing it would lock ChatGPT out. What keeps it safe is unchanged: the pairing word, the code you type on the PC, the exact return address from the app's own file, PKCE, and codes that work once. Only the app's ID is used, and a refresh token still only works for the app it was given to |
| What ChatGPT really does | Its app file says `private_key_jwt`, but at sign-in it sends **no** signed note: only its `client_id` and the PKCE proof, like a public app (seen live, 2026-11-08). So an app whose file says `private_key_jwt` may sign in either with a valid signed note or with nothing (PKCE is always required). A client secret is refused for such an app. Updraft remembers which way it signed in, and every refresh and sign-out must use the same way: a sign-in made with nothing refreshes with nothing; one made with a signed note needs a new signed note each time |
| Apps that sign with a key | An app whose file says `private_key_jwt` may send a short note signed with its own private key. Updraft checks it **for real** against the public keys ChatGPT publishes in its own app file (`jwks`) or at an address in it (`jwks_uri`, fetched with the same safety rules as the app file: allowed hosts only, never a private address, no redirects, 64 KB, 5 seconds, kept 10 minutes). The note must: be signed with RS256, PS256, ES256 or EdDSA (never "none", never a shared-password kind); name only a key from that file; say it's from ChatGPT (`iss` and `sub`) and for Updraft (`aud`: exactly the web address, the web address with `/`, or `/token`; for signing out also `/revoke`); run out within 10 minutes (a note that ran out up to 30 seconds ago still counts, in case ChatGPT's clock is a little ahead); and have a one-time ID that can't be used twice. RSA keys need at least 2048 bits and the usual public exponent (odd, at least 65537). The same check is needed for every refresh and to sign out. Any problem gets one plain answer, "Client authentication failed." The note, the signature and the keys are never logged or kept; what was checked goes in the diagnostics lines (below) |
| Refused | An app file with any other sign-in method (like `tls_client_auth`), or `private_key_jwt` without keys. Keys on a host that isn't allowed. Two ways of saying who the app is at once. An app ID in the `Basic` header that differs from the one in the form. A key-signing app that sends no signed note, or a note for an app that doesn't use one |
| Tokens | An access token works 1 hour, only for this web address. A refresh token is given only if the app asks for `offline_access` (Claude does). It works 30 days and changes every time it's used. If an old one is used again, someone copied it, so that sign-in is ended, always, even during a flood of made-up tokens |
| Stored | Only one-way fingerprints (SHA-256) of tokens, in `connectors-oauth.json`. That file only appears when the first web app connects |
| Keys stay apart | The web address never accepts the local key. The local server (47821) never accepts web tokens, and refuses any web address (`*.ts.net`) |
| Limits a stranger can't use up for you | Sign-in requests: 10 a minute, counted only after the right pairing word. Discovery documents: no limit of their own (they're the same for everyone). Token calls with a made-up code or token: 10 a minute in all; real ones have their own limit per sign-in (10 a minute), so a flood never blocks claude.ai's refresh. Waiting pages: per request. App-file fetches: 10 a minute. Tool calls: 60 a minute per sign-in. A wrong token makes the next wrong one wait, twice as long each time (up to a minute). 64 KB per request |
| Slow connections | 5 seconds to send the request headers, 10 seconds for the whole request, 2 seconds idle. At most 32 connections |
| Same tools | The same four read-only tools, plus ChatGPT's read-only `search` and `fetch` over the same meetings (step 6c). Dictation history is never on the web address, even when it comes to the PC later: that needs its own switch |
| The read log | Web reads show the app's name with "(web)", for example "Claude (web)". Still no titles, search words or text |

### Off, Disconnect and Disconnect all

| | |
|---|---|
| Turn off **Let web apps connect** | Closes port 47822 at once. Connected web apps **stay signed in**, so the phone reconnects when you turn it back on |
| **Disconnect** next to a web app | Ends every sign-in of that app. It must be approved again. The page says "Signing out…", then "signed out" only once Updraft's Connectors process confirmed it. If that process doesn't answer within 3 seconds, Updraft restarts it and asks again |
| **Disconnect all** | Also signs out every web app: the full sign-out |
| Port 47822 taken by another program | Web access stays off and every web app is signed out, in case that program saw a token |

### Trying it on this PC (test copy only)

A test copy (started with `UPDRAFT_USER_DATA_DIR`) can use `UPDRAFT_CONNECTORS_REMOTE_TEST_BASE=http://127.0.0.1:47822`
as its web address, to try the sign-in pages before Tailscale. Real apps can't reach it. A test copy with that
address never starts Tailscale Funnel.

## Putting the web address online: Tailscale Funnel (step 6b)

Tailscale Funnel gives this PC a public `https://<pc>.<tailnet>.ts.net` address and passes what arrives there to
Updraft's web-access server (127.0.0.1:47822). Tailscale is free for personal use. Updraft doesn't include it: you
install it yourself.

**Port 443, the standard one.** claude.ai only connects on the standard https port, 443. (Tried live on 2026-11-08:
claude.ai said "No server responded" for an address on :8443, and no connection reached Updraft, while other
fetchers reached it fine.) So Updraft uses 443 and the address has no port in it. If 443 is used by something else
(your own `tailscale serve`), Updraft never touches it: it falls back to 8443, then 10000, and the page warns that
claude.ai probably can't reach that address. If all three are used, it shows an error and changes nothing.

### Set up Tailscale (once)

1. Install Tailscale from https://tailscale.com/download (1.52 or newer).
2. **Sign in.** Click the Tailscale icon in the tray (bottom right, maybe under the ^ arrow), click **Log in**, and
   sign in with Google, Microsoft or GitHub in the browser that opens.
3. **Rename the PC to something neutral.** Open https://login.tailscale.com/admin/machines, click **⋯** next to this
   PC, **Edit machine name…**, turn off **Auto-generate from OS hostname**, type a plain name like `home-pc` (no real
   name), **Update name**. The name is part of the web address, and that address is listed publicly (see below).
4. **Turn off key expiry.** On the same page, **⋯** next to this PC › **Disable key expiry**. Otherwise Tailscale
   signs this PC out after 180 days and web apps stop reaching it.
5. **Enable HTTPS.** Open https://login.tailscale.com/admin/dns. Check **MagicDNS** is on (click **Enable MagicDNS**
   if not). Scroll to **HTTPS Certificates** and click **Enable HTTPS**, then confirm.
6. **Allow Funnel.** New tailnets already allow it. If Updraft's checklist says "Funnel allowed ✕": open
   https://login.tailscale.com/admin/acls, and in the policy file make sure there is a `nodeAttrs` entry like
   `{"target": ["autogroup:member"], "attr": ["funnel"]}`. Click **Save**. If Tailscale printed its own approval link,
   the checklist shows an **Approve Funnel** button instead: click it and approve.
7. In Updraft: **Settings › Connectors**, turn on **Let AI apps search my meetings** and **Let web apps connect**,
   then click **Check again**. Every line should show ✓, and the web address line says **Online**.

### Add Updraft to claude.ai (once)

1. In Updraft, next to the web address (it looks like `https://<pc>.<tailnet>.ts.net/mcp`), click **Copy**.
2. In Updraft, click **Connect a web app**. Note the pairing word it shows (like `K7QM-4XR2`). You have 5 minutes.
3. On claude.ai: **Settings › Connectors › Add custom connector**. Name it `Updraft`, paste the address, click
   **Add**.
4. Click **Connect** next to Updraft. A sign-in page opens.
5. Type the pairing word from your PC and click **Continue**.
6. The page shows a 4-digit code. In Updraft, under **A web app wants to connect**, type that code and click
   **Allow**.
7. The browser goes back to claude.ai by itself. The Claude phone app uses the same connector: nothing more to do.

### Add Updraft to ChatGPT (step 6c)

ChatGPT uses the same web-access box, the same address, the same pairing word and the same typed code as claude.ai.
On a Pro plan, ChatGPT lets a custom app **search and read only**, which is all Updraft offers anyway.

1. In Updraft, click **Copy** next to the web address. Then click **Connect a web app** and note the pairing word.
   You have 5 minutes.
2. Open ChatGPT in a web browser (chatgpt.com), not the phone app.
3. Click your name (bottom left) › **Settings** › **Apps & Connectors**. *(Unverified: OpenAI renames this page
   often. It may be called **Connectors**, **Apps** or **Plugins**.)*
4. Open **Advanced settings** and turn on **Developer mode**. *(Unverified wording.)*
5. Back on **Apps & Connectors**, click **Create** (or **Add custom connector**). *(Unverified wording.)*
6. Name: `Updraft`. Address (MCP server URL): paste `https://<pc>.<tailnet>.ts.net/mcp`. Sign-in
   (authentication): **OAuth**. Tick "I trust this application" if it asks, then click **Create**.
7. A sign-in page from your PC opens. Type the pairing word from Updraft and click **Continue**.
8. The page shows "Allow ChatGPT to read your meetings?" and a 4-digit code. In Updraft, under **A web app wants to
   connect**, type that code and click **Allow**.
9. The browser goes back to ChatGPT by itself. ChatGPT is listed under **Connected web apps**.
10. To use it: in a new chat, click **+** › **More** › **Updraft** (or turn it on for **Deep research**), then ask
    about a meeting. *(Unverified wording.)*

**What ChatGPT gets.** Deep research and company knowledge look for two tools by name, so web access offers two more,
for ChatGPT. Both are read-only (`readOnlyHint`), like the other four.

| Tool | Asks for | Answers |
|---|---|---|
| `search` | `query`: a question or key words | Up to 20 meetings whose title, transcript or AI notes have any of the words, best first: `id`, `title`, `url` |
| `fetch` | `id`: one from `search` | The meeting's AI notes, then its transcript (100,000 characters at most), with `url` and a little `metadata` (date, minutes, whether it was cut) |

| | |
|---|---|
| Never | My notes, audio, your Claude key, dictation history. Nothing can be changed or deleted |
| The `url` | `https://<web address>/meetings/<id>`. OpenAI's format needs a link, but that address **never shows anything**: it answers "Not found" to everyone, with a sign-in or without, and never even checks if the meeting exists |
| On the PC | Only web access has these two. The PC's own server (Claude Code, Gemini CLI, Claude Desktop) doesn't list them and refuses them |
| The read log | "ChatGPT (web)", "Searched meetings" or "Read a meeting", and the meeting's title (looked up on the PC). The log file itself keeps only short hashes of meeting IDs |
| Search words | ChatGPT sends whole questions ("Using Updraft, what did we decide in the budget review?"). Filler words (what, did, we, the, Updraft, and so on) are dropped, then a meeting counts if it has **any** of the rest. Best first: the most different words, then the most in the title, then the newest. A question of only filler words finds nothing. (Claude's `search_meetings` is unchanged: every word must be there) |

### The checklist on the page

| Line | ✓ when | If ✕ |
|---|---|---|
| Tailscale installed | `tailscale` found, version 1.52 or newer (unchecked cutoff, see below) | **Get Tailscale** button, or "Update Tailscale" |
| Signed in | Tailscale says `Running` and has this PC's name | "Open Tailscale and sign in" (or "click Connect", or "it isn't running") |
| HTTPS certificates on | MagicDNS on and HTTPS certificates on | **Open DNS page** button |
| Funnel allowed | The tailnet's policy gives this PC the `funnel` attribute (with port 443, or a fallback port) | **Approve Funnel** (Tailscale's own link) or **Open access controls** |
| Web address | Every step above is ✓ | "Not set up yet. Finish the Tailscale steps above." |
| Online / Offline | Tailscale said "Available on the internet" and Updraft's server is listening | Offline, with Tailscale's last message |

A line after a ✕ shows "–": it can't be checked until the one before is done. The buttons only open Tailscale's own
pages (`login.tailscale.com` and the download page); the page can't open any other link.

**When Updraft checks.** When you turn web access on, when you open the Connectors page while it's on, and when you
click **Check again**. No timer: signing in and the admin pages happen in other windows, so you click Check again
when you're back. Each check is one `tailscale status --json --peers=false` (about a tenth of a second, at low
priority). `--peers=false` leaves out the list of your other machines, so the answer stays small on a big tailnet.

### What Updraft runs

| | |
|---|---|
| Finding it | Windows: `C:\Program Files\Tailscale\tailscale.exe`, then PATH. Mac: `/Applications/Tailscale.app/Contents/MacOS/Tailscale`, `/usr/local/bin/tailscale`, `/opt/homebrew/bin/tailscale`, then PATH |
| How | Never through a shell or command prompt. Hidden, below-normal priority. One-off commands stop after 10 seconds |
| Checking | `tailscale status --json --peers=false`, and `tailscale serve status --json` before starting or after stopping |
| Online | `tailscale funnel --https=443 47822` (or the fallback `--https=8443` / `--https=10000`), kept running in the foreground (never `--bg`). Its output is only read for "Available on the internet" or an approval link |
| Offline | Updraft stops that command. Tailscale drops the mapping when it ends. If a saved mapping from 443 (or 8443, 10000) to 47822 is somehow left, Updraft runs `tailscale funnel --https=443 off` (or that port) |
| The port | Each check reads `tailscale serve status --json` and uses 443 if nothing else is on it, else 8443, else 10000 (with a warning on the page). A running Funnel keeps its port. If the serve settings can't be read, Updraft doesn't go online |
| The web address | Set from Tailscale: `https://` + this PC's name, without the last dot (no port for 443; `:8443` or `:10000` on a fallback). Updraft's sign-in checks the address with its port everywhere: the Host header, the discovery documents and the tokens. If the name changes (you renamed the PC), Updraft updates it and the page says "Your web address changed from … to …. Connect your web apps again." |
| Saved | `connectors-funnel.json` in Updraft's data folder: only the running command's process number and start time, while it runs |
| Who it is | Right after starting the command, Updraft reads its start time: Windows asks `Get-CimInstance Win32_Process` through PowerShell (no shell around it), then `wmic` if that fails; Mac uses `ps -o lstart=,args=` |

**Funnel only runs when all of these are true:** both switches are on, Tailscale is signed in, HTTPS is on, Funnel
is allowed, and Updraft's own web-access server is listening on 47822. If any goes away (you sign out, turn a switch
off, or another program takes port 47822), Funnel stops at once. So nothing is ever put online that isn't Updraft.

**Your other Tailscale settings are safe.** Updraft only ever touches the `/` mapping on 443, 8443 or 10000 that
points to 47822. Anything else on those ports (your own `tailscale serve` or `funnel`, another
path, a TCP forward) counts as someone else's: Updraft moves to the other port, and if both are used the page says
"Tailscale's ports 443, 8443 and 10000 are all used by something else on this PC".

**If Funnel stops by itself** (Tailscale restarted, for example), Updraft tries again after 5 seconds, 30 seconds and
2 minutes, then waits for Check again.

**If Updraft crashes, Funnel may stay on until Updraft starts again.** It only forwards to a closed port, so
visitors get an error page (502) and nothing else. Next time Updraft starts, it stops that command, but only if
**both** its start time matches the saved one **and** its command line is `tailscale funnel --https=443 47822` (or
8443, 10000). So it never stops the Mac's Tailscale menu-bar app (the same program) or a new process that got the same
number. If Updraft isn't sure, it leaves the process running and only turns off a saved mapping from 443, 8443 or 10000 to
47822, if there is one.
Restarting the PC also ends it.

### Your web address is public

The page says it under the address: "Your PC's web address is listed publicly (all secure sites are). Nobody can use
it without your pairing word and code." Every https certificate goes into public logs (certificate transparency),
so the PC's name and tailnet name can be found. That's why step 3 renames the PC to something neutral. Knowing the
address isn't enough: a sign-in needs the pairing word from your screen, then the code typed on your PC.

### If claude.ai can't connect

Updraft only answers requests addressed to its own web address (the Host header). Tailscale keeps the address when it
passes a request on. If a request ever arrives for another address, Updraft refuses it and writes one line in the log
(the first time after web access starts), for example:

```
[connectors] web access refused a request for another address (first one since it started): Host="…" X-Forwarded-Host="…" X-Forwarded-Proto="https" X-Forwarded-For=present
```

Only those headers: never the visitor's address, cookies, tokens or anything else.

### If a web app's sign-in fails after Allow (the diagnostics lines)

After you click Allow, the app's own servers talk to Updraft without the browser, so the page can't show what went
wrong. Updraft writes one line in `main.log` for each of those steps, starting with
`[connectors] web access: token`:

| Line | What it says |
|---|---|
| `event=cimd` | An app file was fetched: its `client_id`, the sign-in method it declares, where its keys are (`jwks` or `jwks_uri` and its host), the hosts of its return addresses, and `ok` or why it was refused |
| `event=wait` | The browser was sent back: to which host, and whether a code went with it (`approved`, `denied`, `timed_out`) |
| `event=token`, `event=revoke` | Which ways of saying who the app is were there (names only, plus the `client_id` and `client_assertion_type`), and for a signed note: its `alg`, `typ`, whether it has a `kid` and whether that matches a key, `iss`, `sub`, `aud`, `exp` and `iat` in seconds from now, and how long its one-time ID is. Then: code found/used/expired, `resource`, `redirect_uri` and PKCE matching (yes/no), and `result=ok` or `reason=…` |

Example of a refusal:

```
[connectors] web access: token event=token grant=authorization_code auth_header=none client_secret=no client_assertion=yes client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer client_id=none code=found code_client_id=https://chatgpt.com/… resource_match=yes client_match=yes method_expected=private_key_jwt method_used=private_key_jwt jwt_alg=RS256 jwt_typ=JWT jwt_kid=yes jwt_iss=https://chatgpt.com/… jwt_sub=https://chatgpt.com/… jwt_aud=https://chatgpt.com/token jwt_exp_in_s=300 jwt_iat_in_s=0 jwt_jti_len=36 key_source=jwks_uri:chatgpt.com kid_match=yes reason=aud_mismatch
```

| | |
|---|---|
| Never in these lines | The signed note itself or its signature, a client secret, codes, tokens, PKCE values, the one-time ID, or any key |
| Cleaned | Only URL-safe characters (anything else becomes `?`), each value at most 200 characters, so a strange value can't add lines |
| At most 30 a minute | More are counted, and the count goes on the next line (`dropped=12`), so junk traffic can't fill the log |
| Only real sign-in steps | A line is written only for an app file, the final redirect, or a token call with a real code (even a used or expired one), a real refresh token, or a known sign-in. Made-up codes and tokens, wrong forms and other junk get no line: they're only counted (`junk=7` on the next real line) |
| Only while connecting | Lines are written only while Updraft waits for a web app (after Connect a web app) and for 30 minutes after you click Allow. At other times everything is only counted |
| The answer to the app | Unchanged: still only "Client authentication failed." and the other fixed texts |

Reasons you may see: `aud_mismatch`, `expired`, `exp_too_far`, `exp_missing`, `iat_future`, `nbf_future`,
`jti_missing`, `jti_replayed`, `kid_unknown`, `kid_ambiguous`, `no_key`, `key_ambiguous`, `sig_invalid`,
`alg_not_allowed`, `header_not_allowed`, `iss_sub_mismatch`, `rsa_too_small`, `rsa_exponent`, `jwks_host_not_allowed`,
`jwks_unusable`, `jwks_address_private`, `method_mismatch`, `doc_method_changed`, `two_auth_methods`,
`assertion_type_wrong`, `code_used`, `code_expired`, `code_unknown`, `client_mismatch`, `pkce_failed`,
`redirect_mismatch`, `resource_mismatch`, `refresh_unknown`, `refresh_reused`, `grant_unsupported`.

### Where these facts come from

The first two rows come from the step 6 research (2026-11-07). The rest are from Tailscale's docs and source as the
builder knew them, not re-checked online in this step.

| What | Source |
|---|---|
| Funnel needs Tailscale 1.38.3 or newer, MagicDNS, HTTPS certificates and the `funnel` node attribute (default `autogroup:member`); ports 443, 8443 and 10000. Machine names are in public certificate logs | Research notes, 2026-11-07 (https://tailscale.com/kb/1223/funnel) |
| `tailscale funnel [--https=<443, 8443 or 10000>] <port>` runs in the foreground unless `--bg`; `tailscale funnel --https=<port> off` turns it off. It prints an approval link if Funnel isn't allowed | Research notes, 2026-11-07 (https://tailscale.com/kb/1311/tailscale-funnel) |
| **Unchecked:** this command form (`--https=`, foreground by default) came with Tailscale 1.52, so Updraft asks for 1.52 or newer. Not confirmed against Tailscale's changelog; the cutoff may be off by a few versions | Builder's memory of Tailscale's changelog |
| `tailscale status --json --peers=false` works | Confirmed on Tailscale 1.104.5 (security review, 2026-11-08) |
| `status --json` fields: `BackendState`, `Version`, `Self.DNSName` (with a trailing dot), `Self.CapMap` keys `funnel`, `https`, `https://tailscale.com/cap/funnel-ports?ports=443,8443,10000` (also in the deprecated `Self.Capabilities`), `MagicDNSSuffix`, `CertDomains`, `CurrentTailnet.MagicDNSEnabled` | Seen on the owner's PC, Tailscale 1.104.5 (2026-11-08, read-only commands) |
| `serve status --json`: `TCP["443"].HTTPS`, `Web["<name>:443"].Handlers["/"].Proxy`. | Seen live (2026-11-08). `AllowFunnel` and `Foreground` (for running foreground sessions) are from Tailscale's source, not seen yet |
| Tailscale passes the original Host on and adds `X-Forwarded-Host`, `X-Forwarded-Proto` and `X-Forwarded-For` | Tailscale's source (serve proxy), not re-checked. Updraft logs what it gets, so the live check shows it |
| Tailscale's client is BSD-3-Clause. Updraft doesn't include it or any new library; it runs your installed copy | https://github.com/tailscale/tailscale/blob/main/LICENSE |

## Your accounts: Calendar names for recordings

Off by default. Settings › Connectors › Your accounts › **Name meetings from my calendar**. When a meeting recording
stops, Updraft looks at your calendar for the meeting at that time and uses its name ("Install huddle" instead of
"Teams meeting"). The invited people's **names** are saved with the meeting and shown at the top of the AI notes
("Invited: Sam, Dana"). Emails are never saved. A name you typed is never replaced.

| Account | What you (or IT) set up once | Then |
|---|---|---|
| Google | In Google Cloud: a project, the Google Calendar API turned on, an OAuth client of type **Desktop app**. Download its JSON and click **Choose client file** on the Google row. | **Sign in** opens Google in your browser. |
| Microsoft (Outlook) | From IT: the **Application (client) ID** and **Directory (tenant) ID** of an app registration with "Allow public client flows: Yes", delegated `Calendars.Read`, and the redirect `http://localhost` under "Mobile and desktop applications". Click **Set up** and type them in. | **Sign in** opens Microsoft in your browser. |

Until then each row says **Waiting for setup**. It works the moment the file or IDs are in.

| Rule | How |
|---|---|
| Read-only | Google `calendar.events.readonly`; Microsoft `Calendars.Read` (+ `offline_access` to stay signed in) |
| Sign-in | Your browser, the real Google / Microsoft page, PKCE; the answer comes back to `127.0.0.1` on a random port, open only while you sign in (5 minutes at most) |
| Tokens | Encrypted with the OS keychain (DPAPI / macOS Keychain) in `account-tokens.json` in Updraft's settings folder. **Sign out** deletes them (and tells Google to drop the sign-in) |
| Which event | The one that overlaps the recording most (at least 5 minutes, or half a short recording). All-day, cancelled and declined events are skipped. Both accounts: Google first |
| When | Once, right after a recording stops, before it's transcribed. 10 seconds at most; if anything fails the old name stays |
| Dictation | Nothing runs while you dictate or on a timer. Only the meetings queue calls it |

No new library: sign-in uses Node's own `crypto` and `http` and the built-in `fetch`.

## Your accounts: mail search and Google Drive save

Both off by default, in Settings › Connectors › Your accounts. They use the same Google / Microsoft sign-in as
Calendar names. Turning one on and clicking **Sign in again** adds it to what the account allows.

| Switch | What it does | Scope |
|---|---|---|
| **Find emails about a meeting** | Adds an **Emails** tab to a meeting on the Meetings page. Opening it searches Gmail and/or Outlook for the meeting's name, a week either side, and lists up to 10: subject, sender's name, time, the short preview, and **Open** (in Gmail / Outlook on the web). A meeting still on its automatic name isn't searched. | Google `gmail.readonly`; Microsoft `Mail.Read` |
| **Save meeting notes to Google Drive** | After each meeting is done, its AI notes (`notes.md`, never "My notes") are saved as `YYYY-MM-DD Title.md` in an **Updraft Meetings** folder in your Drive. A later save of the same meeting updates its own file. Waits while you dictate. | `drive.file`: Updraft can only see files it made |

Nothing sends, moves, marks read or deletes mail. Mail results stay on this PC (they aren't saved or given to AI apps).

Extra setup: in Google Cloud, also turn on the **Gmail API** and **Google Drive API**. Gmail read-only is a
"restricted" scope: an app in testing mode works for the test users you add without Google's paid
review; ask before any spending. Outlook mail needs IT to add the delegated `Mail.Read` permission.

## Library and license

The Claude Desktop extension is hand-written too: the zip, the manifest and the relay, no library. The official
packing tool (`@anthropic-ai/mcpb`, MIT) isn't used.


Hand-written, no library. The official MCP SDK (`@modelcontextprotocol/sdk` 1.32.2, MIT) was tried first. It worked,
but it added 18 MB and 101 packages to the app, so Updraft uses a small built-in server instead.

Gemini CLI (`@google/gemini-cli`, Apache-2.0) is not part of Updraft. Updraft only runs it if you installed it.

Web access's sign-in (OAuth 2.1, PKCE, app files, tokens) is hand-written too, with Node's own `crypto`, `dns`,
`http` and `https`. No new library.

Checked on 2026-11-07:

| What | Source |
|---|---|
| Claude needs a 401 with `resource_metadata`; `resource` must match exactly; only the first `authorization_servers` entry is used; CIMD needs `client_id_metadata_document_supported` and `none`; adds `offline_access`; form-urlencoded token calls; `invalid_grant`; rotate refresh tokens; 10 s limit | https://claude.com/docs/connectors/building/authentication.md |
| claude.ai's app file: `client_id` `https://claude.ai/oauth/mcp-oauth-client-metadata`, name "Claude", return address `https://claude.ai/api/mcp/auth_callback`, `token_endpoint_auth_method` `none` | Fetched live by Updraft's own fetcher |
| MCP authorization | https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization |

ChatGPT (step 6c), from the research notes of 2026-11-07. Not re-checked online in this step, so treat these as
unverified until the live check:

| What | Source |
|---|---|
| Pro can use custom apps for search and read only (Business and Enterprise get more) | OpenAI's docs (research notes) |
| Deep research and company knowledge want two read-only tools: `search` (`query`) answering `{"results":[{"id","title","url"}]}`, and `fetch` (`id`) answering `{"id","title","text","url","metadata"}`, each as one JSON text item | OpenAI's docs (research notes) |
| Every tool needs `readOnlyHint: true` | OpenAI's docs (research notes) |
| ChatGPT signs in with an app file (CIMD) or open sign-up (DCR). Updraft only does app files | OpenAI's docs (research notes) |
| **Confirmed:** ChatGPT uses an app file, on `chatgpt.com`, with a matching `client_id` and a list of return addresses. Its sign-in method is `private_key_jwt` | Live tests with a ChatGPT Pro account (2026-11-08): first "only accepts public clients", then "can't use this app's sign-in method (private_key_jwt)". Both fixed |
| **Confirmed:** ChatGPT's app file is `https://chatgpt.com/oauth/client.json`, declares `private_key_jwt` with a `jwks_uri` on `chatgpt.com`, and its return addresses are on `chatgpt.com`. The browser was sent back with a code. Then at `/token` ChatGPT sent no signed note and no secret: only `client_id` and PKCE (a public client) | Diagnostics lines from the live retry, 2026-11-08. Updraft refused that as `method_mismatch`; now it's accepted (see "What ChatGPT really does") |
| private_key_jwt rules | RFC 7523 (sections 2.2 and 3), RFC 7591 (`jwks`, `jwks_uri`), OpenID Connect Core section 9. Checked with Node's own `crypto`; no new library |
| **Unverified:** the return address `https://chatgpt.com/connector_platform_oauth_redirect` | A vendor's guide, not OpenAI. The live test stopped before this was checked |
| **Unverified:** the menu words in "Add Updraft to ChatGPT" | Builder's best guess; OpenAI renames them often |

No new library for step 6c.
