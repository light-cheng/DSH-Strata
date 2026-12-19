# Release notes

English is the default; the Chinese version follows below.

## English

### Publishing

Publishing a GitHub release publishes the package to npm automatically (`.github/workflows/release.yml`, trusted publishing with provenance). The release tag must be `v` + the `package.json` version; a prerelease goes to the `next` dist-tag. If the first prerelease publish fails with a dist-tag error, publish normal releases only.

### v0.5.5 — 2026-12-19

A patch release that fixes four issues reported on DSH 0.3: Strata's tools register again on DSH 0.3, dsh-ops' OPS (PTC) preset and other presets registered at runtime are taken over, turn-end work is no longer skipped when the next message is queued, and the "Context compacted" row and the dock say what they mean. Nothing to migrate: settings and archives stay as they are, and a session switched between presets keeps its earlier cards and folds.

#### Upgrading from 0.5.4

1. **Installed from the plugin marketplace:** the update shows up within a day (the marketplace syncs from npm nightly). To get it right away, uninstall Strata Context and install it again. Other installs: update the package as usual and restart DSH if it asks.
2. **Installed with `github:`:** that way installs unreleased code from `main`. The README's "For developers" section has the steps to switch to the npm package.

#### What changes for you

**Strata tools on DSH 0.3 (#32, fixes #28)**

- **Tools, guidance and reminders are back:** on DSH 0.3 the root Strata engine could not start (`cannot get property "sessionProjections" without inject`), so the model never saw `compress`, `decompress`, `search_context` or `strata_status`, the Strata guidance in the system prompt, or the `[strata]` fold reminders; only preset engines' automatic folds ran. Strata's entry now injects every service the stock engine declares, so all of them work on DSH 0.3. DSH 0.2 behaves as before.

**dsh-ops OPS (PTC) and other runtime presets (#31, fixes #27)**

- **Runtime-registered presets are taken over:** Strata now also takes over presets that a plugin registers at runtime through `agentPresets.register`, such as dsh-ops' **OPS (PTC)** (`ops-ptc`). Any agent preset carrying the stock compaction engine is recognised by its shape, so future third-party presets need no Strata update. A preset registered before Strata loads is switched over in place; if that fails it stays on the stock engine and a warning is logged.
- **Switching presets keeps the record:** the archive belongs to the session, not the preset. After switching a session (for example PTC → OPS (PTC)), earlier cards and folds stay readable and restorable, new cards join the same index, and fold numbering continues.
- **The chat preset stays stock by default:** DSH 0.3's built-in **chat** preset keeps DSH's stock compaction, and its sessions do not go through Strata at all: no cards, folds, archive or fold reminders. Now that the root engine starts on DSH 0.3 (#28), it leaves alone any session whose preset runs another compaction engine. To have Strata manage it too, turn on **Take over the chat preset** on the settings page (or set `STRATA_TAKE_OVER_CHAT_PRESET=1`) and restart DSH.

**Turn-end work when a message is queued (#34, fixes #29)**

- **No more skipped turn ends:** when you queue the next message before a turn finishes, DSH starts the next turn without going idle, and Strata used to skip that turn end entirely: no automatic fold even past the force line, no L1 card, no stale-context sweep. Strata now catches up at the first step of the next turn, before DSH's official summary, once per turn end.
- **Dock follows each step:** the dock's context figure now updates every step, instead of showing the last turn end's value.
- **More accurate ledger:** stale-context sweeps and DSH's official summary now record the re-billing they cause (they used to record none, so "saved" read high), and token estimates use DSH's meter (`estimateMessage`) instead of a characters ÷ 4 guess.

**Readable "Context compacted" rows and honest dock text (#33, fixes #30)**

- **Count and tokens agree:** the row's item count and token figure now describe the same span (the largest back-to-back block of the batch). When the batch is larger than what the row can mark, the expanded body says so and gives the batch totals.
- **Bodies say what happened:** each body starts with the kind of tidy-up (**Automatic fold**, **Model fold**, **Tool output to card**, **Stale info cleared**), then the turn range and up to three topics, instead of a list of fold ids.
- **Dock wording:** "saved" is labelled an estimate counted since DSH started, and "tidied N×" counts landings (`~120K saved, estimated (tidied 3× since DSH started)`). The hover's next line now matches what Strata does: it reminds the model when foldable content grows by about 50K, not at 50% usage. `/strata detail` explains reclaimed room, estimated net saving and projected net saving.
- **README:** the preset list mentions third-party and runtime presets (#31); the dock description explains the estimate (#33). The settings-page screenshots are retaken to show the new chat switch; the dock screenshots still match (the idle line and the next-tidy line they show did not change), so they are not retaken.

#### Included PRs

#31 take over dsh-ops OPS (PTC) and runtime-registered presets · #32 register Strata tools on DSH 0.3 (`sessionProjections` inject) · #33 readable compaction rows and honest dock copy · #34 run turn-end work when a queued next turn skips idle

### v0.5.4 — 2026-12-16

A patch release that opens compatibility with DSH 0.3.x, adds trio-plugin linkage services for DSH-Slate and DSH-Mem0, and refreshes the settings page screenshots. Nothing to migrate: standalone installs behave identically, and existing archives and settings stay as they are.

#### Upgrading from 0.5.3

1. **Installed from the plugin marketplace:** the update shows up within a day (the marketplace syncs from npm nightly). To get it right away, uninstall Strata Context and install it again. Other installs: update the package as usual and restart DSH if it asks.
2. **Installed with `github:`:** that way installs unreleased code from `main`. The README's "For developers" section has the steps to switch to the npm package.

#### What changes for you

**DSH 0.3.x compatibility (#23)**

- **`engines.dsh` and `peerDependencies` expanded:** `@lightcheng/dsh-strata` now accepts `>=0.2.1-rc.5 <0.4.0-0`, and the EN/ZH README compatibility notes match.

**Trio linkage with DSH-Slate & DSH-Mem0 (#24)**

- **Read-only archive lookup (`strataArchive` v1, `compat: 1`):** lets DSH-Slate inspect archived folds and original source blocks safely across sessions. Resolves archived roots (`pinnedRoots`) before current settings, scrubs secrets and local path prefixes (including `/private`), distinguishes `available` / `rotated` / `missing` (with `partial: true` when only part of a fold remains), and narrows raw official-archive matching to `official-`.
- **Fold-landed notifications (`strata/fold-landed`):** includes `archiveRef` and `createdAt`, and fires asynchronously after batch saves finish (`setImmediate`) with listener errors isolated so turn-end flushing never blocks.
- **Active context terms without breaking prefix cache:** when DSH-Slate provides `slateContext` (`checkContract` validated), Strata appends up to 800 characters of `promptTerms` at the tail of fold reminders (`agent/pre-step`) and `strata_status` output—without touching `STRATA_GUIDANCE`, `compress`, or automatic digests.

**Screenshots (#25)**

- **Floating save bar & narrow view:** refreshed English and Chinese settings page screenshots (light and dark at 1280px) showing the floating save bar and updated **Works with** status, plus a new 460px narrow viewport check (`assets/screenshots/settings-zh-light-narrow.png`).

#### Included PRs

#23 allow DSH 0.3.x in `engines.dsh` and `peerDependencies` · #24 trio linkage services (`strataArchive` v1, `strata/fold-landed`, `slateContext.promptTerms`) · #25 refreshed floating save bar screenshots (EN/ZH, light/dark + 460px narrow view)

### v0.5.3 — 2026-12-12

A patch release focused on archive safety, fold robustness, settings ergonomics, and forward-compatible family linking. The settings page gets a floating save bar, rotation no longer deletes the current session or fold records, a damaged raw backup no longer blocks DSH's compaction, and `strataBudget` adopts the shared forward-compatible version rule with DSH-Slate and DSH-Mem0. Nothing to migrate: existing installs run one quick archive scrub pass (`v3` marker) to re-stamp raw backups whose metadata went stale under `v2`.

#### Upgrading from 0.5.2

1. **Installed from the plugin marketplace:** the update shows up within a day (the marketplace syncs from npm nightly). To get it right away, uninstall Strata Context and install it again. Other installs: update the package as usual and restart DSH if it asks.
2. **Installed with `github:`:** that way installs unreleased code from `main`. The README's "For developers" section has the steps to switch to the npm package.

#### What changes for you

**Settings page**

- **Floating save bar:** editing any setting now brings up a sticky bar at the bottom of the page with an unsaved indicator, **Discard** and **Save settings** (matching DSH-Mem0 and DSH-Slate). **Restore defaults** and the **Saved** notice stay in place; errors show inside the bar.
- **Clearer archive size hint:** the **Size warning (MB)** hint and README now clearly separate the warning threshold (`STRATA_ARCHIVE_MAX_MB`, deletes nothing) from the rotation cap (`STRATA_SHADOW_MAX_MB`, default 128 MB, removes only the oldest full-text files of ended sessions).

**Archive safety & fold robustness**

- **Safer archive rotation:** rotation never deletes the current session, sessions open in another live DSH process (including `EPERM` owner checks), or any session's `fold-f*.json` and `cards.json`. When only protected files remain, writes continue over the cap with a one-time warning instead of dropping the current session's archive.
- **Prune guard never blocks compaction:** if a raw tool-result backup is missing or fails verification before DSH prunes, Strata tries to re-make it atomically from the still-whole context text, logs missing ones once, and lets DSH prune so pressure compaction and overflow recovery never stall.
- **Atomic archive scrub (`v3`):** the one-time scrub writes through fsync + rename, keeps raw backups' `.meta.json` checksums in sync, repairs raw backups left stale by the `v2` pass, and retries on next start if any file failed.
- **Robust stops, refusals & restores:** stopping a turn mid-batch accounts for folds that already landed and re-queues the rest instead of dropping them; refused or aborted folds/cards unlink any orphan archive file they wrote; archive upkeep keeps sessions owned by the current process; `decompress` with `full: true` verifies raw checksums and labels missing originals instead of serving unverified text; `search_context` uses an incremental `LiveIndex` so large archives only read new or changed files.

**Forward-compatible family linking**

- **`strataBudget` declares `compat: 1`** alongside the updated shared `lib/family.js`, so future additive major versions of Strata, Slate or Mem0 keep linking instead of demanding immediate updates across all three plugins. Fully backwards-compatible with existing Slate and Mem0 releases.

#### Other changes

- **Percentage env vars:** `STRATA_*_PCT` variables (`STRATA_FORCE_PCT`, `STRATA_AUTO_FOLD_PCT`, `STRATA_AUTO_FOLD_FORCE_PCT`, `STRATA_AUTO_FOLD_TARGET_PCT`, `STRATA_PROTECTED_TAIL_PCT`) accept both percentages (`50`) and shares (`0.5`), matching the settings page.
- **Keep restores out of git:** `decompress` with `toFile: true` creates `.strata/.gitignore` (`*`) on first write.
- **Performance & hygiene:** tool-call indexing grows incrementally per session (`WeakMap`) instead of re-scanning all events on restore; archive filename patterns are unified in `lib/names.js`; `GET /dsh-strata/gui/status` is side-effect-free while the dock reports UI language changes via `POST /dsh-strata/gui/ui-language`; unit tests added for `thunder.js`.
- **README screenshots:** refreshed English and Chinese settings page screenshots (light and dark) showing the floating save bar and updated archive hint.

#### Included PRs

#16 floating save bar on settings page · #17 archive rotation protection, fail-open prune guard and atomic scrub v3 · #18 fold stop/refusal recovery, incremental search index and raw restore verification · #19 percentage env vars, `.strata/.gitignore`, unified archive names, `POST ui-language` and `thunder.js` tests · #20 `strataBudget` `compat: 1` and shared forward-compatible `family.js` · #21 refreshed settings screenshots (EN/ZH, light/dark) · #22 release 0.5.3

### v0.5.2 — 2026-12-04

A patch release. A new **Works with** card on the settings page shows whether DSH-Slate and DSH-Mem0 are linked. Strata now gives DSH-Slate what it needs to remind a session to write a hand-off before Strata folds its context, and **Save failed** is red again. Nothing to migrate: settings and archives stay as they are.

#### Upgrading from 0.5.1

1. **Installed from the plugin marketplace:** the update shows up within a day (the marketplace syncs from npm nightly). To get it right away, uninstall Strata Context and install it again. Other installs: update the package as usual and restart DSH if it asks.
2. **Installed with `github:`:** that way installs unreleased code from `main`. The README's "For developers" section has the steps to switch to the npm package.

#### What changes for you

**"Works with" card**

- **The settings page has a new read-only card after the Archive card,** with one row each for DSH-Slate and DSH-Mem0. Each row shows **Linked** (installed, on, and working with Strata), **Installed** (this version can't work with Strata yet; it links once updated) or **Not installed**, with a sentence on what pairing gives you (for example, Slate's board shows each session's context usage and its reminders give way to Strata's fold reminders; Mem0's recall shrinks as the context fills up). A plugin turned off in DSH counts as not installed. The card has no switches.
- **The diagnostic block shows the same state.** The **Diagnostic info (copy)** block at the end of `/strata detail` has two more lines, `x.family_slate` and `x.family_mem0`.

**For DSH-Slate**

- **Hand-off reminder before a fold.** Strata now tells other plugins where its automatic fold lines are for a session. DSH-Slate uses this to remind a session to write a hand-off before Strata folds its context.

**Fixes**

- **"Save failed" is red again.** When saving on the settings page fails, the **Save failed** message used a colour name DSH does not define, so it showed in the normal text colour. It now uses DSH's own.

#### Other changes

- For other plugins: `strataBudget` version 2 adds `lines(session)`, which returns `autoFoldPct`, `autoFoldForcePct`, `forcePct`, `nudgeStage` and `clamped` for that session (the same fold lines `/strata detail` shows; synchronous, no I/O, never throws). Version 1's `pressure`, `allowance` and `countTokens` are unchanged. New read-only route `GET /dsh-strata/gui/family` for the card.
- Marketplace icon: the package declares its icon, so plugin listings can show it.
- README: installing from npm is the everyday way; installing with `github:` moved under "For developers", with the steps to switch to npm. The README also has screenshots of the settings page and the status bar, light and dark.
- Tests only: a check that every `--dsw-*` colour name in the code is one DSH defines.

#### Included PRs

#9 "Save failed" colour and a host colour-name check · #10 marketplace icon · #11 README: `github:` install is for developers · #12 `strataBudget` v2 `lines(session)` · #13 settings "Works with" card · #14 release 0.5.2 and README screenshots

### v0.5.1 — 2026-11-28

0.5.1 makes the status bar quieter and easier to read, warns you when DSH's crash recovery has cleared Strata's settings, and adds a copyable diagnostic block for DSH's "let DSH diagnose".

Highlights:

- **Shorter status bar:** the dock under the composer shows a short status (`Saved 1.4M`, `Tidied 1×`, `Context 23.0%`, `Ready`). When something new happens (a fold lands, the status changes kind, a new rejection or failure), it shows the full sentence for 8 seconds, then goes back to the short one; hovering or focusing it pauses the timer. A failure still stays red as **Fold failed** until the next success or 10 minutes. Large numbers use at most one decimal and switch to M from a million (`1.4M`, not `1393.0K`).
- **Hover card with the last 5 events:** the hover card shows a title, the full sentence, the last 5 events of this session with their times (newest first), the usual details, and **Open settings** / **More: /strata detail** at the bottom. You can move the mouse onto the card and click it. The last 5 events are kept in the page only and are cleared when it reloads.
- **`dockDetails` setting:** the settings page's switches have a new **Show details in the status bar** (off by default). On, the dock always shows the full sentence. `STRATA_DOCK_DETAILS=on/off` wins over the page.
- **Settings reset after a crash:** if the settings page's values are gone after DSH's crash recovery, Strata says so: `/strata detail` has a notice, and the status bar's hover card shows it once, pointing at the `cordis.patch.yml.bak-*` backup. The line stays on the card for the whole hover and does not come back on the next hover. Strata only looks at the backup's file name (the time in it) and writes no profile file.
- **Diagnostic info:** `/strata detail` ends with a **Diagnostic info (copy)** section: a short status block (mode, fold count, context use, last rejection or failure, conflicts, settings reset) in the same format as DSH-Mem0, ready to paste. It has no conversation text, no paths, no ids and no keys. Other plugins can read the same block through the read-only `dshDiagnosisStrata` service.

Also in this release:

- Desktop: if DSH shows a "startup failed" dialog, choose Restart first, not "Disable third-party plugins, back up the profile patch and restart". The latter clears Strata's settings-page values (the `strata-gate` block); the backup is `cordis.patch.yml.bak-<ms>` in the profile folder.

Verification:
- 211 unit tests pass on Ubuntu, macOS and Windows (Node 22 / 24); `npm run check` passes.
- Settings-reset notice: isolated test on macOS with `dsh web` passed (detection, `/strata detail`, hover card once, no profile file written). The hover fix was re-tested by Codex in an isolated `dsh web`: the line stayed at 0, 1, 4 and 8 seconds and did not come back on the next hover.
- Status bar details and diagnostic info: quick-tested by the user on macOS.
- Not tested: the crash-recovery notice on Windows and in the desktop app with a real crash dialog.

### v0.5.0 — 2026-11-21

0.5.0 makes Strata easier to set up and easier to read: a settings page instead of environment variables, a status line in plain words, and checks that keep Strata from tidying up when it would not pay.

Highlights:

- **Settings page:** DSH's plugin page for Strata Context now has a **Strata settings** section (Chinese / English). Pick a mode: **cost first** (the default; folds at turn end once context passes 60 % of the window, or 50 % after the model ignored two reminders, down to about 30 %), **quality first** (25 / 35 / 15 %, and it also folds inside long turns) or **custom** (set the lines yourself). You can also switch automatic folds and fold reminders, and set the archive folder, an archive size warning and how many days ended sessions' archives are kept. Every field says when it applies; changes take effect at the next turn end or step without a restart, and **Restore defaults** clears them. `STRATA_*` environment variables still win over the page.
- **A rejection is not a failure:** when a check refuses a card or fold (the summary is not smaller, the range changed, or it would not pay back), the dock no longer turns red. `/strata detail` shows it on a neutral **Last rejection** line; only real errors show as **Last failure**.
- **Status line in plain words:** the dock under the composer shows one line: what Strata has saved this session, when the saving starts, or the current context use. "Saved" is the net saving: reclaimed tokens minus what re-sending the context cost. The hover card says in plain words when the next tidy-up comes (for example, after about 50K more), shows ids as ranges (`f180–f173 (8 folds)`), and the payback line names the factor used to convert Strata's local estimate into the provider's tokens (`converted at ×1.7`). The first time Strata works in a profile, a note above the dock says so once.
- **Forward slashes in paths:** paths the model and you read (`decompress` to a file, the archive folder in `/strata detail`, warnings) use `/` on every platform, Windows included.
- **Three-platform CI and automatic npm releases:** tests run on Ubuntu, macOS and Windows with Node 22 and 24. Publishing a GitHub release publishes the package to npm with trusted publishing and provenance: prereleases go to the `next` tag, normal releases to `latest`.

Also in this release:

- **Minimum gain:** a card or fold lands only if it reclaims at least 2K tokens and pays back its cache miss within at most 100 requests, so a small card no longer re-bills tens of thousands of tokens. L1 skips short spans whose card would not be smaller, and a span a check refused is not tried again until its text changes.
- **One row per tidy-up:** each tidy-up shows as one "Context compacted" row in the chat, with a readable line, instead of one row per fold.
- **Ledger in provider tokens:** the cost ledger in `/strata detail` (re-billed, reclaimed, net saving, payback) counts the provider's tokens, not local estimates.
- **Automatic digests:** cut per tool round and stopping near the target instead of folding far past it; a pending model fold no longer blocks them; the protected tail is capped at about 10 % of the window. Fold reminders also reach the model inside long turns.
- **Quality first, inside the turn:** digests can cover the current turn's finished tool rounds, with a note that those calls already ran; on a 1M window peaks stayed near 35 % at the same cost per request.
- **Small windows:** when DSH's own summary would fire below Strata's lines, the lines move 5 points below it.
- **`/strata`:** help, a short `status`, a sectioned `detail` in the UI language that starts with the version (package version, commit, code hash); `purge` and `purge ended` delete only after `confirm`.
- **Plugin page:** a short document in the UI language instead of the GitHub README.

Verification:
- 163 unit tests pass on Ubuntu, macOS and Windows (Node 22 / 24); `npm run check` passes.
- The acceptance checklist `docs/acceptance-0.5.md` passed on Windows and macOS.

### v0.4.1 — DSH-Mem0 兼容 / DSH-Mem0 interop

0.4.0 was tagged but never published to npm, so 0.4.1 is the first npm release of the DSH-Mem0 interop work. It contains everything listed under 0.4.0:

- **Runtime-context snapshots** (for example DSH-Mem0's recalled memories): only the newest stays on the surface; superseded ones are never archived, carded or folded, and are replaced by a `[strata:dropped kind=runtime-context]` placeholder at turn end (free when the prefix already broke, otherwise when it pays, always above 75%). See `docs/interop-dsh-mem0.md`.
- **`strataBudget` service** (pressure / allowance / countTokens) for context plugins, and a `strata/fold-landed` event.
- **Archive privacy fix:** the span an official summary replaces (`official-*.txt`) and card backups no longer keep runtime-context snapshots; they are written as the placeholder. System prompts are no longer archived at all (they are rebuilt on every request); a one-line `[system prompt omitted]` marks where they were, so the archive holds no copy of, for example, DSH-Mem0's `<mem0-user-profile>`.
- **One-time archive scrub:** on the first start after upgrading, Strata walks `<DSH_HOME>/strata/` once and cleans existing archive files left by 0.3.0: runtime-context snapshots and `<mem0-relevant-memories>` blocks become the same placeholder, `<mem0-user-profile>` blocks become `[strata:dropped kind=user-profile]`, and system-prompt sections in official-summary archives become `[system prompt omitted]`. Other text stays byte-identical, files stay `0600`, and a marker file (`.scrub-runtime-context-v2`) keeps it from running again; the log line says how many blocks were scrubbed. To remove a session's archive entirely, use `/strata purge`.
- **`strata_status` warning:** when DSH's automatic compaction is off because the request's `maxTokens` plus headroom do not fit the context window, `strata_status` starts with a warning line naming the model.
- **Composer dock:** when a fold, a card and a cleanup land in the same turn end, the dock now plays the fold instead of whichever came last.

New in 0.4.1:

- **`strata_status` warning:** strata_status warns when DSH's official summary keeps failing (e.g. its summary cap, which defaults to headroomTokens, is too small).

Compatibility: pairing with dsh-mem0 0.3.0 works; the `strataBudget` recall budget and fold capture need dsh-mem0 newer than 0.3.0.

Verification:
- 54 unit tests pass; `npm run check` passes; the packed tarball contains no local paths.
- Joint test with DSH-Mem0 (J1–J6: snapshots, fold, capture, cache, budget, Web docks), DeepSeek V4.1 Flash: all pass.

### v0.4.0 — tagged, not published to npm

- **Runtime-context snapshots** (for example DSH-Mem0's recalled memories): only the newest stays on the surface; superseded ones are never archived, carded or folded, and are replaced by a `[strata:dropped kind=runtime-context]` placeholder at turn end (free when the prefix already broke, otherwise when it pays, always above 75%). See `docs/interop-dsh-mem0.md`.
- **`strataBudget` service** (pressure / allowance / countTokens) for context plugins, and a `strata/fold-landed` event.
- **Archive privacy fix:** the span an official summary replaces (`official-*.txt`) and card backups no longer keep runtime-context snapshots; they are written as the placeholder. System prompts are no longer archived at all (they are rebuilt on every request); a one-line `[system prompt omitted]` marks where they were, so the archive holds no copy of, for example, DSH-Mem0's `<mem0-user-profile>`.
- **One-time archive scrub:** on the first start after upgrading, Strata walks `<DSH_HOME>/strata/` once and cleans existing archive files left by 0.3.0: runtime-context snapshots and `<mem0-relevant-memories>` blocks become the same placeholder, `<mem0-user-profile>` blocks become `[strata:dropped kind=user-profile]`, and system-prompt sections in official-summary archives become `[system prompt omitted]`. Other text stays byte-identical, files stay `0600`, and a marker file (`.scrub-runtime-context-v2`) keeps it from running again; the log line says how many blocks were scrubbed. To remove a session's archive entirely, use `/strata purge`.
- **`strata_status` warning:** when DSH's automatic compaction is off because the request's `maxTokens` plus headroom do not fit the context window, `strata_status` starts with a warning line naming the model.
- **Composer dock:** when a fold, a card and a cleanup land in the same turn end, the dock now plays the fold instead of whichever came last.

Verification:
- 52 unit tests pass; `npm run check` passes; the packed tarball contains no local paths.
- Joint test with DSH-Mem0 (J1–J6: snapshots, fold, capture, cache, budget, Web docks), DeepSeek V4.1 Flash: all pass.

### v0.3.0 — published on npm as `@lightcheng/dsh-strata`

- The package is renamed from `@light-cheng/dsh-strata` (GitHub releases only) to **`@lightcheng/dsh-strata`** and published on npm: `dsh plugin --profile desktop add @lightcheng/dsh-strata`.
- Upgrading from 0.1–0.2: remove `@light-cheng/dsh-strata` first. While the old name is installed, the new package does not take over and logs a warning; DSH's stock compaction keeps running.
- No behaviour changes otherwise.

Verification:
- 36 unit tests and four script tests pass; `npm run check` passes; the packed tarball (35 files, 97.7 kB) contains no local paths, and every relative import resolves.
- Real CLI, headless, DeepSeek V4.1 Flash: Strata alone takes over; with `dsh-live-compact` installed before **or** after it, and with the old `@light-cheng/dsh-strata`, it yields with a warning; with its engine forced to fail, DSH's stock compaction runs.
- Real-model eval: recall 4/4 from the archive after the source file was deleted; a full T1 → T2 → T3 chain landed (7 folds) and 4/4 facts came back through `search_context`.
- Web: no takeover warnings across presets; the plugin page shows **Strata 分层上下文** with icons and names for all three components; the composer dock renders and tracks context use.

### v0.2.2 — display names

- The plugin page now shows localized names and descriptions, in the same format as DSH-Mem0: **Strata Context** / **Strata 分层上下文**, with its own entries for the preset gate and the context tools (`locale/*.json`, `locale/gate/*.json`, `locale/tools/*.json`).

Verification: 36 unit tests pass; all six locale specifiers and three icon specifiers resolve from an installed copy.

### v0.2.1 — component icons

- The `strata-gate` and `strata-tools` components now show the Strata icon on the plugin page too (`exports["./gate/icon"]`, `exports["./tools/icon"]`). DSH reads a subpath component's icon only from `<specifier>/icon`.

Verification: 36 unit tests pass; the three icon specifiers resolve from an installed copy.

### v0.2.0 — composer dock

- New composer dock, next to dsh-mem0's memory globe below the chat composer: an 18px strata glyph in the family's black / white / grey, showing context use (`Strata 4.9%`). When a layer changes the context it plays once — a grain drops into the top layer for an L1 card, or sinks through every layer for an L2 fold or the official summary — and the label shows the reclaimed tokens (`Fold T1 −23.3K`). Light blue on success, red on failure, still when reduced motion is on; clicking it opens the plugin page.
- New read-only route `GET /dsh-strata/gui/status?session=…` behind DSH's request check. It returns token counts and event kinds only.
- The plugin page now shows the Strata icon (`exports["./icon"]`).

Verification: 36 unit tests pass; `npm run check` and `npm pack` pass; in a temporary Web profile with DeepSeek V4.1 Flash, a real fold landed and the dock played the animation, showed `折叠 T1 −4.1K` in light blue, then returned to `Strata 1.0%`.

### v0.1.1 — new sessions in Web / Desktop presets

- Fixed: with Strata installed, DSH Desktop and Web could not open a new session (`agent-preset/invalid: command-compact … waiting for compaction`). Each agent preset isolates its compaction service, but the takeover check looked at cordis's global service store, saw Strata's own engine in a sibling preset and stepped aside, leaving that preset with no compaction. The check now only looks at the service in its own scope; every preset gets its own Strata engine.
- New README in English and Chinese, plugin icon, and these release notes.

Verification: 34 unit tests pass; `npm run check` and `npm pack` pass; a temporary Web profile that reproduced the error with v0.1.0 boots without takeover warnings and opens a new session.

### v0.1.0 — first public release

Strata Context is a layered, restorable context-management plugin for DeepSeek Harness.

Highlights:

- L1 tool cards: deterministic tail cuts at every turn end, no model call, prefix kept byte-identical.
- L2 model-written folds in three tiers (`compress`), validated immediately and landed together at turn end after a cache cost/benefit check.
- L3 local archive of every replaced original; tier-by-tier `decompress` and BM25 `search_context` with expansion paths.
- `strata_status` and `/strata` show tokens per layer and per tier, foldable ranges and pending folds.
- DSH's official summary stays as the fallback; Strata yields to `dsh-live-compact` and `billion-context` when either is installed.

Verification: 32 unit tests pass; real-model runs with DeepSeek V4.1 Flash recovered facts from deleted files through the archive and landed a full T1 → T2 → T3 chain (design §11.10).

## 简体中文

### 如何发布

在 GitHub 上发布 release，就会自动发布到 npm。具体做法是 `.github/workflows/release.yml` 通过 trusted publishing 发布，并附带 provenance。release 的 tag 必须写成 `v` 加上 `package.json` 里的版本号；如果标成 prerelease，就发到 `next` 这个 dist-tag。如果第一次发 prerelease 失败，而且报错和 dist-tag 有关，以后就只发正式版。

### v0.5.5 — 2026-12-19

小版本更新，修复 DSH 0.3 上报告的四个问题：Strata 的工具在 DSH 0.3 上重新注册；dsh-ops 的 OPS (PTC) 预设以及插件在运行时注册的预设也能接管；排着下一条消息时不再跳过轮末整理；「上下文已压缩」行和状态浮标的文案说清楚了。不需要手动迁移：设置和存档保留不动，同一会话切换预设后，之前的卡片和折叠都还在。

#### 从 0.5.4 升级

1. **从插件市场安装的：** 一天内会自动出现更新（市场每晚从 npm 同步）。想马上用，可以卸载 Strata Context 后重新安装。其他安装方式：照常更新包，DSH 提示需要重启就重启。
2. **用 `github:` 安装的：** 这种方式会装上 `main` 上还没发版的代码。README 的「开发者用」一节写了改用 npm 包的步骤。

#### 有什么变化

**DSH 0.3 上的 Strata 工具（#32，修复 #28）**

- **工具、引导和提醒恢复：** DSH 0.3 上 Strata 的根引擎启动失败（`cannot get property "sessionProjections" without inject`），模型看不到 `compress`、`decompress`、`search_context`、`strata_status` 四个工具，系统提示里没有 Strata 引导，也收不到 `[strata]` 折叠提醒，只剩预设引擎的自动折叠在跑。现在 Strata 的入口会注入原版引擎声明的全部服务，这些在 DSH 0.3 上都恢复了。DSH 0.2 上行为不变。

**dsh-ops OPS (PTC) 等运行时预设（#31，修复 #27）**

- **接管运行时注册的预设：** 插件通过 `agentPresets.register` 在运行时注册的预设，例如 dsh-ops 的 **OPS (PTC)**（`ops-ptc`），现在也由 Strata 接管。凡是带原版压缩引擎的 Agent 预设都按结构识别，以后新增第三方预设不用再改 Strata。Strata 加载前就已注册的预设会原地切换；切换失败时保持原版引擎，并写一条警告日志。
- **切换预设不丢记录：** 存档按会话保存，不按预设。同一会话切换预设（例如 PTC → OPS (PTC)）后，之前的卡片和折叠照样能看、能还原，新卡片加进同一份索引，折叠编号接着往下排。
- **chat 预设默认不接管：** DSH 0.3 内置的 **chat** 预设继续用官方压缩，chat 会话完全不经 Strata：没有卡片、折叠、存档和整理提醒。根引擎在 DSH 0.3 上能正常启动后（#28），遇到预设用的是别的压缩引擎的会话一律跳过。想让 Strata 也管 chat，在设置页打开「接管 chat 预设」（或设环境变量 `STRATA_TAKE_OVER_CHAT_PRESET=1`），然后重启 DSH。

**排着下一条消息时的轮末整理（#34，修复 #29）**

- **不再跳过轮末：** 一轮还没结束就排了下一条消息时，DSH 不回到空闲就直接开始下一轮，Strata 以前会整轮跳过这次轮末：过了强制折叠线也不折，不切 L1 卡片，不清理过期上下文。现在 Strata 会在下一轮第一步补做，排在 DSH 官方摘要之前，每次轮末只做一次。
- **浮标每一步都更新：** 浮标上的上下文占用每一步都刷新，不再停在上次轮末的数值。
- **账本更准：** 清理过期上下文和 DSH 官方摘要现在会记上它们造成的重新计费（以前记 0，「已省」偏高）；token 估算改用 DSH 的计量（`estimateMessage`），不再按字符数 ÷ 4 粗估。

**「上下文已压缩」行和浮标文案（#33，修复 #30）**

- **条数和 token 对得上：** 这一行的「N 条历史记录」和 token 数现在统计同一段（这批折叠里最大的一段连续记录）。整批超出这一行能标的范围时，展开的正文会说明，并给出整批的合计。
- **正文说清做了什么：** 正文开头写明整理类型（**自动折叠**、**模型折叠**、**工具输出压成卡片**、**清理过期信息**），接着写轮次范围和最多三个主题，不再列一串折叠编号。
- **浮标文案：** 「已省」标明是估算、只算本次 DSH 启动以来，「整理 N 次」按落地次数算（`估算已省约 120K（本次启动后整理 3 次）`）。悬停里的「下次」改成实际规则：可折叠内容每再多约 50K 提醒模型一次，不是占用到 50%。`/strata detail` 解释了累计回收、估算净节省和预计最终净节省的区别。
- **README：** 预设一节补上第三方和运行时预设（#31）；浮标一节说明估算口径（#33）。设置页截图已重拍，加上了 chat 开关；浮标截图里的空闲行和「下次」行没有变，仍然准确，不重拍。

#### 包含的 PR

#31 接管 dsh-ops OPS (PTC) 和运行时注册的预设 · #32 在 DSH 0.3 上注册 Strata 工具（注入 `sessionProjections`） · #33 可读的压缩行和如实的浮标文案 · #34 排着下一轮时补做轮末整理

### v0.5.4 — 2026-12-16

小版本更新，放宽对 DSH 0.3.x 的版本兼容范围，新增与 DSH-Slate、DSH-Mem0 配合使用的三件套联动接口，并刷新设置页悬浮保存栏截图。不需要手动迁移：单独安装时行为完全不变，原有存档和设置保留不动。

#### 从 0.5.3 升级

1. **从插件市场安装的：** 一天内会自动出现更新（市场每晚从 npm 同步）。想马上用，可以卸载 Strata Context 后重新安装。其他安装方式：照常更新包，DSH 提示需要重启就重启。
2. **用 `github:` 安装的：** 这种方式会装上 `main` 上还没发版的代码。README 的「开发者用」一节写了改用 npm 包的步骤。

#### 有什么变化

**兼容 DSH 0.3.x（#23）**

- **放宽 `engines.dsh` 与 `peerDependencies`：** `@lightcheng/dsh-strata` 的版本兼容范围放宽至 `>=0.2.1-rc.5 <0.4.0-0`，中英文 README 兼容说明同步更新。

**三件套联动能力（#24）**

- **只读存档读取服务（`strataArchive` v1，`compat: 1`）：** 供 DSH-Slate 安全查看折叠对应的原文存档。会先检查会话当时记录的存档位置（`pinnedRoots`）再查当前设置，输出前自动清理敏感令牌与本机路径（含 `/private` 前缀），明确区分 `available` / `rotated` / `missing`（部分子文件已轮换清理时标出 `partial: true`），并将官方归档前缀匹配收窄至 `official-`。
- **折叠保存后异步通知（`strata/fold-landed`）：** 附带 `archiveRef` 与 `createdAt`，改在整批折叠保存完成后通过 `setImmediate` 派发并隔离监听异常，不阻塞轮末收尾。
- **携带有效术语与规则但不破坏前缀缓存：** 当 DSH-Slate 提供经版本检查（`checkContract`）的 `slateContext` 时，Strata 仅在折叠提醒（`agent/pre-step`）与 `strata_status` 返回末尾附上最多 800 字的 `promptTerms`，不动 `STRATA_GUIDANCE`、`compress` 与自动摘录。

**截图更新（#25）**

- **悬浮保存栏与窄窗口图：** 刷新设置页中英 × 浅深色截图（1280px），展示底部悬浮保存栏与联动状态卡片，并新增 460px 窄窗口验证图（`assets/screenshots/settings-zh-light-narrow.png`）。

#### 包含的 PR

#23 放宽 DSH 0.3.x 兼容范围 · #24 三件套联动接口（`strataArchive` v1、`strata/fold-landed`、`slateContext.promptTerms`） · #25 刷新悬浮保存栏截图（中英浅深 + 460px 窄窗口）

### v0.5.3 — 2026-12-12

小版本更新，重点加固存档安全与折叠容错，统一设置页悬浮保存栏，并升级三件套前向兼容联动协议。设置页新增悬浮保存栏；存档轮换不再删除当前会话或折叠记录；受损的原文备份不再卡死 DSH 官方压缩；`strataBudget` 与 DSH-Slate、DSH-Mem0 同步采用前向兼容版本规则。不需要手动迁移：已有安装会在下次启动时跑一次快速扫描（`v3` 标记），自动修复 `v2` 清理留下的原文校验记录。

#### 从 0.5.2 升级

1. **从插件市场安装的：** 一天内会自动出现更新（市场每晚从 npm 同步）。想马上用，可以卸载 Strata Context 后重新安装。其他安装方式：照常更新包，DSH 提示需要重启就重启。
2. **用 `github:` 安装的：** 这种方式会装上 `main` 上还没发版的代码。README 的「开发者用」一节写了改用 npm 包的步骤。

#### 有什么变化

**设置页**

- **悬浮保存栏：** 修改任意设置后，页面底部会出现居中的悬浮保存栏，显示未保存提示点、**放弃**和**保存设置**（与 DSH-Mem0、DSH-Slate 一致）。**恢复默认**和**已保存**提示留在原位；保存报错直接显示在保存栏里。
- **更清晰的存档上限说明：** **大小提醒上限（MB）** 提示文案与 README 现在明确区分提醒上限（`STRATA_ARCHIVE_MAX_MB`，本身不删文件）和轮换上限（`STRATA_SHADOW_MAX_MB`，默认 128 MB，只删已结束会话里最旧的原文文件）。

**存档安全与折叠容错**

- **更安全的存档轮换：** 轮换永不删除当前会话、其他正在运行的 DSH 打开的会话（`EPERM` 也视为存活），以及所有会话的 `fold-f*.json` 和 `cards.json`。只剩受保护文件时，照常写入并记一条警告，不再丢掉当前会话自己的存档。
- **修剪保护不再卡死压缩：** 如果 DSH 修剪工具输出前发现某条原文备份缺失或校验失败，Strata 会先尝试从上下文里仍完整的原文原子重建备份，修不好则记录一次警告并放行宿主修剪，确保压力压缩和溢出恢复永远不被阻断。
- **原子清理（`v3`）：** 一次性存档清理改用 fsync + rename 原子写入，改写原文备份时同步更新 `.meta.json` 校验和，自动修复 `v2` 留下的失配记录；有文件处理失败时下次启动重试。
- **中断、拒收与还原更稳健：** 批量折叠落地中途被停止时，已落地的会正常入账，未落地的重新放回待落地队列而不再丢失；被拒收或中断的折叠/卡片会清理已写出的孤儿存档文件；后台定期清理不再误删本进程拥有的空闲会话；`decompress` 完整还原严格核对原文校验和，缺失时明确标示而非拿未校验文本冒充原文；`search_context` 改用增量索引 `LiveIndex`，大存档只重读新增或变动的文件。

**三件套前向兼容联动**

- **`strataBudget` 声明 `compat: 1`**，并同步共用新版 `lib/family.js`：今后 Strata、Slate 或 Mem0 推出只增不改的新主版本时，三者继续正常联动，不再强制同时升级；对现有旧版 Slate 和 Mem0 完全向后兼容。

#### 其他变化

- **百分比环境变量：** 5 个 `STRATA_*_PCT` 环境变量（`STRATA_FORCE_PCT`、`STRATA_AUTO_FOLD_PCT`、`STRATA_AUTO_FOLD_FORCE_PCT`、`STRATA_AUTO_FOLD_TARGET_PCT`、`STRATA_PROTECTED_TAIL_PCT`）与设置页一致，填百分比（`50`）或比例（`0.5`）均可。
- **避免误提交还原文件：** `decompress` 带 `toFile: true` 首次写入时自动创建 `.strata/.gitignore`（`*`）。
- **性能与清理：** 会话工具调用索引改为增量维护（`WeakMap`），消除长会话恢复时的二次方扫描；四处存档文件名正则统一收口至 `lib/names.js`；`GET /dsh-strata/gui/status` 不再有修改语言的副作用，前端改由 `POST /dsh-strata/gui/ui-language` 上报界面语言；补齐 `thunder.js` 单元测试。
- **README 截图更新：** 刷新中英 × 浅深色设置页截图，展示最新悬浮保存栏与存档上限说明。

#### 包含的 PR

#16 设置页悬浮保存栏 · #17 存档轮换保护、fail-open 修剪保护与原子清理 v3 · #18 折叠中断重排、孤儿清理、增量检索索引与还原校验 · #19 百分比环境变量、`.strata/.gitignore`、统一存档文件名、`POST ui-language` 与 `thunder.js` 单测 · #20 `strataBudget` `compat: 1` 与三仓前向兼容 `family.js` · #21 刷新设置页中英浅深色截图 · #22 发布 0.5.3

### v0.5.2 — 2026-12-04

小版本更新。设置页新增「联动」卡片，显示 DSH-Slate 和 DSH-Mem0 是否已联动。Strata 现在为 DSH-Slate 提供接口，让它在 Strata 折叠上下文之前提醒会话写交接；「保存失败」也重新显示成红色。不需要迁移：设置和存档都保持不变。

#### 从 0.5.1 升级

1. **从插件市场安装的：** 一天内会自动出现更新（市场每晚从 npm 同步）。想马上用，可以卸载 Strata Context 后重新安装。其他安装方式：照常更新包，DSH 提示需要重启就重启。
2. **用 `github:` 安装的：** 这种方式会装上 `main` 上还没发版的代码。README 的「开发者用」一节写了改用 npm 包的步骤。

#### 有什么变化

**「联动」卡片**

- **设置页在「存档」卡片之后新增一张只读卡片**，DSH-Slate 和 DSH-Mem0 各一行。每行显示「已联动」（已安装、已启用，并且和 Strata 联动）、「已安装」（这一版还不能和 Strata 联动，更新后自动联动）或「未安装」，并用一句话说明联动后有什么用（例如 Slate 看板显示每个会话的上下文用量，它的提醒会给 Strata 的折叠提醒让路；Mem0 的召回会随上下文用量自动缩减）。在 DSH 里停用的插件算未安装。卡片上没有开关。
- **诊断信息显示同样的状态。** `/strata detail` 末尾的「诊断信息（可复制）」多了两行：`x.family_slate` 和 `x.family_mem0`。

**给 DSH-Slate**

- **折叠前的交接提醒。** Strata 新增给其他插件的接口，告诉它们某个会话的自动折叠线在哪里。DSH-Slate 用它在 Strata 折叠上下文之前提醒会话写交接。

**修复**

- **「保存失败」重新显示成红色。** 设置页保存失败时，「保存失败」提示用了一个 DSH 没有定义的颜色变量，显示成普通文字颜色。现在改用 DSH 自己的变量。

#### 其他变化

- 给其他插件：`strataBudget` 第 2 版新增 `lines(session)`，返回该会话的 `autoFoldPct`、`autoFoldForcePct`、`forcePct`、`nudgeStage` 和 `clamped`（和 `/strata detail` 显示的折叠线是同一份；同步、不读写文件、不抛错）。第 1 版的 `pressure`、`allowance`、`countTokens` 不变。新增只读路由 `GET /dsh-strata/gui/family`，供卡片使用。
- 插件市场图标：包里声明了图标，插件列表可以显示它。
- README：日常请从 npm 安装；用 `github:` 安装移到了「开发者用」一节，并写了改用 npm 的步骤。README 还加了设置页和状态栏的截图（浅色、深色）。
- 只涉及测试：检查代码里用到的每个 `--dsw-*` 颜色变量都是 DSH 定义过的。

#### 包含的 PR

#9 「保存失败」的颜色和宿主颜色变量检查 · #10 插件市场图标 · #11 README：`github:` 安装改为开发者用 · #12 `strataBudget` v2 `lines(session)` · #13 设置页「联动」卡片 · #14 发布 0.5.2 和 README 截图

### v0.5.1 — 2026-11-28

0.5.1 让状态栏更安静、更好读；DSH 的崩溃恢复清空了 Strata 的设置时会提醒你；并新增一段可以复制的诊断信息，供 DSH 的「让 DSH 诊断」使用。

重点：

- **状态栏变短：** 输入框下方的底部栏平时只显示短句（`已省 1.4M`、`已整理 1 次`、`上下文 23.0%`、`待命`）。有新情况时（折叠落地、状态类型变化、新的拒收或失败），先显示完整句 8 秒，再回到短句；鼠标悬停或键盘聚焦时暂停计时。失败照旧显示红色的 **折叠失败**，直到下一次成功或 10 分钟后。大数字最多一位小数，满一百万改用 M（`1.4M`，不再是 `1393.0K`）。
- **悬浮窗显示最近 5 条：** 悬浮窗从上到下是标题、完整句、本会话最近 5 条记录（带时间，新的在上）、原有的细节行，末行是 **打开设置** 和 **更多：/strata detail**。鼠标可以移到悬浮窗上点击。最近 5 条只存在页面里，页面重载后清空。
- **`dockDetails` 设置：** 设置页的开关区新增 **底部栏显示详情**（默认关）。打开后，底部栏一直显示完整句。`STRATA_DOCK_DETAILS=on/off` 优先于设置页。
- **崩溃后设置被清空的提醒：** 设置页的值被 DSH 的崩溃恢复清空后，Strata 会提示：`/strata detail` 里有一节提醒，底部栏悬浮窗显示一次，指向 `cordis.patch.yml.bak-*` 备份。悬停期间这一行一直在，下次悬停不再出现。Strata 只看备份的文件名（取其中的时间），不写任何 profile 文件。
- **诊断信息：** `/strata detail` 末尾新增 **诊断信息（可复制）**：一段简短的状态块（模式、折叠次数、上下文占用、上次拒收或失败、冲突插件、设置是否被重置），格式和 DSH-Mem0 统一，可以直接粘贴。不含对话内容、路径、id 和密钥。其他插件可以通过只读服务 `dshDiagnosisStrata` 读到同一段内容。

其他：

- 桌面版：遇到 DSH「启动失败」对话框，先选「重启」，不要选「禁用第三方插件、备份 profile patch 并重启」。选了后者，Strata 设置页的配置（`strata-gate` 块）会被清空，备份在 profile 目录的 `cordis.patch.yml.bak-<毫秒>`。

验证：
- 211 个单元测试在 Ubuntu、macOS、Windows（Node 22 / 24）上全部通过；`npm run check` 通过。
- 设置被清空的提醒：macOS + `dsh web` 隔离实测通过（检测、`/strata detail`、悬浮窗只提示一次、不写 profile 文件）。悬停修复由 Codex 在隔离的 `dsh web` 里复测：0、1、4、8 秒提示行一直在，下次悬停不再出现。
- 底部栏详情和诊断信息：用户在 macOS 上速测通过。
- 没测：Windows 和桌面版上用真实崩溃对话框测试这条提醒。

### v0.5.0 — 2026-11-21

0.5.0 让 Strata 更好设置、更好看懂：用设置页代替环境变量，状态栏改成白话，并且在不划算时不再整理上下文。

重点：

- **设置页：** DSH 插件页里 Strata 分层上下文的详情下面新增 **Strata 设置**（中英文）。可以选模式：**成本优先**（默认；上下文超过窗口的 60 % 时在轮末折叠，模型连续两次没理会提醒时是 50 %，折到约 30 %）、**质量优先**（25 / 35 / 15 %，长轮次中途也会折叠）或 **自定义**（各条线自己定）。还可以开关自动折叠和提醒模型折叠，设置存档位置、存档大小提醒上限和已结束会话的存档保留天数。每一项都写明何时生效；改动在下一次轮末或下一步生效，不用重启；**恢复默认** 清掉全部值。`STRATA_*` 环境变量仍然优先于设置页。
- **拒收不算失败：** 卡片或折叠被校验拒收（摘要不比原文小、范围已变、不能回本）时，状态栏不再变红。`/strata detail` 单独显示一行中性的 **上次拒收**；只有真正的错误才显示为 **上次失败**。
- **状态栏白话行和悬停提示：** 输入框下面的状态栏只显示一行：本会话已省多少、什么时候开始省，或者当前上下文用量。「已省」按净节省算：回收的 token 减去重新发送上下文的花费。悬停提示用白话说下一次整理什么时候来（比如「再增加约 50K 后」），ids 显示成范围（比如 `f180–f173`），回本一行注明把 Strata 本地估算换算成服务商 token 时用的倍数（`按 ×1.7 换算`）。Strata 第一次在某个 profile 里工作时，状态栏上方会提示一次。
- **路径统一用正斜杠：** 模型和你看到的路径（`decompress` 写出的文件、`/strata detail` 里的存档位置、警告）在所有平台上都用 `/`，Windows 也一样。
- **三平台 CI，自动发布到 npm：** 测试在 Ubuntu、macOS、Windows 上用 Node 22 和 24 运行。在 GitHub 上发布 release 后，会通过 trusted publishing 带 provenance 自动发布到 npm：预发布版走 `next`，正式版走 `latest`。

其他改动：

- **最小收益：** 卡片或折叠至少要回收 2K token、并在最多 100 次请求内收回缓存未命中的成本才落地，小卡片不再重新计费几万 token。L1 跳过切成卡片也不会变小的小段；被校验拒收的段在内容变化前不再反复尝试。
- **压缩标记一次一行：** 每次整理在对话里只显示一行「上下文已压缩」，内容是人能读懂的一句话，不再每个折叠一行。
- **服务商口径的账本：** `/strata detail` 里的成本账本（重新计费、回收量、净节省、回本）按服务商 token 计，不再用本地估算。
- **自动摘录：** 按工具轮切分，在目标附近停下，不再远远折过目标；挂起的模型折叠不再挡住它；受保护尾部上限约为窗口的 10 %。长轮次里也能收到折叠提醒。
- **质量优先模式的轮中摘录：** 可以覆盖当前轮已完成的工具轮，并告诉模型这些调用已经执行过；1M 窗口实测峰值保持在约 35 %，每请求成本不变。
- **小窗口：** DSH 官方摘要的触发线低于 Strata 的线时，Strata 的线自动降到它下面 5 个百分点。
- **`/strata`：** 新增帮助、简要的 `status`、按界面语言分节的 `detail`（第一行是版本：包版本、提交号、代码哈希）；`purge` 和 `purge ended` 要再发 `confirm` 才删除。
- **插件页面：** 按界面语言显示一份简短文档，不再显示 GitHub README。

验证：
- 163 个单元测试在 Ubuntu、macOS、Windows（Node 22 / 24）上通过；`npm run check` 通过。
- 验收清单 `docs/acceptance-0.5.md` 在 Windows 和 macOS 上通过。

### v0.4.1 — DSH-Mem0 兼容 / DSH-Mem0 interop

0.4.0 打了标签但没有发布到 npm，所以 0.4.1 是 DSH-Mem0 兼容工作的第一个 npm 版本，包含 0.4.0 列出的全部内容：

- **运行时上下文快照**（比如 DSH-Mem0 召回的记忆）：surface 上只保留最新一份；更早的不存档、不切卡、不折叠，轮末换成 `[strata:dropped kind=runtime-context]` 占位（前缀已断时顺带清理，否则划算时清理，超过 75% 时直接清理）。见 `docs/interop-dsh-mem0.md`。
- 为上下文插件提供 **`strataBudget` 服务**（pressure / allowance / countTokens），并发出 `strata/fold-landed` 事件。
- **存档隐私修复：** 官方摘要替换掉的片段（`official-*.txt`）和卡片备份里不再保留运行时上下文快照，写进去的是占位。系统提示词也不再存档（每次请求都会重新生成），原位置只留一行 `[system prompt omitted]`，所以存档里不会有 DSH-Mem0 `<mem0-user-profile>` 之类内容的副本。
- **一次性存档清理：** 升级后第一次启动时，Strata 把 `<DSH_HOME>/strata/` 走一遍，清理 0.3.0 留下的已有存档文件：运行时上下文快照和 `<mem0-relevant-memories>` 块换成同样的占位，`<mem0-user-profile>` 块换成 `[strata:dropped kind=user-profile]`，官方摘要存档里的系统提示词段落换成 `[system prompt omitted]`。其他内容逐字节不变，文件权限保持 `0600`；写下标记文件（`.scrub-runtime-context-v2`）后不再重复执行，日志里记下清理了多少块。要整个删掉某个会话的存档，用 `/strata purge`。
- **`strata_status` 警告：** 请求的 `maxTokens` 加上余量超出上下文窗口、DSH 自动压缩因此不工作时，`strata_status` 第一行给出警告并写明模型。
- **输入框浮标：** 同一次轮末同时落地折叠、卡片和清理时，浮标播放折叠动画，而不是最后到达的那一个。

0.4.1 新增：

- **`strata_status` 警告：** DSH 官方摘要连续失败时（比如摘要上限太小，它默认等于 headroomTokens），`strata_status` 给出警告。

兼容性：与 dsh-mem0 0.3.0 搭配可以正常使用；`strataBudget` 召回预算和折叠记忆写入需要比 0.3.0 更新的 dsh-mem0。

验证：
- 54 个单元测试通过；`npm run check` 通过；打出的包不含本机路径。
- 与 DSH-Mem0 的联合测试（J1–J6：快照、折叠、记忆写入、缓存、预算、Web 浮标），DeepSeek V4.1 Flash：全部通过。

### v0.4.0 — 打了标签，未发布到 npm

- **运行时上下文快照**（比如 DSH-Mem0 召回的记忆）：surface 上只保留最新一份；更早的不存档、不切卡、不折叠，轮末换成 `[strata:dropped kind=runtime-context]` 占位（前缀已断时顺带清理，否则划算时清理，超过 75% 时直接清理）。见 `docs/interop-dsh-mem0.md`。
- 为上下文插件提供 **`strataBudget` 服务**（pressure / allowance / countTokens），并发出 `strata/fold-landed` 事件。
- **存档隐私修复：** 官方摘要替换掉的片段（`official-*.txt`）和卡片备份里不再保留运行时上下文快照，写进去的是占位。系统提示词也不再存档（每次请求都会重新生成），原位置只留一行 `[system prompt omitted]`，所以存档里不会有 DSH-Mem0 `<mem0-user-profile>` 之类内容的副本。
- **一次性存档清理：** 升级后第一次启动时，Strata 把 `<DSH_HOME>/strata/` 走一遍，清理 0.3.0 留下的已有存档文件：运行时上下文快照和 `<mem0-relevant-memories>` 块换成同样的占位，`<mem0-user-profile>` 块换成 `[strata:dropped kind=user-profile]`，官方摘要存档里的系统提示词段落换成 `[system prompt omitted]`。其他内容逐字节不变，文件权限保持 `0600`；写下标记文件（`.scrub-runtime-context-v2`）后不再重复执行，日志里记下清理了多少块。要整个删掉某个会话的存档，用 `/strata purge`。
- **`strata_status` 警告：** 请求的 `maxTokens` 加上余量超出上下文窗口、DSH 自动压缩因此不工作时，`strata_status` 第一行给出警告并写明模型。
- **输入框浮标：** 同一次轮末同时落地折叠、卡片和清理时，浮标播放折叠动画，而不是最后到达的那一个。

验证：
- 52 个单元测试通过；`npm run check` 通过；打出的包不含本机路径。
- 与 DSH-Mem0 的联合测试（J1–J6：快照、折叠、记忆写入、缓存、预算、Web 浮标），DeepSeek V4.1 Flash：全部通过。

### v0.3.0 — 以 `@lightcheng/dsh-strata` 发布到 npm

- 包名从 `@light-cheng/dsh-strata`（只在 GitHub 发布）改为 **`@lightcheng/dsh-strata`**，并发布到 npm：`dsh plugin --profile desktop add @lightcheng/dsh-strata`。
- 从 0.1–0.2 升级：请先卸载 `@light-cheng/dsh-strata`。旧包名还装着时，新包不接管并打出警告，DSH 原版压缩照常运行。
- 除此之外行为不变。

验证：
- 36 个单元测试和 4 个脚本测试通过；`npm run check` 通过；打出的包（35 个文件，97.7 kB）不含本机路径，所有相对引用都能解析。
- 真实 CLI，headless，DeepSeek V4.1 Flash：单独安装时接管；`dsh-live-compact` 不论装在前还是装在后、以及旧的 `@light-cheng/dsh-strata` 在场时，都让出并给出警告；强制引擎加载失败时，DSH 原版压缩运行。
- 真实模型评测：源文件删除后从存档召回 4/4；完整落地 T1 → T2 → T3 折叠链（7 个折叠），4/4 事实通过 `search_context` 找回。
- Web：各预设都没有未接管警告；插件页面显示 **Strata 分层上下文**，三个组件都有图标和名称；输入框浮标正常显示并跟随上下文占用。

### v0.2.2 — 显示名称

- 插件页面现在显示本地化的名称和描述，格式与 DSH-Mem0 一致：**Strata 分层上下文** / **Strata Context**，预设接管和上下文工具两个组件也有各自的名称（`locale/*.json`、`locale/gate/*.json`、`locale/tools/*.json`）。

验证：36 个单元测试通过；在安装后的副本里六个语言文件路径和三个图标路径都能解析。

### v0.2.1 — 组件图标

- 插件页面里 `strata-gate` 和 `strata-tools` 两个组件现在也显示 Strata 图标（`exports["./gate/icon"]`、`exports["./tools/icon"]`）。DSH 对子路径组件只从 `<specifier>/icon` 读图标。

验证：36 个单元测试通过；在安装后的副本里三个图标路径都能解析。

### v0.2.0 — 输入框状态浮标

- 新增输入框下方的状态浮标，和 dsh-mem0 的记忆地球仪并排：18px 的地层图标，沿用家族的黑白灰配色，平时显示上下文占用（`Strata 4.9%`）。某一层改动上下文时播放一次：L1 切卡片时一粒点落进最上层；L2 折叠或官方摘要时这粒点穿过每一层沉到底部；标签显示回收的 token（`折叠 T1 −23.3K`）。成功时浅蓝，失败时红；开启「减少动态效果」时不动；点击打开插件页面。
- 新增只读接口 `GET /dsh-strata/gui/status?session=…`，经过 DSH 的请求校验，只返回 token 数和事件类型。
- 插件页面现在显示 Strata 图标（`exports["./icon"]`）。

验证：36 个单元测试通过；`npm run check` 与 `npm pack` 通过；在临时 Web profile 里用 DeepSeek V4.1 Flash 真实落地了一个折叠，浮标播放动画、以浅蓝显示 `折叠 T1 −4.1K`，随后回到 `Strata 1.0%`。

### v0.1.1 — 修复 Web / Desktop 预设无法新建会话

- 修复：装上 Strata 后，DSH Desktop 和 Web 无法新建会话（`agent-preset/invalid: command-compact … waiting for compaction`）。每个 Agent 预设都隔离了自己的压缩服务，但接管检查看的是 cordis 的全局服务表，把相邻预设里 Strata 自己的引擎当成了别人的，于是让出，导致这个预设一个压缩服务都没有。现在检查只看自己作用域里的服务，每个预设都有自己的 Strata 引擎。
- 新的中英文 README、插件图标和本更新说明。

验证：34 个单元测试通过；`npm run check` 与 `npm pack` 通过；用 v0.1.0 能复现报错的临时 Web profile，换上新版后启动不再有未接管警告，可以正常新建会话。

### v0.1.0 — 首个公开版本

Strata Context 是 DeepSeek Harness 的分层、可还原上下文管理插件。

主要内容：

- L1 工具卡片：每轮结束时确定性地切尾部，不调模型，前缀逐字节不变。
- L2 三级模型折叠（`compress`）：当场校验，经过缓存代价估算后在本轮结束时一起落地。
- L3 本地存档：所有被替换的原文都先存档；`decompress` 逐级还原，`search_context` 做 BM25 检索并给出展开路径。
- `strata_status` 和 `/strata` 显示每层、每级的 token，可折叠范围和待落地的折叠。
- DSH 官方整段摘要仍然兜底；装了 `dsh-live-compact` 或 `billion-context` 时 Strata 不接管。

验证：32 个单元测试通过；用 DeepSeek V4.1 Flash 做的真实模型评测里，源文件删除后仍能从存档找回事实，并完整落地了 T1 → T2 → T3 一整条折叠链（设计文档 §11.10）。
