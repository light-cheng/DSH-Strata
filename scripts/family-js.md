# lib/family.js

The DSH family "Works with" decision logic (`siblingInstalled`, `checkContract`, `familyFromChecks`, `familyState`), shared by DSH-Slate, DSH-Strata and DSH-Mem0. `test/family.test.mjs` fails if `lib/family.js` no longer matches the sha256 below. Strata's own contract table is `lib/strata-family.js`.

- Source repository: DSH-Slate (`light-cheng/DSH-Slate`), path `plugin/src/family.js`
- Copied from: Slate branch `feat/family-forward-compat`, commit `bd7d8e8` (2026-12-12, newer versions keep linking); not yet on Slate's `main`
- Copied on: 2026-12-12, byte-for-byte (no header added; this note is the provenance)
- sha256: `c90f8bf2d804c3d0476b83ea3337612d8205d976bdc680365aab7f9d64b4c1b1`
- Earlier copy: Slate commit `60f53de` (2026-12-03), sha256 `1e551407…a486e`

Do not edit `lib/family.js` here: change it in DSH-Slate first, then copy the whole file again and update this note.
