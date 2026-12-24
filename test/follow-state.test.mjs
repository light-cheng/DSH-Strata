// Follow-delete's state (.follow-state.json, missing.json, the notes for what
// could not be written): nothing another process or a held file does to it
// makes an archive go early.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { followDeletedSessions, recordSessionSource, resetFollowState } from "../lib/follow.js";
import { stateDir } from "../lib/state.js";
import { shadowFileBody } from "../shadow.js";

const root = mkdtempSync(join(tmpdir(), "strata-follow-state-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 1);
let n = 0;

async function world(...ids) {
  resetFollowState();
  const base = join(root, `w${++n}`);
  const sessions = join(base, "sessions");
  const archiveRoot = join(base, "archive");
  const log = (id) => join(sessions, "proj", id, "session.v3.jsonl");
  const w = {
    base,
    archiveRoot,
    dir: (id) => join(archiveRoot, id),
    up(id) {
      mkdirSync(dirname(log(id)), { recursive: true });
      writeFileSync(log(id), "{}\n");
    },
    down: (id) => rmSync(dirname(log(id)), { recursive: true, force: true }),
    onStat: () => {},
    ctx: { sessionPersistence: { config: { root: sessions }, stat: async (id) => {
      const found = existsSync(log(id)) ? { location: { kind: "jsonl", path: log(id) } } : undefined;
      w.onStat(id);
      return found;
    } } },
    look: (now, at = archiveRoot) => followDeletedSessions(w.ctx, at, { now }),
    state: () => JSON.parse(readFileSync(join(archiveRoot, ".follow-state.json"), "utf8")),
  };
  for (const id of ["stay", ...ids]) {
    w.up(id);
    mkdirSync(w.dir(id), { recursive: true });
    writeFileSync(join(w.dir(id), "cut-1-0123abcd.txt"), shadowFileBody(id, "original"));
    await recordSessionSource(w.ctx, id, w.dir(id));
  }
  return w;
}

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

test("a cancellation another process could only leave a note of, during the look: nothing is deleted", async () => {
  const w = await world("gone");
  w.down("gone");
  await w.look(T0);
  w.onStat = (id) => {
    if (id === "gone") mkdirSync(join(w.archiveRoot, ".follow-lost-00000000-cancel-0123abcd"), { recursive: true });
  };
  assert.equal((await w.look(T0 + 25 * HOUR)).deleted, 0);
  w.onStat = () => {};
  assert.equal((await w.look(T0 + 50 * HOUR)).deleted, 0, "and the old time is not used after it");
  assert.equal((await w.look(T0 + 120 * HOUR)).deleted, 0);
  for (let hour = 144; hour < 216; hour += 12) await w.look(T0 + hour * HOUR);
  assert.equal((await w.look(T0 + 220 * HOUR)).deleted, 1, "7 days: how it began is not known");
});

test("the folder of the notes cannot be listed: the look does not count", async () => {
  const w = await world("gone");
  w.down("gone");
  await w.look(T0);
  mkdirSync(stateDir(), { recursive: true });
  const report = await withFs({ readdirSync: (real) => (dir, ...rest) => {
    if (String(dir) === stateDir()) throw failure("EIO");
    return real(dir, ...rest);
  } }, () => w.look(T0 + 25 * HOUR));
  assert.equal(report.deleted, 0);
  assert.ok(existsSync(w.dir("gone")));
});

test("an archive root reached by a link: a lost cancellation in the state folder is found", { skip: process.platform === "win32" && "links need rights there" }, async () => {
  const w = await world("gone");
  w.down("gone");
  await w.look(T0);
  // Back, seen by the link's process, which can write nothing but the note in the state folder.
  const notes = () => readdirSync(stateDir()).filter((name) => /^\.follow-lost-.*-cancel-/.test(name));
  const before = notes();
  const link = join(w.base, "link");
  symlinkSync(w.archiveRoot, link);
  w.up("gone");
  const refuse = (real) => (path, ...rest) => {
    if (String(path).startsWith(w.base)) throw failure("EROFS");
    return real(path, ...rest);
  };
  await withFs({ openSync: (real) => (path, flags, ...rest) => (flags && flags !== "r" ? refuse(real)(path, flags, ...rest) : real(path, flags, ...rest)), writeFileSync: refuse, unlinkSync: refuse, mkdirSync: refuse, renameSync: refuse, linkSync: refuse }, async () => {
    await recordSessionSource(w.ctx, "gone", join(link, "gone"));
  });
  assert.equal(notes().length, before.length + 1);
  w.down("gone");
  resetFollowState();
  await recordSessionSource(w.ctx, "stay", w.dir("stay"));
  assert.equal((await w.look(T0 + 25 * HOUR)).deleted, 0);
  assert.deepEqual(notes(), before);
});

test("a mass wait that must start over but cannot be written: the old time is not used", async () => {
  const w = await world("g1", "g2");
  for (const id of ["g1", "g2"]) w.down(id);
  for (let hour = 0; hour <= 167; hour += 1) if (hour % 12 === 0 || hour === 167) await w.look(T0 + hour * HOUR);
  // Whose it is cannot be told: the wait starts over, but missing.json is held.
  writeFileSync(join(w.dir("g1"), "owner"), "not a pid");
  const held = join(w.dir("g1"), "missing.json");
  await withFs({
    renameSync: (real) => (from, to) => {
      if (String(to) === held) throw failure("EBUSY");
      return real(from, to);
    },
    writeFileSync: (real) => (path, ...rest) => {
      if (String(path) === held) throw failure("EBUSY");
      return real(path, ...rest);
    },
  }, () => w.look(T0 + 167.5 * HOUR));
  rmSync(join(w.dir("g1"), "owner"));
  let at = 168;
  for (; at < 168 + 24 * 6; at += 6) await w.look(T0 + at * HOUR);
  assert.ok(existsSync(w.dir("g1")), "6 days later it is still there");
  for (; at < 168 + 24 * 8; at += 6) await w.look(T0 + at * HOUR);
  assert.equal(existsSync(w.dir("g1")), false);
});

test("a look of a process that exits while it is judged is dropped only with a new epoch", async () => {
  const w = await world("gone");
  w.down("gone");
  await w.look(T0);
  const state = w.state();
  const PID = 999_999_998;
  writeFileSync(join(w.archiveRoot, ".follow-state.json"), JSON.stringify({ ...state, open: { abc: { pid: PID, at: Date.now() } } }));
  const kill = process.kill;
  let asked = 0;
  process.kill = (pid, signal) => {
    if (pid !== PID) return kill.call(process, pid, signal);
    asked += 1;
    if (asked > 1) throw failure("ESRCH");
    return true;
  };
  try {
    await w.look(T0 + HOUR);
  } finally {
    process.kill = kill;
  }
  const now = w.state();
  assert.ok("abc" in now.open || now.epoch !== state.epoch);
});

test("a new file older than what is there is seen as use", async () => {
  const w = await world("gone");
  utimesSync(join(w.dir("gone"), "cut-1-0123abcd.txt"), 4e9, 4e9); // from a clock that was wrong
  w.down("gone");
  await w.look(T0);
  await w.look(T0 + 23 * HOUR);
  writeFileSync(join(w.dir("gone"), "cut-2-0123abcd.txt"), shadowFileBody("gone", "written by 0.5.5"));
  assert.equal((await w.look(T0 + 25 * HOUR)).deleted, 0);
  await w.look(T0 + 48 * HOUR);
  assert.equal((await w.look(T0 + 50 * HOUR)).deleted, 1);
});

test("looks of several processes at once: no two get the same number, and no save is lost", { timeout: 60_000 }, async () => {
  const w = await world("back");
  const before = existsSync(join(w.archiveRoot, ".follow-state.json")) ? w.state().seq : 0;
  const counts = await Promise.all([1, 2, 3, 4].map(() => new Promise((resolve, reject) => {
    const child = fork(fileURLToPath(new URL("./fixtures/follow-looks.fixture.mjs", import.meta.url)), [w.archiveRoot, w.ctx.sessionPersistence.config.root, "25"], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    let got;
    child.once("message", (count) => { got = count; });
    child.once("error", reject);
    child.once("exit", (code) => (got === undefined ? reject(new Error(`exit ${code}`)) : resolve(got)));
  })));
  const { seq, open } = w.state();
  assert.equal(seq - before, counts.reduce((a, b) => a + b, 0));
  assert.deepEqual(open, {});
  assert.deepEqual(readdirSync(w.archiveRoot).filter((name) => basename(name).includes(".lock")), []);
});
