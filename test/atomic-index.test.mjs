// Index files that are rewritten whole (cards.json, settings-*.json,
// source.json, missing.json): a killed or failing writer leaves the old or the
// new version, a broken card index is never taken for an empty one, and the
// temp files this leaves behind are recognized and cleaned up.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { addAssistantText, addToolRound, addUser, fakeAgent, fakeContext, FakeSession, filler } from "./helpers/fake-dsh.mjs";

const root = mkdtempSync(join(tmpdir(), "strata-index-"));
process.env.STRATA_SHADOW_DIR = join(root, "engine");
process.env.STRATA_MIN_BENEFIT_TOKENS = "500";
process.env.STRATA_MIN_BENEFIT_RATIO = "0.000001";
process.env.STRATA_EXPECTED_REQUESTS = "200";
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const { default: Engine } = await import("../index.js");
const A = await import("../lib/archive.js");
const { archiveUpkeep } = await import("../gate.js");
const { checkSettingsReset, resetStateFile } = await import("../lib/reset.js");
const { stateDir } = await import("../lib/state.js");
const { followDeletedSessions, recordSessionSource } = await import("../lib/follow.js");
const { listShadowEntries } = await import("../shadow.js");

const DEAD = 999_999_999;
const HOUR = 3_600_000;
const BAD = "cards.json.bad";
let n = 0;

function folder(name = "s") {
  const dir = join(root, `d${++n}`, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}
const cards = (dir) => join(dir, "cards.json");
const cutId = (i) => `cut-${1_600_000_000_000 + i}-deadbeef`;
function seed(dir, count = 30) {
  const index = {};
  for (let i = 0; i < count; i += 1) index[cutId(i)] = { seqs: [i], toolCallIds: [`old-${i}`] };
  writeFileSync(cards(dir), JSON.stringify(index));
  return index;
}
const temps = (dir) => readdirSync(dir).filter((name) => name.includes(".tmp-"));
function logger() {
  const lines = [];
  return { lines, warn: (line) => lines.push(line), info() {}, debug() {} };
}
/** Replace fs functions while `fn` runs. */
async function withFs(patch, fn) {
  const real = Object.fromEntries(Object.keys(patch).map((key) => [key, fs[key]]));
  for (const [key, make] of Object.entries(patch)) fs[key] = make(real[key]);
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  }
}
const failure = (code) => Object.assign(new Error(code), { code });

// ------------------------------------------------------------------ whole or old

test("a writer killed at any moment leaves cards.json whole", { timeout: 120_000 }, async () => {
  const child = fileURLToPath(new URL("./fixtures/atomic/child.fixture.mjs", import.meta.url));
  const one = async () => {
    const dir = folder();
    seed(dir);
    const writer = fork(child, ["cards", dir, "s"], { stdio: "ignore" });
    await new Promise((resolve, reject) => {
      writer.once("message", resolve);
      writer.once("exit", (code) => reject(new Error(`writer exited early (${code})`)));
    });
    await new Promise((resolve) => setTimeout(resolve, 3 + Math.random() * 15));
    const gone = new Promise((resolve) => writer.once("exit", resolve));
    writer.kill("SIGKILL");
    await gone;
    const text = readFileSync(cards(dir), "utf8");
    let index = null;
    try {
      index = JSON.parse(text);
    } catch {}
    assert.ok(index, `cards.json is broken after a kill (${text.length} bytes)`);
    for (let i = 0; i < 30; i += 1) assert.ok(index[cutId(i)], `old entry ${i} is there`);
  };
  for (let round = 0; round < 10; round += 1) await Promise.all([one(), one(), one(), one()]);
});

for (const code of ["EPERM", "EACCES", "EBUSY"]) {
  test(`a rename refused twice with ${code} is retried and lands`, async () => {
    const dir = folder();
    seed(dir);
    let tries = 0;
    await withFs({ renameSync: (real) => (...args) => {
      tries += 1;
      if (tries <= 2) throw failure(code);
      return real(...args);
    } }, () => A.recordCard(dir, "cut-1-aaaaaaaa", { seqs: [1], toolCallIds: ["a"] }));
    assert.equal(tries, 3);
    assert.equal(Object.keys(A.readCardIndex(dir)).length, 31);
    assert.deepEqual(temps(dir), []);
  });
}

