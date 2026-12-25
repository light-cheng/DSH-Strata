# DSH-Strata

**English** | [简体中文](README.zh-CN.md)

<p align="center"><img src="assets/icon.png" width="96" height="96" alt="Strata Context icon"></p>

Layered, restorable context management for DeepSeek Harness (DSH).

Repository: <https://github.com/light-cheng/DSH-Strata>

Old context is not thrown away. It sinks through layers, like sediment, and every layer can be brought back:

```text
original text (L0) → tool cards (L1) → model-written folds T1–T3 (L2) → local archive (L3)
                                                    DSH official summary as the last resort (L∞)
```

- **L1 tool cards**: deterministic, no model call, cut at every turn end.
- **L2 folds**: the model writes its own summaries of older ranges, and folds can be folded again (T1 → T2 → T3). When the model ignores the reminders, Strata folds the oldest work itself into an automatic digest.
- **L3 archive**: every original is saved locally before anything is replaced; `decompress` and `search_context` bring it back.

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/dock-en-dark.png">
  <img src="assets/screenshots/dock-en-light.png" width="505" alt="Strata status bar under the composer, with its hover card">
</picture>
</p>
<p align="center"><em>The status bar under the composer and its hover card.</em></p>

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/settings-en-dark.png">
  <img src="assets/screenshots/settings-en-light.png" width="600" alt="Strata settings page: mode, switches, archive, Works with card and floating save bar">
</picture>
</p>
<p align="center"><em>The settings page, with the Works with card and floating save bar at the bottom.</em></p>

## Features

- **Deterministic tool cards (L1)**: at the end of each turn, the newest finished stretch of tool output is replaced by a card that keeps errors, commands, exit codes and archive pointers. No model call; the bytes before the cut stay identical, so the prefix cache keeps hitting.
- **Model-written folds in three tiers (L2)**: the model calls `compress` with a range from `strata_status` and its own summary. A range that contains earlier folds becomes the next tier, up to T3. Folds are validated immediately and land together at turn end.
- **Cost-aware landing**: before a fold lands, Strata weighs the one-time cache miss against the tokens it saves for the rest of the session. A small or unprofitable fold waits, and the tool result says so in its first line; above 75 % of the window folds land regardless.
- **Tier-by-tier recovery**: `decompress` walks T3 → T2 → T1 → card → original one level at a time, or straight to the originals with `full: true`; `toFile: true` writes large restores to `.strata/restore/` (with a `.strata/.gitignore`, so they stay out of git).
- **Local search**: `search_context` runs BM25 keyword search (CJK bigrams included) over fold summaries, card originals and tool output, and shows each hit's expansion path, e.g. `f9(T3) → f4(T2) → f2(T1) → raw call-7`.
- **Reminders that watch the right number**: L1 keeps the total low, so Strata watches foldable tokens instead. It reminds the model when they grew by 50K real (provider) tokens — local estimates are converted with the session's measured ratio, which `strata_status` shows — on any step of a turn, not only when a new message arrives. An unanswered reminder comes back after another 25K (12.5K above 75 % of the window).
- **Automatic digests when the model does not fold**: at turn end, above 50 % of the window after two unanswered reminders (or above 60 % regardless), Strata folds the oldest foldable work without calling the model, until the foldable part is about 30 % of the room left after fixed overhead (system prompt, tool definitions and similar, which no fold can touch). After a digest lands, the next waits until another 50K of foldable work has piled up (or context passes 75 %), and nothing is proposed when what is left is only fixed or protected. Each digest keeps the user messages, the start of assistant replies, every tool call with its path or command and first result line, and errors; its tag carries `auto=1` and its text says it was written by Strata. Digests are archived and restorable like any fold, never cover the live runtime context, the latest user message or the protected tail, and go through the same cost check. A pending model fold does not block them: it counts toward the target, and digests fold around it. Digests are cut per tool round (an assistant message with all its results, never split; small rounds merge), oldest first, and the walk stops before a round would take context more than half that round below the target. `strata_status` says what the last turn end did (`Automatic fold at last turn end: …`). `strata_status` counts them separately, and the dock labels them `Auto fold`.
- **Stock compaction stays as the fallback**: DSH's official summary still runs when L1 and L2 are not enough, with the span archived first. If Strata's engine cannot load, the stock engine runs; if that also fails, `/compact` fails immediately instead of hanging.
- **Every Web / Desktop preset**: each agent preset (Standard, PTC, Minimal, Cordis) gets its own Strata engine with the same thresholds. So do third-party presets that use the stock compaction engine, such as dsh-ops' OPS (PTC), including presets a plugin registers at runtime. Switching a session between presets keeps its archive, cards and folds: they belong to the session, not the preset. DSH 0.3's built-in **chat** preset is the exception: by default it keeps DSH's stock compaction and its sessions do not go through Strata at all (no cards, folds, archive or fold reminders); turn on **Take over the chat preset** on the settings page (or set `STRATA_TAKE_OVER_CHAT_PRESET=1`) and restart DSH to have Strata manage it too.
- **Composer dock**: below the chat composer, next to dsh-mem0's memory globe, an 18px strata glyph with one plain line: what Strata estimates it has saved (`Strata · ~120K saved, estimated (tidied 3× since DSH started)`; right after a landing, `… saving starts in ~4 requests (estimate)`), or the context use before anything is tidied. "Saved" is an estimate: the cache hit/miss price gap in tokens at the miss price, with re-billing deducted, counted since DSH started; "tidied N×" counts landings, so one turn-end fold is 1 however many stretches it covers. Hovering shows the last tidy-up, current use, when the next one comes (the model is reminded each time foldable content grows by about 50K, not at a usage percentage) and the last rejection or failure. The first time Strata works in a profile, a small note above the dock says so once (recorded only after the dock has shown it, as one marker file per profile in `<DSH home>/strata/.state/`; never sent to the model). When a layer changes the context it plays once: a grain drops into the top layer for an L1 card, or sinks through every layer for an L2 fold or the official summary, with the reclaimed tokens as the label (`Fold T1 −23.3K`). Light blue on success, red on failure, still when reduced motion is on; clicking it opens the plugin page.
- **Status at a glance**: `strata_status` (for the model) shows tokens per layer and per tier, foldable ranges, pending folds, cache hit rate and archive size. `/strata detail` shows the same for people, in the UI language and in sections, plus what the landed changes cost and saved.

