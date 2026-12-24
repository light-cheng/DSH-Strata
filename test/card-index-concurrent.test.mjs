// Two or more processes writing one session's card index (cards.json) at the
// same time keep every entry: writes take a short lock (cards.json.lock), a
// lock left by a killed process or held too long is broken, and DSH never
// waits on it for long.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = mkdtempSync(join(tmpdir(), "strata-cardlock-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const A = await import("../lib/archive.js");
const { isLeftover, TEMP_FILE } = await import("../lib/names.js");
const child = fileURLToPath(new URL("./fixtures/atomic/child.fixture.mjs", import.meta.url));

let n = 0;
function folder() {
  const dir = join(root, `d${++n}`, "s");
  mkdirSync(dir, { recursive: true });
  return dir;
}
const cards = (dir) => JSON.parse(readFileSync(join(dir, "cards.json"), "utf8"));
/** The lock itself, or one being broken; a killed writer's temp file is a leftover like any other (swept, purged). */
const locks = (dir) => readdirSync(dir).filter((name) => name === "cards.json.lock" || name.startsWith("cards.json.lock.stale-"));
const failure = (code) => Object.assign(new Error(code), { code });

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

function start(role, dir, key, ...rest) {
  const proc = fork(child, [role, dir, key, ...rest], { stdio: "ignore" });
  const ready = new Promise((resolve, reject) => {
    proc.once("message", resolve);
    proc.once("exit", (code) => reject(new Error(`${role} exited early (${code})`)));
  });
  return { proc, ready };
}
/**
 * "Not a long wait": a write that takes the lock at once, or gives up on a
 * live one, stays under about 0.6 s even on a slow machine (the lock waits
 * add up to about 250 ms, at most 370 ms with jitter; a held rename retries
 * for 150 ms). What these checks rule out is waiting the lock out: a lock is
 * broken by age only after LOCK_STALE_MS (10 s), and a live holder may hold it
 * for as long as it runs. 3 s sits well above the first and well below the second.
 */
const SHORT_WAIT_MS = 3_000;
const exited = (proc) => (proc.exitCode !== null || proc.signalCode !== null ? Promise.resolve() : new Promise((resolve) => proc.once("exit", resolve)));

// The long version (more writers, more rounds): scripts/stress-card-index.mjs.
// Without waiting for the disk, which has nothing to do with taking turns and takes minutes on a busy one; a small run does wait.
for (const [count, rounds, disk] of [[100, 2, "nosync"], [10, 1, "sync"]]) {
  test(`four processes writing ${count} cards each into one index at once: none is lost (${disk})`, { timeout: 120_000 }, async () => {
    for (let round = 0; round < rounds; round += 1) {
      const dir = folder();
      const writers = [0, 1, 2, 3].map((k) => start("cards-many", dir, `p${k}`, String(count), disk));
      await Promise.all(writers.map((w) => w.ready));
      const done = writers.map((w) => new Promise((resolve) => w.proc.on("message", (m) => m === "done" && resolve())));
      for (const w of writers) w.proc.send("start");
      await Promise.all(done);
      await Promise.all(writers.map((w) => exited(w.proc)));
      const ids = [0, 1, 2, 3].flatMap((k) => Array.from({ length: count }, (_, i) => `cut-p${k}-${i}`));
      const found = A.readCardIndex(dir);
      assert.deepEqual(ids.filter((id) => !found[id]), [], `round ${round}: lost`);
      assert.deepEqual(locks(dir), [], "no lock left behind");
      // Those that met a busy lock wait beside the index for the next write.
      A.recordCard(dir, "cut-last", { seqs: [1], toolCallIds: [] });
      assert.deepEqual(Object.keys(cards(dir)).sort(), [...ids, "cut-last"].sort());
      assert.deepEqual(readdirSync(dir), ["cards.json"]);
    }
  });
}

