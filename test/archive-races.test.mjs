// Two processes at one archive, one step apart: a rename that is refused once,
// a lock that would not go, an older Strata writing in place next to this one,
// a folder that goes between two files. Each other process is played at the
// exact step, so these fail every time or never.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import fs, { closeSync, existsSync, fstatSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { asPid } from "./helpers/pids.mjs";

const base = mkdtempSync(join(tmpdir(), "strata-races-"));
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const A = await import("../lib/archive.js");
const { claimOwner, leftByOldVersion, ownerState } = await import("../lib/owner.js");
const { captureToolResult, rawName } = await import("../raw.js");

// The computer was started an hour ago; a sandbox may not let us ask.
os.uptime = () => 3600;
syncBuiltinESMExports();
const DEAD = 999_999_999;
const HOUR = 3_600_000;
let n = 0;
function world() {
  const root = join(base, `w${++n}`, "archive");
  const dir = join(root, "s");
  mkdirSync(dir, { recursive: true });
  return { root, dir };
}
const card = (i) => ({ seqs: [i], toolCallIds: [] });
const index = (dir) => join(dir, "cards.json");
const put = (dir, cards) => writeFileSync(index(dir), JSON.stringify(cards));
const ids = (dir) => Object.keys(JSON.parse(readFileSync(index(dir), "utf8"))).sort();
const held = (dir) => readdirSync(dir).filter((name) => name.startsWith("cards.json.held-"));

function withFs(patch, fn) {
  const real = Object.fromEntries(Object.keys(patch).map((key) => [key, fs[key]]));
  for (const [key, make] of Object.entries(patch)) fs[key] = make(real[key]);
  syncBuiltinESMExports();
  try {
    return fn();
  } finally {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  }
}
const refused = (code) => Object.assign(new Error(code), { code });
/** Run `step` when this process waits for the `at`th time. */
function whileWaiting(step, fn, at = 1) {
  const real = Atomics.wait;
  let waits = 0;
  Atomics.wait = (...args) => {
    if (++waits === at) step();
    return real(...args);
  };
  try {
    return fn();
  } finally {
    Atomics.wait = real;
  }
}

// ------------------------------------------------------------------ the card index

test("another writer's cards, written while a refused rename waits, are not written over", () => {
  const { dir } = world();
  put(dir, { a: card(1) });
  let tries = 0;
  withFs({ renameSync: (real) => (from, to) => {
    if (to === index(dir) && ++tries === 1) {
      put(dir, { a: card(1), other: card(2) });
      throw refused("EBUSY");
    }
    return real(from, to);
  } }, () => A.recordCard(dir, "mine", card(3)));
  assert.deepEqual(ids(dir), ["a", "mine", "other"]);
});

test("a lock that would not go is let go soon: the next card gets in", () => {
  const { dir } = world();
  let refusals = 0;
  withFs({ unlinkSync: (real) => (path) => {
    if (path === `${index(dir)}.lock` && ++refusals === 1) throw refused("EBUSY");
    return real(path);
  } }, () => A.recordCard(dir, "one", card(1)));
  assert.equal(refusals, 1);
  A.recordCard(dir, "two", card(2));
  assert.deepEqual(ids(dir), ["one", "two"]);
  assert.deepEqual(held(dir), []);
});

