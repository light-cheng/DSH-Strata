// Archive retention: no size cap unless one is set (environment or settings
// page), and archives of sessions archived in DSH are never removed by
// automatic cleanup or a plain `/strata purge ended`. When the archive state
// cannot be read, every archive is kept.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, ftruncateSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { fakeAgent, fakeContext, FakeSession } from "./helpers/fake-dsh.mjs";

const root = mkdtempSync(join(tmpdir(), "strata-retention-"));
const archive = join(root, "archive");
process.env.STRATA_SHADOW_DIR = archive;
delete process.env.STRATA_SHADOW_MAX_MB;
delete process.env.STRATA_SHADOW_MAX_BYTES;
const { default: Engine } = await import("../index.js");
const { shadowMaxBytes } = await import("../shadow.js");
const { readSettings, setPageConfig } = await import("../lib/settings.js");
const { archiveUpkeep } = await import("../gate.js");
const { runCommand } = await import("../lib/command.js");

after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  delete process.env.STRATA_SHADOW_MAX_MB;
  delete process.env.STRATA_SHADOW_MAX_BYTES;
  setPageConfig({});
});

const MB = 1024 * 1024;
const DAY = 86_400_000;

/** An ended session's archive holding one sparse full-text file of `mb` MB (no real disk use). */
function plantEnded(key, mb = 130, { daysOld = 0 } = {}) {
  const dir = join(archive, key);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "fold-f1.json"), "{}");
  const file = join(dir, "cut-1-0123abcd.txt");
  const fd = openSync(file, "w");
  try {
    ftruncateSync(fd, Math.floor(mb * MB));
  } finally {
    closeSync(fd);
  }
  if (daysOld > 0) {
    const at = (Date.now() - daysOld * DAY) / 1000;
    for (const name of ["fold-f1.json", "cut-1-0123abcd.txt"]) utimesSync(join(dir, name), at, at);
  }
  return file;
}

function registry(ids) {
  return { get archivedSessionIds() { return ids; } };
}

function engineWith(services = {}) {
  const ctx = fakeContext({ services });
  const engine = new Engine(ctx, {});
  return { ctx, engine };
}

function save(engine, key) {
  engine.saveShadow([{ role: "user", content: "hello" }], false, undefined, key);
}

// ------------------------------------------------------------------ 1. size cap

test("cap: no size cap by default; env wins; the page sets one", () => {
  assert.equal(shadowMaxBytes({}), 0, "default: no cap (0)");
  assert.equal(shadowMaxBytes({ STRATA_SHADOW_MAX_MB: "128" }), 128 * MB, "env MB unchanged");
  assert.equal(shadowMaxBytes({ STRATA_SHADOW_MAX_BYTES: "4096", STRATA_SHADOW_MAX_MB: "128" }), 4096, "env bytes still win");
  assert.equal(shadowMaxBytes({}, 2), 2 * MB, "page cap in MB");
  assert.equal(shadowMaxBytes({ STRATA_SHADOW_MAX_MB: "3" }, 2), 3 * MB, "env wins over the page");
  assert.equal(readSettings({}, {}).archiveCapMB, 0, "page default: no cap");
  assert.equal(readSettings({}, { archiveCapMB: 2 }).archiveCapMB, 2);
  assert.equal(readSettings({}, {}).archiveMaxMB, 1024, "warning line stays 1 GB");
});

test("cap: by default a big archive of an ended session is not rotated away", () => {
  const file = plantEnded("ended-default");
  const { engine } = engineWith({ workspaceRegistry: registry([]) });
  save(engine, "writer-default");
  assert.ok(existsSync(file), "130 MB in an ended session stays without a cap");
  rmSync(join(archive, "ended-default"), { recursive: true, force: true });
});

test("cap: STRATA_SHADOW_MAX_MB keeps rotating as before (control)", () => {
  const file = plantEnded("ended-env");
  process.env.STRATA_SHADOW_MAX_MB = "128";
  const { engine } = engineWith({ workspaceRegistry: registry([]) });
  save(engine, "writer-env");
  assert.ok(!existsSync(file), "env cap removes the oldest full text of an ended session");
  rmSync(join(archive, "ended-env"), { recursive: true, force: true });
});

test("cap: STRATA_SHADOW_MAX_MB rotates as before when the archive state is unknown (control)", () => {
  const file = plantEnded("ended-env-unknown");
  process.env.STRATA_SHADOW_MAX_MB = "128";
  const { engine } = engineWith();
  save(engine, "writer-env-unknown");
  assert.ok(!existsSync(file));
  rmSync(join(archive, "ended-env-unknown"), { recursive: true, force: true });
});

