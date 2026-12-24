// The card index while a cleanup takes the session's folder aside and puts it
// back (lib/aside.js, lib/card-index.js): no entry is lost, and no lock stays.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const base = mkdtempSync(join(tmpdir(), "strata-cardaside-"));
const procs = new Set();
after(async () => {
  // A failed test must not leave its writers running, and the folder in use.
  await Promise.all([...procs].map((proc) => new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    proc.once("exit", resolve);
    proc.kill("SIGKILL");
  })));
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const A = await import("../lib/archive.js");
const { deleteFolder } = await import("../lib/aside.js");
const { pause, withLock } = await import("../lib/atomic.js");
const { ownerState } = await import("../lib/owner.js");
const child = fileURLToPath(new URL("./fixtures/atomic/child.fixture.mjs", import.meta.url));

const DEAD = 999_999_999;
let n = 0;
function world() {
  const root = join(base, `w${++n}`);
  const dir = join(root, "s");
  const aside = join(root, `.purge-${DEAD}-1-0123abcd.s`);
  mkdirSync(dir, { recursive: true });
  return { root, dir, aside };
}
const card = (i) => ({ seqs: [i], toolCallIds: [] });
const put = (dir, index) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "cards.json"), typeof index === "string" ? index : JSON.stringify(index));
};
const cards = (dir) => JSON.parse(readFileSync(join(dir, "cards.json"), "utf8"));
const lockOf = (dir) => join(dir, "cards.json.lock");
const asides = (root) => readdirSync(root).filter((name) => name.startsWith(".purge-"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * While `fn` runs, call `swap` once, right after cards.json in `dir` was read
 * and closed (Windows moves no folder with an open file in it).
 */
async function afterRead(dir, swap, fn) {
  let fd;
  let done = false;
  await withFs({
    openSync: (real) => (path, ...rest) => {
      const opened = real(path, ...rest);
      if (!done && path === join(dir, "cards.json")) fd = opened;
      return opened;
    },
    closeSync: (real) => (closed) => {
      real(closed);
      if (done || closed !== fd) return;
      done = true;
      swap();
    },
  }, fn);
  assert.ok(done);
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

test("two processes write cards while the folder is taken aside and put back all the time: none is lost", { timeout: 120_000 }, async (t) => {
  const { root, dir } = world();
  const writers = ["a", "b"].map((key) => {
    const proc = fork(child, ["cards-steady", dir, key], { stdio: "ignore" });
    procs.add(proc);
    const next = () => new Promise((resolve, reject) => {
      proc.once("message", resolve);
      proc.once("exit", () => reject(new Error("writer exited early")));
    });
    return { key, proc, next, gone: new Promise((resolve) => proc.once("exit", resolve)), ready: next() };
  });
  await Promise.all(writers.map((writer) => writer.ready));
  // Put back once a writer has made a new folder with an index (merged), or at
  // once (whole): as many rounds as it takes for enough of both, however slow
  // the writers are. The time limits only end a test that has gone wrong.
  let merged = 0;
  let whole = 0;
  let rounds = 0;
  const start = Date.now();
  // As in the writers: no waiting for the disk.
  await withFs({ fsyncSync: () => () => {} }, async () => {
    while ((merged < 25 || whole < 50) && Date.now() - start < 90_000) {
      rounds += 1;
      // Moved as a cleanup does it, but in every round: a cleanup itself leaves a
      // folder alone, or puts it straight back, when a writer has just changed it.
      // For a moment only: just when a writer has the lock and goes on to read the index, if one does soon.
      const brief = rounds % 3 !== 0;
      if (brief) for (const until = Date.now() + 50; !existsSync(lockOf(dir)) && Date.now() < until;);
      try {
        renameSync(dir, join(root, `.purge-${DEAD}-${rounds}-0123abcd.s`));
      } catch (error) {
        // Windows refuses while a writer has a file in it open.
        if (error.code !== "ENOENT" && process.platform !== "win32") throw error;
        await sleep(1);
        continue;
      }
      const fresh = () => existsSync(join(dir, "cards.json"));
      if (!brief) for (const until = Date.now() + 2_000; !fresh() && Date.now() < until;) pause(1);
      if (fresh()) merged += 1;
      else whole += 1;
      if (brief) pause(1);
      A.recoverAside(root);
      await sleep(rounds % 5);
    }
  });
  const done = writers.map((writer) => writer.next());
  for (const { proc } of writers) proc.send("stop");
  const counts = await Promise.all(done);
  // What a busy lock left aside.
  await Promise.all(writers.map((writer) => writer.gone));
  A.recoverAside(root);
  const index = A.readCardIndex(dir);
  const lost = writers.flatMap(({ key }, k) => Array.from({ length: counts[k] }, (_, i) => `cut-${key}-${i}`).filter((id) => !index[id]));
  assert.deepEqual(lost, []);
  assert.deepEqual(asides(root), []);
  assert.equal(existsSync(lockOf(dir)), false);
  assert.ok(merged >= 25, `folders merged: ${merged} of ${rounds}`);
  assert.ok(whole >= 50, `folders put back whole: ${whole} of ${rounds}`);
  t.diagnostic(`${counts} cards, ${rounds} rounds, ${merged} merged, ${whole} whole, ${Date.now() - start} ms`);
});

test("merging: the entries of both, the ones there win; a cleanup does not claim the session", () => {
  const { root, dir, aside } = world();
  put(aside, { old: card(1), both: card(2) });
  put(dir, { both: card(3), fresh: card(4) });
  A.recoverAside(root);
  assert.deepEqual(cards(dir), { old: card(1), both: card(3), fresh: card(4) });
  assert.deepEqual(readdirSync(dir), ["cards.json"]);
  assert.equal(ownerState(dir), "free");
});

test("an index that cannot be merged now stays aside, whole, for the next cleanup", () => {
  const { root, dir, aside } = world();
  put(aside, { old: card(1) });
  writeFileSync(join(aside, "cut-1-0123abcd.txt"), "text");
  put(dir, { fresh: card(2) });
  writeFileSync(lockOf(dir), `${process.ppid} someone\n`);
  assert.equal(A.recoverAside(root), 0);
  const [left] = asides(root);
  assert.deepEqual(readdirSync(join(root, left)), ["cards.json"]);
  assert.deepEqual(cards(join(root, left)), { old: card(1) });
  assert.ok(existsSync(join(dir, "cut-1-0123abcd.txt")));
  assert.equal(deleteFolder(join(root, "none")).state, "deleted");
  unlinkSync(lockOf(dir));
  assert.equal(A.recoverAside(root), 1);
  assert.deepEqual(cards(dir), { old: card(1), fresh: card(2) });
  assert.deepEqual(asides(root), []);
});

test("a broken index aside becomes the backup; one in the new folder is backed up and the old entries go on", () => {
  const one = world();
  put(one.aside, "{broken");
  put(one.dir, { fresh: card(1) });
  A.recoverAside(one.root);
  assert.deepEqual(cards(one.dir), { fresh: card(1) });
  assert.equal(readFileSync(join(one.dir, "cards.json.bad"), "utf8"), "{broken");
  const two = world();
  put(two.aside, { old: card(1), nothing: null });
  put(two.dir, "{broken");
  A.recoverAside(two.root);
  assert.deepEqual(cards(two.dir), { old: card(1) });
  assert.equal(readFileSync(join(two.dir, "cards.json.bad"), "utf8"), "{broken");
});

test("locks and temp files aside never get into the new folder", () => {
  const { root, dir, aside } = world();
  put(aside, { old: card(1) });
  for (const name of ["cards.json.lock", `cards.json.lock.stale-${process.ppid}-0123abcd`, `cards.json.tmp-${process.ppid}-0123abcd`, `cards.json.lock.tmp-${process.ppid}-0123abcd`]) writeFileSync(join(aside, name), `${process.ppid} someone\n`);
  A.recoverAside(root);
  assert.deepEqual(readdirSync(dir), ["cards.json"]);
  assert.deepEqual(asides(root), []);
});

test("a lock whose folder went aside while it was held is let go once the folder is back", async () => {
  const { dir, aside } = world();
  withLock(join(dir, "cards.json"), () => renameSync(dir, aside));
  renameSync(aside, dir);
  assert.ok(existsSync(lockOf(dir)));
  for (const until = Date.now() + 10_000; existsSync(lockOf(dir)) && Date.now() < until;) await sleep(5);
  assert.equal(existsSync(lockOf(dir)), false);
});

test("the process itself does not wait for a lock it lost with the folder", () => {
  const { dir, aside } = world();
  withLock(join(dir, "cards.json"), () => renameSync(dir, aside));
  renameSync(aside, dir);
  A.recordCard(dir, "mine", card(1));
  assert.deepEqual(cards(dir), { mine: card(1) });
  assert.equal(existsSync(lockOf(dir)), false);
});

test("a writer whose folder was replaced after it read the index does not write over the new one", async () => {
  const { root, dir, aside } = world();
  put(dir, { old: card(1) });
  await afterRead(dir, () => {
    renameSync(dir, aside);
    put(dir, { fresh: card(2) });
  }, () => A.recordCard(dir, "mine", card(3)));
  assert.deepEqual(cards(dir), { fresh: card(2), mine: card(3) });
  A.recoverAside(root);
  assert.deepEqual(cards(dir), { old: card(1), fresh: card(2), mine: card(3) });
});

for (const [name, between] of [["not there", () => {}], ["another one's", (dir) => put(dir, { fresh: card(2) })]]) {
  test(`the index is read while the folder is aside (${name}), and the folder is back with its lock before the write`, async () => {
    const { root, dir, aside } = world();
    put(dir, { old: card(1) });
    let away = false;
    let fd;
    const back = () => {
      if (existsSync(dir)) renameSync(dir, join(root, `.purge-${DEAD}-2-0123abcd.s`));
      renameSync(aside, dir);
    };
    await withFs({
      openSync: (real) => (path, ...rest) => {
        if (away || path !== join(dir, "cards.json")) return real(path, ...rest);
        away = true;
        renameSync(dir, aside);
        between(dir);
        try {
          return (fd = real(path, ...rest));
        } catch (error) {
          back();
          throw error;
        }
      },
      // Read to the end first: Windows moves no folder with an open file in it.
      closeSync: (real) => (closed) => {
        real(closed);
        if (closed !== fd) return;
        fd = undefined;
        back();
      },
    }, () => A.recordCard(dir, "mine", card(3)));
    assert.ok(away);
    A.recoverAside(root);
    const { fresh, ...rest } = cards(dir);
    assert.deepEqual(rest, { old: card(1), mine: card(3) });
    assert.equal(!!fresh, name !== "not there");
  });
}

test("a folder made again for a card is in use; one that was there is claimed by its session, not by the card", async () => {
  const { dir, aside } = world();
  A.recordCard(dir, "one", card(1));
  assert.deepEqual(readdirSync(dir), ["cards.json"]);
  await afterRead(dir, () => renameSync(dir, aside), () => A.recordCard(dir, "two", card(2)));
  assert.deepEqual(cards(dir), { two: card(2) });
  assert.equal(ownerState(dir), "here");
});

test("a lock is no archive content: not in sizes, not activity, gone with the archive", () => {
  const { root, dir } = world();
  put(dir, { old: card(1) });
  const before = A.listSessionArchives(root)[0];
  writeFileSync(join(dir, "owner"), "");
  for (const name of ["cards.json", "owner"]) utimesSync(join(dir, name), 1, 1);
  assert.equal(ownerState(dir), "free");
  for (const name of ["cards.json.lock", `cards.json.lock.stale-${DEAD}-0123abcd`]) writeFileSync(join(dir, name), `${DEAD} x\n`);
  assert.equal(ownerState(dir), "free", "24 hours go by the archive's own files");
  const row = A.listSessionArchives(root)[0];
  assert.deepEqual([row.bytes, row.files], [before.bytes, before.files + 1], "owner only");
  assert.equal(A.purgeSessions([row]).sessions, 1);
  assert.equal(existsSync(dir), false);
});