test("another process gets the lock too once it can be deleted", async () => {
  const { dir } = world();
  let refusals = 0;
  withFs({ unlinkSync: (real) => (path) => {
    if (path === `${index(dir)}.lock` && ++refusals === 1) throw refused("EPERM");
    return real(path);
  } }, () => A.recordCard(dir, "one", card(1)));
  const end = Date.now() + 5_000;
  while (existsSync(`${index(dir)}.lock`) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(existsSync(`${index(dir)}.lock`), false);
});

for (const [name, stale] of [["the new card too", { a: card(1), d: card(4) }], ["but the new card", { a: card(1), c: card(3), d: card(4) }]]) {
  test(`an older Strata writes a stale index over ours, without ${name}: nothing read is lost`, () => {
    const { dir } = world();
    put(dir, { a: card(1), b: card(2) });
    let done = false;
    withFs({ renameSync: (real) => (from, to) => {
      real(from, to);
      if (done || to !== index(dir)) return;
      done = true;
      put(dir, stale);
    } }, () => A.recordCard(dir, "c", card(3)));
    assert.ok(done);
    assert.deepEqual(ids(dir), ["a", "b", "c", "d"]);
  });
}

/** An older Strata in the middle of writing the index in place. */
function halfWritten(dir, cards) {
  const text = JSON.stringify(cards);
  const fd = openSync(index(dir), "w");
  writeSync(fd, text.slice(0, 20));
  return () => {
    writeSync(fd, text.slice(20));
    closeSync(fd);
  };
}
const THEIRS = { a: card(1), b: card(2), theirs: card(3) };

test("an index an older Strata is still writing is waited for, not taken for a broken one", () => {
  const { dir } = world();
  const finish = halfWritten(dir, THEIRS);
  // Put away too early it would come back as a late backup, to the same cards.
  let away = 0;
  withFs({ renameSync: (real) => (from, to) => {
    if (to === `${index(dir)}.bad`) away += 1;
    return real(from, to);
  } }, () => whileWaiting(finish, () => A.recordCard(dir, "mine", card(4)), 2));
  assert.equal(away, 0);
  assert.deepEqual(ids(dir), ["a", "b", "mine", "theirs"]);
  assert.equal(existsSync(`${index(dir)}.bad`), false);
});

test("an older Strata has the index open when ours takes its place: what it writes into the old one is not lost", { skip: process.platform === "win32" }, () => {
  for (const slow of [false, true]) {
    const { dir } = world();
    put(dir, { a: card(1) });
    let finish;
    const write = () => A.recordCard(dir, "mine", card(4));
    withFs({ renameSync: (real) => (from, to) => {
      if (to === index(dir) && !finish) {
        finish = halfWritten(dir, THEIRS);
        if (!slow) finish();
      }
      return real(from, to);
    } }, () => (slow ? whileWaiting(() => finish(), write) : write()));
    assert.deepEqual(ids(dir), ["a", "b", "mine", "theirs"], slow ? "still writing" : "written");
  }
});

test("an older Strata that never stops writing over ours: what it lost by that waits in a file, and is found", { skip: process.platform === "win32" }, () => {
  const { dir } = world();
  put(dir, { a: card(1) });
  let round = 0;
  withFs({ renameSync: (real) => (from, to) => {
    if (to !== index(dir)) return real(from, to);
    round += 1;
    const finish = halfWritten(dir, { a: card(1), [`into-the-old-one-${round}`]: card(round) });
    real(from, to);
    finish();
    put(dir, { a: card(1), [`stale-${round}`]: card(round) });
  } }, () => A.recordCard(dir, "mine", card(4)));
  assert.ok(round > 1);
  const all = ["a", "mine", ...Array.from({ length: round }, (_, i) => [`into-the-old-one-${i + 1}`, `stale-${i + 1}`]).flat()].sort();
  assert.deepEqual(Object.keys(A.readCardIndex(dir)).sort(), all);
  A.recordCard(dir, "next", card(5));
  assert.deepEqual(ids(dir), [...all, "next"].sort());
  assert.deepEqual(held(dir), []);
});

test("a card an older Strata writes over later comes back with this process's next one", () => {
  const { dir } = world();
  put(dir, { a: card(1) });
  A.recordCard(dir, "one", card(2));
  put(dir, { a: card(1), theirs: card(3) });
  A.recordCard(dir, "two", card(4));
  assert.deepEqual(ids(dir), ["a", "one", "theirs", "two"]);
});

test("reading waits for it too", () => {
  const { dir } = world();
  const finish = halfWritten(dir, THEIRS);
  const cards = whileWaiting(finish, () => A.readCardIndex(dir));
  assert.deepEqual(Object.keys(cards).sort(), ["a", "b", "theirs"]);
});

test("one that is whole only after it was put away as broken comes back with the next card", () => {
  const { dir } = world();
  const finish = halfWritten(dir, THEIRS);
  A.recordCard(dir, "mine", card(4));
  assert.deepEqual(ids(dir), ["mine"]);
  finish();
  assert.deepEqual(Object.keys(A.readCardIndex(dir)).sort(), ["a", "b", "mine", "theirs"], "found before that already");
  A.recordCard(dir, "next", card(5));
  assert.deepEqual(ids(dir), ["a", "b", "mine", "next", "theirs"]);
  assert.equal(existsSync(`${index(dir)}.bad`), false, "nothing broken is left");
});

test("a broken index stays put away, and its session goes on", () => {
  const { dir } = world();
  writeFileSync(index(dir), '{"a":');
  A.recordCard(dir, "one", card(1));
  A.recordCard(dir, "two", card(2));
  assert.deepEqual(ids(dir), ["one", "two"]);
  assert.equal(readFileSync(`${index(dir)}.bad`, "utf8"), '{"a":');
});

// ------------------------------------------------------------------ the owner

/** This process has written there, and has exited since. */
function comeAndGone(dir) {
  rmSync(join(dir, `owner.${process.pid}`));
  if (readFileSync(join(dir, "owner"), "utf8") === `${process.pid}\n`) writeFileSync(join(dir, "owner"), `${DEAD - 1}\n`);
}

for (const [name, text] of [["the mixed pids of two older ones", String(DEAD)], ["an empty one", ""], ["no pid", "junk"]]) {
  test(`an owner that cannot be believed (${name}) still counts after a new writer has come and gone`, () => {
    const { dir } = world();
    writeFileSync(join(dir, "owner"), text);
    claimOwner(dir);
    assert.equal(readFileSync(join(dir, "owner"), "utf8"), `${process.pid}\n`);
    comeAndGone(dir);
    assert.equal(ownerState(dir), "uncertain");
    assert.equal(ownerState(dir, { byHand: true }), "uncertain");
    assert.equal(leftByOldVersion(dir), true);
    // By the same rules as `owner`.
    for (const file of readdirSync(dir)) utimesSync(join(dir, file), 1, 1);
    assert.equal(ownerState(dir), "free");
    A.purgeSessions([{ dir }]);
    assert.equal(existsSync(dir), false, "it goes with the archive");
  });
}

test("a pid written with a line end is believed: nothing is kept of it", () => {
  const { dir } = world();
  writeFileSync(join(dir, "owner"), `${DEAD}\n`);
  claimOwner(dir);
  assert.deepEqual(readdirSync(dir).sort(), ["owner", `owner.${process.pid}`]);
  comeAndGone(dir);
  assert.equal(ownerState(dir), "free");
});

for (const when of ["before", "after"]) {
  test(`an older Strata writes its pid just ${when} ours is put there: it is not forgotten`, () => {
    const { dir } = world();
    writeFileSync(join(dir, "owner"), `${DEAD}\n`);
    withFs({ renameSync: (real) => (from, to) => {
      if (to !== join(dir, "owner")) return real(from, to);
      if (when === "before") writeFileSync(to, String(process.ppid));
      real(from, to);
      if (when === "after") writeFileSync(to, String(process.ppid));
    } }, () => claimOwner(dir));
    comeAndGone(dir);
    assert.equal(ownerState(dir), "elsewhere");
  });
}

// 0.5.5 has emptied `owner`, and writes its pid only after others have claimed
// the folder. Windows can refuse the rename onto a file that is open: ours is
// written in place then, and 0.5.5 writes over it. What that reads as depends
// on the lengths of the pids, so they are given here.
const OURS = 6540;
const LATER = 54_321;
const notOnto = (dir) => ({ renameSync: (real) => (from, to) => {
  if (to === join(dir, "owner")) throw refused("EPERM");
  return real(from, to);
} });
/** What `owner` says and what it comes to, for a third process, once ours has exited. */
function writtenLate(dir, claims, pid, open, claim = (fn) => fn()) {
  const owner = join(dir, "owner");
  writeFileSync(owner, "");
  const file = open(owner);
  asPid(OURS, [pid], () => claim(() => {
    claimOwner(dir);
    for (let i = 1; i < claims; i += 1) {
      writeFileSync(owner, "");
      claimOwner(dir);
    }
  }));
  const fd = file.fd ?? openSync(file.path, "r+");
  const inPlace = fstatSync(fd, { bigint: true }).ino === statSync(owner, { bigint: true }).ino;
  writeSync(fd, String(pid), 0);
  closeSync(fd);
  rmSync(join(dir, `owner.${OURS}`));
  return { inPlace, text: readFileSync(owner, "utf8"), state: asPid(LATER, [pid], () => ownerState(dir)) };
}
/** The file 0.5.5 has open, by another name: an open one could not be renamed over on every system. */
const byName = (owner) => {
  const path = join(owner, "..", "..", "open-in-0.5.5");
  linkSync(owner, path);
  return { path };
};

for (const [length, pid, text, state] of [["shorter", 812, "8120\n", "uncertain"], ["as long", 8123, "8123\n", "elsewhere"], ["longer", 81_234, "81234", "elsewhere"]]) {
  for (const [when, claims] of [["ours is put there", 1], ["others come and go", 6]]) {
    const replaced = { inPlace: false, text: `${OURS}\n`, state: "elsewhere" };
    const written = { inPlace: true, text, state };

    test(`0.5.5 writes its pid, ${length}, into the owner it has emptied after ${when}: replaced, it is not lost`, () => {
      assert.deepEqual(writtenLate(world().dir, claims, pid, byName), replaced);
    });

    test(`0.5.5 writes its pid, ${length}, into the owner it has emptied after ${when}: written in place, it keeps the archive`, () => {
      const { dir } = world();
      assert.deepEqual(writtenLate(dir, claims, pid, byName, (fn) => withFs(notOnto(dir), fn)), written);
    });

    // Whether the rename is refused is up to the system here: either way it is one of the two.
    test(`0.5.5 writes its pid, ${length}, into the owner it has open after ${when}`, () => {
      const out = writtenLate(world().dir, claims, pid, (owner) => ({ fd: openSync(owner, "w") }));
      assert.deepEqual(out, out.inPlace ? written : replaced);
      if (process.platform !== "win32") assert.equal(out.inPlace, false);
    });
  }
}

test("an owner that may not be replaced: what it said is kept beside it", () => {
  const { dir } = world();
  writeFileSync(join(dir, "owner"), String(DEAD));
  withFs(notOnto(dir), () => claimOwner(dir));
  comeAndGone(dir);
  assert.equal(ownerState(dir), "uncertain");
});

test("a folder put back over a new one brings an owner that cannot be believed", () => {
  const { root, dir } = world();
  writeFileSync(join(dir, "owner"), String(DEAD));
  renameSync(dir, join(root, `.purge-${DEAD}-1-0123abcd.s`));
  mkdirSync(dir);
  writeFileSync(join(dir, "owner"), `${DEAD - 1}\n`);
  A.recoverAside(root);
  assert.equal(ownerState(dir), "uncertain");

  // Once claimed, then taken aside and put back.
  claimOwner(dir);
  comeAndGone(dir);
  renameSync(dir, join(root, `.purge-${DEAD}-1-0123abcd.s`));
  mkdirSync(dir);
  A.recoverAside(root);
  assert.equal(ownerState(dir), "uncertain");
});

test("what is kept of an older owner is left out of the totals, and removed once nobody of then can run", () => {
  const { root, dir } = world();
  writeFileSync(join(dir, "owner"), String(DEAD));
  claimOwner(dir);
  assert.equal(A.archiveTotals(root).bytes, `${process.pid}\n`.length);
  const kept = readdirSync(dir).filter((name) => name.startsWith("owner.old-"));
  assert.equal(kept.length, 1);
  A.sweepArchiveTemps(root);
  assert.ok(existsSync(join(dir, kept[0])));
  utimesSync(join(dir, kept[0]), 1, 1);
  A.sweepArchiveTemps(root);
  assert.deepEqual(readdirSync(dir).sort(), ["owner", `owner.${process.pid}`]);
});

const oldOnes = (dir) => readdirSync(dir).filter((name) => name.startsWith("owner.old-")).map((name) => join(dir, name));

const stamp = (file, ms) => utimesSync(file, ms / 1000, ms / 1000);
/** 0.5.5 wrote `text` at the time `ms`, and this version takes over: what it said is kept, with that time. */
function claimOver(dir, text, ms) {
  writeFileSync(join(dir, "owner"), text);
  stamp(join(dir, "owner"), ms);
  claimOwner(dir);
}
/** A whole number of 10 seconds, an hour ago: every file system keeps it as it is. */
const EARLIER = Math.floor((Date.now() - HOUR) / 10_000) * 10_000;

for (const [times, step] of [["each a little later", 100], ["all at the same time, as a coarse clock has it", 0]]) {
  test(`0.5.5 and this version take turns 500 times, ${times}: the older owners kept do not pile up`, () => {
    const { dir } = world();
    const texts = [String(DEAD), String(DEAD - 1), ""];
    const now = Date.now;
    let clock = EARLIER;
    Date.now = () => clock;
    try {
      for (let i = 0; i < 500; i += 1) claimOver(dir, texts[i % 3], (clock += step));
      const said = oldOnes(dir).map((file) => readFileSync(file, "utf8"));
      // Empty ones of the last minute stay: 0.5.5 may be writing into one.
      assert.equal(said.filter((text) => !text).length, 166);
      // At the same time, which of two stays goes by their names: at times both.
      const pids = said.filter(Boolean).sort();
      assert.deepEqual(step ? pids : [...new Set(pids)], [String(DEAD - 1), String(DEAD)]);
      for (const text of texts) claimOver(dir, text, (clock += 120_000));
      assert.deepEqual(oldOnes(dir).map((file) => readFileSync(file, "utf8")).sort(), ["", String(DEAD - 1), String(DEAD)]);
      comeAndGone(dir);
      assert.equal(ownerState(dir), "uncertain");
      assert.equal(leftByOldVersion(dir), true);
    } finally {
      Date.now = now;
    }
  });
}

test("of older owners that say the same the latest stays, and so the archive stays as long", () => {
  const { dir } = world();
  const times = () => oldOnes(dir).map((file) => statSync(file).mtimeMs).sort();
  claimOver(dir, String(DEAD), EARLIER);
  const [first] = oldOnes(dir);
  claimOver(dir, String(DEAD), EARLIER + 10_000);
  assert.deepEqual(times(), [EARLIER + 10_000]);
  assert.equal(existsSync(first), false);
  // A clock put back: the one kept has the later time.
  const [kept] = oldOnes(dir);
  for (let i = 5; i > 0; i -= 1) claimOver(dir, String(DEAD), EARLIER - i * 10_000);
  assert.ok(oldOnes(dir).includes(kept));
  assert.deepEqual(times(), [EARLIER - 10_000, EARLIER + 10_000]);
});

for (const [name, left] of [["00000000", 1], ["ffffffff", 2]]) {
  test(`of two older owners that say the same at the same time the one with the last name stays, and at least one (owner.old-${name} is there)`, () => {
    const { dir } = world();
    const there = join(dir, `owner.old-${name}`);
    writeFileSync(there, String(DEAD));
    stamp(there, EARLIER);
    claimOver(dir, String(DEAD), EARLIER);
    assert.equal(oldOnes(dir).length, left);
    assert.equal(existsSync(there), left === 2);
    comeAndGone(dir);
    assert.equal(ownerState(dir), "uncertain");
    // The next one, a moment later, leaves only itself.
    claimOver(dir, String(DEAD), EARLIER + 10_000);
    assert.deepEqual(oldOnes(dir).map((file) => statSync(file).mtimeMs), [EARLIER + 10_000]);
  });
}

test("written in place each time: one record of it", () => {
  const { dir } = world();
  withFs(notOnto(dir), () => {
    for (let i = 0; i < 4; i += 1) {
      for (const file of oldOnes(dir)) stamp(file, EARLIER); // those before are older, however coarse the clock
      writeFileSync(join(dir, "owner"), String(DEAD));
      claimOwner(dir);
    }
  });
  assert.deepEqual(oldOnes(dir).map((file) => readFileSync(file, "utf8")).sort(), [`${process.pid}\t`, String(DEAD)].sort());
});

// ------------------------------------------------------------------ folders taken aside

test("only a session folder is put back", () => {
  const { root, dir } = world();
  writeFileSync(join(dir, "cut-1-0123abcd.txt"), "text");
  for (const key of ["..", ".", ".state"]) {
    const aside = join(root, `.purge-${DEAD}-1-0123abcd.${key}`);
    mkdirSync(aside);
    writeFileSync(join(aside, "cut-2-0123abcd.txt"), "planted");
  }
  const elsewhere = join(root, "..", "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "notes.txt"), "the user's");
  symlinkSync(elsewhere, join(root, `.purge-${DEAD}-1-0123abcd.s`), "junction");
  writeFileSync(join(root, `.purge-${DEAD}-1-1123abcd.s`), "a file");
  const before = readdirSync(root).sort();
  A.recoverAside(root);
  assert.deepEqual(readdirSync(root).sort(), before);
  assert.deepEqual(readdirSync(join(root, "..")).sort(), ["archive", "elsewhere"]);
  assert.deepEqual(readdirSync(elsewhere), ["notes.txt"]);
  assert.deepEqual(readdirSync(dir), ["cut-1-0123abcd.txt"]);
});

// ------------------------------------------------------------------ raw backups

test("the folder goes between a backup and its record, and another writer saves the same one: it stays", () => {
  const { root, dir } = world();
  const file = join(dir, rawName("call-1"));
  let gone = false;
  const out = withFs({ linkSync: (real) => (path, ...rest) => {
    if (gone || rest[0] !== `${file}.meta.json`) return real(path, ...rest);
    gone = true;
    renameSync(dir, join(root, `.purge-${process.pid}-1-0123abcd.s`));
    try {
      return real(path, ...rest);
    } finally {
      assert.equal(captureToolResult({ dir, toolCallId: "call-1", text: "output" }).ok, true);
      fs.chmodSync(file, 0o640); // tells it from one written anew
    }
  } }, () => captureToolResult({ dir, toolCallId: "call-1", text: "output" }));
  assert.ok(gone);
  assert.equal(out.ok, true);
  assert.equal(readFileSync(file, "utf8"), "output");
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o640);
});

test("a backup whose record cannot be written is taken back, but never another writer's", () => {
  for (const replaced of [false, true]) {
    const { dir } = world();
    const file = join(dir, rawName("call-1"));
    let done = false;
    const refuse = (real) => (...args) => {
      if (!args.slice(0, 2).includes(`${file}.meta.json`)) return real(...args);
      if (replaced && !done) {
        done = true;
        rmSync(file);
        writeFileSync(join(dir, "spare"), ""); // so that the new file gets another inode
        writeFileSync(file, "output");
      }
      throw refused("ENOSPC");
    };
    const out = withFs({ linkSync: refuse, writeFileSync: refuse }, () => captureToolResult({ dir, toolCallId: "call-1", text: "output" }));
    assert.equal(out.ok, false);
    assert.equal(existsSync(file), replaced);
  }
});
