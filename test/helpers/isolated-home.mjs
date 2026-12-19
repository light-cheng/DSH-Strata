// Import first in any test file that loads Strata code. `npm test`
// (scripts/test.mjs) already gives every file a temp HOME and DSH_HOME; this
// covers a file run on its own (`node --test test/x.test.mjs`), so code that
// falls back to homedir()/.dsh (lib/state.js, lib/archive.js) never reaches
// the real one.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.DSH_HOME) {
  const home = join(mkdtempSync(join(tmpdir(), "strata-test-home-")), "home");
  mkdirSync(join(home, ".dsh"), { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.DSH_HOME = join(home, ".dsh");
}