## How it works

```text
turn in progress
  tool/result arrives      → original written to the archive
  model calls compress     → range validated, recorded as pending, estimate returned
  decompress / search      → read-only, results appended to the end
turn end (agent maintenance)
  ⓪ automatic digests     → only when reminders went unanswered (see above)
  ① land pending folds     → back to front, one flush
  ② L1 tail cut            → newest finished tool stretch → card
  ③ record the prefix fingerprint, update status
```

Folds wait until turn end so the prefix stays byte-identical for every step inside a turn; the next turn pays one cache miss instead of several.

## Tools

| Tool | What it does |
|---|---|
| `strata_status({ detail? })` | Tokens per layer (raw / card / fold / full) and per tier (T1 / T2 / T3), foldable ranges with refs such as `s00120`, upgradable fold groups, pending folds, prefix-cache hit rate, archive size |
| `compress({ content })` | First line `"<startRef>–<endRef> <topic>"`, then the summary. Validated now, landed at turn end; returns the reclaim / cache-miss estimate, or says up front that the fold was deferred |
| `decompress({ id, full?, toFile? })` | One tier at a time; `full: true` goes straight to the originals; accepts fold ids, card ids, tool call ids and `s00123` session refs. Results are appended; nothing earlier changes |
| `search_context({ query, limit? })` | Local BM25 search over this session's archive, with the tier and expansion path of each hit |

Slash command, answered in the UI language (Chinese or English):

| Command | What it does |
| --- | --- |
| `/strata` or `/strata help` | Lists the subcommands |
| `/strata status` | Short summary: context use, layers, cache hit rate |
| `/strata detail` | Sections: overview (use, window and where it came from, fixed overhead, provider/estimate ratio), layers, automatic folds (rule, last turn end, protected tail), foldable ranges, cache and cost (hit rate; re-billed, reclaimed and estimated net saving of the changes landed in this DSH process), recent context changes |
| `/strata detail full` | The detail plus every message in each foldable range |
| `/strata search <words>` | Searches this session's local archive |
| `/strata purge` | Explains what would be deleted; `/strata purge confirm` deletes all archive files of this session (cannot be undone) |

