// `npm test`: run the suite in a throwaway home, never the real ~/.dsh.
//
// Every test file gets HOME, USERPROFILE (os.homedir() on Windows) and
// DSH_HOME pointing into one temp folder, so code that falls back to
// homedir()/.dsh (lib/state.js, lib/archive.js) lands there. After the run,
// anything under <real home>/.dsh/strata (where Strata writes) modified since
// the run started fails it, listed by path. The real home is
// os.userInfo().homedir, or STRATA_TEST_REAL_HOME (the guard's own test).
//
// Usage: node scripts/test.mjs [test files or globs]  (default "test/*.mjs")
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

const files = process.argv.slice(2);
const realHome = process.env.STRATA_TEST_REAL_HOME || userInfo().homedir;
const guarded = join(realHome, ".dsh", "strata");
// Coarse file systems round mtimes down to the second: compare from there.
const started = Math.floor(Date.now() / 1000) * 1000;

const root = mkdtempSync(join(tmpdir(), "strata-test-"));
const home = join(root, "home");
const dshHome = join(home, ".dsh");
mkdirSync(dshHome, { recursive: true });

const env = { ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: dshHome };
// A nested run (the guard's own test) must start a runner of its own.
delete env.NODE_TEST_CONTEXT;

let status;
try {
  const result = spawnSync(process.execPath, ["--test", ...(files.length ? files : ["test/*.mjs"])], { env, stdio: "inherit" });
  status = result.status ?? 1;
  if (result.error) {
    console.error(result.error);
    status = 1;
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

/** Paths under dir (dir included) whose mtime is at or after `since`. */
function changedSince(dir, since) {
  if (!existsSync(dir)) return [];
  const found = [];
  const walk = (path) => {
    const stat = lstatSync(path);
    if (stat.mtimeMs >= since) found.push(path);
    if (stat.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
  };
  walk(dir);
  return found;
}

const touched = changedSince(guarded, started);
if (touched.length) {
  console.error(`\nThe tests wrote under the real home (${guarded}); every test must stay in the temp DSH_HOME:`);
  for (const path of touched) console.error(`  ${path}`);
  status = 1;
}
process.exit(status);
