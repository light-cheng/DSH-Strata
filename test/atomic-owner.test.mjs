// Who is using a session archive (lib/owner.js). An `owner` file that cannot
// be judged keeps the archive; the four cleanups that delete originals of
// "ended" sessions all go by the same rule: size-cap rotation, keep-days,
// `/strata purge ended` (and `archived`), and archives following deleted
// sessions.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeAgent, fakeContext, FakeSession } from "./helpers/fake-dsh.mjs";

const base = mkdtempSync(join(tmpdir(), "strata-owner-"));
process.env.STRATA_SHADOW_DIR = join(base, "engine");
const children = new Set();
after(async () => {
  for (const child of [...children]) await stop(child);
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const { default: Engine } = await import("../index.js");
const { rotateShadow } = await import("../shadow.js");
const { ownerState } = await import("../lib/archive.js");
const { archiveUpkeep } = await import("../gate.js");
const { runCommand } = await import("../lib/command.js");
const { followDeletedSessions, recordSessionSource } = await import("../lib/follow.js");

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DEAD = 999_999_999;
const CUT = "cut-1-0123abcd.txt";
let n = 0;

function stop(child) {
  children.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const gone = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  return gone;
}

async function start(role, dir, key, archiveRoot) {
  const child = fork(fileURLToPath(new URL("./fixtures/atomic/child.fixture.mjs", import.meta.url)), [role, dir, key], { env: { ...process.env, STRATA_SHADOW_DIR: archiveRoot }, stdio: "ignore" });
  children.add(child);
  await new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("exit", (code) => reject(new Error(`writer exited early (${code})`)));
  });
  return child;
}

/** Fail fs reads of `file` with `code` while `fn` runs. */
async function withReadError(file, code, fn) {
  const real = fs.readFileSync;
  fs.readFileSync = (path, ...rest) => {
    if (String(path) === file) throw Object.assign(new Error(code), { code });
    return real(path, ...rest);
  };
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    fs.readFileSync = real;
    syncBuiltinESMExports();
  }
}

/**
 * A session archive that every cleanup would delete if nobody uses it: DSH's
 * copy is gone, it is old, and it is over the cap.
 * @param {string | number | null} owner the owner file's text; null: no file
 * @param {{ ownerAge?: number, fileAge?: number, fresh?: string[] }} age ms before now (negative: in the future); fresh: files written just now
 */
async function world(owner, { ownerAge = 0, fileAge = 0, fresh = [] } = {}) {
  const dir = join(base, `w${++n}`);
  const archiveRoot = join(dir, "archive");
  const sessionsRoot = join(dir, "sessions");
  const archive = join(archiveRoot, "sess-x");
  const log = join(sessionsRoot, "proj", "sess-x", "session.v3.jsonl");
  mkdirSync(archive, { recursive: true });
  mkdirSync(join(log, ".."), { recursive: true });
  mkdirSync(join(sessionsRoot, "other"), { recursive: true });
  writeFileSync(log, "{}\n");
  const cut = join(archive, CUT);
  writeFileSync(cut, "original text ".repeat(100));
  const ctx = fakeContext({
    services: {
      workspaceRegistry: { archivedSessionIds: [] },
      sessions: { get: () => undefined },
      sessionPersistence: { config: { root: sessionsRoot }, async stat() { return existsSync(log) ? { location: { kind: "jsonl", path: log } } : undefined; } },
    },
  });
  assert.equal((await recordSessionSource(ctx, "sess-x", archive)).written, true);
  if (owner !== null) writeFileSync(join(archive, "owner"), String(owner));
  const now = Date.now();
  for (const name of fs.readdirSync(archive)) {
    const at = (now - (name === "owner" ? ownerAge : fileAge)) / 1000;
    utimesSync(join(archive, name), at, at);
  }
  for (const name of fresh) writeFileSync(join(archive, name), existsSync(join(archive, name)) ? readFileSync(join(archive, name)) : "{}");
  return { archiveRoot, archive, cut, log, ctx, now, ownerFile: join(archive, "owner") };
}