test("cap: a cap set on the settings page rotates", () => {
  const file = plantEnded("ended-page", 3);
  setPageConfig({ archiveCapMB: 2 });
  const { engine } = engineWith({ workspaceRegistry: registry([]) });
  save(engine, "writer-page");
  assert.ok(!existsSync(file), "page cap 2 MB removes the 3 MB file");
  rmSync(join(archive, "ended-page"), { recursive: true, force: true });
});

test("cap: rotation under a cap skips sessions archived in DSH", () => {
  const file = plantEnded("archived-cap");
  process.env.STRATA_SHADOW_MAX_MB = "128";
  const { engine } = engineWith({ workspaceRegistry: registry(["archived-cap"]) });
  save(engine, "writer-cap");
  assert.ok(existsSync(file), "an archived session's full text survives the cap");
  rmSync(join(archive, "archived-cap"), { recursive: true, force: true });
});

// ------------------------------------------------------------------ 2. archived sessions

function commandSetup(services) {
  const { engine } = engineWith(services);
  const session = new FakeSession({ id: `cmd-${Math.random().toString(16).slice(2)}`, cwd: join(root, "work") });
  const agent = fakeAgent(session);
  return { layer: engine.strataLayer, agent };
}

test("purge ended: skips sessions archived in DSH; `archived` removes them after its own confirm", () => {
  plantEnded("p-archived", 0.01);
  plantEnded("p-ended", 0.01);
  const { layer, agent } = commandSetup({ workspaceRegistry: registry(["p-archived"]) });
  const warning = runCommand(layer, agent, "purge ended", { language: "en" }).text;
  assert.match(warning, /1 archived/i, "the warning says archived sessions are kept");
  runCommand(layer, agent, "purge ended confirm", { language: "en" });
  assert.ok(!existsSync(join(archive, "p-ended")), "the plain ended session goes");
  assert.ok(existsSync(join(archive, "p-archived", "cut-1-0123abcd.txt")), "the archived session stays");
  const second = runCommand(layer, agent, "purge ended archived", { language: "en" }).text;
  assert.match(second, /purge ended archived confirm/);
  assert.ok(existsSync(join(archive, "p-archived")), "nothing deleted before its confirm");
  runCommand(layer, agent, "purge ended archived confirm", { language: "en" });
  assert.ok(!existsSync(join(archive, "p-archived")), "removed only with the separate confirm");
});

test("purge ended: archive state unreadable → nothing is removed", () => {
  plantEnded("u-ended", 0.01);
  const { layer, agent } = commandSetup({});
  const text = runCommand(layer, agent, "purge ended confirm", { language: "zh" }).text;
  assert.ok(existsSync(join(archive, "u-ended", "cut-1-0123abcd.txt")), "kept when DSH's archive state is unknown");
  assert.match(text, /归档状态/);
  const broken = commandSetup({ workspaceRegistry: { get archivedSessionIds() { throw new Error("not ready"); } } });
  runCommand(broken.layer, broken.agent, "purge ended confirm", { language: "en" });
  assert.ok(existsSync(join(archive, "u-ended", "cut-1-0123abcd.txt")), "kept when reading the state throws");
  rmSync(join(archive, "u-ended"), { recursive: true, force: true });
});

test("keep days: automatic cleanup skips archived sessions and keeps all when the state is unknown", () => {
  const settings = readSettings({ STRATA_SHADOW_DIR: archive, STRATA_ARCHIVE_KEEP_DAYS: "3" }, {});
  plantEnded("k-archived", 0.01, { daysOld: 10 });
  plantEnded("k-ended", 0.01, { daysOld: 10 });
  const logger = { info() {}, warn() {} };
  archiveUpkeep(settings, logger, Date.now());
  assert.ok(existsSync(join(archive, "k-ended")) && existsSync(join(archive, "k-archived")), "unknown state: nothing removed");
  archiveUpkeep(settings, logger, Date.now(), { workspaceRegistry: registry(["k-archived"]) });
  assert.ok(!existsSync(join(archive, "k-ended")), "a plain old ended session goes");
  assert.ok(existsSync(join(archive, "k-archived", "cut-1-0123abcd.txt")), "an archived one stays");
  rmSync(join(archive, "k-archived"), { recursive: true, force: true });
});
