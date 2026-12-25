// Archive retention: no size cap unless one is set (environment or settings
// page); a plain `/strata purge ended` and cap rotation keep sessions archived
// in DSH (purge and a settings-page cap also keep all when the archive state
// cannot be read; an environment cap then rotates as before);
// keep-days cleanup, once the user sets it, expires archived sessions too.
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

test("cap: a settings-page cap keeps every ended archive when the archive state is unknown", () => {
  const file = plantEnded("ended-page-unknown", 3);
  setPageConfig({ archiveCapMB: 2 });
  const { ctx, engine } = engineWith();
  save(engine, "writer-page-unknown");
  assert.ok(existsSync(file), "an ended session might be archived in DSH: its full text stays");
  assert.ok(existsSync(join(archive, "writer-page-unknown")), "the write still goes ahead");
  assert.ok(ctx.logs.some((line) => line.startsWith("warn") && line.includes("2097152")), "over-cap warning names the cap");
  rmSync(join(archive, "ended-page-unknown"), { recursive: true, force: true });
});

test("cap: an environment cap still rotates when the archive state is unknown (old rule)", () => {
  const file = plantEnded("ended-envcap-unknown", 3);
  process.env.STRATA_SHADOW_MAX_MB = "2";
  setPageConfig({ archiveCapMB: 2 });
  const { engine } = engineWith();
  save(engine, "writer-envcap-unknown");
  assert.ok(!existsSync(file), "env cap wins over the page and keeps the old rotation");
  rmSync(join(archive, "ended-envcap-unknown"), { recursive: true, force: true });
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

test("keep days: archived sessions expire like any other, whatever the archive state", () => {
  const settings = readSettings({ STRATA_SHADOW_DIR: archive, STRATA_ARCHIVE_KEEP_DAYS: "3" }, {});
  const logger = { info() {}, warn() {} };
  plantEnded("k-archived", 0.01, { daysOld: 10 });
  plantEnded("k-ended", 0.01, { daysOld: 10 });
  plantEnded("k-fresh", 0.01);
  archiveUpkeep(settings, logger, Date.now(), { sessions: { list: () => [] } });
  assert.ok(!existsSync(join(archive, "k-archived")), "an archived session past keep-days is cleaned up");
  assert.ok(!existsSync(join(archive, "k-ended")), "so is a plain ended one");
  assert.ok(existsSync(join(archive, "k-fresh")), "a recent one stays");
  rmSync(join(archive, "k-fresh"), { recursive: true, force: true });
});

test("keep days: 0 (default) cleans nothing, archived or not", () => {
  plantEnded("z-old", 0.01, { daysOld: 400 });
  archiveUpkeep(readSettings({ STRATA_SHADOW_DIR: archive }, {}), { info() {}, warn() {} }, Date.now(), { sessions: { list: () => [] } });
  assert.ok(existsSync(join(archive, "z-old", "cut-1-0123abcd.txt")));
  rmSync(join(archive, "z-old"), { recursive: true, force: true });
});

// ------------------------------------------------------------------ 3. review fixes (#39)

const { rotateShadow } = await import("../shadow.js");
const FLAT_NAMES = ["raw-abcdef1234567890.txt", "shadow-001-abcdef12.txt", "001-abcdef12.txt"];

/** A sparse file of `mb` MB whose first line is `header` (or none). */
function sparse(path, mb, header) {
  writeFileSync(path, header ? `${header}\n` : "x");
  const fd = openSync(path, "r+");
  try {
    ftruncateSync(fd, Math.floor(mb * MB));
  } finally {
    closeSync(fd);
  }
  return path;
}

function plantFlat(name, mb, header) {
  mkdirSync(archive, { recursive: true });
  return sparse(join(archive, name), mb, header);
}

function clearFlat() {
  for (const name of FLAT_NAMES) rmSync(join(archive, name), { force: true });
}

test("flat legacy files: a header naming an archived or the current session keeps them under an env cap", () => {
  process.env.STRATA_SHADOW_MAX_MB = "2";
  for (const name of FLAT_NAMES) {
    const archivedFile = plantFlat(name, 3, "# strata-session flat-archived");
    let { engine } = engineWith({ workspaceRegistry: registry(["flat-archived"]) });
    save(engine, "writer-flat-a");
    assert.ok(existsSync(archivedFile), `${name}: archived session's flat file kept`);
    clearFlat();
    const currentFile = plantFlat(name, 3, "# strata-session writer-flat-c");
    ({ engine } = engineWith({ workspaceRegistry: registry([]) }));
    save(engine, "writer-flat-c");
    assert.ok(existsSync(currentFile), `${name}: current session's flat file kept`);
    clearFlat();
    const endedFile = plantFlat(name, 3, "# strata-session flat-ended");
    ({ engine } = engineWith({ workspaceRegistry: registry([]) }));
    save(engine, "writer-flat-e");
    assert.ok(!existsSync(endedFile), `${name}: an ended session's flat file still rotates (control)`);
    clearFlat();
  }
});

test("flat legacy files without a header: kept under a page cap, rotated under an env cap", () => {
  for (const name of FLAT_NAMES) {
    setPageConfig({ archiveCapMB: 2 });
    const pageFile = plantFlat(name, 3, "");
    let { engine } = engineWith({ workspaceRegistry: registry([]) });
    save(engine, "writer-flat-p");
    assert.ok(existsSync(pageFile), `${name}: unknown owner kept under the page cap`);
    clearFlat();
    setPageConfig({});
    process.env.STRATA_SHADOW_MAX_MB = "2";
    const envFile = plantFlat(name, 3, "");
    ({ engine } = engineWith({ workspaceRegistry: registry([]) }));
    save(engine, "writer-flat-v");
    assert.ok(!existsSync(envFile), `${name}: unknown owner rotated under the env cap (old rule)`);
    clearFlat();
    delete process.env.STRATA_SHADOW_MAX_MB;
  }
});

test("session folders: the folder decides whose file it is, never the file's first line", () => {
  process.env.STRATA_SHADOW_MAX_MB = "2";
  mkdirSync(join(archive, "dir-archived"), { recursive: true });
  const archivedFile = sparse(join(archive, "dir-archived", "cut-1-0123abcd.txt"), 3, "# strata-session someone-else");
  let { engine } = engineWith({ workspaceRegistry: registry(["dir-archived"]) });
  save(engine, "writer-dir-a");
  assert.ok(existsSync(archivedFile), "archived folder kept though the text claims another session");
  rmSync(join(archive, "dir-archived"), { recursive: true, force: true });

  mkdirSync(join(archive, "writer-dir-c"), { recursive: true });
  const currentFile = sparse(join(archive, "writer-dir-c", "cut-1-0123abcd.txt"), 3, "# strata-session someone-else");
  ({ engine } = engineWith({ workspaceRegistry: registry([]) }));
  save(engine, "writer-dir-c");
  assert.ok(existsSync(currentFile), "current session's older text kept though its first line names another session");
  rmSync(join(archive, "writer-dir-c"), { recursive: true, force: true });
});

test("env 0 means no cap and wins over the page; empty, negative or non-numeric count as unset", () => {
  assert.equal(shadowMaxBytes({ STRATA_SHADOW_MAX_MB: "0" }, 2), 0, "MB=0 wins over the page");
  assert.equal(shadowMaxBytes({ STRATA_SHADOW_MAX_BYTES: "0", STRATA_SHADOW_MAX_MB: "3" }, 2), 0, "BYTES=0 wins over MB");
  assert.equal(shadowMaxBytes({ STRATA_SHADOW_MAX_MB: "" }, 2), 2 * MB, "empty → unset");
  assert.equal(shadowMaxBytes({ STRATA_SHADOW_MAX_MB: "  " }, 2), 2 * MB, "blank → unset");
  assert.equal(shadowMaxBytes({ STRATA_SHADOW_MAX_MB: "-1" }, 2), 2 * MB, "negative → unset");
  assert.equal(shadowMaxBytes({ STRATA_SHADOW_MAX_MB: "abc" }, 2), 2 * MB, "non-numeric → unset");
  assert.equal(shadowMaxBytes({ STRATA_SHADOW_MAX_BYTES: "", STRATA_SHADOW_MAX_MB: "3" }, 2), 3 * MB, "empty BYTES falls through to MB");
  const file = plantEnded("ended-env-zero", 3);
  process.env.STRATA_SHADOW_MAX_MB = "0";
  setPageConfig({ archiveCapMB: 2 });
  const { engine } = engineWith({ workspaceRegistry: registry([]) });
  save(engine, "writer-env-zero");
  assert.ok(existsSync(file), "MB=0 turns the page cap off");
  rmSync(join(archive, "ended-env-zero"), { recursive: true, force: true });
});

test("archivedSessionIds as a string is unknown: purge ended and an env cap keep the files", () => {
  const stringRegistry = { get archivedSessionIds() { return "str-ended"; } };
  plantEnded("str-ended", 0.01);
  const { layer, agent } = commandSetup({ workspaceRegistry: stringRegistry });
  runCommand(layer, agent, "purge ended confirm", { language: "en" });
  assert.ok(existsSync(join(archive, "str-ended", "cut-1-0123abcd.txt")), "purge ended keeps it");
  rmSync(join(archive, "str-ended"), { recursive: true, force: true });

  const file = plantEnded("str-cap", 3);
  process.env.STRATA_SHADOW_MAX_MB = "2";
  const { ctx, engine } = engineWith({ workspaceRegistry: { get archivedSessionIds() { return "str-cap"; } } });
  save(engine, "writer-str");
  assert.ok(existsSync(file), "env cap keeps it when the registry answers junk");
  assert.ok(ctx.logs.some((line) => line.startsWith("warn")), "and warns");
  rmSync(join(archive, "str-cap"), { recursive: true, force: true });
});

test("env cap: registry that throws or answers junk keeps every ended full text; no registry keeps the old rule", () => {
  process.env.STRATA_SHADOW_MAX_MB = "2";
  for (const [label, reg] of [
    ["throws", { get archivedSessionIds() { throw new Error("not ready"); } }],
    ["number", { get archivedSessionIds() { return 7; } }],
    ["bad id", { get archivedSessionIds() { return ["ok", 3]; } }],
  ]) {
    const file = plantEnded("junk-ended", 3);
    const { engine } = engineWith({ workspaceRegistry: reg });
    save(engine, "writer-junk");
    assert.ok(existsSync(file), `${label}: kept`);
    rmSync(join(archive, "junk-ended"), { recursive: true, force: true });
  }
  const file = plantEnded("noreg-ended", 3);
  const { engine } = engineWith();
  save(engine, "writer-noreg");
  assert.ok(!existsSync(file), "no registry (TUI/headless): old rule");
  rmSync(join(archive, "noreg-ended"), { recursive: true, force: true });
});

test("purge: anything but the exact forms only shows usage and deletes nothing", () => {
  plantEnded("pu-ended", 0.01);
  const { layer, agent } = commandSetup({ workspaceRegistry: registry([]) });
  const mine = join(archive, agent.session.id.replace(/[^A-Za-z0-9_-]/g, ""));
  mkdirSync(mine, { recursive: true });
  writeFileSync(join(mine, "cut-1-0123abcd.txt"), "mine");
  for (const input of ["purge confirm now", "purge ended confirm now", "purge ended archived confirm yes", "purge foo", "purge ended foo", "purge ended archived foo", "purge confirm confirm"]) {
    const out = runCommand(layer, agent, input, { language: "en" });
    assert.match(out.text, /Usage/i, `${input}: usage`);
    assert.ok(existsSync(join(mine, "cut-1-0123abcd.txt")), `${input}: this session kept`);
    assert.ok(existsSync(join(archive, "pu-ended", "cut-1-0123abcd.txt")), `${input}: ended kept`);
  }
  assert.match(runCommand(layer, agent, "purge confirm x", { language: "zh" }).text, /用法/);
  rmSync(join(archive, "pu-ended"), { recursive: true, force: true });
  rmSync(mine, { recursive: true, force: true });
});

test("rotateShadow with cap 0 returns at once and deletes nothing", () => {
  const file = plantEnded("cap0-ended", 3);
  let unlinks = 0;
  let alives = 0;
  const result = rotateShadow({ dir: archive, incomingBytes: 10 * MB, protectPath: "", sessionKey: "writer-cap0", cap: 0, unlink: () => { unlinks += 1; }, alive: () => { alives += 1; return false; } });
  assert.equal(unlinks, 0);
  assert.equal(alives, 0, "no scan");
  assert.equal(result.ok, true);
  assert.equal(result.deleted, 0);
  assert.ok(existsSync(file));
  rmSync(join(archive, "cap0-ended"), { recursive: true, force: true });
});
