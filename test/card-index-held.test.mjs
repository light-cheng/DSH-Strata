// Cards that could not get into cards.json (lock busy, file held) wait in a
// small file of their own, cards.json.held-<pid>-<hex>, until the next writer
// takes them in (lib/card-index.js). A process that ends meanwhile loses none.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const base = mkdtempSync(join(tmpdir(), "strata-cardheld-"));
const children = new Set();
after(() => {
  for (const proc of children) proc.kill("SIGKILL");
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const A = await import("../lib/archive.js");
const { withLock } = await import("../lib/atomic.js");
const { ownerState } = await import("../lib/owner.js");
const { listShadowEntries, rotateShadow } = await import("../shadow.js");
const child = fileURLToPath(new URL("./fixtures/atomic/child.fixture.mjs", import.meta.url));

const DEAD = 999_999_999;
const OLD = 1_000;
const CUT = "cut-1-0123abcd.txt";
let n = 0;
function folder() {
  const dir = join(base, `w${++n}`, "s");
  mkdirSync(dir, { recursive: true });
  return dir;
}
const card = (i) => ({ seqs: [i], toolCallIds: [] });
const put = (dir, name, value) => writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
const cards = (dir) => JSON.parse(readFileSync(join(dir, "cards.json"), "utf8"));
const held = (dir) => readdirSync(dir).filter((name) => /^cards\.json\.held-\d+-[0-9a-f]{8}$/.test(name));
const H1 = `cards.json.held-${DEAD}-00000001`;
const H2 = `cards.json.held-${DEAD}-00000002`;
const lock = (dir) => join(dir, "cards.json.lock");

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
async function start(role, dir, ...rest) {
  const proc = fork(child, [role, dir, "w", ...rest], { stdio: "ignore" });
  children.add(proc);
  const gone = new Promise((resolve) => proc.once("exit", (code) => resolve(code)));
  await new Promise((resolve, reject) => {
    proc.once("message", resolve);
    proc.once("exit", (code) => reject(new Error(`${role} exited early (${code})`)));
  });
  return { proc, gone };
}

// ------------------------------------------------------------------ real processes

for (const how of ["exits", "is killed"]) {
  test(`the last card meets a lock held for three seconds and its process ${how}: the card is there, and gets into the index`, { timeout: 60_000 }, async () => {
    const dir = folder();
    put(dir, "cards.json", { old: card(1) });
    const holder = await start("cards-lock-hold", dir);
    const free = new Promise((resolve) => holder.proc.once("message", resolve));
    holder.proc.send("3000");
    const writer = await start("cards-last", dir);
    if (how === "exits") writer.proc.send("exit");
    else writer.proc.kill("SIGKILL");
    await writer.gone;
    assert.deepEqual(A.readCardIndex(dir), { old: card(1), "cut-w-last": card(1) }, "found while the lock is held");
    await free;
    assert.deepEqual(A.readCardIndex(dir), { old: card(1), "cut-w-last": card(1) });
    A.recordCard(dir, "next", card(2));
    assert.deepEqual(cards(dir), { "cut-w-last": card(1), old: card(1), next: card(2) });
    assert.deepEqual(readdirSync(dir), ["cards.json"]);
  });
}

// ------------------------------------------------------------------ taking them in

test("taken in by the next write, once: the index wins, and a file left after it changes nothing", async () => {
  const dir = folder();
  put(dir, "cards.json", { both: card(1) });
  put(dir, H1, { both: card(9), one: card(2) });
  put(dir, H2, { two: card(3) });
  const all = { both: card(1), one: card(2), two: card(3) };
  assert.deepEqual(A.readCardIndex(dir), all);
  // As if killed between the write and the delete.
  const taken = new Set();
  await withFs({ renameSync: (real) => (from, to) => {
    if ([H1, H2].includes(basename(String(from)))) taken.add(String(to));
    return real(from, to);
  }, unlinkSync: (real) => (path) => {
    if (taken.has(String(path))) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    return real(path);
  } }, () => A.recordCard(dir, "three", card(4)));
  assert.deepEqual(cards(dir), { ...all, three: card(4) });
  assert.equal(held(dir).length, 2);
  assert.equal(A.mergeCards(dir, { four: card(5) }), true);
  assert.deepEqual(cards(dir), { ...all, three: card(4), four: card(5) });
  assert.deepEqual(held(dir), []);
});

test("not deleted when the write did not land", async () => {
  const dir = folder();
  put(dir, "cards.json", { old: card(1) });
  put(dir, H1, { one: card(2) });
  await withFs({ renameSync: () => () => {
    throw Object.assign(new Error("EPERM"), { code: "EPERM" });
  } }, () => A.recordCard(dir, "two", card(3)));
  assert.deepEqual(cards(dir), { old: card(1) });
  assert.equal(held(dir).length, 2);
  assert.deepEqual(A.readCardIndex(dir), { old: card(1), one: card(2), two: card(3) });
});

test("written over by a writer without the lock (0.5.5): written again before the file goes", async () => {
  const dir = folder();
  put(dir, "cards.json", { old: card(1) });
  put(dir, H1, { one: card(2) });
  let over = false;
  await withFs({ renameSync: (real) => (from, to) => {
    real(from, to);
    if (over || basename(String(to)) !== "cards.json") return;
    over = true;
    put(dir, "cards.json", { old: card(1), two: card(3) });
  } }, () => A.recordCard(dir, "two", card(3)));
  assert.ok(over);
  assert.deepEqual(cards(dir), { one: card(2), old: card(1), two: card(3) });
  assert.deepEqual(held(dir), []);
});

test("a broken one is skipped and kept, and does not stop the others", () => {
  const dir = folder();
  const bad = { "00000003": "{broken", "00000004": "[]", "00000005": '{"x":null}', "00000006": "" };
  for (const [hex, text] of Object.entries(bad)) put(dir, `cards.json.held-${DEAD}-${hex}`, text);
  put(dir, H1, { one: card(1) });
  assert.deepEqual(A.readCardIndex(dir), { one: card(1) });
  A.recordCard(dir, "two", card(2));
  assert.deepEqual(cards(dir), { one: card(1), two: card(2) });
  assert.deepEqual(held(dir), Object.keys(bad).map((hex) => `cards.json.held-${DEAD}-${hex}`));
});

test("a broken index: rebuilt, with the waiting cards", () => {
  const dir = folder();
  put(dir, "cards.json", "{broken");
  put(dir, H1, { one: card(1) });
  A.recordCard(dir, "two", card(2), { rebuild: () => ({ log: card(3) }) });
  assert.deepEqual(cards(dir), { one: card(1), log: card(3), two: card(2) });
  assert.deepEqual(held(dir), []);
});

// ------------------------------------------------------------------ an archive file like cards.json

test("it is real data: counted, activity, not swept as a temp file, purged with the archive", () => {
  const dir = folder();
  const root = dirname(dir);
  put(dir, H1, { one: card(1) });
  utimesSync(join(dir, H1), OLD, OLD);
  const size = readFileSync(join(dir, H1)).length;
  A.sweepArchiveTemps(root);
  assert.deepEqual(held(dir), [H1]);
  assert.equal(A.archiveBytes(dir), size);
  let [row] = A.listSessionArchives(root);
  assert.deepEqual([row.files, row.bytes], [1, size]);
  // An unreadable owner: 24 hours without anything new.
  put(dir, "owner", "");
  utimesSync(join(dir, "owner"), OLD, OLD);
  assert.equal(ownerState(dir), "free");
  utimesSync(join(dir, H1), new Date(), new Date());
  assert.notEqual(ownerState(dir), "free");
  put(dir, "owner", `${DEAD}\n`);
  [row] = A.listSessionArchives(root);
  // One still being written by a process that was killed is a temp file.
  put(dir, `${H2}.tmp-${DEAD}-0123abcd`, "{");
  utimesSync(join(dir, `${H2}.tmp-${DEAD}-0123abcd`), OLD, OLD);
  assert.equal(A.archiveBytes(dir) > 0, true);
  A.sweepArchiveTemps(root);
  assert.ok(!existsSync(join(dir, `${H2}.tmp-${DEAD}-0123abcd`)));
  assert.equal(A.purgeSessions([{ dir }]).sessions, 1);
  assert.equal(existsSync(dir), false);
});

test("size-cap rotation counts it and never deletes it", () => {
  const dir = folder();
  put(dir, CUT, "x".repeat(500));
  put(dir, H1, { one: card(1) });
  put(dir, "owner", `${DEAD}\n`);
  for (const name of [CUT, H1]) utimesSync(join(dir, name), OLD, OLD);
  assert.ok(listShadowEntries(dirname(dir)).some((file) => file.name === H1));
  rotateShadow({ dir: dirname(dir), incomingBytes: 10, protectPath: "", sessionKey: "mine", cap: 20 });
  assert.equal(existsSync(join(dir, CUT)), false);
  assert.deepEqual(held(dir), [H1]);
});

test("aside and back: whole, merged, and next to a file of the same name; read while it is aside", () => {
  const dir = folder();
  const root = dirname(dir);
  const aside = join(root, `.purge-${DEAD}-1-0123abcd.s`);
  put(dir, H1, { one: card(1) });
  put(dir, CUT, "text");
  renameSync(dir, aside);
  assert.deepEqual(A.readCardIndex(dir), { one: card(1) });
  A.recoverAside(root);
  assert.deepEqual(held(dir), [H1]);
  renameSync(dir, aside);
  put(aside, "cards.json", { old: card(2) });
  mkdirSync(dir);
  put(dir, H1, { other: card(3) });
  A.recoverAside(root);
  assert.deepEqual(readdirSync(root), ["s"]);
  assert.deepEqual(A.readCardIndex(dir), { one: card(1), old: card(2), other: card(3) });
  A.recordCard(dir, "last", card(4));
  assert.deepEqual(cards(dir), { one: card(1), old: card(2), other: card(3), last: card(4) });
  assert.deepEqual(held(dir), []);
});

test("put back next to another file of the same name: both stay", () => {
  const dir = folder();
  const root = dirname(dir);
  put(dir, H1, { one: card(1) });
  renameSync(dir, join(root, `.purge-${DEAD}-1-0123abcd.s`));
  mkdirSync(dir);
  put(dir, H1, { other: card(2) });
  A.recoverAside(root);
  assert.equal(held(dir).length, 2);
  assert.deepEqual(A.readCardIndex(dir), { one: card(1), other: card(2) });
  assert.deepEqual(readdirSync(root), ["s"]);
});

test("waiting cards do not bring a deleted archive back", async () => {
  const dir = folder();
  writeFileSync(lock(dir), `${process.ppid} someone\n`);
  A.recordCard(dir, "one", card(1));
  assert.equal(held(dir).length, 1);
  A.purgeArchive(dir);
  rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(A.readCardIndex(dir), {});
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(existsSync(dir), false);
});

test("0.5.5 writes over cards that had waited in a file of their own: the next card brings them back", () => {
  const dir = folder();
  put(dir, "cards.json", { old: card(1) });
  // One of this process, one of a process that has gone.
  withLock(join(dir, "cards.json"), () => A.recordCard(dir, "mine", card(2)));
  put(dir, H1, { gone: card(3) });
  assert.equal(held(dir).length, 2);
  A.recordCard(dir, "two", card(4));
  assert.deepEqual(held(dir), []);
  put(dir, "cards.json", { old: card(1), theirs: card(5) }); // from what it read before
  A.recordCard(dir, "three", card(6));
  assert.deepEqual(cards(dir), { old: card(1), theirs: card(5), mine: card(2), gone: card(3), two: card(4), three: card(6) });
});
