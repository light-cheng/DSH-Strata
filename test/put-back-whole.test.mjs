// What must hold when a session's folder comes back, is swapped or goes away
// in the middle of something: texts, cards and folds still name each other,
// and nothing that is only in one place is deleted.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import * as A from "../lib/archive.js";
import { withLock } from "../lib/atomic.js";
import { runCommand } from "../lib/command.js";
import { claimOwner, ownerState } from "../lib/owner.js";
import { sessionDir } from "../lib/folder.js";
import { captureToolResult, repairToolResult } from "../raw.js";
import { rotateShadow, shadowFileBody } from "../shadow.js";
import { fakeAgent, fakeContext, FakeSession } from "./helpers/fake-dsh.mjs";

const base = mkdtempSync(join(tmpdir(), "strata-put-back-"));
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
const DEAD = 999_999_999;
let n = 0;

function world(key = `sess${n + 1}`) {
  n += 1;
  const root = join(base, `w${n}`);
  const dir = sessionDir(root, key);
  mkdirSync(dir, { recursive: true });
  return { root, dir, key, aside: join(root, `.purge-${DEAD}-1-0123abcd.${basename(dir)}`) };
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
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const put = (dir, name, body) => writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
const text = (w, dir, stem, body) => put(dir, `${stem}.txt`, shadowFileBody(w.key, body));
const fold = (w, dir, number, topic, ...children) => put(dir, `fold-f${number}.json`, { id: `f${number}`, session: w.key, topic, children, cards: children.filter((child) => child.kind === "card").map(({ id }) => ({ id })), nodes: [] });
const child = (dir, id) => ({ kind: "fold", id, pointer: A.pointerOf(dir, `fold-${id}.json`) });
const byTopic = (dir) => Object.fromEntries(A.listFolds(dir).map((record) => [record.topic, record]));
const checkPointers = (dir) => {
  for (const record of A.listFolds(dir)) for (const { pointer } of record.children) assert.deepEqual(pointer, A.pointerOf(dir, pointer.file), record.topic);
};

test("a fold that is rewritten under its own number: its parents get its new checksum", () => {
  const w = world();
  fold(w, w.dir, 1, "one");
  fold(w, w.dir, 2, "two", child(w.dir, "f1"));
  fold(w, w.dir, 3, "three", child(w.dir, "f2"));
  renameSync(w.dir, w.aside);
  mkdirSync(w.dir);
  fold(w, w.dir, 1, "new one");
  A.recoverAside(w.root);
  assert.equal(byTopic(w.dir).two.children[0].id, byTopic(w.dir).one.id);
  checkPointers(w.dir);
});

test("a fold number too large to count on from", { timeout: 20_000 }, () => {
  const w = world();
  put(w.dir, "fold-f9007199254740992.json", { id: "f9007199254740992", topic: "old", children: [] });
  renameSync(w.dir, w.aside);
  mkdirSync(w.dir);
  put(w.dir, "fold-f9007199254740992.json", { id: "f9007199254740992", topic: "new", children: [] });
  A.recoverAside(w.root);
  assert.deepEqual(Object.keys(byTopic(w.dir)).sort(), ["new", "old"]);
  assert.equal(A.lastFoldNumber(w.dir), 1);
});

test("put back in two goes: the parent still finds its own child", async () => {
  const w = world();
  fold(w, w.dir, 1, "child");
  fold(w, w.dir, 2, "parent", child(w.dir, "f1"));
  renameSync(w.dir, w.aside);
  mkdirSync(w.dir);
  fold(w, w.dir, 1, "another");
  const parentHeld = (real) => (from, to, ...rest) => {
    if (basename(String(to)) === "fold-f2.json") throw failure("EIO");
    return real(from, to, ...rest);
  };
  await withFs({ linkSync: parentHeld, copyFileSync: parentHeld, writeFileSync: (real) => (path, ...rest) => {
    if (basename(String(path)) === "fold-f2.json") throw failure("EIO");
    return real(path, ...rest);
  } }, () => A.recoverAside(w.root));
  assert.equal(byTopic(w.dir).parent?.children[0].id, "f1", "still aside, as it was");
  A.recoverAside(w.root);
  const folds = byTopic(w.dir);
  assert.equal(folds.parent.children[0].id, folds.child.id);
  assert.equal(folds.child.id, "f3");
  checkPointers(w.dir);
  assert.deepEqual(readdirSync(w.root), [basename(w.dir)]);
  assert.deepEqual(readdirSync(w.dir).filter((name) => name.startsWith(".")), []);
});

test("a text that gets a new name keeps its card and its fold", () => {
  const w = world();
  const STEM = "cut-1-0123abcd";
  text(w, w.dir, STEM, "old text");
  put(w.dir, "cards.json", { [STEM]: { seqs: [1], toolCallIds: ["old"] } });
  put(w.dir, "cards.json.held-7-0123abcd", { [STEM]: { seqs: [1], toolCallIds: ["old"] } });
  fold(w, w.dir, 1, "of the old", { kind: "card", id: STEM, pointer: A.pointerOf(w.dir, `${STEM}.txt`) });
  renameSync(w.dir, w.aside);
  mkdirSync(w.dir);
  text(w, w.dir, STEM, "new text");
  put(w.dir, "cards.json", { [STEM]: { seqs: [2], toolCallIds: ["new"] } });
  A.recoverAside(w.root);
  const { id } = byTopic(w.dir)["of the old"].children[0];
  assert.notEqual(id, STEM);
  assert.equal(A.readArchiveText(w.dir, id).text, "old text");
  assert.equal(byTopic(w.dir)["of the old"].cards[0].id, id);
  const index = A.readCardIndex(w.dir);
  assert.deepEqual([index[id].toolCallIds, index[STEM].toolCallIds], [["old"], ["new"]]);
  assert.equal(Object.keys(index).length, 2);
  checkPointers(w.dir);
});

test("cards of an index that could not be merged yet are found", () => {
  const w = world();
  text(w, w.dir, "cut-1-0123abcd", "old");
  put(w.dir, "cards.json", { "cut-1-0123abcd": { seqs: [1], toolCallIds: [] } });
  renameSync(w.dir, w.aside);
  mkdirSync(w.dir);
  put(w.dir, "cards.json", { fresh: { seqs: [2], toolCallIds: [] } });
  withLock(join(w.dir, "cards.json"), () => {
    A.recoverAside(w.root);
    assert.deepEqual(Object.keys(A.readCardIndex(w.dir)).sort(), ["cut-1-0123abcd", "fresh"]);
  });
  A.recoverAside(w.root);
  assert.deepEqual(Object.keys(json(join(w.dir, "cards.json"))).sort(), ["cut-1-0123abcd", "fresh"]);
});

test("a child that is aside has a pointer", () => {
  const w = world();
  text(w, w.dir, "cut-1-0123abcd", "text");
  const before = A.pointerOf(w.dir, "cut-1-0123abcd.txt");
  renameSync(w.dir, w.aside);
  assert.deepEqual(A.pointerOf(w.dir, "cut-1-0123abcd.txt"), before);
});

/** Run `change` once, right before the call of fs[name] that `when` says. */
const before = (name, when, change) => {
  let done = false;
  return { [name]: (real) => (...args) => {
    if (!done && when(...args)) {
      done = true;
      change();
    }
    return real(...args);
  } };
};

test("a broken index whose folder is swapped for a healthy one: the healthy one stays", async () => {
  const w = world();
  put(w.dir, "cards.json", "{broken");
  const moved = [];
  await withFs({
    ...before("statSync", (path) => basename(String(path)) === "cards.json", () => {
      renameSync(w.dir, w.aside);
      mkdirSync(w.dir);
      put(w.dir, "cards.json", { theirs: { seqs: [1], toolCallIds: [] } });
    }),
    renameSync: (real) => (from, to) => {
      if (String(from) === join(w.dir, "cards.json")) moved.push(readFileSync(from, "utf8"));
      return real(from, to);
    },
  }, () => A.recordCard(w.dir, "mine", { seqs: [2], toolCallIds: [] }));
  assert.deepEqual(moved, [], "it is never out of its place");
  assert.deepEqual(Object.keys(A.readCardIndex(w.dir)).sort(), ["mine", "theirs"]);
});

test("the folder goes right before a card is written: the new one is in use", () => {
  const w = world();
  claimOwner(w.dir);
  renameSync(w.dir, w.aside);
  A.recordCard(w.dir, "one", { seqs: [1], toolCallIds: [] });
  assert.equal(ownerState(w.dir), "here");
  const v = world();
  claimOwner(v.dir);
  renameSync(v.dir, v.aside);
  mkdirSync(v.dir); // by another process
  A.recordCard(v.dir, "one", { seqs: [1], toolCallIds: [] });
  assert.equal(ownerState(v.dir), "here");
});

test("a file of waiting cards swapped for another of its name right before the delete: its cards stay", async () => {
  const w = world();
  const HELD = "cards.json.held-7-0123abcd";
  put(w.dir, "cards.json", {});
  put(w.dir, HELD, { one: { seqs: [1], toolCallIds: [] } });
  const swap = () => {
    rmSync(join(w.dir, HELD));
    put(w.dir, HELD, { another: { seqs: [2], toolCallIds: [1, 2] } });
  };
  const is = (path) => basename(String(path)) === HELD;
  let done = false;
  const once = (real) => (path, ...rest) => {
    if (!done && is(path)) {
      done = true;
      swap();
    }
    return real(path, ...rest);
  };
  await withFs({ unlinkSync: once, renameSync: once }, () => A.recordCard(w.dir, "mine", { seqs: [3], toolCallIds: [] }));
  assert.ok(done);
  assert.deepEqual(Object.keys(A.readCardIndex(w.dir)).sort(), ["another", "mine", "one"]);
});

test("a pid written in place that 0.5.5 has written over is not believed once this process is gone", async () => {
  const w = world();
  put(w.dir, "owner", `${DEAD}\n`);
  await withFs({ renameSync: () => () => { throw failure("EPERM"); } }, () => claimOwner(w.dir));
  put(w.dir, "owner", `${DEAD}\n`); // "972" over "8236\n"
  rmSync(join(w.dir, `owner.${process.pid}`));
  // As another process sees it after this one has exited.
  for (const name of readdirSync(w.dir).filter((entry) => entry.startsWith("owner.old-"))) if (readFileSync(join(w.dir, name), "utf8") === String(process.pid)) put(w.dir, name, String(DEAD - 1));
  assert.equal(ownerState(w.dir), "uncertain");
});

test("an original that comes back while its backup is repaired stays as it was", async () => {
  const w = world();
  const { path } = captureToolResult({ dir: w.dir, toolCallId: "call", text: "the original", session: w.key });
  renameSync(w.dir, w.aside);
  let done = false;
  const result = await withFs({ openSync: (real) => (file, ...rest) => {
    if (!done && String(file).startsWith(`${path}.tmp-`)) {
      done = true;
      rmSync(w.dir, { recursive: true });
      renameSync(w.aside, w.dir);
      throw failure("ENOENT");
    }
    return real(file, ...rest);
  } }, () => repairToolResult({ dir: w.dir, toolCallId: "call", text: "what the context says", session: w.key }));
  assert.ok(done);
  assert.equal(result.ok, true);
  assert.equal(readFileSync(path, "utf8"), "the original");
});

test("rotation counts what another cleanup has deleted meanwhile", async () => {
  const w = world("old");
  const other = sessionDir(w.root, "newer");
  mkdirSync(other);
  const body = "x".repeat(1000);
  put(w.dir, "cut-1-0123abcd.txt", body);
  put(other, "cut-2-0123abcd.txt", body);
  fs.utimesSync(join(w.dir, "cut-1-0123abcd.txt"), 1, 1);
  let done = false;
  await withFs({ readdirSync: (real) => (path, ...rest) => {
    // Listed (with stat) by then: the look right before the folder is taken aside.
    if (!done && String(path) === w.dir && new Error().stack.includes("contentsOf")) {
      done = true;
      rmSync(w.dir, { recursive: true });
    }
    return real(path, ...rest);
  } }, () => rotateShadow({ dir: w.root, incomingBytes: 10, protectPath: "", sessionKey: "mine", cap: 1500 }));
  assert.ok(done);
  assert.ok(existsSync(join(other, "cut-2-0123abcd.txt")), "there is room already");
});

test("purge ended: a session opened again in the middle is reported as not whole", async () => {
  const w = world("ended");
  for (const i of [1, 2, 3]) text(w, w.dir, `cut-${i}-0123abcd`, "text");
  const ctx = fakeContext({ services: { workspaceRegistry: { archivedSessionIds: [] }, sessions: { list: () => [] } } });
  const layer = { settings: { archiveDir: w.root }, engine: { ctx, sessionState: new Map() }, dir: () => join(w.root, "mine"), state: () => ({ key: "mine" }) };
  let gone = 0;
  const out = await withFs({ unlinkSync: (real) => (path) => {
    real(path);
    if (dirname(String(path)).includes(".purge-") && (gone += 1) === 1) mkdirSync(w.dir);
  } }, () => runCommand(layer, fakeAgent(new FakeSession({ id: "mine" })), "purge ended confirm", { language: "en" }));
  assert.equal(readdirSync(w.dir).filter((name) => name.startsWith("cut-")).length, 2);
  const words = json(new URL("../locale/command/en.json", import.meta.url)).purgeEnded;
  assert.ok(out.text.includes(words.incomplete.replace("{sessions}", "1")), out.text);
  assert.ok(!out.text.includes(words.kept.replace("{sessions}", "1")));
});

test("listing the folds of an older shared folder reads each file a few times, however many there are", async () => {
  const w = world("a.b");
  const old = join(w.root, "ab");
  mkdirSync(old);
  for (let i = 1; i <= 60; i += 1) put(old, `fold-f${i}.json`, { id: `f${i}`, session: i % 2 ? "a.b" : "ab", topic: `t${i}`, children: [] });
  let reads = 0;
  const count = (real) => (...args) => {
    reads += 1;
    return real(...args);
  };
  await withFs({ readFileSync: count }, () => assert.equal(A.listFolds(w.dir).length, 30));
  assert.ok(reads < 60 * 5, `${reads} reads`);
});
