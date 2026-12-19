// Stands in for a test that reached the real ~/.dsh: writes under the
// "real home" the runner was told to guard (a temp folder in this test).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

test("writes under the guarded real home", () => {
  const dir = join(process.env.STRATA_TEST_REAL_HOME, ".dsh", "strata", ".state");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "settings-default.json"), "{}");
});