function purge(w, words) {
  const ctx = w.ctx;
  const layer = { settings: { archiveDir: w.archiveRoot }, engine: { ctx, sessionState: new Map() }, dir: () => join(w.archiveRoot, "mine"), state: () => ({ key: "mine" }) };
  return runCommand(layer, fakeAgent(new FakeSession({ id: "mine" })), words, { language: "en" });
}

/** A timer that is already due (and its look number), so the next look may delete. */
function dueTimer(w) {
  writeFileSync(join(w.archiveRoot, ".follow-state.json"), JSON.stringify({ v: 2, seq: 1, invalidSeq: 0, roots: {}, profiles: {}, folders: {} }));
  writeFileSync(join(w.archive, "missing.json"), JSON.stringify({ v: 2, since: 1, accrued: 30 * DAY, lastSeen: Date.now() - 1000, seenSeq: 1, startSeq: 1, mass: false, newest: 8e15 }));
}

const CLEANUPS = {
  "size-cap rotation": (w) => rotateShadow({ dir: w.archiveRoot, incomingBytes: 10, protectPath: "", sessionKey: "mine", cap: 100 }),
  // Next to no wait, looked at a minute later (Windows file times can run ahead
  // of Date.now()): only the owner rule stands between the file and the delete.
  "keep days": (w) => archiveUpkeep({ archiveDir: w.archiveRoot, archiveKeepDays: 1e-12, archiveMaxMB: 0 }, undefined, Date.now() + 60_000),
  "purge ended": (w) => purge(w, "purge ended confirm"),
  "purge ended archived": (w) => purge(w, "purge ended archived confirm"),
  "follow deleted": async (w) => {
    rmSync(join(w.log, ".."), { recursive: true, force: true });
    dueTimer(w);
    await followDeletedSessions(w.ctx, w.archiveRoot, { now: Date.now() });
  },
};

const CASES = [
  // [name, owner text, ages, expected to be kept]
  ["a live process", process.ppid, {}, true],
  ["a live process, idle for days", process.ppid, { ownerAge: 9 * DAY, fileAge: 9 * DAY }, true],
  ["a live process, over a pid one digit longer", `${process.ppid}\n\n`, {}, true],
  ["a live process, over a pid three digits longer", `${process.ppid}\n23\n`, {}, true],
  ["an exited process", DEAD, {}, false],
  ["no owner file", null, {}, false],
  ["an empty file", "", {}, true],
  ["a file that is no pid", "12x\n", {}, true],
  ["a zero pid", "0", {}, true],
  ["a pid out of range", "99999999999999", {}, true],
  ["an empty file, 25 h old, with files 25 h old", "", { ownerAge: 25 * HOUR, fileAge: 25 * HOUR }, false],
  ["an invalid file, 25 h old, with files 25 h old", "?", { ownerAge: 25 * HOUR, fileAge: 25 * HOUR }, false],
  ...["source.json", "missing.json", `cards.json.tmp-${DEAD}-0123abcd`, "cards.json.bad"].map((name) => [`an empty file, 25 h old, with only ${name} newer`, "", { ownerAge: 25 * HOUR, fileAge: 25 * HOUR, fresh: [name] }, false]),
  ["an empty file, 25 h old, with a newer card index", "", { ownerAge: 25 * HOUR, fileAge: 25 * HOUR, fresh: ["cards.json"] }, true],
  ["an empty file, 25 h old, with a newer file", "", { ownerAge: 25 * HOUR, fileAge: HOUR }, true],
  ["a newer empty file with files 25 h old", "", { ownerAge: HOUR, fileAge: 25 * HOUR }, true],
  ["an empty file dated in the future", "", { ownerAge: -2 * HOUR, fileAge: 25 * HOUR }, true],
  ["an empty file with a file dated in the future", "", { ownerAge: 25 * HOUR, fileAge: -2 * HOUR }, true],
];