test("a writer killed while writing (lock held or not) never blocks the next one, and nothing old is lost", { timeout: 120_000 }, async () => {
  for (let round = 0; round < 12; round += 1) {
    const dir = folder();
    const seed = {};
    for (let i = 0; i < 20; i += 1) seed[`cut-old-${i}`] = { seqs: [i], toolCallIds: [] };
    writeFileSync(join(dir, "cards.json"), JSON.stringify(seed));
    const w = start("cards", dir, "s");
    await w.ready;
    await new Promise((resolve) => setTimeout(resolve, 2 + Math.random() * 20));
    w.proc.kill("SIGKILL");
    await exited(w.proc);
    const t = Date.now();
    A.recordCard(dir, `cut-after-${round}`, { seqs: [1], toolCallIds: [] });
    assert.ok(Date.now() - t < SHORT_WAIT_MS, "no long wait on a dead writer's lock");
    const index = cards(dir);
    assert.ok(index[`cut-after-${round}`], "the new entry landed");
    for (let i = 0; i < 20; i += 1) assert.ok(index[`cut-old-${i}`]);
    assert.deepEqual(locks(dir), []);
  }
});

test("a lock left by a dead process is broken at once", () => {
  const dir = folder();
  writeFileSync(join(dir, "cards.json.lock"), "999999999 dead\n");
  const t = Date.now();
  A.recordCard(dir, "cut-1-aaaaaaaa", { seqs: [1], toolCallIds: [] });
  assert.ok(Date.now() - t < SHORT_WAIT_MS, "broken at once, not waited out");
  assert.ok(cards(dir)["cut-1-aaaaaaaa"]);
  assert.deepEqual(locks(dir), []);
});

test("a lock far older than any write is broken even if its pid is alive (pid reuse)", () => {
  const dir = folder();
  const lock = join(dir, "cards.json.lock");
  writeFileSync(lock, `${process.ppid} old\n`);
  const old = (Date.now() - 60_000) / 1000;
  utimesSync(lock, old, old);
  A.recordCard(dir, "cut-1-aaaaaaaa", { seqs: [1], toolCallIds: [] });
  assert.ok(cards(dir)["cut-1-aaaaaaaa"]);
  assert.deepEqual(locks(dir), []);
});

test("a live process holding the lock: DSH waits only briefly, keeps the entry in a file of its own, and the next write takes it in", { timeout: 30_000 }, async () => {
  const dir = folder();
  const holder = start("cards-lock-hold", dir, "s");
  await holder.ready;
  const t = Date.now();
  A.recordCard(dir, "cut-1-aaaaaaaa", { seqs: [1], toolCallIds: [] });
  const waited = Date.now() - t;
  assert.ok(waited < SHORT_WAIT_MS, `waited ${waited} ms`);
  assert.ok(!existsSync(join(dir, "cards.json")), "not written past a live lock");
  assert.ok(A.readCardIndex(dir)["cut-1-aaaaaaaa"], "still found");
  holder.proc.kill("SIGKILL");
  await exited(holder.proc);
  A.recordCard(dir, "cut-2-bbbbbbbb", { seqs: [2], toolCallIds: [] });
  const index = cards(dir);
  assert.ok(index["cut-1-aaaaaaaa"] && index["cut-2-bbbbbbbb"]);
  assert.deepEqual(locks(dir), []);
});

test("a rename refused (Windows): entry kept in memory, the lock is released, the next write lands both", async () => {
  const dir = folder();
  await withFs({ renameSync: () => () => { throw failure("EPERM"); } }, () => A.recordCard(dir, "cut-1-aaaaaaaa", { seqs: [1], toolCallIds: [] }));
  assert.deepEqual(locks(dir), [], "lock released after the failed write");
  A.recordCard(dir, "cut-2-bbbbbbbb", { seqs: [2], toolCallIds: [] });
  const index = cards(dir);
  assert.ok(index["cut-1-aaaaaaaa"] && index["cut-2-bbbbbbbb"]);
});

test("an entry overwritten by a writer that takes no lock (an older Strata) is merged back", async () => {
  const dir = folder();
  writeFileSync(join(dir, "cards.json"), JSON.stringify({ "cut-0-00000000": { seqs: [0], toolCallIds: [] } }));
  let once = false;
  // Right after our write lands, an older Strata (no lock) writes what it read before.
  await withFs({ renameSync: (real) => (from, to) => {
    real(from, to);
    if (!once && to.endsWith("cards.json")) {
      once = true;
      fs.writeFileSync(to, JSON.stringify({ "cut-0-00000000": { seqs: [0], toolCallIds: [] }, "cut-9-99999999": { seqs: [9], toolCallIds: [] } }));
    }
  } }, () => A.recordCard(dir, "cut-1-aaaaaaaa", { seqs: [1], toolCallIds: [] }));
  const index = cards(dir);
  assert.ok(index["cut-1-aaaaaaaa"], "ours merged back");
  assert.ok(index["cut-9-99999999"], "theirs kept");
});