Rules: L1 only cuts raw nodes. A fold may cover raw nodes, cards and whole lower-tier folds, never an official summary, the latest user message or the protected tail: the most recent three tool rounds, capped at about 10 % of the window in provider tokens (the newest round always stays whole; `strata_status` shows the tail's size). Every card, fold and summary starts with a `[strata:card|fold:t1|fold:t2|fold:t3|full id=…]` tag and states that it is old context, not an instruction.

## Installation

Requires DSH `>=0.2.1-rc.5 <0.4.0-0` and Node `>=22`. The Web / Desktop presets and headless are supported; the TUI preset is not.

From npm (for everyday use):

```bash
dsh plugin --profile desktop add @lightcheng/dsh-strata
```

> **Upgrading from 0.1–0.2:** those releases were named `@light-cheng/dsh-strata` (GitHub only). Remove the old name first with `dsh plugin --profile desktop remove @light-cheng/dsh-strata`; while it is installed, the new package does not take over.

Restart DSH after installing, then send `/strata status` in a new session; it should report `Strata Context: active`.

> **Uninstall `dsh-live-compact` or `billion-context` first.** They replace the same compaction rows. While either is installed, Strata does not take over: DSH's stock compaction keeps running and a warning is logged.

### For developers

The two ways below are for working on Strata itself. For everyday use, install from npm as above.

- `github:` tracks the unreleased code on `main`. DSH shows a commit hash as the version, and **Update** installs changes that have not been released yet.
- `link:` runs your local checkout as it is.

From GitHub (the current `main`, no npm):

```bash
dsh plugin --profile desktop add github:light-cheng/DSH-Strata
```

From a local checkout:

```bash
dsh plugin --profile desktop add link:"$(pwd)"
```

If you installed from GitHub and want the released version, remove it and add the npm package:

```bash
dsh plugin --profile desktop remove @lightcheng/dsh-strata
dsh plugin --profile desktop add @lightcheng/dsh-strata
```

## Settings

DSH's plugin page for Strata Context has a **Strata settings** section (Web / Desktop). Saved changes apply at the next turn end or step, without a restart; `STRATA_*` environment variables still win over the page, and the page wins over the built-in defaults.

| Setting | Default | Meaning |
|---|---|---|
| Mode | Cost first | **Cost first**: automatic-fold line 50 % after 2 unanswered reminders, force line 60 %, target 30 %, protected tail at most 10 % of the window, folds only at turn end. **Quality first**: 25 % / 35 % / target 15 %, tail cap 10 %, mid-turn digests on. **Custom**: shows the lines, the tail cap, mid-turn digests and current-turn folding to set yourself |
| Token cap | off | Optional. Folding starts at the number you enter: reminders first, an automatic fold after 2 unanswered ones, no waiting at the force line; the force line becomes 1.2×, the hard force line 1.3× and the target about 0.6× of it. Each line is the lower of its percentage and its token value, so small windows keep their percentages. Minimum 64000; switching it on fills in 180000 |
| Automatic folds | on | Strata digests the oldest work itself when reminders go unanswered |
| Remind the model to fold | on | `STRATA_NUDGE=off` also turns it off |
| Archive location | `<DSH_HOME>/strata` | Applies to new sessions; open sessions keep their folder |
| Archive size warning | 1024 MB | Above it the log and `/strata detail` warn; the warning deletes nothing |
| Archive size cap | 0 (no cap) | Above 0, when all archives together pass it, the oldest full-text files of ended sessions are deleted; the current session, sessions archived in DSH and fold records are kept. Flat files from older versions count by their first line; ones with no owner are kept. When the archive state cannot be read (e.g. TUI), nothing of ended sessions is deleted and writing goes on with a warning. `STRATA_SHADOW_MAX_MB` / `_BYTES` win, even when set to `0` |
| Keep archives of ended sessions | 0 days (never delete) | Above 0, archives of sessions unused for that many days are deleted automatically, sessions archived in DSH included |

**Restore defaults** clears every value on the page. The values are stored in the profile's `cordis.patch.yml` under the `strata-gate` id, so headless and TUI profiles can set them there too (for example `mode: quality`). Internal knobs (cache price ratio, upgrade factor, minimum batch, L1 limits) stay environment-only.

**Small windows.** DSH's official summary (L∞) fires at min(0.8 × window, window − maxTokens − 65536). Below about 204K that line falls under the preset lines, so Strata would never fold first. Strata then lowers the automatic-fold and force lines to 5 points below it (custom values too; the fold target follows, staying at least the minimum batch under the lowered fold line); `/strata detail` shows, for example, `Official summary line ~118.1K (59%); lines lowered to 54% for this window`. 1M windows are unaffected.

**Token cap.** Some models bill a whole request at a higher rate once the prompt passes a fixed size (for example 272K on a 1M window), however large the window is. Percentages cannot express that, so the settings page has an optional **Token cap**. With it set to C, folding starts at C as at any automatic-fold line (the model is reminded first and Strata folds by itself after 2 unanswered reminders; at the force line it stops waiting). The automatic-fold line is min(percentage line, C), the force line min(…, 1.2 C), the hard force line (`STRATA_FORCE_PCT`, above which reminders repeat every turn and the cache-cost check is skipped) min(…, 1.3 C), the target min(…, fixed overhead + 0.6 × (C − fixed overhead)), and the protected-tail cap min(…, 0.2 C). On a 1M window, 180000 gives 180K / 216K / 234K, all below 272K. On a 200K window the percentage lines are already lower, so nothing changes. Below 64000 the page refuses the value; `STRATA_AUTO_FOLD_MAX_TOKENS` (env) wins over the page and is raised to 64000. Off (0) by default, and off behaves exactly as before. Cost first folds only at turn end, so one turn that reads a lot can still pass the number; quality first, and custom with mid-turn digests on, can also fold inside the turn. `/strata detail` shows the lines in effect and whether the cap applies.

- **Why set it.** Some large-window models bill the whole request at a higher rate once its input passes a set length. On OpenAI's long-context models (GPT-5.4 and others), above 272K input tokens the whole request moves to the long rate: input and cached input cost double and output 1.5×. Gemini 3.1 Pro charges the same multiples above 200K. Every request carries the whole context, so past that length each request costs more until a fold brings it back under.
- **Why 180000 is filled in.** It leaves room under 272K: with 180K the last line (the hard force line) is 234K, 38K below 272K, for what one turn reads in.
- **What to enter.** For models that charge more past 200K (such as Gemini Pro), enter 150000: the force line is then 180K and the hard force line 195K. Models whose price does not depend on length do not need the cap. Thresholds change; check the provider's pricing page ([OpenAI](https://developers.openai.com/api/docs/pricing), [Gemini](https://ai.google.dev/gemini-api/docs/pricing)).
- None of this guarantees staying under the line: cost first folds only at turn end, so one turn that reads a lot can still pass it.

Read-only figures live in `/strata detail`: mode and where it came from, window and its source (provider or the 1M fallback), this session's and all sessions' archive size, archive folder, and the official-summary line. `/strata purge ended` deletes the archives of ended sessions (not this one, not sessions open in this process or written by another running DSH, and not sessions archived in DSH) after a confirm step: `/strata purge ended confirm`. To include archived sessions, send `/strata purge ended archived`, then `/strata purge ended archived confirm`. Which sessions are open is read from DSH, however many there are; while that cannot be read, nothing is deleted. Where DSH's archive state cannot be read (profiles without session archiving, such as the TUI), plain `purge ended` keeps every archive. Purge commands accept only these exact forms; anything else, extra words included, only shows usage and deletes nothing. Keep-days cleanup, once you set it, removes expired archives whether or not the session is archived.

**Which archives count as in use.** Each DSH process that has a session open leaves an empty file `owner.<process id>` in the session's archive folder. As long as one of these processes runs, the archive is in use, whichever wrote last, and no cleanup deletes it (size cap, keep days, `/strata purge ended`, archives following deleted sessions). A process removes its files when it exits; those of a killed one are ignored and removed later. The `owner` file holds the process id of the DSH that last opened or wrote to the archive, for 0.5.5 and earlier, which leave no file of their own. When no other running process is using the archive, cleanups go by `owner`:

- That process is running: in use, never deleted by a cleanup. It has exited, or there is no `owner` file (older archives): not in use.
- `owner` was last written by 0.5.5 or earlier and its process has exited: still treated as in use, because two such processes with the same session open can leave the wrong id there. Once the folder has been untouched for 24 hours (as below), cleanups that run by themselves (size cap, keep days, archives following deleted sessions) also wait until the computer has been restarted. `/strata purge ended`, which you confirm, does not wait for a restart, but still keeps the archive, and says so, while a process runs whose id is the beginning of the recorded one. Opening the session in this version does not change that: what `owner` said is kept beside it as `owner.old-<hex>` and judged by the same rules, until the computer has been restarted. **When upgrading:** close any DSH still running the older version before you purge. When archives of such versions are among those to delete, the text before the confirm step says how many. They are deleted only if that text has named them, in the same DSH process, and they have not changed since: a confirm sent straight away keeps them and says so. One case cannot be told apart: two older DSH had the same session open, the last one to write has exited, and the other is open but has been quiet for over 24 hours. A purge you confirm then deletes its archive. An older DSH also does not know the `cards.json.held-…` files described below: its search misses the cards in them, and when it purges such an archive it leaves these files and the folder behind.
- `owner` is empty or holds no process id: treated as in use. It becomes a leftover, and no longer protects the archive, only once `owner` and every other file in the folder (Strata's own records aside: `source.json`, `missing.json`, temp files and an index backup) have been untouched for 24 hours. Only 0.5.5 or earlier leaves one like that, so `/strata purge ended` deletes such an archive, too, only after its text has named it.
- `owner` cannot be read (no permission, locked by another program), or the system cannot tell whether its process runs: treated as in use, with no time limit.

If another DSH starts writing to a session just as its archive is being removed by any of these cleanups, the archive is kept and nothing just written is lost. If the delete had already begun, it stops at that file and keeps the rest. While it checks, the cleanup renames the folder to `.purge-…` in the archive folder; one left behind by a crash is put back by the next cleanup or session. If a text or fold in it has the same name as a newer one, it gets a new name, and its card and the folds above it follow.

To clear such an archive by hand, first make sure no DSH has that session open. Then delete the session's folder in the archive folder, or delete only its `owner`, `owner.<process id>` and `owner.old-…` files and run `/strata purge ended`.

A write that was cut off can leave a `<name>.tmp-<pid>-<hex>` file. Strata removes it once its process has exited and it is over an hour old. If a session's card index is found broken, it is kept as `cards.json.bad` and rebuilt from the session log as far as possible; cards and originals are not affected. An older DSH (0.5.5 or earlier) may be in the middle of writing the index: Strata waits a moment for it, and takes the cards of `cards.json.bad` back in if that file turns out whole. Two DSH processes writing one session's card index take turns through a short-lived `cards.json.lock`; a lock left by a process that was killed is broken at once. A card that cannot get into the index right away is saved beside it as `cards.json.held-<pid>-<hex>`; search sees it, and the next card written takes it into the index and removes the file. Do not delete these by hand. If an older DSH writes the index at the same moment, it can still write over the cards this version saved last; they come back with the next card this version saves. Purging the archive removes all of these.

**Archives follow sessions you delete.** DSH has no delete button: you delete a session's folder yourself or have a model do it. Strata notices and removes that session's archive, carefully:

- Where a session lives comes from DSH (its configured session root and the session's own log file), never a guessed path. Each archive records it in `source.json` once DSH has located the file. Archives without that record (from 0.5.5 and earlier, until the session is used again: a new tool result or a fold records it) are never removed this way. The first save into an archive folder also notes the session id and the session root. If the same session is used under another root or folder, the archive is marked as a conflict and never followed.
- A folder is named after the session id, without characters other than letters, digits, `-` and `_`. DSH's own ids lose nothing and keep the name they always had. Two ids that come to the same name (`a.b` and `ab`; on macOS and Windows also `Ab` and `ab`) get two folders: the one that comes second, and any new id that loses characters, is named `<name>-<8 hex digits>` (more digits if that name is taken too). What such a session saved under the plain name in 0.5.5 or earlier can still be recalled, searched and linked to. Where two sessions have shared a folder, each sees and purges only the files that are its own; `/strata purge` says how many it left. Tool results saved there by 0.5.5 name no session: they are found once DSH has loaded the session whose log has the call.
- An old archive that holds files Strata cannot show to be this session's (texts and folds name their session; raw tool results are checked against the tool calls in the session's log) has `"unproven": true` in its `source.json` and is not removed after its session. Strata checks again when the session is used, and follows it once every file is shown to be its own. To remove such an archive yourself, delete the folder, or use `/strata purge ended`, which clears every ended session's archive that is not archived in DSH.
- Only the JSONL session backend (DSH's default) is supported. With the SQLite backend this is off. After DSH starts, the check waits until Strata has seen DSH locate a session file (a recorded session still on disk is enough) and runs as soon as it has. If DSH's session service is unavailable, the check counts as a break: the time across it is not counted.
- Strata only removes an archive whose recorded session root is the current one, so switching `DSH_HOME`, a profile with its own root, or an archive folder shared by several DSH homes never makes sessions look deleted. If the root is missing, unreadable or empty, or anything fails to read, every archive is kept and that check does not count. A missing root pauses only the archives recorded under it; a failure in the archive folder itself pauses all of them.
- The first time a session is found missing, Strata starts a timer, saved in the archive so a restart does not reset it. Only the time between two good checks counts. A check that fails (root missing, unreadable or empty, or any read error) pauses the timer, so a disconnected disk never makes archives fall due. A clock going backwards adds nothing, and a span is never counted twice when it moves forward again. Time from a check is saved only after that check's last look before deleting succeeds. A few missing sessions are removed once they have been gone for 24 hours. If a session comes back, its timer is dropped at once, even if another session's check fails in the same pass, and a later disappearance starts from zero. A damaged timer starts over on the 7-day clock, and so do all timers when the file `.follow-state.json` in the archive folder is lost or damaged.
- Sessions open in this process, or written by another running DSH, are never removed; neither is an archive whose `owner` file is empty, cannot be read, or names a process that cannot be checked (an empty one until it is a leftover, see "Which archives count as in use"). "Open in this process" means any session this DSH run has written an archive for: the archive's `owner` file holds the current process id and is not cleared when the session is closed. So a session deleted during the same DSH run starts its timer only after DSH restarts (or, for one written by another DSH, after that DSH exits).
- If many sessions vanish at once (more than 3, or 2–3 that are over 20% of the followed archives; only archive folders that hold archive files are counted), each of them waits **7 days** instead of 24 hours, and stays on 7 days until it comes back, even if the others return. Each session that comes back is dropped on its own. A session that joins a mass disappearance is never removed in the same check that marked it, so the notice always lists it first. Meanwhile the log and `/strata detail` show how many are gone, the earliest delete date (moved later while checks fail; separate dates are listed per session) and how to clean up early. Preferably, delete the listed folders in the archive folder. `/strata purge ended` also works, but it clears the archives of **every** ended session (archived ones excepted), not only these. The notice lists only archives of the current session root that are followed, not in use and whose session files are still gone (checked again when it is shown); it gives no advice when the root cannot be read, and disappears once the sessions are back or cleaned up.
- Right before deleting each archive, Strata looks at that one archive again: its source, its owner, the root, the session's files and its timer. A session that is back, or an archive now in use, has its timer dropped; a timer another DSH process changed meanwhile is left alone. If any archive file cannot be removed, the archive keeps its records, nothing is reported as deleted, a warning is logged, and the next check tries again.
- Only Strata's own archive folder is touched; nothing under DSH's session folder is ever written. The check runs with the other archive upkeep: 30 s after start, then every 6 hours.

## Configuration

Nothing needs to be configured; the defaults are tuned for a 1M-token window. Besides the settings page, every knob is an environment variable read when DSH starts; a variable wins over the page. A `…_PCT` variable takes a share or a percentage, like the page: `0.5` and `50` both mean half.

| Variable | Default | Meaning |
|---|---|---|
| `STRATA_MIN_TOKENS` | 20000 | L1 does nothing below this |
| `STRATA_KEEP_ROUNDS` / `STRATA_KEEP_ROUND_TOKENS` | 3 / 32000 | L1 protected tail |
| `STRATA_PROTECTED_TAIL_PCT` | 0.10 | Cap on the folds' protected tail (the last `STRATA_KEEP_ROUNDS` tool rounds), as a share of the window in provider tokens; older rounds drop out above it, the newest stays whole; `0` or `off` disables the cap |
| `STRATA_L1_STOP_RATIO` | 0.65 | L1 stops above this share of the window |
| `STRATA_CONTEXT_WINDOW` | 1000000 | Used when the model reports no window |
| `STRATA_NUDGE_GROWTH_TOKENS` | 50000 | Foldable growth that triggers a reminder, in provider tokens (also the wait after an automatic digest) |
| `STRATA_FORCE_PCT` | 0.75 | Remind at once and land folds regardless of cost |
| `STRATA_NUDGE_REARM_RATIO` / `STRATA_NUDGE_FORCED_REARM_RATIO` | 0.5 / 0.25 | An unanswered reminder repeats after this share of the growth step (below / above `STRATA_FORCE_PCT`) |
| `STRATA_PRESET` | cost | Mode (`cost`, `quality` or `custom`; overrides the settings page). `cost`: the lines below, folds only at turn end (fewer cache misses, more context carried). `quality`: automatic-fold line 25 %, force line 35 %, target 15 %, and mid-turn digests. Explicit `STRATA_*` values override the preset |
| `STRATA_NUDGE` | on | `off`: no fold reminders to the model; folding is left to automatic digests (the lower line then needs no unanswered reminders). `compress` stays available |
| `STRATA_MID_TURN_FOLD` | on in `quality` | `quality` preset only: before a step, above the force line, digest the turns before the current one (the live runtime context stays); `off` keeps folds at turn end |
| `STRATA_MID_TURN_CURRENT` | on in `quality` | `quality` preset only, with mid-turn digests: once the earlier turns are digested, also digest the current turn's finished tool rounds, oldest first, each round whole (the call and all its results). The protected tail, the turn's user message, the step in flight and the live runtime context stay; `off` keeps mid-turn digests to earlier turns. Such a digest tells the model these calls already ran and that their output comes back through `decompress` |
| `STRATA_AUTO_FOLD` | on | `off` disables automatic digests |
| `STRATA_AUTO_FOLD_PCT` / `STRATA_AUTO_FOLD_AFTER_NUDGES` | 0.5 (`quality` 0.25) / 2 | Automatic digest above this share of the window after this many unanswered reminders |
| `STRATA_AUTO_FOLD_FORCE_PCT` | 0.6 (`quality` 0.35) | Automatic digest above this share regardless of reminders |
| `STRATA_AUTO_FOLD_MAX_TOKENS` | 0 (off) | Token cap (see Settings); `0` or `off` turns it off, values below 64000 count as 64000 |
| `STRATA_AUTO_FOLD_TARGET_PCT` | 0.3 (`quality` 0.15) | Fold the oldest runs until the foldable part is about this share of the window minus fixed overhead (`strata_status` shows the overhead); never above the fold line less the minimum batch |
| `STRATA_AUTO_DIGEST_RATIO` | 0.12 | A digest keeps at most this share of the folded text (at least 1200 characters) |
| `STRATA_MIN_BENEFIT_TOKENS` / `STRATA_MIN_BENEFIT_RATIO` | 5000 / 0.01 | Minimum fold batch: `max(tokens, window × ratio)` |
| `STRATA_UPGRADE_BENEFIT_FACTOR` | 1.5 | Minimum-batch multiplier when the batch upgrades a fold |
| `STRATA_PRICE_MISS` / `STRATA_PRICE_HIT` | 1 / 0.1 | Relative cache prices for the estimate |
| `STRATA_EXPECTED_REQUESTS` | auto | Remaining requests assumed by the estimate |
| `STRATA_MAX_DEFER_TURNS` | 3 | Turn ends a small fold may wait before it is dropped |
| `STRATA_RESTORE_MAX_CHARS` | 24000 | Inline `decompress` limit |
| `STRATA_SHADOW_DIR` | `<DSH_HOME>/strata` | Archive root (settings page: archive location) |
| `STRATA_ARCHIVE_MAX_MB` | 1024 | Warn when all archives together exceed this; `0` never warns; the warning deletes nothing |
| `STRATA_ARCHIVE_KEEP_DAYS` | 0 | Delete archives of ended sessions unused for this many days; `0` never deletes |
| `STRATA_SHADOW_MAX_MB` | unset (no cap) | Archive cap; wins over the settings page's size cap (`STRATA_SHADOW_MAX_BYTES` wins over both). An explicit `0` means no cap and still wins (`STRATA_SHADOW_MAX_BYTES=0` over `_MB`, either over the page); empty, negative or non-numeric values count as unset. Above it the oldest full-text files of ended sessions are deleted; the current session, sessions open in another running DSH, sessions archived in DSH, and every session's fold records and card list are kept. If only those are left, writing goes on over the cap with a warning. Flat files from older versions are judged by their first line (`# strata-session …`); ones with no owner line are deleted as before. When the archive state cannot be read: with no registry at all (TUI, headless) archived sessions cannot be recognized and the old rule applies, so **a TUI sharing the archive folder with the desktop app may delete archived sessions' full text**; when DSH has a registry but reading it fails, every ended full text is kept and writing goes on with a warning. Up to 0.5.5 the cap was 128 MB by default |
| `STRATA_IGNORE_CONFLICTS` | unset | `1` skips the takeover check (not recommended) |

The engine row's compaction thresholds (`thresholdRatio` 0.8, `headroomTokens` 65536, `retainTokens` 8192) can be overridden in the profile's `cordis.patch.yml` under the `compaction-strata` id.

## Limits

- Folds land at the **end of a turn**, automatic digests too (with `STRATA_PRESET=quality`, digests of earlier turns may also land before a step). The current turn itself is never folded, so inside one very long turn L2 relieves little; DSH's own threshold then triggers the official summary (L∞), with the span archived first.
- Automatic digests are extractive: details beyond the first line of each tool result are only in the archive, so the model needs `decompress` or `search_context` to get them back.
- L1 cards are cut at turn end too, so a fold over a short, already-carded task reclaims little and may be deferred by the cost check. That is intended: in long sessions one fold covers many cards.
- The TUI preset is not supported; forked sessions cannot read the parent session's archive yet.

## Troubleshooting

- **DSH "startup failed" dialog.** If DSH shows a "startup failed" dialog, choose Restart first, not "Disable third-party plugins, back up the profile patch and restart". The latter clears Strata's settings-page values (the `strata-gate` block); the backup is `cordis.patch.yml.bak-<ms>` in the profile folder. You can set the values again on the settings page, or copy the `strata-gate` block back from the backup into `cordis.patch.yml`.
- **"Strata's settings may have been reset by DSH".** Strata keeps the names (not the values) of the settings you changed. When all of them are back at their defaults and the profile folder holds a `cordis.patch.yml.bak-<ms>` whose name carries a later time than that record, `/strata detail` shows this notice, and the status bar's hover card shows it once. Strata does not read the backup or change any file; saving a non-default value on the settings page clears the notice. Without a profile folder from DSH the check is skipped.

## Tests

```bash
npm install
npm test
npm run check
```

`npm test` runs every test file with a temporary `HOME` and `DSH_HOME` (`scripts/test.mjs`) and fails if anything under the real `~/.dsh/strata` changed during the run; a test file that loads Strata code imports `test/helpers/isolated-home.mjs` first, so it stays isolated when run on its own.

54 unit tests cover L1 cuts, fold validation and landing, T1–T3 tiers, tier-by-tier `decompress`, search, the cost estimate, per-preset takeover, the stock fallback, and the dock's activity record and status route. `node eval/run.mjs` prints the real-model evaluation plan; `--run` executes it in isolated `DSH_HOME`s under `eval/.work/`. Results with DeepSeek V4.1 Flash are recorded in [`docs/design.md`](docs/design.md) §11.10.

## Privacy and data

- Originals are written to `<DSH_HOME>/strata/<session>/` (default `~/.dsh/strata/`), directories `0700`, files `0600`. Nothing is deleted for size unless you set a cap; above 1 GB in total the log and `/strata detail` warn.
- Everything stays on this machine. Strata makes no network requests and no extra model calls of its own; folds are written by the session's own model as ordinary tool calls.
- The dock reads `GET /dsh-strata/gui/status?session=…` on DSH's own Web server, behind the same access check as every DSH route. It returns token counts, event kinds and the dock's plain text only, never message text or archive paths. The one exception is the settings-reset notice (see Troubleshooting), which names the profile's `cordis.patch.yml.bak-*` file.
- The settings-reset check keeps `<DSH_HOME>/strata/.state/settings-<profile>.json`: the names of the settings-page fields you changed (no values), when that was recorded, and the backup file's path and time once a reset is seen.
- Superseded runtime-context snapshots (for example DSH-Mem0's recalled memories) are never archived; they are replaced by a short placeholder, so deleting a memory in Mem0 leaves no copy in Strata's archive.
- System prompts are never archived; they are rebuilt on every request, and a one-line `[system prompt omitted]` marks their place, so the archive keeps no copy of, for example, DSH-Mem0's profile.
- Archives written by 0.3.0 next to DSH-Mem0 may still hold recalled memories or the Mem0 profile. On the first start after upgrading, Strata scrubs them once: runtime-context snapshots and `<mem0-relevant-memories>` blocks become the placeholder, `<mem0-user-profile>` blocks and system-prompt sections of official-summary archives are replaced too, everything else stays as it was, and a `.scrub-runtime-context-v2` marker in the archive root keeps it from running again.
- Cards and folds carry archive ids, not absolute paths. `/strata purge confirm` deletes the current session's archive.

## Acknowledgements

- **[dsh-live-compact](https://github.com/MerkyorLynn/dsh-live-compact)** by Merkyor (MIT). Strata's L1 layer, archive rotation, prune guard and preset gate are a fork of version 1.0.6 (commit `768eff9`); its copyright notice is kept in [`LICENSE`](LICENSE).
- **[billion-context](https://github.com/ranxianglei/billion-context)** by ranxianglei. Strata borrows its ideas: model-driven restorable folds, the `compress` / `decompress` / `search_context` tool shape, growth and pressure reminders, minimum-benefit batching. No billion-context code or prompt text is included.

## Release notes

Release notes are bilingual with English first: [RELEASE.md](RELEASE.md).

Publishing a GitHub release publishes the package to npm automatically (`.github/workflows/release.yml`, trusted publishing with provenance). The release tag must be `v` + the `package.json` version; a prerelease goes to the `next` dist-tag. If the first prerelease publish fails with a dist-tag error, publish normal releases only.

## License

MIT. See [`LICENSE`](LICENSE).