for (const [cleanup, run] of Object.entries(CLEANUPS)) {
  test(`${cleanup}: the owner rule`, async (t) => {
    for (const [name, owner, ages, kept] of CASES) {
      await t.test(`${name} → ${kept ? "kept" : "deleted"}`, async () => {
        const w = await world(owner, ages);
        await run(w);
        assert.equal(existsSync(w.cut), kept);
      });
    }
    for (const code of ["EACCES", "EBUSY"]) {
      await t.test(`owner read fails with ${code} → kept, however old`, async () => {
        const w = await world(DEAD, { ownerAge: 9 * DAY, fileAge: 9 * DAY });
        await withReadError(w.ownerFile, code, () => run(w));
        assert.equal(existsSync(w.cut), true);
      });
    }
  });
}

test("follow deleted: the owner turning unreadable before the last look keeps the archive", async () => {
  const w = await world(DEAD);
  rmSync(join(w.log, ".."), { recursive: true, force: true });
  dueTimer(w);
  const persistence = w.ctx.sessionPersistence;
  const stat = persistence.stat;
  persistence.stat = async (id) => {
    writeFileSync(w.ownerFile, "");
    return stat(id);
  };
  const report = await followDeletedSessions(w.ctx, w.archiveRoot, { now: Date.now() });
  assert.equal(report.deleted, 0);
  assert.equal(existsSync(w.cut), true);
});

test("follow deleted: a leftover owner is judged again right before the delete", async () => {
  for (const back of [false, true]) {
    const w = await world("", { ownerAge: 25 * HOUR, fileAge: 25 * HOUR });
    rmSync(join(w.log, ".."), { recursive: true, force: true });
    dueTimer(w);
    const persistence = w.ctx.sessionPersistence;
    const stat = persistence.stat;
    persistence.stat = async (id) => {
      if (back) writeFileSync(join(w.archive, "raw-0123456789abcdef.txt"), "the session is at work again");
      return stat(id);
    };
    const report = await followDeletedSessions(w.ctx, w.archiveRoot, { now: Date.now() });
    assert.equal(report.deleted, back ? 0 : 1);
    assert.equal(existsSync(w.cut), back);
  }
});

test("an owner whose process cannot be checked is in use for every cleanup, however old", async () => {
  const real = process.kill;
  for (const [cleanup, run] of Object.entries(CLEANUPS)) {
    const w = await world(DEAD, { ownerAge: 9 * DAY, fileAge: 9 * DAY });
    process.kill = (pid, signal) => {
      if (pid === DEAD) throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
      return real.call(process, pid, signal);
    };
    try {
      assert.equal(ownerState(w.archive), "uncertain");
      await run(w);
    } finally {
      process.kill = real;
    }
    assert.equal(existsSync(w.cut), true, cleanup);
  }
});

test("ownerState: the four answers", async () => {
  for (const [owner, ages, state] of [[process.pid, {}, "here"], [process.ppid, {}, "elsewhere"], [DEAD, {}, "free"], [null, {}, "free"], ["", {}, "uncertain"], ["", { ownerAge: 25 * HOUR, fileAge: 25 * HOUR }, "free"]]) {
    assert.equal(ownerState((await world(owner, ages)).archive), state);
  }
  const w = await world(DEAD);
  assert.equal(await withReadError(w.ownerFile, "EACCES", () => ownerState(w.archive)), "uncertain");
});

test("follow deleted: its own timer file does not make a leftover owner look fresh", async () => {
  const w = await world("", { ownerAge: 25 * HOUR, fileAge: 25 * HOUR });
  rmSync(join(w.log, ".."), { recursive: true, force: true });
  const now = Date.now();
  await followDeletedSessions(w.ctx, w.archiveRoot, { now });
  assert.ok(existsSync(join(w.archive, "missing.json")), "timer started");
  await followDeletedSessions(w.ctx, w.archiveRoot, { now: now + 6 * HOUR });
  assert.equal(JSON.parse(readFileSync(join(w.archive, "missing.json"), "utf8")).accrued, 6 * HOUR, "the timer goes on");
});

