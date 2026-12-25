// Follow-delete's own records (source.json, missing.json, .follow-state.json) are replaced whole. When the replace fails, whatever kept
// an archive safe with in-place writes still does.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { shadowFileBody } from "../shadow.js";
import { createWhole } from "../lib/atomic.js";
import { claimSourceFolder, followDeletedSessions, readSource, recordSessionSource, resetFollowState } from "../lib/follow.js";

const root = mkdtempSync(join(tmpdir(), "strata-follow-atomic-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 1);
const RECORD = /^(?:source\.json|missing\.json|\.follow-state\.json)$/;
const failure = (code) => Object.assign(new Error(code), { code });
const original = (id) => shadowFileBody(id, "original");
let n = 0;

function world() {
  const base = join(root, `w${++n}`);
  const sessions = join(base, "sessions");
  const archiveRoot = join(base, "archive");
  const log = (id) => join(sessions, "proj", id, "session.v3.jsonl");
  const w = {
    archiveRoot,
    root: sessions,
    dir: (id) => join(archiveRoot, id),
    up: (id) => {
      mkdirSync(join(log(id), ".."), { recursive: true });
      writeFileSync(log(id), "{}\n");
    },
    down: (id) => rmSync(join(log(id), ".."), { recursive: true, force: true }),
    ctx: { sessionPersistence: { config: { root: sessions }, stat: async (id) => (existsSync(log(id)) ? { location: { kind: "jsonl", path: log(id) } } : undefined) } },
    look: (now) => followDeletedSessions(w.ctx, archiveRoot, { now }),
    text: (id) => join(archiveRoot, id, "cut-1-0123abcd.txt"),
    json: (...path) => JSON.parse(readFileSync(join(archiveRoot, ...path), "utf8")),
    async add(id) {
      w.up(id);
      mkdirSync(w.dir(id), { recursive: true });
      writeFileSync(w.text(id), original(id));
      return recordSessionSource(w.ctx, id, w.dir(id));
    },
  };
  mkdirSync(archiveRoot, { recursive: true });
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
const refuseRename = { renameSync: () => () => {
  throw failure("EBUSY");
} };
/** Nothing can be written: no temp file, no write in place. */
const noWrites = {
  openSync: () => () => {
    throw failure("ENOSPC");
  },
  writeFileSync: () => () => {
    throw failure("ENOSPC");
  },
};
/** missing.json cannot be removed. */
const heldTimer = { unlinkSync: (real) => (path) => {
  if (basename(String(path)) === "missing.json" && existsSync(path)) throw failure("EBUSY");
  return real(path);
} };
const temps = (w) => fs.readdirSync(w.archiveRoot, { recursive: true }).filter((name) => String(name).includes(".tmp-"));

/** Every kind of record once: claim, source, conflict, look number, timer, cancellation. */
async function everyRecord(w) {
  await w.add("stay");
  await w.add("gone");
  await w.add("twice");
  claimSourceFolder("twice", w.dir("twice"), join(w.root, "..", "elsewhere"));
  w.down("gone");
  await w.look(T0);
  const timer = w.json("gone", "missing.json");
  w.up("gone");
  await withFs(heldTimer, () => w.look(T0 + HOUR));
  return timer;
}

function checkRecords(w, timer) {
  assert.equal(w.json("stay", "source.json").sessionId, "stay");
  assert.deepEqual(w.json("twice", "source.json"), { v: 1, conflict: true });
  assert.equal(timer.since, T0);
  const state = w.json(".follow-state.json");
  assert.equal(state.seq, 2);
  assert.equal(state.folders.gone.cancel, 2);
  assert.deepEqual(temps(w), []);
}

test("no record is ever written in place while it can be replaced", async () => {
  const w = world();
  const inPlace = [];
  const replaced = new Set();
  const created = [];
  const timer = await withFs({
    writeFileSync: (real) => (path, ...rest) => {
      if (typeof path === "string" && RECORD.test(basename(path))) inPlace.push(basename(path));
      return real(path, ...rest);
    },
    linkSync: (real) => (from, to) => {
      if (!String(to).endsWith(".lock")) created.push(basename(to));
      return real(from, to);
    },
    renameSync: (real) => (from, to) => {
      replaced.add(basename(to));
      return real(from, to);
    },
  }, () => everyRecord(w));
  checkRecords(w, timer);
  assert.deepEqual(inPlace, []);
  assert.deepEqual([...replaced].sort(), [".follow-state.json", "missing.json", "source.json"]);
  assert.deepEqual(created, ["source.json", "source.json", "source.json"], "one claim per folder");
});

test("replace refused: claims, conflicts, look numbers, timers and cancellations are written in place", async () => {
  const w = world();
  await w.add("stay");
  await w.add("gone");
  await w.add("twice");
  await withFs(refuseRename, async () => {
    mkdirSync(w.dir("new"));
    assert.equal(claimSourceFolder("new", w.dir("new"), w.root), "ok");
    claimSourceFolder("twice", w.dir("twice"), join(w.root, "..", "elsewhere"));
    w.down("gone");
    await w.look(T0);
  });
  assert.deepEqual(w.json("new", "source.json"), { v: 1, sessionId: "new", root: w.root, pending: true, recordedAt: w.json("new", "source.json").recordedAt });
  const timer = w.json("gone", "missing.json");
  w.up("gone");
  await withFs({ ...refuseRename, ...heldTimer }, () => w.look(T0 + HOUR));
  checkRecords(w, timer);
  assert.equal(readSource(w.dir("twice")), null, "a conflict that cannot be replaced is still never followed");
});

test("replace refused for the full source: the claim stays, is not followed, and a later save records it", async () => {
  const w = world();
  const out = await withFs(refuseRename, () => w.add("sess"));
  assert.equal(out.written, false);
  assert.deepEqual(w.json("sess", "source.json"), { v: 1, sessionId: "sess", root: w.root, pending: true, recordedAt: w.json("sess", "source.json").recordedAt });
  assert.equal(readSource(w.dir("sess")), null);
  assert.deepEqual(temps(w), []);
  assert.equal((await recordSessionSource(w.ctx, "sess", w.dir("sess"))).written, true);
  assert.equal(readSource(w.dir("sess")).sessionId, "sess");
});

test("replace refused for a failed look: the time across it still does not count, also after a restart", async () => {
  const w = world();
  await w.add("stay");
  await w.add("gone");
  w.down("gone");
  await w.look(T0);
  const stat = w.ctx.sessionPersistence.stat;
  w.ctx.sessionPersistence.stat = async () => {
    throw failure("EIO");
  };
  assert.equal((await withFs(refuseRename, () => w.look(T0 + 12 * HOUR))).kept, "io-error");
  w.ctx.sessionPersistence.stat = stat;
  resetFollowState();
  await recordSessionSource(w.ctx, "stay", w.dir("stay"));
  await w.look(T0 + 25 * HOUR);
  assert.equal(w.json("gone", "missing.json").accrued, 0);
  assert.ok(existsSync(w.text("gone")));
});

test("nothing can be written: the look does not count, and an archive whose cancellation is lost is never deleted here", async () => {
  const w = world();
  await w.add("stay");
  await w.add("gone");
  w.down("gone");
  await w.look(T0);
  await w.look(T0 + 23 * HOUR);
  const before = w.json("gone", "missing.json");
  assert.equal((await withFs(noWrites, () => w.look(T0 + 25 * HOUR))).kept, "state-unwritable");
  assert.ok(existsSync(w.text("gone")));
  assert.deepEqual(w.json("gone", "missing.json"), before);
  // Back on disk while neither the timer nor the state file can be touched.
  w.up("gone");
  await withFs({ ...noWrites, ...heldTimer }, () => recordSessionSource(w.ctx, "gone", w.dir("gone")));
  assert.equal(w.json(".follow-state.json").folders.gone?.cancel, undefined);
  w.down("gone");
  await w.look(T0 + 26 * HOUR);
  await w.look(T0 + 50 * HOUR);
  assert.ok(existsSync(w.text("gone")), "never deleted by this process");
  assert.deepEqual(temps(w), []);
});

test("temp files of killed writers neither count as archive files left nor keep the folder", async () => {
  const w = world();
  await w.add("stay");
  await w.add("gone");
  w.down("gone");
  for (const name of ["source.json", "missing.json", "owner", "cards.json"]) writeFileSync(join(w.dir("gone"), `${name}.tmp-999999999-0123abcd`), "{");
  await w.look(T0);
  const report = await w.look(T0 + 25 * HOUR);
  assert.equal(report.deleted, 1);
  assert.deepEqual(readdirSync(w.archiveRoot).sort(), [".follow-state.json", "stay"]);
});

test("temp files and an index backup are not content for the 20% threshold", async () => {
  const w = world();
  for (let i = 0; i < 9; i += 1) await w.add(`stay${i}`);
  await w.add("a");
  await w.add("b");
  for (let i = 0; i < 6; i += 1) {
    await w.add(`husk${i}`);
    rmSync(w.text(`husk${i}`));
    writeFileSync(join(w.dir(`husk${i}`), "cards.json.tmp-999999999-0123abcd"), "{");
    writeFileSync(join(w.dir(`husk${i}`), "cut-1-0123abcd.txt.tmp-999999999-0123abcd"), "x");
    writeFileSync(join(w.dir(`husk${i}`), "cards.json.bad"), "{");
  }
  w.down("a");
  w.down("b");
  w.down("husk0");
  w.down("husk1");
  const report = await w.look(T0);
  assert.equal(report.followed, 11, "9 kept and 2 gone; husks are not counted");
  assert.equal(w.json("a", "missing.json").mass, false, "2 of 11 is under 20%, and only 2 with content are gone");
  assert.equal(report.blocked, false);
});

// ------------------------------------------------------------------ changed at the moment of the delete

for (const [name, change] of Object.entries({
  "the session file is back": (w) => w.up("gone"),
  "the session was written to by a process that has exited": (w, aside) => writeFileSync(join(aside, "cut-2-0123abcd.txt"), original("gone")),
  "another process recorded a cancellation": (w) => {
    const state = w.json(".follow-state.json");
    state.folders.gone = { ...state.folders.gone, cancel: state.seq };
    writeFileSync(join(w.archiveRoot, ".follow-state.json"), JSON.stringify(state));
  },
})) {
  test(`with the folder aside, ${name}: kept, and the wait starts over`, async () => {
    const w = world();
    await w.add("stay");
    await w.add("gone");
    w.down("gone");
    await w.look(T0);
    let done = false;
    const report = await withFs({ renameSync: (real) => (from, to) => {
      real(from, to);
      if (!done && basename(String(to)).startsWith(".purge-")) {
        done = true;
        change(w, String(to));
      }
    } }, () => w.look(T0 + 25 * HOUR));
    assert.ok(done, "the delete had begun");
    assert.equal(report.deleted, 0);
    assert.equal(readFileSync(w.text("gone"), "utf8"), original("gone"));
    w.down("gone");
    await w.look(T0 + 26 * HOUR);
    assert.equal((await w.look(T0 + 48 * HOUR)).deleted, 0, "nothing counted before the delete that was called off");
    assert.equal((await w.look(T0 + 51 * HOUR)).deleted, 1);
  });
}

// ------------------------------------------------------------------ a cancelled timer never comes back

/** `gone` went missing (`hours` counted), came back while missing.json could not be removed, and is gone again. */
async function cancelled(hours) {
  const w = world();
  await w.add("stay");
  await w.add("gone");
  w.down("gone");
  await w.look(T0);
  if (hours < 24) await w.look(T0 + hours * HOUR);
  else {
    // Due, but the archive file cannot be removed: the timer stays, past its time.
    await withFs({ unlinkSync: (real) => (path) => {
      if (basename(String(path)) === basename(w.text("gone"))) throw failure("EBUSY");
      return real(path);
    } }, () => w.look(T0 + hours * HOUR));
  }
  assert.equal(w.json("gone", "missing.json").accrued, hours * HOUR);
  w.up("gone");
  await withFs(heldTimer, () => recordSessionSource(w.ctx, "gone", w.dir("gone")));
  assert.ok(existsSync(join(w.dir("gone"), "missing.json")));
  assert.equal(typeof w.json(".follow-state.json").folders.gone.cancel, "number");
  w.down("gone");
  return w;
}

const DAMAGE = {
  "is intact": () => {},
  "is empty": (file) => writeFileSync(file, ""),
  "is cut off": (file) => writeFileSync(file, readFileSync(file, "utf8").slice(0, 40)),
  "is from an older format": (file) => writeFileSync(file, JSON.stringify({ v: 1, seq: 9, invalidSeq: 0 })),
  "is gone": (file) => rmSync(file),
};
for (const hours of [23, 25]) {
  for (const [name, damage] of Object.entries(DAMAGE)) {
    for (const restart of [false, true]) {
      test(`cancelled at ${hours} h, the state file ${name}${restart ? ", after a restart" : ""}: the old time is not used`, async () => {
        const w = await cancelled(hours);
        damage(join(w.archiveRoot, ".follow-state.json"));
        if (restart) resetFollowState();
        for (const at of [30, 32, 53]) {
          await w.look(T0 + at * HOUR);
          assert.ok(existsSync(w.text("gone")), `${at - 30} h into the second absence`);
        }
      });
    }
  }
}

test("an empty .follow-cancel file from a development version changes nothing", async () => {
  const w = await cancelled(23);
  writeFileSync(join(w.archiveRoot, ".follow-cancel-gone"), "");
  await w.look(T0 + 30 * HOUR);
  await w.look(T0 + 53 * HOUR);
  assert.ok(existsSync(w.text("gone")));
});

// ------------------------------------------------------------------ a restart after nothing could be recorded

/** The state file and the timer are held by another program; anything else can be written. */
const heldRecords = {
  ...heldTimer,
  renameSync: (real) => (from, to) => {
    if (basename(String(to)) === ".follow-state.json") throw failure("EBUSY");
    return real(from, to);
  },
  writeFileSync: (real) => (path, ...rest) => {
    if (basename(String(path)) === ".follow-state.json") throw failure("EBUSY");
    return real(path, ...rest);
  },
};
/** The archive folder's disk takes nothing at all. */
const deadDisk = (w) => {
  const refuse = (real) => (path, ...rest) => {
    if (String(path).startsWith(w.archiveRoot)) throw failure("EROFS");
    return real(path, ...rest);
  };
  return { unlinkSync: refuse, renameSync: refuse, linkSync: refuse, writeFileSync: refuse, mkdirSync: refuse, openSync: (real) => (path, flags, ...rest) => {
    if (String(path).startsWith(w.archiveRoot) && flags !== "r") throw failure("EROFS");
    return real(path, flags, ...rest);
  } };
};
async function restart(w) {
  resetFollowState();
  await recordSessionSource(w.ctx, "stay", w.dir("stay"));
}
/** 23 h counted for `gone`, one hour short of the delete. */
async function almostDue(id = "gone") {
  const w = world();
  await w.add("stay");
  await w.add(id);
  w.down(id);
  await w.look(T0);
  await w.look(T0 + 23 * HOUR);
  return w;
}
/** Gone again from hour 30: kept for a whole new wait, and deleted after it. */
async function wholeNewWait(w, { days = 7, id = "gone" } = {}) {
  await w.look(T0 + 30 * HOUR);
  const end = 30 + days * 24;
  for (let at = 36; at < end; at += 6) {
    await w.look(T0 + at * HOUR);
    assert.ok(existsSync(w.text(id)), `${at - 30} h into the second absence`);
  }
  await w.look(T0 + end * HOUR);
  assert.equal(existsSync(w.text(id)), false, "the new timer does finish");
  assert.deepEqual(readdirSync(w.archiveRoot).filter((name) => name.startsWith(".follow-lost")), []);
}

for (const [name, patch] of [["both records are held", () => heldRecords], ["the archive disk is read-only", deadDisk]]) {
  test(`${name}: a cancellation outside a look survives a restart`, async () => {
    const w = await almostDue();
    w.up("gone");
    await withFs(patch(w), () => recordSessionSource(w.ctx, "gone", w.dir("gone")));
    w.down("gone");
    await restart(w);
    await wholeNewWait(w);
  });

  test(`${name} during a look: a cancellation survives a restart`, async () => {
    const w = await almostDue();
    w.up("gone");
    // Held from the middle of the look on: its number is already written.
    const real = {};
    const report = await withFs({ renameSync: (rename) => (from, to) => {
      rename(from, to);
      if (real.renameSync || basename(String(to)) !== ".follow-state.json") return;
      for (const [key, make] of Object.entries(patch(w))) {
        real[key] = fs[key];
        fs[key] = make(real[key]);
      }
      syncBuiltinESMExports();
    } }, async () => {
      try {
        return await w.look(T0 + 24 * HOUR);
      } finally {
        Object.assign(fs, real);
        syncBuiltinESMExports();
      }
    });
    assert.equal(report.kept, "cancel-unwritable");
    assert.equal(report.deleted, 0);
    w.down("gone");
    await restart(w);
    await wholeNewWait(w);
  });
}

test("a look that was cut off: old timers start over on 7 days", async () => {
  const w = await almostDue();
  const state = w.json(".follow-state.json");
  assert.deepEqual(state.open, {}, "a finished look leaves nothing open");
  writeFileSync(join(w.archiveRoot, ".follow-state.json"), JSON.stringify({ ...state, seq: state.seq + 1, open: { abc: { pid: 999_999_999, at: Date.now() - 60_000 } } }));
  await restart(w);
  await wholeNewWait(w);
});

test("a look another running process is in the middle of changes nothing", async () => {
  const w = await almostDue();
  const state = w.json(".follow-state.json");
  const entry = { pid: process.ppid, at: Date.now() - 60_000 };
  writeFileSync(join(w.archiveRoot, ".follow-state.json"), JSON.stringify({ ...state, open: { abc: entry } }));
  await w.look(T0 + 25 * HOUR);
  assert.equal(existsSync(w.text("gone")), false);
  assert.deepEqual(w.json(".follow-state.json").open, { abc: entry }, "its entry is its own to close");
});

test("a failed look that could not be recorded: the time across it does not count after a restart", async () => {
  const w = world();
  await w.add("stay");
  await w.add("gone");
  w.down("gone");
  await w.look(T0);
  await withFs(heldRecords, () => w.look(T0 + 12 * HOUR));
  await restart(w);
  await w.look(T0 + 25 * HOUR);
  assert.equal(w.json("gone", "missing.json").accrued, 0);
  assert.ok(existsSync(w.text("gone")));
});

/** The state file of `almostDue`, with a look by `entry` left open. */
function leaveOpen(w, entry) {
  const state = w.json(".follow-state.json");
  writeFileSync(join(w.archiveRoot, ".follow-state.json"), JSON.stringify({ ...state, seq: state.seq + 1, open: { abc: entry } }));
  return state;
}

test("a cut-off look is still known after a save that is no look", async (t) => {
  const crashed = () => ({ pid: 999_999_999, at: Date.now() - 60_000 });
  await t.test("no session service", async () => {
    const w = await almostDue();
    const state = leaveOpen(w, crashed());
    const [home, profile] = Object.keys(state.profiles)[0].split("\0");
    resetFollowState();
    const report = await followDeletedSessions({ get: () => undefined }, w.archiveRoot, { now: T0 + 24 * HOUR, env: { DSH_HOME: home }, profile, serviceRetries: 0 });
    assert.equal(report.reason, "service-unavailable");
    await restart(w);
    await wholeNewWait(w);
  });
  await t.test("a cancellation of another session that had to go into the state file", async () => {
    const w = await almostDue();
    writeFileSync(join(w.dir("stay"), "missing.json"), "{}");
    leaveOpen(w, crashed());
    resetFollowState();
    await withFs(heldTimer, () => recordSessionSource(w.ctx, "stay", w.dir("stay")));
    assert.ok(w.json(".follow-state.json").folders.stay.cancel, "it was saved");
    await wholeNewWait(w);
  });
});

test("a look left open by a pid that runs, but not since a time that can be: cut off", async (t) => {
  for (const [name, entry] of [
    ["two hours ago", () => ({ pid: process.ppid, at: Date.now() - 2 * HOUR })],
    ["in the future", () => ({ pid: process.ppid, at: Date.now() + HOUR })],
    ["no time", () => ({ pid: process.ppid })],
    ["only a pid", () => process.ppid],
  ]) {
    await t.test(name, async () => {
      const w = await almostDue();
      leaveOpen(w, entry());
      await restart(w);
      await wholeNewWait(w);
    });
  }
});

test("another process's look is cut off between this look's start and its delete: kept", async () => {
  const w = await almostDue();
  const stat = w.ctx.sessionPersistence.stat;
  let calls = 0;
  w.ctx.sessionPersistence.stat = async (id) => {
    if (id === "gone" && ++calls === 2) leaveOpen(w, { pid: 999_999_999, at: Date.now() - 1000 });
    return stat(id);
  };
  assert.equal((await w.look(T0 + 24 * HOUR)).deleted, 0);
  assert.equal(calls, 2);
  w.ctx.sessionPersistence.stat = stat;
  await wholeNewWait(w);
});

/** Four sessions gone at once at T0; three are back at hour 12. g1 waits on 7 days. */
async function massOfOne() {
  const w = world();
  const all = ["g1", "g2", "g3", "g4"];
  for (const id of ["stay", ...all]) await w.add(id);
  for (const id of all) w.down(id);
  await w.look(T0);
  await w.look(T0 + 6 * HOUR);
  for (const id of all.slice(1)) w.up(id);
  await w.look(T0 + 12 * HOUR);
  assert.equal(w.json("g1", "missing.json").mass, true);
  return w;
}
async function goneAfter(w, from) {
  let at = from;
  for (; at < from + 400 && existsSync(w.text("g1")); at += 6) await w.look(T0 + at * HOUR);
  return at - 6;
}

test("a mass disappearance stays on 7 days until the session is back", async (t) => {
  await t.test("a file in the archive is touched", async () => {
    const w = await massOfOne();
    const later = Date.now() / 1000 + 5;
    fs.utimesSync(w.text("g1"), later, later);
    assert.equal(await goneAfter(w, 18), 18 + 7 * 24);
  });
  await t.test("owner cannot be read for one look", async () => {
    const w = await massOfOne();
    const owner = join(w.dir("g1"), "owner");
    await withFs({ readFileSync: (real) => (path, ...rest) => {
      if (String(path) === owner) throw failure("EACCES");
      return real(path, ...rest);
    } }, () => w.look(T0 + 18 * HOUR));
    assert.equal(await goneAfter(w, 24), 18 + 7 * 24);
  });
  await t.test("the state file changes during the delete", async () => {
    const w = await massOfOne();
    for (let at = 18; at < 168; at += 6) await w.look(T0 + at * HOUR);
    let hit = false;
    await withFs({ renameSync: (real) => (from, to) => {
      if (!hit && String(from) === w.dir("g1")) {
        hit = true;
        const state = w.json(".follow-state.json");
        fs.writeFileSync(join(w.archiveRoot, ".follow-state.json"), JSON.stringify({ ...state, profiles: { ...state.profiles, other: "/elsewhere" } }));
      }
      return real(from, to);
    } }, () => w.look(T0 + 168 * HOUR));
    assert.ok(hit && existsSync(w.text("g1")));
    assert.equal(await goneAfter(w, 174), 168 + 7 * 24);
  });
  await t.test("another process sees it back during the delete: its cancellation stands", async () => {
    const w = await massOfOne();
    for (let at = 18; at < 168; at += 6) await w.look(T0 + at * HOUR);
    let hit = false;
    await withFs({ renameSync: (real) => (from, to) => {
      if (!hit && String(from) === w.dir("g1")) {
        hit = true;
        const state = w.json(".follow-state.json");
        fs.writeFileSync(join(w.archiveRoot, ".follow-state.json"), JSON.stringify({ ...state, profiles: { ...state.profiles, other: "/elsewhere" } }));
        real(from, to);
        return rmSync(join(String(to), "missing.json"));
      }
      return real(from, to);
    } }, () => w.look(T0 + 168 * HOUR));
    assert.ok(hit && existsSync(w.text("g1")));
    assert.equal(await goneAfter(w, 174), 174 + 24);
  });
  await t.test("back once: the next absence is a new one, on 24 hours", async () => {
    const w = await massOfOne();
    w.up("g1");
    await w.look(T0 + 18 * HOUR);
    w.down("g1");
    assert.equal(await goneAfter(w, 24), 48);
  });
});

test("written to since the timer started, by a process that cancels nothing (0.5.5): the wait starts over", async () => {
  const write = async (id) => {
    const w = await almostDue(id);
    const file = join(w.dir(id), "cut-2-0123abcd.txt");
    writeFileSync(file, `# strata-session ${id}\noriginal`); // its first line says no more than the letters
    fs.utimesSync(file, Date.now() / 1000 + 5, Date.now() / 1000 + 5);
    return w;
  };
  const id = "session-0b5c2f0e-3a61-4d7e-9c55-0f6a1b2c3d4e";
  await wholeNewWait(await write(id), { days: 1, id });
  // Another id may have left it under a name somebody chose: not followed any more.
  const w = await write("gone");
  for (let at = 30; at <= 30 + 24 * 9; at += 6) await w.look(T0 + at * HOUR);
  assert.ok(existsSync(w.text("gone")));
});

test("DSH run only for a moment each day: the timer finishes all the same", async () => {
  const w = world();
  await w.add("stay");
  await w.add("gone");
  w.down("gone");
  for (const day of [0, 1]) {
    await restart(w);
    await w.look(T0 + day * 24 * HOUR);
  }
  assert.equal(existsSync(w.text("gone")), false);
});

// ------------------------------------------------------------------ claims

test("a claim is created only where there is none, with and without hard links", async () => {
  const w = world();
  const noLinks = { linkSync: () => () => {
    throw failure("ENOTSUP");
  } };
  for (const patch of [{}, noLinks]) {
    const file = join(w.archiveRoot, `claim-${++n}`);
    await withFs(patch, () => createWhole(file, "first"));
    assert.equal(readFileSync(file, "utf8"), "first");
    await withFs(patch, () => assert.throws(() => createWhole(file, "second"), { code: "EEXIST" }));
    assert.equal(readFileSync(file, "utf8"), "first");
    // Someone else gets there between our look and our write.
    const id = `race-${n}`;
    const dir = w.dir(id);
    mkdirSync(dir);
    let raced = false;
    await withFs({ ...patch, openSync: (real) => (...args) => {
      if (!raced) {
        raced = true;
        fs.closeSync(real(join(dir, "source.json"), "w"));
        fs.appendFileSync(join(dir, "source.json"), JSON.stringify({ v: 1, sessionId: `r.${id}`, root: w.root, pending: true }));
      }
      return real(...args);
    } }, () => assert.equal(claimSourceFolder(id, dir, w.root), "other"));
    assert.equal(w.json(id, "source.json").sessionId, `r.${id}`, "left as it is");
  }
  assert.deepEqual(temps(w), []);
});

test("the engine takes its own replaced source.json for its own: claimed and recorded once", async () => {
  const w = world();
  process.env.STRATA_SHADOW_DIR = w.archiveRoot;
  try {
    const { default: Engine } = await import("../index.js");
    const { fakeContext } = await import("./helpers/fake-dsh.mjs");
    const events = [];
    const sessions = { get: () => ({ snapshotEvents: () => events }) };
    const engine = new Engine(fakeContext({ services: { sessions, sessionPersistence: w.ctx.sessionPersistence } }), {});
    const file = join(w.dir("busy"), "source.json");
    let lookups = 0;
    const stat = w.ctx.sessionPersistence.stat;
    w.ctx.sessionPersistence.stat = async (id) => {
      lookups += 1;
      return stat(id);
    };
    const writes = [];
    const count = (real) => (from, to) => {
      if (String(to) === file) writes.push(to);
      return real(from, to);
    };
    const save = async (i) => {
      events.push({ type: "tool/call", data: { callId: `t-${i}`, name: "bash", arguments: "{}" } });
      engine.captureOne({ id: "busy" }, { type: "tool/result", data: { message: { toolCallId: `t-${i}`, content: `text ${i}` }, turn: 1 } });
      engine.ensureArchiveDir("busy");
      await new Promise((r) => setTimeout(r, 2));
    };
    w.up("busy");
    await withFs({ linkSync: count, renameSync: count }, async () => {
      for (let i = 0; i < 20; i += 1) await save(i);
      assert.equal(lookups, 1);
      assert.equal(writes.length, 2, "the claim, then the full source");
      const inode = fs.statSync(file).ino;
      for (let i = 20; i < 30; i += 1) await save(i);
      assert.equal(fs.statSync(file).ino, inode);
      // Taken away by someone else: claimed and recorded again, once.
      rmSync(file);
      for (let i = 30; i < 40; i += 1) await save(i);
      assert.equal(lookups, 2);
      assert.equal(writes.length, 4);
    });
    assert.equal(readSource(w.dir("busy")).sessionId, "busy");
  } finally {
    delete process.env.STRATA_SHADOW_DIR;
  }
});
