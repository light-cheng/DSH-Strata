// The suite never touches the real ~/.dsh. `npm test` runs through
// scripts/test.mjs, which points HOME, USERPROFILE and DSH_HOME at a temp
// folder for every test file and, after the run, fails if anything under the
// real home's .dsh/strata changed. These tests hold both halves.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const runner = join(repo, "scripts", "test.mjs");
const fixtures = join("test", "fixtures", "home-guard");

const inside = (child, parent) => {
  const rel = relative(realpathSync(parent), realpathSync(child));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

test("every test file runs with a temp DSH_HOME and HOME, never the real home", () => {
  const dshHome = process.env.DSH_HOME;
  assert.ok(dshHome, "DSH_HOME is not set: run the suite with `npm test` (scripts/test.mjs)");
  assert.ok(existsSync(dshHome) && inside(dshHome, tmpdir()), `DSH_HOME ${dshHome} is not inside ${tmpdir()}`);
  assert.notEqual(homedir(), userInfo().homedir, "os.homedir() is the real home");
  assert.ok(inside(homedir(), tmpdir()), `os.homedir() ${homedir()} is not inside ${tmpdir()}`);
});

const fakeRealHome = mkdtempSync(join(tmpdir(), "strata-fake-real-home-"));
after(() => rmSync(fakeRealHome, { recursive: true, force: true }));

function runGuarded(file) {
  const env = { ...process.env, STRATA_TEST_REAL_HOME: fakeRealHome };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [runner, join(fixtures, file)], { cwd: repo, env, encoding: "utf8" });
}

test("the runner passes a suite that leaves the real home alone", () => {
  const result = runGuarded("clean.fixture.mjs");
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("the runner fails a suite that writes under the real home's .dsh", () => {
  const result = runGuarded("leak.fixture.mjs");
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /real home/);
  assert.match(result.stderr, /settings-default\.json/);
});
