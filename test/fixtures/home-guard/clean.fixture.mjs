// Writes only where the runner points it: the temp DSH_HOME.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

test("writes under the temp DSH_HOME", () => {
  const dir = join(process.env.DSH_HOME, "strata", ".state");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "settings-default.json"), "{}");
});
