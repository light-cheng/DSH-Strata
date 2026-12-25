// Another DSH writes to a session while a cleanup deletes its archive. The
// cleanup takes the folder aside with a rename, checks it again there, and
// deletes it only when nothing changed; otherwise it goes back, next to
// whatever was written meanwhile (lib/aside.js). Real processes.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeContext, FakeSession, fakeAgent } from "./helpers/fake-dsh.mjs";

const base = mkdtempSync(join(tmpdir(), "strata-race-"));
const children = new Set();
after(async () => {
  for (const child of [...children]) {
    if (child.exitCode === null && child.signalCode === null) {
      const gone = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await gone;
    }
  }
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const A = await import("../lib/archive.js");
const { captureToolResult } = await import("../raw.js");
const { listShadowEntries } = await import("../shadow.js");

const DEAD = 999_999_999;
const KEY = "sess-x";
const CUT = "cut-1-0123abcd";
const fixture = fileURLToPath(new URL("./fixtures/atomic/purge.fixture.mjs", import.meta.url));
let n = 0;

function world({ owner = `${DEAD}\n` } = {}) {
  const root = join(base, `w${++n}`);
  const dir = join(root, KEY);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${CUT}.txt`), "original text");
  writeFileSync(join(dir, "fold-f1.json"), JSON.stringify({ id: "f1", tier: 1, topic: "old one", summary: "old", children: [] }));
  writeFileSync(join(dir, "cards.json"), JSON.stringify({ [CUT]: { seqs: [1], toolCallIds: [] } }));
  if (owner !== null) writeFileSync(join(dir, "owner"), owner);
  return { root, dir, gate: join(base, `gate${n}`) };
}

function run(...args) {
  const child = fork(fixture, args.map(String), { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  children.add(child);
  const messages = [];
  const exit = new Promise((resolve) => child.once("exit", (code) => {
    children.delete(child);
    resolve(code);
  }));
  child.on("message", (message) => messages.push(message));
  const got = async (name) => {
    for (;;) {
      const found = messages.find((message) => name in message);
      if (found) return found[name];
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`exited (${child.exitCode}) without ${name}`);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  };
  return { child, exit, got, messages };
}
async function reached(w, stop) {
  const end = Date.now() + 20_000;
  while (!existsSync(`${w.gate}-at-${stop}`)) {
    if (Date.now() > end) throw new Error(`never reached ${stop}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
const go = (w, stop) => writeFileSync(`${w.gate}-${stop}`, "");
const asides = (root) => readdirSync(root).filter((name) => name.startsWith(".purge-"));
const hasOld = (dir) => A.readArchiveText(dir, CUT).ok && A.listFolds(dir).some((fold) => fold.topic === "old one") && CUT in A.readCardIndex(dir);

/** What a writer of `count` results has saved: all of them. */
async function landed(writer, count) {
  const ids = await writer.got("landed");
  assert.deepEqual(writer.messages.filter((message) => message.failed), []);
  assert.equal(ids.length, count);
  return ids;
}

function assertWritten(dir, ids) {
  assert.ok(ids.length, "the writer wrote something");
  for (const id of ids) assert.equal(A.readArchiveText(dir, id).text, `output ${id}`, id);
}

// ------------------------------------------------------------------ the three moments

for (const stop of ["before-rename", "renamed"]) {
  for (const still of ["running", "exited"]) {
    test(`another process writes while the cleanup is at "${stop}", and is ${still}: nothing is lost`, { timeout: 60_000 }, async () => {
      const w = world();
      const purge = run("purge", w.root, KEY, w.gate, stop);
      await reached(w, stop);
      const writer = run("write", w.root, KEY, 3, 0, still === "exited" ? "exit" : "");
      const ids = await landed(writer, 3);
      if (still === "exited") await writer.exit;
      go(w, stop);
      const removed = await purge.got("result");
      assert.deepEqual([removed.sessions, removed.kept], [0, 1]);
      assertWritten(w.dir, ids);
      assert.ok(hasOld(w.dir), "the old archive is whole");
      assert.deepEqual(asides(w.root), []);
      if (still === "running") assert.equal(A.ownerState(w.dir), "elsewhere");
    });
  }
}

test("a second writer arrives while the archive is being put back", { timeout: 60_000 }, async () => {
  const w = world();
  const purge = run("purge", w.root, KEY, w.gate, "before-rename,before-back");
  await reached(w, "before-rename");
  // Written in the old folder: the reason it goes back.
  const first = await landed(run("write", w.root, KEY, 2, 0, "exit"), 2);
  go(w, "before-rename");
  await reached(w, "before-back");
  const second = await landed(run("write", w.root, KEY, 2, 0, "exit"), 2);
  go(w, "before-back");
  assert.equal((await purge.got("result")).kept, 1);
  assertWritten(w.dir, [...first, ...second]);
  assert.ok(hasOld(w.dir));
  assert.deepEqual(asides(w.root), []);
});

test("a file opened before the rename and finished after it", { timeout: 60_000 }, async () => {
  const w = world();
  const purge = run("purge", w.root, KEY, w.gate, "before-rename,renamed");
  await reached(w, "before-rename");
  // What every writer does: its pid first, then the file.
  writeFileSync(join(w.dir, "owner"), `${process.pid}\n`);
  const late = join(w.dir, "cut-2-0123abcd.txt");
  let fd = fs.openSync(late, "w");
  go(w, "before-rename");
  // Windows refuses the rename while it is open, and it is tried again.
  if (process.platform !== "win32") await reached(w, "renamed");
  fs.writeSync(fd, "written late");
  fs.closeSync(fd);
  go(w, "renamed");
  assert.equal((await purge.got("result")).kept, 1);
  assert.equal(readFileSync(late, "utf8"), "written late");
  assert.ok(hasOld(w.dir));
});

test("nothing happens meanwhile: the archive is deleted, folder and all", { timeout: 60_000 }, async () => {
  const w = world();
  const purge = run("purge", w.root, KEY, w.gate, "");
  const removed = await purge.got("result");
  assert.deepEqual([removed.sessions, removed.files, removed.incomplete, removed.kept], [1, 3, 0, 0]);
  assert.deepEqual(readdirSync(w.root), []);
});

// ------------------------------------------------------------------ killed

for (const stop of ["renamed", "before-back"]) {
  for (const reopened of [false, true]) {
    test(`killed at "${stop}"${reopened ? ", session reopened since" : ""}: put back by the next cleanup`, { timeout: 60_000 }, async () => {
      const w = world();
      const purge = run("purge", w.root, KEY, w.gate, stop === "before-back" ? "before-rename,before-back" : stop);
      if (stop === "before-back") {
        await reached(w, "before-rename");
        writeFileSync(join(w.dir, "cut-2-0123abcd.txt"), "changed since the check");
        go(w, "before-rename");
      }
      await reached(w, stop);
      purge.child.kill("SIGKILL");
      await purge.exit;
      assert.equal(asides(w.root).length, 1);
      // Not a session, not in any figure, not in reach of the size cap.
      assert.deepEqual(A.listSessionArchives(w.root), []);
      assert.deepEqual(listShadowEntries(w.root), []);
      assert.ok(hasOld(w.dir), "still readable under its own name");
      let ids = [];
      if (reopened) {
        // A session taken up again puts it back itself.
        const writer = run("write", w.root, KEY, 2, 0, "exit");
        ids = await landed(writer, 2);
      } else assert.equal(await run("recover", w.root).got("result"), 1);
      assert.deepEqual(asides(w.root), []);
      assert.ok(hasOld(w.dir));
      if (reopened) assertWritten(w.dir, ids);
      if (stop === "before-back") assert.ok(existsSync(join(w.dir, "cut-2-0123abcd.txt")));
    });
  }
}

test("killed halfway through the delete: what is left goes back with its owner and timer", { timeout: 60_000 }, async () => {
  const w = world();
  writeFileSync(join(w.dir, "missing.json"), "{}");
  const purge = run("purge", w.root, KEY, w.gate, "deleted-one");
  await reached(w, "deleted-one");
  purge.child.kill("SIGKILL");
  await purge.exit;
  A.recoverAside(w.root);
  assert.deepEqual(asides(w.root), []);
  assert.ok(existsSync(join(w.dir, "owner")) && existsSync(join(w.dir, "missing.json")));
  assert.equal(A.purgeSessions(A.endedArchives(w.root)).sessions, 1);
  assert.deepEqual(readdirSync(w.root), []);
});

test("a folder a running cleanup has aside is left to it, until it is over ten minutes old", () => {
  const w = world();
  const name = (at) => join(w.root, `.purge-${process.ppid}-${at}-0123abcd.${KEY}`);
  fs.renameSync(w.dir, name(Date.now()));
  assert.equal(A.recoverAside(w.root), 0);
  fs.renameSync(name(Number(asides(w.root)[0].split("-")[2])), name(Date.now() - 11 * 60_000));
  assert.equal(A.recoverAside(w.root), 1);
  assert.ok(hasOld(w.dir));
});

// ------------------------------------------------------------------ two folders for one session

test("merging back: same-named files keep both sides", () => {
  const w = world();
  const put = (dir, id, text) => captureToolResult({ dir, toolCallId: id, text });
  put(w.dir, "same", "one output");
  put(w.dir, "clash", "old output");
  writeFileSync(join(w.dir, "fold-f2.json"), JSON.stringify({ id: "f2", tier: 2, topic: "parent", children: [{ kind: "fold", id: "f1", pointer: A.pointerOf(w.dir, "fold-f1.json") }] }));
  writeFileSync(join(w.dir, "missing.json"), "{}");
  writeFileSync(join(w.dir, "notes.md"), "the user's, old");
  const aside = join(w.root, `.purge-${DEAD}-${Date.now()}-0123abcd.${KEY}`);
  fs.renameSync(w.dir, aside);
  mkdirSync(w.dir);
  put(w.dir, "same", "one output");
  put(w.dir, "clash", "new output");
  writeFileSync(join(w.dir, `${CUT}.txt`), "new text, same name");
  writeFileSync(join(w.dir, "fold-f1.json"), JSON.stringify({ id: "f1", tier: 1, topic: "new one", children: [] }));
  writeFileSync(join(w.dir, "cards.json"), JSON.stringify({ [CUT]: { seqs: [2], toolCallIds: [] }, fresh: { seqs: [9], toolCallIds: [] } }));
  writeFileSync(join(w.dir, "owner"), `${process.ppid}\n`);
  writeFileSync(join(w.dir, "notes.md"), "the user's, new");
  assert.equal(A.recoverAside(w.root), 1);
  assert.deepEqual(asides(w.root), []);

  const texts = readdirSync(w.dir).filter((name) => /^cut-.*\.txt$/.test(name)).map((name) => readFileSync(join(w.dir, name), "utf8")).sort();
  assert.deepEqual(texts, ["new text, same name", "original text"]);
  assert.equal(readFileSync(join(w.dir, `${CUT}.txt`), "utf8"), "new text, same name", "the newer file keeps the name");
  const [moved] = readdirSync(w.dir).filter((name) => /^cut-.*\.txt$/.test(name) && name !== `${CUT}.txt`).map((name) => name.slice(0, -4));
  const seqs = Object.fromEntries(Object.entries(A.readCardIndex(w.dir)).map(([id, card]) => [id, card.seqs]));
  assert.deepEqual(seqs, { [moved]: [1], [CUT]: [2], fresh: [9] }, "each card goes with its text");
  assert.equal(A.readArchiveText(w.dir, moved).text, "original text");
  assert.equal(A.readArchiveText(w.dir, "clash").text, "new output");
  const raws = A.listDocuments(w.dir).filter((doc) => doc.kind === "raw");
  assert.deepEqual(raws.map((doc) => doc.text).sort(), ["new output", "old output", "one output"]);
  for (const name of readdirSync(w.dir).filter((name) => /^raw-[0-9a-f]+\.txt$/.test(name))) assert.ok(A.readArchiveText(w.dir, name).ok, `${name} matches its checksum`);
  const folds = Object.fromEntries(A.listFolds(w.dir).map((fold) => [fold.topic, fold]));
  assert.equal(folds["new one"].id, "f1");
  assert.equal(folds["old one"].id, "f3");
  assert.equal(folds.parent.id, "f2");
  assert.deepEqual(folds.parent.children[0], { kind: "fold", id: "f3", pointer: A.pointerOf(w.dir, "fold-f3.json") }, "its child is found under the new number");
  assert.equal(readFileSync(join(w.dir, "owner"), "utf8"), `${process.ppid}\n`);
  assert.equal(existsSync(join(w.dir, "missing.json")), false, "the session is back: no timer");
  const notes = readdirSync(w.dir).filter((name) => name.startsWith("notes.md")).map((name) => readFileSync(join(w.dir, name), "utf8")).sort();
  assert.deepEqual(notes, ["the user's, new", "the user's, old"]);
});

test("a folder whose name another session has taken is not merged into that one's", () => {
  const w = world();
  writeFileSync(join(w.dir, "source.json"), JSON.stringify({ v: 1, sessionId: "a" }));
  fs.renameSync(w.dir, join(w.root, `.purge-${DEAD}-${Date.now()}-0123abcd.${KEY}`));
  mkdirSync(w.dir);
  writeFileSync(join(w.dir, "source.json"), JSON.stringify({ v: 1, sessionId: "b" }));
  assert.equal(A.recoverAside(w.root), 1);
  assert.deepEqual(readdirSync(w.dir), ["source.json"]);
  assert.equal(JSON.parse(readFileSync(join(w.root, "a", "source.json"), "utf8")).sessionId, "a", "it goes where that session is looked for");
});

test("fold numbers count a folder that is aside", () => {
  const w = world();
  fs.renameSync(w.dir, join(w.root, `.purge-${DEAD}-${Date.now()}-0123abcd.${KEY}`));
  assert.equal(A.lastFoldNumber(w.dir), 1);
});

// ------------------------------------------------------------------ refused

test("a rename that is refused keeps the archive where it is", () => {
  const w = world();
  const real = fs.renameSync;
  fs.renameSync = () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); };
  syncBuiltinESMExports();
  let removed;
  try {
    removed = A.purgeSessions(A.endedArchives(w.root));
  } finally {
    fs.renameSync = real;
    syncBuiltinESMExports();
  }
  assert.deepEqual(removed, { sessions: 0, files: 0, bytes: 0, incomplete: 1, kept: 0, cut: 0 });
  assert.ok(hasOld(w.dir));
});

test("changed between the listing and the delete: kept, by a writer already gone", () => {
  const w = world();
  const rows = A.endedArchives(w.root);
  writeFileSync(join(w.dir, "cut-2-0123abcd.txt"), "new");
  assert.deepEqual(A.purgeSessions(rows), { sessions: 0, files: 0, bytes: 0, incomplete: 0, kept: 1, cut: 0 });
  assert.ok(existsSync(join(w.dir, "cut-2-0123abcd.txt")) && hasOld(w.dir));
});

// ------------------------------------------------------------------ stress

test("200 cleanups against a process that opens the session at the same moment", { timeout: 120_000 }, async () => {
  const root = join(base, "stress");
  mkdirSync(root);
  const rounds = 200;
  const writer = run("open-many", root, KEY, rounds);
  await writer.got("ready");
  const old = {};
  const outcome = { deleted: 0, kept: 0 };
  for (let i = 0; i < rounds; i += 1) {
    const dir = join(root, `${KEY}-${i}`);
    mkdirSync(dir);
    for (let k = 0; k < 8; k += 1) writeFileSync(join(dir, `cut-${k}-0123abcd.txt`), `old ${k}`);
    writeFileSync(join(dir, "owner"), `${DEAD}\n`);
    const rows = [{ dir, key: `${KEY}-${i}` }];
    // On a slow disk one side can win every time: now and then the outcome is set.
    const go = () => writeFileSync(join(root, `.go-${i}`), "");
    if (i % 20 !== 0) go();
    if (i % 20 === 10) {
      const end = Date.now() + 5000;
      while (Date.now() < end && A.ownerState(dir) === "free");
    }
    const removed = A.purgeSessions(rows);
    if (i % 20 === 0) go();
    outcome[removed.sessions ? "deleted" : "kept"] += 1;
    old[i] = 8 - removed.files;
    if (i % 10 === 9) await new Promise((resolve) => setImmediate(resolve));
  }
  const ids = await writer.got("landed");
  assert.equal(ids.length, rounds, `every write landed: ${JSON.stringify(writer.messages.filter((message) => message.failed))}`);
  const lost = ids.filter((id, i) => A.readArchiveText(join(root, `${KEY}-${i}`), id).text !== `output ${id}`);
  assert.deepEqual(lost, [], `written and gone (${JSON.stringify(outcome)})`);
  for (let i = 0; i < rounds; i += 1) assert.equal(readdirSync(join(root, `${KEY}-${i}`)).filter((name) => name.startsWith("cut-")).length, old[i], `round ${i}: every old file is there or counted as deleted`);
  assert.deepEqual(asides(root), []);
  assert.ok(outcome.deleted && outcome.kept, `both happened: ${JSON.stringify(outcome)}`);
});

test("cleanups in a loop against two writers: everything written is there at the end", { timeout: 120_000 }, async () => {
  const w = world();
  const enough = `${w.gate}-enough`;
  const writers = [0, 1].map(() => run("write", w.root, KEY, 400, 1, "", enough));
  let done = 0;
  for (const writer of writers) writer.got("landed").then(() => { done += 1; }, () => { done += 1; });
  let tries = 0;
  // As if every check had come just before the writers' first claim.
  while (done < 2) {
    for (let i = 0; i < 10; i += 1) {
      if (existsSync(w.dir)) A.purgeSessions([{ dir: w.dir, key: KEY }]);
      tries += 1;
    }
    if (tries > 100 && !existsSync(enough)) writeFileSync(enough, "");
    await new Promise((resolve) => setImmediate(resolve));
  }
  const ids = [...await writers[0].got("landed"), ...await writers[1].got("landed")];
  assert.ok(tries > 100, `${tries} cleanups`);
  assert.ok(ids.length >= 800, `${ids.length} writes`);
  assert.deepEqual(writers.flatMap((writer) => writer.messages.filter((m) => m.failed)), [], "every write landed");
  assertWritten(w.dir, ids);
  assert.deepEqual(asides(w.root), []);
});

test("a backup half written when the folder went and came back is finished", () => {
  const w = world();
  const real = fs.writeFileSync;
  let moved = false;
  fs.writeFileSync = (path, ...rest) => {
    if (String(path).endsWith(".meta.json") && !moved) {
      moved = true;
      const aside = join(w.root, "elsewhere");
      fs.renameSync(w.dir, aside);
      try {
        return real(path, ...rest);
      } finally {
        // Back when the writer comes to make the folder again.
        const make = fs.mkdirSync;
        fs.mkdirSync = (...args) => {
          fs.mkdirSync = make;
          syncBuiltinESMExports();
          fs.renameSync(aside, w.dir);
          return make(...args);
        };
        syncBuiltinESMExports();
      }
    }
    return real(path, ...rest);
  };
  syncBuiltinESMExports();
  try {
    assert.equal(captureToolResult({ dir: w.dir, toolCallId: "half", text: "whole output" }).ok, true);
  } finally {
    fs.writeFileSync = real;
    syncBuiltinESMExports();
  }
  assert.equal(A.readArchiveText(w.dir, "half").text, "whole output");
});

test("/strata purge ended says what it kept because it was in use at the delete", async () => {
  const { runCommand } = await import("../lib/command.js");
  for (const [language, words] of [["en", "Kept: the archives of 1 session"], ["zh", "已保留：1 个会话的存档"]]) {
    const w = world();
    const ctx = fakeContext({ services: { workspaceRegistry: { archivedSessionIds: [] } } });
    const layer = { settings: { archiveDir: w.root }, engine: { ctx, sessionState: new Map() }, dir: () => join(w.root, "mine"), state: () => ({ key: "mine" }) };
    const real = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (String(from) === w.dir) writeFileSync(join(w.dir, "owner"), `${process.ppid}\n`);
      real(from, to);
    };
    syncBuiltinESMExports();
    try {
      assert.ok(runCommand(layer, fakeAgent(new FakeSession({ id: "mine" })), "purge ended confirm", { language }).text.includes(words));
    } finally {
      fs.renameSync = real;
      syncBuiltinESMExports();
    }
    assert.ok(hasOld(w.dir));
  }
});