test("a rename that keeps failing: old index kept, one warning, no throw, bounded wait; the next write brings the entry", async () => {
  const dir = folder();
  seed(dir);
  const before = readFileSync(cards(dir), "utf8");
  const log = logger();
  await withFs({ renameSync: () => () => {
    throw failure("EPERM");
  } }, () => {
    const started = Date.now();
    A.recordCard(dir, "cut-1-aaaaaaaa", { seqs: [1], toolCallIds: ["a"] }, { logger: log });
    assert.ok(Date.now() - started < 2000, "bounded");
    A.recordCard(dir, "cut-2-bbbbbbbb", { seqs: [2], toolCallIds: ["b"] }, { logger: log });
  });
  assert.equal(readFileSync(cards(dir), "utf8"), before, "old file untouched");
  assert.deepEqual(temps(dir), []);
  assert.equal(log.lines.length, 1, log.lines.join("\n"));
  assert.ok(A.readCardIndex(dir)["cut-1-aaaaaaaa"], "search still sees the entry held in memory");
  A.recordCard(dir, "cut-3-cccccccc", { seqs: [3], toolCallIds: ["c"] });
  const index = JSON.parse(readFileSync(cards(dir), "utf8"));
  assert.equal(Object.keys(index).length, 33);
  assert.deepEqual(index["cut-1-aaaaaaaa"], { seqs: [1], toolCallIds: ["a"] });
});

test("a write error (disk full) keeps the old index too", async () => {
  const dir = folder();
  seed(dir);
  const before = readFileSync(cards(dir), "utf8");
  await withFs({ writeFileSync: (real) => (target, body, ...rest) => {
    if (typeof target !== "number" && !String(target).includes("cards.json")) return real(target, body, ...rest);
    real(target, String(body).slice(0, 100), ...rest);
    throw failure("ENOSPC");
  } }, () => {
    try {
      A.recordCard(dir, "cut-1-aaaaaaaa", { seqs: [1], toolCallIds: ["a"] });
    } catch {}
  });
  assert.equal(readFileSync(cards(dir), "utf8"), before);
  assert.deepEqual(temps(dir), []);
});

// ------------------------------------------------------------------ a broken index

for (const [name, broken] of [["empty", () => ""], ["cut in half", (text) => text.slice(0, text.length / 2)], ["not JSON", () => "{oops"], ["not an object", () => "[]"]]) {
  test(`broken index (${name}): backed up, then the entries go on from empty when they cannot be rebuilt`, () => {
    const dir = folder();
    seed(dir);
    const bad = broken(readFileSync(cards(dir), "utf8"));
    writeFileSync(cards(dir), bad);
    const log = logger();
    A.recordCard(dir, "cut-1-aaaaaaaa", { seqs: [1], toolCallIds: ["a"] }, { logger: log });
    assert.equal(readFileSync(join(dir, BAD), "utf8"), bad, "the broken file is kept as it was");
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(cards(dir), "utf8"))), ["cut-1-aaaaaaaa"]);
    A.recordCard(dir, "cut-2-bbbbbbbb", { seqs: [2], toolCallIds: ["b"] }, { logger: log });
    assert.equal(log.lines.length, 1, "warned once");
    assert.equal(Object.keys(A.readCardIndex(dir)).length, 2);
  });
}

test("broken index: one backup per session, and an empty file does not push out a useful one", () => {
  const dir = folder();
  for (const text of ["{first", "{second", ""]) {
    writeFileSync(cards(dir), text);
    A.recordCard(dir, "cut-1-aaaaaaaa", { seqs: [1], toolCallIds: [] });
  }
  assert.deepEqual(readdirSync(dir).sort(), ["cards.json", BAD]);
  assert.equal(readFileSync(join(dir, BAD), "utf8"), "{second");
});

test("an index that cannot be read is not written over", async () => {
  const dir = folder();
  seed(dir);
  const before = readFileSync(cards(dir), "utf8");
  await withFs({ readFileSync: (real) => (path, ...rest) => {
    if (String(path) === cards(dir)) throw failure("EACCES");
    return real(path, ...rest);
  } }, () => A.recordCard(dir, "cut-1-aaaaaaaa", { seqs: [1], toolCallIds: [] }));
  assert.equal(readFileSync(cards(dir), "utf8"), before);
  assert.ok(!existsSync(join(dir, BAD)));
  A.recordCard(dir, "cut-2-bbbbbbbb", { seqs: [2], toolCallIds: [] });
  assert.equal(Object.keys(A.readCardIndex(dir)).length, 32, "the held entry came along");
});

async function engineSession(id) {
  const session = new FakeSession({ id, cwd: join(root, "work") });
  const ctx = fakeContext();
  const engine = new Engine(ctx, {});
  const agent = fakeAgent(session);
  session.listeners.push((s, event) => {
    for (const fn of ctx.handlers.get("session/event") || []) fn(s, event);
  });
  const task = async (label) => {
    addUser(session, `Task ${label}`);
    for (let i = 0; i < 8; i += 1) addToolRound(session, { command: `npm test -- ${label} ${i}`, output: `${filler(`${label}-${i} PASS`, 12000)}\n[exit code: 0]` });
    addAssistantText(session, `${label} done.`);
    await engine.finishTurn(agent);
  };
  return { session, ctx, engine, task, dir: engine.archiveDir(id) };
}

