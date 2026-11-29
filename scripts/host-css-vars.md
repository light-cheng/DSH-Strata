# host-css-vars.json

The `--dsw-*` CSS variables DeepSeek Harness defines (host 0.2.2-rc.5). `test/host-css-vars.test.mjs` fails if Strata's source refers to `var(--dsw-…)` with a name not in this list: such a variable resolves to nothing and, without a fallback, silently drops the style.

- Source repository: DSH-Slate (`light-cheng/DSH-Slate`), path `plugin/scripts/host-css-vars.json`
- Copied from: Slate worktree snapshot `slate-020-m5-5f3479`, commit `5247e64` (2026-11-29); not yet on Slate's `main`
- Copied on: 2026-11-29, byte-for-byte
- sha256: `6f496a88a2d973690abc32a68e0f92ab32ca4fa53c0e055203157a4efa8591ef`

Regenerate (copy the new list from Slate, update this file) when the host changes.