test("a new fold is numbered after those in the session's log, its archive deleted or not", async () => {
  const { StrataLayer } = await import("../lib/l2.js");
  const event = { type: "user/message", seq: 1, data: { message: { role: "user", content: [{ type: "text", text: "[strata:fold:t1 id=f7]\nold fold" }] }, source: { kind: "compact-checkpoint" } } };
  const { stratumOf } = await import("../lib/stratum.js");
  assert.equal(stratumOf(event).id, "f7", "the sample event is a fold checkpoint");
  const state = {};
  const layer = { state: () => state, dir: () => join(base, "no-archive") };
  assert.equal(StrataLayer.prototype.nextFoldId.call(layer, { session: { snapshotEvents: () => [event] } }), "f8");
});

// ------------------------------------------------------------------ size cap

/** Ended sessions whose originals the size cap would all delete, oldest first. */
function capped() {
  const w = world();
  for (let k = 2; k < 8; k += 1) writeFileSync(join(w.dir, `cut-${k}-0123abcd.txt`), "x".repeat(100));
  return w;
}
const originals = (dir) => readdirSync(dir).filter((name) => name.startsWith("cut-")).length;

for (const [stop, gone] of [["before-rename", 0], ["renamed", 0], ["deleting", 1], ["deleted-one", 1]]) {
  test(`size cap: a session opened again at "${stop}" loses no more originals`, { timeout: 60_000 }, async () => {
    const w = capped();
    const rotation = run("rotate", w.root, KEY, w.gate, stop);
    await reached(w, stop);
    const ids = await landed(run("write", w.root, KEY, 2), 2);
    go(w, stop);
    const result = await rotation.got("result");
    assert.equal(result.ok, true, "the write that asked for room goes ahead");
    assertWritten(w.dir, ids);
    assert.equal(originals(w.dir), 7 - gone);
    assert.equal(result.deleted, gone);
    assert.equal(result.overCap, true);
    assert.deepEqual(asides(w.root), []);
  });
}