test("broken index: the next card rebuilds the old entries from the session log", async () => {
  const s = await engineSession("sess-rebuild");
  await s.task("alpha");
  await s.task("beta");
  const good = JSON.parse(readFileSync(cards(s.dir), "utf8"));
  assert.ok(Object.keys(good).length >= 2);
  for (const bad of ["", "{oops"]) {
    writeFileSync(cards(s.dir), bad);
    await s.task(`more${bad.length}`);
    const index = JSON.parse(readFileSync(cards(s.dir), "utf8"));
    for (const [id, entry] of Object.entries(good)) assert.deepEqual(index[id], entry, `${id} is back, exactly`);
    assert.ok(Object.keys(index).length > Object.keys(good).length, "and the new card is there");
  }
  // Backed up, then killed before the new index was written: still rebuilt.
  rmSync(cards(s.dir));
  assert.ok(existsSync(join(s.dir, BAD)));
  await s.task("last");
  for (const id of Object.keys(good)) assert.ok(JSON.parse(readFileSync(cards(s.dir), "utf8"))[id]);
});

test("an index that cannot be replaced does not fail the cut", async () => {
  const s = await engineSession("sess-stuck");
  await s.task("alpha");
  await withFs({ renameSync: (real) => (from, to) => {
    if (String(to).endsWith("cards.json")) throw failure("EPERM");
    return real(from, to);
  } }, () => s.task("beta"));
  assert.ok(!s.ctx.logs.some((line) => /cut failed/.test(line)), s.ctx.logs.join("\n"));
  assert.ok(s.ctx.logs.some((line) => /^warn .*cards\.json/.test(line)), "a warning names the file");
  await s.task("gamma");
  const cuts = readdirSync(s.dir).filter((name) => name.startsWith("cut-")).map((name) => name.replace(/\.txt$/, ""));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(cards(s.dir), "utf8"))).sort(), cuts.sort());
});

// ------------------------------------------------------------------ the other whole-file records

test("settings-*.json, source.json and missing.json: a failed replace keeps the old file", async () => {
  const dir = folder("state");
  const options = { page: { archiveKeepDays: 7 }, profile: "p", dir };
  checkSettingsReset(options);
  const file = resetStateFile("p", dir);
  const settings = readFileSync(file, "utf8");
  assert.deepEqual(JSON.parse(settings).fields, ["archiveKeepDays"]);

  const sessions = join(root, `sessions${++n}`);
  const archive = folder("sess-f");
  const log = (project) => join(sessions, project, "sess-f", "session.v3.jsonl");
  for (const project of ["one", "two"]) {
    mkdirSync(join(log(project), ".."), { recursive: true });
    writeFileSync(log(project), "{}\n");
  }
  let at = log("one");
  const ctx = fakeContext({ services: { sessionPersistence: { config: { root: sessions }, stat: async () => (existsSync(at) ? { location: { kind: "jsonl", path: at } } : undefined) } } });
  await recordSessionSource(ctx, "sess-f", archive);
  const source = readFileSync(join(archive, "source.json"), "utf8");
  for (const project of ["one", "two"]) rmSync(join(log(project), ".."), { recursive: true });
  writeFileSync(join(archive, "owner"), String(DEAD));
  await followDeletedSessions(ctx, join(archive, ".."), { now: 1000 });
  const timer = readFileSync(join(archive, "missing.json"), "utf8");

  await withFs({ renameSync: () => () => {
    throw failure("EBUSY");
  } }, async () => {
    checkSettingsReset({ ...options, page: { archiveKeepDays: 8, archiveMaxMB: 5 } });
    await followDeletedSessions(ctx, join(archive, ".."), { now: 2000 });
    mkdirSync(join(log("two"), ".."), { recursive: true });
    writeFileSync(log("two"), "{}\n");
    at = log("two");
    assert.equal((await recordSessionSource(ctx, "sess-f", archive)).written, false, "tried again on a later save");
  });
  assert.equal(readFileSync(file, "utf8"), settings);
  assert.equal(readFileSync(join(archive, "missing.json"), "utf8"), timer);
  assert.equal(readFileSync(join(archive, "source.json"), "utf8"), source);
  assert.deepEqual([...temps(dir), ...temps(archive)], []);
});

// ------------------------------------------------------------------ leftovers

function plant(file, text, ageMs) {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
  const at = (Date.now() - ageMs) / 1000;
  utimesSync(file, at, at);
  return file;
}