// ------------------------------------------------------------------ real processes

// Two writers of this version, as when two DSH processes have one session open:
// each keeps putting its own pid back, so the file really is rewritten all the
// time. One writer of 0.5.5, which rewrites it anyway: two of those at once can
// mix their pids into one that has exited, which no reader can tell.
for (const [role, count] of [["owner-engine", 2], ["owner-055", 1]]) {
  test(`real processes (${role}): another process's cleanup never deletes a running session's original`, { timeout: 60_000 }, async () => {
    const archiveRoot = join(base, `real-${role}`);
    const dir = join(archiveRoot, "sess-live");
    mkdirSync(dir, { recursive: true });
    const cut = join(dir, CUT);
    writeFileSync(cut, "original text ".repeat(100));
    const writers = await Promise.all(Array.from({ length: count }, () => start(role, dir, "sess-live", archiveRoot)));
    let looks = 0;
    const end = Date.now() + 2500;
    while (Date.now() < end && existsSync(cut)) {
      for (let i = 0; i < 20; i += 1) {
        rotateShadow({ dir: archiveRoot, incomingBytes: 10, protectPath: "", sessionKey: "sess-mine", cap: 100 });
        looks += 1;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    const kept = existsSync(cut);
    const text = readFileSync(join(dir, "owner"), "utf8");
    for (const child of writers) assert.equal(child.exitCode, null, "the session was running all along");
    await Promise.all(writers.map(stop));
    assert.ok(kept, `the running session's original was deleted after ${looks} looks (owner now ${JSON.stringify(text)}, writers ${writers.map((child) => child.pid)})`);
    // Both gone: the same call deletes it, so the loop above really could have.
    writeFileSync(join(dir, "owner"), String(DEAD));
    rotateShadow({ dir: archiveRoot, incomingBytes: 10, protectPath: "", sessionKey: "sess-mine", cap: 100 });
    assert.equal(existsSync(cut), false);
  });
}

// ------------------------------------------------------------------ writing owner

test("owner: written once, left alone while it is right, taken over and repaired", () => {
  const engine = new Engine(fakeContext(), {});
  const dir = engine.ensureArchiveDir("sess-write");
  const file = join(dir, "owner");
  assert.equal(readFileSync(file, "utf8"), `${process.pid}\n`);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  utimesSync(file, 1000, 1000);
  engine.ensureArchiveDir("sess-write");
  assert.equal(statSync(file).mtimeMs, 1000_000, "same pid: not rewritten");
  for (const other of [String(DEAD), "", "12x"]) {
    writeFileSync(file, other);
    engine.ensureArchiveDir("sess-write");
    assert.equal(readFileSync(file, "utf8"), `${process.pid}\n`);
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), ["owner"], "no temp files");
});

test("owner: a rename that keeps failing falls back to writing in place", () => {
  const engine = new Engine(fakeContext(), {});
  const file = join(engine.ensureArchiveDir("sess-fallback"), "owner");
  writeFileSync(file, String(DEAD));
  const real = fs.renameSync;
  let tries = 0;
  fs.renameSync = () => {
    tries += 1;
    throw Object.assign(new Error("EPERM"), { code: "EPERM" });
  };
  syncBuiltinESMExports();
  try {
    engine.ensureArchiveDir("sess-fallback");
  } finally {
    fs.renameSync = real;
    syncBuiltinESMExports();
  }
  assert.ok(tries > 1, "the rename was retried");
  assert.equal(readFileSync(file, "utf8"), `${process.pid}\n`);
  assert.deepEqual(fs.readdirSync(join(file, "..")).sort(), ["owner"], "no temp files");
});