test("size cap: with nobody there the originals go, folds and cards stay", { timeout: 60_000 }, async () => {
  const w = capped();
  const result = await run("rotate", w.root, KEY, w.gate, "").got("result");
  assert.deepEqual([result.ok, result.deleted], [true, 7]);
  assert.deepEqual(readdirSync(w.dir).sort(), ["cards.json", "fold-f1.json", "owner"]);
  assert.deepEqual(asides(w.root), []);
});

test("size cap: a session in use is passed over for the next oldest", async () => {
  const { rotateShadow } = await import("../shadow.js");
  const w = capped();
  const other = join(w.root, "sess-y");
  mkdirSync(other);
  writeFileSync(join(other, "cut-9-0123abcd.txt"), "y".repeat(500));
  const real = fs.renameSync;
  // Opened by another process after the listing.
  fs.renameSync = (from, to) => {
    if (String(from) === w.dir) writeFileSync(join(w.dir, "owner"), `${process.ppid}\n`);
    real(from, to);
  };
  syncBuiltinESMExports();
  try {
    const result = rotateShadow({ dir: w.root, incomingBytes: 10, protectPath: "", sessionKey: "sess-mine", cap: 1000 });
    assert.equal(result.ok, true);
  } finally {
    fs.renameSync = real;
    syncBuiltinESMExports();
  }
  assert.equal(originals(w.dir), 7);
  assert.equal(originals(other), 0);
});

test("a session opened but not written to yet is in use", async () => {
  const { default: Engine } = await import("../index.js");
  const w = world();
  process.env.STRATA_SHADOW_DIR = w.root;
  try {
    const engine = new Engine(fakeContext(), {});
    engine.stateFor(fakeAgent(new FakeSession({ id: KEY })));
    engine.stateFor(fakeAgent(new FakeSession({ id: "sess-new" })));
  } finally {
    delete process.env.STRATA_SHADOW_DIR;
  }
  assert.equal(A.ownerState(w.dir), "here");
  assert.deepEqual(readdirSync(w.root), [KEY], "no folder is made for a session that has none");
});
