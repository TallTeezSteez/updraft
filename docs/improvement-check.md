# Run the Updraft improvement check

Updraft can measure how well it hears **you**, on your mics and in your places, and help you fix what it gets wrong.
Everything happens on this PC.
- **Nothing is sent anywhere:** Claude cleanup is not used by the check.
- **Nothing is downloaded.**
- **Nothing changes unless you click:** an approve, Switch or Remove button.

## What it uses

| Part | Where it lives | Notes |
|---|---|---|
| Voice Test recordings and their correct text | `%APPDATA%\updraft\voice-test\` | Separate from dictation history. Unencrypted, like kept meeting audio. Deleted when you delete them. |
| Check scores | `voice-test\checks.json` | Scores only; no audio. |
| Corrections | `voice-test\corrections.json` | Only the words you changed (for example "dakin" → "Daikin"), never the whole dictation. |
| Dictionary | Updraft's settings | Changed only when you approve a suggestion or import. |

How your Dictionary words reach each speech engine:

| Engine | How it uses Dictionary words |
|---|---|
| Final dictation text (Whisper) | Words are sent to the model as its prompt, then replacements run. |
| Meeting transcripts (Whisper) | Words are sent to the model as its prompt. |
| Live dictation preview, Nemotron | This model can't take a word list, so Updraft fixes the live text on this PC instead: your spelling for Dictionary words, then replacements. |
| Live dictation preview, Whisper fallback | Words are sent as its prompt. It restarts when your words change. |
| Meeting live lines | Words are sent as the prompt (read when each recording starts). |

## First time: record your Voice Test (about 10 minutes per mic)

1. Open Updraft and click **Voice Test** in the sidebar.
2. On the **Record** tab, set **Mic** (for example *AirPods* or *Headset*) and **Where** (for example *Office*, *Home*
   or *Truck*) to what you're using right now. Every recording is labeled with them, and scores are shown for each.
3. Under **Names**, add the people, companies and streets you say. Each name gets two phrases to read.
4. For each phrase:
   1. Click **Record**.
   2. Read the phrase in big type once, the way you normally talk.
   3. Click **Stop and save**.
   4. The next phrase appears.

   Use **Skip** for one you'd never say, or **Cancel** to throw a take away.
5. Read all of them, about 30 phrases: HVAC terms, Daikin model numbers, your names, numbers, punctuation and
   everyday sentences.
   - Read model numbers the way you say them on the job: "F T X S eighteen L V J U" is fine. The check accepts any
     spacing Whisper writes.
   - Say punctuation only if you normally do. The check counts commas, periods and question marks separately, so you
     can see how well they come out.
6. When you use another mic or place, change **Mic** and **Where** and read the phrases again. The progress line shows
   how many you've read for that mic and place.
7. Click **Run check** at the top, or **Improvement → Run the check**.

## Every month: run the check

About a month after your last check, Home shows a **Monthly improvement check** card and Improvement gets a dot.
It only reminds you; it never runs anything by itself. **Remind me later** hides it for a week.

1. Open **Improvement** and click **Run the check**. Updraft starts a separate, low-priority copy of the speech engine
   (dictation keeps working), runs every Voice Test recording through your current model and Dictionary, and shows:
   - **Word errors:** the share of words wrong, missing or extra.
   - **Names:** how many names and Dictionary words came out spelled exactly.
   - **Numbers:** prices, model numbers, pressures and times.
   - **Punctuation:** commas, periods and question marks.
   - **Delay:** how long the text takes after you stop talking, typical and slowest.
   - **Scores by mic, by place, and by kind of phrase.**
   - **Worst misses:** what you said next to what it heard.
2. **Score history** lists every past check, so you can see whether things got better.

## Fix what the check finds

1. **Dictionary suggestions** (Improvement). Fix a dictation's text on Home with **Fix text**, or save it with **Save
   mistake**. When you make the same correction twice, Updraft suggests a Dictionary entry. It's a replacement such as
   "dakin" → "Daikin", or a word when only the capitals were wrong. Click **Approve** to add it, or **Dismiss** to
   never see it again. Nothing is added without your approval.
2. **Save This Mistake** (Home → Your dictations). For about 2 hours after a dictation, its audio is held in memory.
   Click **Save mistake**, type what you actually said, pick the mic and place, and click **Save sample**. Only then are
   the audio and your text saved, as a Voice Test recording. That way the real mistakes you make are in every future
   check.
3. Add missing names and terms on the **Dictionary** page yourself.
4. Run the check again and compare it with the last one in **Score history**.

## Compare other speech models already on this PC

1. Record at least 10 Voice Test phrases.
2. On **Improvement**, click **Compare other models on this PC** and confirm. Each other model installed on this PC is
   run on your recordings. If your language is set to "Detect automatically", English is tried too. This takes a few
   minutes, uses only models already here, and changes nothing.
3. The comparison table shows your current setup and each candidate side by side: word errors, names, numbers and
   delay, before and after.
4. A **Switch to …** button appears only on a candidate that clearly wins:
   - word errors at least 2 points lower, and at least 15% lower;
   - no more missed names or numbers;
   - not much slower.

   Otherwise it says to keep your current setup.
5. To get a newer model to compare, install it yourself (for example with `npm.cmd run setup:whisper` from the Updraft
   project folder), then compare again. The check never downloads anything.

## Switch safely, and roll back

- **Switch:** click **Switch to …** and confirm. Updraft restarts its speech engine with that model. If the model
  doesn't start, it goes back to the one you had, by itself.
- **Your old model is kept:** **Speech models on this PC** marks it *Kept for rollback*, and **Roll back to …** puts it
  back in one click.
- **Removing a model:** a model is deleted only when you click **Remove** and confirm. The model in use can't be
  removed. Removing the rollback model warns you that rollback won't be possible after.

## Move to another PC

1. On **Improvement**, click **Export…**. Read the warning: the export contains your voice recordings.
2. Choose where to save it. If the folder syncs to OneDrive or another cloud service, Updraft warns you again, because
   that would upload it. A USB drive or a folder on this PC is best.
3. On the other PC, open **Improvement → Import…**, pick the file, check the counts, and click **Import**. Your
   Dictionary words, replacements, snippets, approved corrections, names and Voice Test recordings are added. Nothing
   there is changed or removed.
4. Deleted recordings are never in an export. Delete the export file when you're done with it.

## Delete your recordings

**Voice Test → Library** lists every recording. You can play each one, edit its text or its mic and place, delete one,
or **Delete all**. Deleted recordings are removed from this PC and from all future checks and exports.

## Future option: one-time custom training (not built)

Training a custom speech model on your recordings is **not** part of Updraft and isn't needed for any of the steps
above. Consider it only if, after a few months of the steps above, the same errors keep showing in **Worst misses**:
- your Dictionary entries have been approved;
- your real mistakes have been saved;
- other local models have been compared.

It would be a one-time, opt-in job, using your Voice Test recordings as training data and producing a new local model
that you'd compare and switch to like any other.