test("upkeep removes temp files of exited processes after an hour, nothing else", () => {
  const archive = join(root, "upkeep");
  const dir = join(archive, "sess-a");
  const gone = [
    plant(join(dir, `cards.json.tmp-${DEAD}-0123abcd`), "x", 2 * HOUR),
    plant(join(dir, `owner.tmp-${DEAD}-0123abcd`), "x", 2 * HOUR),
    plant(join(dir, `source.json.tmp-${DEAD}-0123abcd`), "x", 2 * HOUR),
    plant(join(dir, `missing.json.tmp-${DEAD}-0123abcd`), "x", 2 * HOUR),
    plant(join(dir, `raw-0123456789abcdef.txt.tmp-${DEAD}-0123abc`), "x", 2 * HOUR),
    plant(join(dir, `raw-0123456789abcdef.txt.meta.json.tmp-${DEAD}-0123abcd`), "x", 2 * HOUR),
    plant(join(archive, `.follow-invalid.tmp-${DEAD}-0123abcd`), "x", 2 * HOUR),
    plant(join(stateDir(), `settings-default.json.tmp-${DEAD}-0123abcd`), "x", 2 * HOUR),
  ];
  const kept = [
    plant(join(dir, `cards.json.tmp-${process.pid}-0123abcd`), "live writer", 2 * HOUR),
    plant(join(dir, `cards.json.tmp-${DEAD}-11111111`), "recent", HOUR / 2),
    plant(join(dir, `cards.json.tmp-${DEAD}-22222222`), "from the future", -2 * HOUR),
    plant(join(dir, `notes.txt.tmp-${DEAD}-0123abcd`), "not Strata's", 2 * HOUR),
    plant(join(dir, "cards.json.tmp-mine"), "not Strata's", 2 * HOUR),
    plant(join(dir, BAD), "backup", 99 * HOUR),
    plant(join(dir, "cut-1-0123abcd.txt"), "original", 99 * HOUR),
    plant(cards(dir), "{}", 99 * HOUR),
  ];
  archiveUpkeep({ archiveDir: archive, archiveKeepDays: 0, archiveMaxMB: 0 });
  for (const file of gone) assert.equal(existsSync(file), false, file);
  for (const file of kept) assert.equal(existsSync(file), true, file);
});

test("purge removes a session's temp files and index backup, and its folder", () => {
  const archive = join(root, "purge");
  const dir = join(archive, "sess-a");
  mkdirSync(dir, { recursive: true });
  for (const name of ["cards.json", "cut-1-0123abcd.txt", "owner", "source.json", "missing.json", BAD]) writeFileSync(join(dir, name), "x");
  for (const name of ["cards.json", "owner", "source.json", "missing.json", "fold-f1.json", "raw-0123456789abcdef.txt"]) writeFileSync(join(dir, `${name}.tmp-${DEAD}-0123abcd`), "x");
  const removed = A.purgeSessions(A.listSessionArchives(archive));
  assert.equal(existsSync(dir), false, existsSync(dir) ? readdirSync(dir).join() : "");
  assert.deepEqual(removed, { sessions: 1, files: 2, bytes: 2 }, "only archive files are counted");
});

test("purge confirm on this session drops entries still held in memory", async () => {
  const dir = folder();
  seed(dir);
  await withFs({ renameSync: () => () => {
    throw failure("EPERM");
  } }, () => A.recordCard(dir, "cut-1-aaaaaaaa", { seqs: [1], toolCallIds: [] }));
  A.purgeArchive(dir);
  assert.deepEqual(A.readCardIndex(dir), {});
});

test("temp files and the index backup are never archive items", () => {
  const archive = join(root, "items");
  const dir = join(archive, "sess-a");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "cut-1-0123abcd.txt"), "original");
  for (const name of ["cards.json", "raw-0123456789abcdef.txt", "fold-f1.json", "owner"]) writeFileSync(join(dir, `${name}.tmp-${DEAD}-0123abcd`), "x".repeat(1000));
  writeFileSync(join(dir, BAD), "x".repeat(1000));
  writeFileSync(join(archive, `.follow-invalid.tmp-${DEAD}-0123abcd`), "1");
  assert.deepEqual(A.listDocumentFiles(dir).map((file) => file.name), ["cut-1-0123abcd.txt"]);
  assert.deepEqual(listShadowEntries(archive).map((file) => file.name), ["cut-1-0123abcd.txt"]);
  assert.equal(A.archiveBytes(dir), 8);
  assert.deepEqual(A.archiveTotals(archive), { sessions: 1, bytes: 8 });
  assert.equal(statSync(join(dir, "cut-1-0123abcd.txt")).size, 8);
});