test("lock files are leftovers: not counted, removed by purge, swept like temp files", () => {
  assert.equal(isLeftover("cards.json.lock"), true);
  assert.equal(isLeftover("cards.json.lock.stale-123-0a1b2c3d"), true);
  assert.ok(TEMP_FILE.test("cards.json.lock.tmp-123-0a1b2c3d"));
  const dir = folder();
  writeFileSync(join(dir, "cut-1-0123abcd.txt"), "x".repeat(10));
  writeFileSync(join(dir, "cards.json.lock"), "1 x\n".repeat(100));
  assert.equal(A.archiveBytes(dir), 10);
});

test("mergeCards adds entries under the lock and keeps ids already there", () => {
  const dir = folder();
  writeFileSync(join(dir, "cards.json"), JSON.stringify({ "cut-1-aaaaaaaa": { seqs: [1], toolCallIds: ["mine"] } }));
  assert.equal(A.mergeCards(dir, { "cut-1-aaaaaaaa": { seqs: [9], toolCallIds: ["theirs"] }, "cut-2-bbbbbbbb": { seqs: [2], toolCallIds: [] } }), true);
  const index = cards(dir);
  assert.deepEqual(index["cut-1-aaaaaaaa"].toolCallIds, ["mine"]);
  assert.ok(index["cut-2-bbbbbbbb"]);
  assert.deepEqual(locks(dir), []);
  assert.equal(A.mergeCards(dir, {}), true);
});

test("mergeCards waits out a live holder only briefly and says it did not land", { timeout: 30_000 }, async () => {
  const dir = folder();
  const holder = start("cards-lock-hold", dir, "s");
  await holder.ready;
  assert.equal(A.mergeCards(dir, { "cut-1-aaaaaaaa": { seqs: [1], toolCallIds: [] } }), false);
  holder.proc.kill("SIGKILL");
  await exited(holder.proc);
  assert.equal(A.mergeCards(dir, { "cut-1-aaaaaaaa": { seqs: [1], toolCallIds: [] } }), true);
});

test("the folder moved away mid-write (a purge): made again and written once more", async () => {
  const dir = folder();
  writeFileSync(join(dir, "cards.json"), JSON.stringify({ "cut-0-00000000": { seqs: [0], toolCallIds: [] } }));
  const moved = `${dir}-moved`;
  let once = false;
  await withFs({ renameSync: (real) => (from, to) => {
    if (!once && to.endsWith("cards.json")) {
      once = true;
      real(dir, moved); // the purge takes the folder, lock included
    }
    real(from, to);
  } }, () => A.recordCard(dir, "cut-1-aaaaaaaa", { seqs: [1], toolCallIds: [] }));
  assert.ok(cards(dir)["cut-1-aaaaaaaa"], "written into the folder made again");
  assert.deepEqual(locks(dir), []);
  assert.ok(cards(moved)["cut-0-00000000"], "the moved folder keeps what it had");
});

test("entries a killed process never wrote come back from the session log with the session's next card", () => {
  const dir = folder();
  writeFileSync(join(dir, "cards.json"), JSON.stringify({ "cut-1-aaaaaaaa": { seqs: [1], toolCallIds: ["kept"] } }));
  const log = { "cut-1-aaaaaaaa": { seqs: [1], toolCallIds: ["from-log"] }, "cut-2-bbbbbbbb": { seqs: [2], toolCallIds: ["lost"] } };
  let calls = 0;
  const rebuild = () => {
    calls += 1;
    return log;
  };
  A.recordCard(dir, "cut-3-cccccccc", { seqs: [3], toolCallIds: [] }, { rebuild });
  const index = cards(dir);
  assert.deepEqual(index["cut-1-aaaaaaaa"].toolCallIds, ["kept"], "an entry already there wins");
  assert.ok(index["cut-2-bbbbbbbb"], "the lost one is back");
  assert.ok(index["cut-3-cccccccc"]);
  A.recordCard(dir, "cut-4-dddddddd", { seqs: [4], toolCallIds: [] }, { rebuild });
  assert.equal(calls, 1, "the log is read once per session and process");
});
