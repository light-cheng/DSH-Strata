// Cards, texts and folds that a write or a put-back could lose: a backup of the
// index that is whole after all, an index that appears or stops half-written at
// the wrong moment, a put-back that fails halfway or comes in two goes, a raw
// backup whose folder is swapped. The other process is played at the exact step.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import fs, { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import * as A from "../lib/archive.js";
import { sessionDir } from "../lib/folder.js";
import { captureToolResult, rawName } from "../raw.js";
import { shadowFileBody } from "../shadow.js";

const base = mkdtempSync(join(tmpdir(), "strata-review-cards-"));
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
const DEAD = 999_999_999;
const STEM = "cut-1-0123abcd";
let n = 0;

function world() {
  const key = `sess${++n}`;
  const root = join(base, `w${n}`);
  const dir = sessionDir(root, key);
  mkdirSync(dir, { recursive: true });
  return { root, dir, key, aside: join(root, `.purge-${DEAD}-1-0123abcd.${key}`), aside2: join(root, `.purge-${DEAD}-9999999999999-0123abcd.${key}`) };
}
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
const failure = (code) => Object.assign(new Error(code), { code });
const card = (i) => ({ seqs: [i], toolCallIds: [] });
const put = (dir, name, body) => writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
const index = (w) => JSON.parse(readFileSync(join(w.dir, "cards.json"), "utf8"));
const held = (dir) => readdirSync(dir).filter((name) => name.startsWith("cards.json.held-"));
const text = (w, dir, stem, body) => put(dir, `${stem}.txt`, shadowFileBody(w.key, body));
const fold = (w, dir, number, topic, ...children) => put(dir, `fold-f${number}.json`, { id: `f${number}`, session: w.key, topic, children, cards: [], nodes: [] });
const child = (dir, id) => ({ kind: "fold", id, pointer: A.pointerOf(dir, `fold-${id}.json`) });
const byTopic = (dir) => Object.fromEntries(A.listFolds(dir).map((record) => [record.topic, record]));
/** Fail fs[name] on a path (first or second argument) as long as `on()`. */
const failing = (path, names, code = "EIO", on = () => true) => Object.fromEntries(names.map((name) => [name, (real) => (...args) => {
  if (on() && args.slice(0, 2).some((arg) => String(arg) === path)) throw failure(code);
  return real(...args);
}]));

// ------------------------------------------------------------------ the index

test("a waiting card the index has another entry for: the index's is the one brought back later", () => {
  const w = world();
  put(w.dir, "cards.json", { both: card(1) });
  put(w.dir, "cards.json.held-7-0123abcd", { both: card(9), waited: card(2) });
  A.recordCard(w.dir, "one", card(3));
  put(w.dir, "cards.json", { theirs: card(4) }); // 0.5.5, from what it read long ago
  A.recordCard(w.dir, "two", card(5));
  assert.deepEqual(index(w).both, card(1));
  assert.deepEqual(index(w).waited, card(2));
});

test("a card of a late backup, or one brought back during a write, that the index had too is brought back later", () => {
  const w = world();
  put(w.dir, "cards.json", { both: card(1) });
  put(w.dir, "cards.json.bad", { both: card(9) });
  A.recordCard(w.dir, "one", card(2));
  assert.equal(existsSync(join(w.dir, "cards.json.bad")), false);
  put(w.dir, "cards.json", { theirs: card(3) });
  A.recordCard(w.dir, "two", card(4));
  assert.deepEqual(index(w).both, card(1));

  const x = world();
  put(x.dir, "cards.json", { before: card(1) });
  let done = false;
  withFs({ renameSync: (real) => (from, to) => {
    real(from, to);
    if (!done && String(to) === join(x.dir, "cards.json")) {
      done = true;
      put(x.dir, "cards.json", { theirs: card(2) }); // 0.5.5, over the write at work
    }
  } }, () => A.recordCard(x.dir, "one", card(3)));
  assert.ok(done);
  assert.deepEqual(index(x).before, card(1));
  put(x.dir, "cards.json", { theirs: card(2) }); // and once more, after it
  A.recordCard(x.dir, "two", card(4));
  assert.deepEqual(Object.keys(index(x)).sort(), ["before", "one", "theirs", "two"]);
});

test("cards that came from the session log are brought back too when 0.5.5 writes over them", () => {
  const w = world();
  put(w.dir, "cards.json", { a: card(1) });
  const rebuild = () => ({ a: card(1), logged: card(2) });
  A.recordCard(w.dir, "one", card(3), { rebuild });
  put(w.dir, "cards.json", { a: card(1) });
  A.recordCard(w.dir, "two", card(4), { rebuild });
  assert.deepEqual(Object.keys(index(w)).sort(), ["a", "logged", "one", "two"]);
});

test("a backup that is whole after all is not pushed out by the next broken index", () => {
  const w = world();
  put(w.dir, "cards.json.bad", { late: card(1) });
  put(w.dir, "cards.json", "{broken");
  A.recordCard(w.dir, "one", card(2));
  assert.deepEqual(Object.keys(index(w)).sort(), ["late", "one"]);
  // Also when the write itself fails.
  put(w.dir, "cards.json.bad", { late2: card(1) });
  put(w.dir, "cards.json", "{broken");
  const file = join(w.dir, "cards.json");
  withFs({ linkSync: (real) => (from, to) => {
    if (String(to) === file) throw failure("EIO");
    return real(from, to);
  }, writeFileSync: (real) => (to, ...rest) => {
    if (String(to) === file) throw failure("EIO");
    return real(to, ...rest);
  } }, () => A.recordCard(w.dir, "two", card(3)));
  assert.deepEqual(A.readCardIndex(w.dir).late2, card(1));
});

test("0.5.5 writes a new index right after the broken one was put away: its cards stay", () => {
  const w = world();
  put(w.dir, "cards.json", "{broken");
  let done = false;
  withFs({ renameSync: (real) => (from, to) => {
    real(from, to);
    if (!done && basename(String(to)) === "cards.json.bad") {
      done = true;
      put(w.dir, "cards.json", { fresh: card(1) });
    }
  } }, () => A.recordCard(w.dir, "one", card(2)));
  assert.ok(done);
  assert.deepEqual(Object.keys(index(w)).sort(), ["fresh", "one"]);
});

test("0.5.5 stops for long in the middle of writing the index that ours replaces: its cards are found", { skip: process.platform === "win32" }, () => {
  const w = world();
  put(w.dir, "cards.json", { a: card(1) });
  const all = JSON.stringify({ a: card(1), theirs: card(2) });
  let fd;
  withFs({ renameSync: (real) => (from, to) => {
    if (fd === undefined && String(to) === join(w.dir, "cards.json")) {
      fd = openSync(to, "w");
      writeSync(fd, all.slice(0, 20));
    }
    return real(from, to);
  } }, () => A.recordCard(w.dir, "one", card(3)));
  writeSync(fd, all.slice(20));
  closeSync(fd);
  assert.deepEqual(A.readCardIndex(w.dir).theirs, card(2));
  A.recordCard(w.dir, "two", card(4));
  assert.deepEqual(Object.keys(index(w)).sort(), ["a", "one", "theirs", "two"]);
  assert.deepEqual(held(w.dir), []);
});

test("0.5.5 has the index open when ours takes its place, and empties it only then: its cards are found", { skip: process.platform === "win32" }, () => {
  const w = world();
  const file = join(w.dir, "cards.json");
  put(w.dir, "cards.json", { a: card(1) });
  let fd;
  let done = false;
  withFs({ renameSync: (real) => (from, to) => {
    if (fd === undefined && String(to) === file) fd = openSync(to, "r+");
    return real(from, to);
  }, openSync: (real) => (path, ...rest) => {
    if (fd !== undefined && !done && String(path) === file) {
      done = true;
      fs.ftruncateSync(fd, 0);
      writeSync(fd, JSON.stringify({ a: card(1), theirs: card(2) }), 0);
      closeSync(fd);
    }
    return real(path, ...rest);
  } }, () => A.recordCard(w.dir, "one", card(3)));
  assert.ok(done);
  assert.deepEqual(Object.keys(index(w)).sort(), ["a", "one", "theirs"]);
  assert.deepEqual(held(w.dir), []);
});

test("a purge that could not list the folder forgets no card", () => {
  const w = world();
  text(w, w.dir, STEM, "text");
  A.recordCard(w.dir, STEM, card(1));
  withFs({ readdirSync: (real) => (path, ...rest) => {
    if (String(path) === w.dir) throw failure("EACCES");
    return real(path, ...rest);
  } }, () => assert.equal(A.purgeArchive(w.dir).failed, 1));
  put(w.dir, "cards.json", {});
  A.recordCard(w.dir, "one", card(2));
  assert.deepEqual(Object.keys(index(w)).sort(), [STEM, "one"].sort());
});

// ------------------------------------------------------------------ put back

/** The session's folder is aside with a text, its card and a fold of it; the new one has another text of that name. */
function collision() {
  const w = world();
  text(w, w.dir, STEM, "old text");
  put(w.dir, "cards.json", { [STEM]: { seqs: [1], toolCallIds: ["old"] } });
  put(w.dir, "fold-f1.json", { id: "f1", session: w.key, topic: "of the old", children: [{ kind: "card", id: STEM, pointer: A.pointerOf(w.dir, `${STEM}.txt`) }], cards: [{ id: STEM }], nodes: [] });
  renameSync(w.dir, w.aside);
  mkdirSync(w.dir);
  text(w, w.dir, STEM, "new text");
  put(w.dir, "cards.json", { [STEM]: { seqs: [2], toolCallIds: ["new"] } });
  return w;
}
function checkOld(w) {
  const { id } = byTopic(w.dir)["of the old"].children[0];
  assert.equal(A.readArchiveText(w.dir, id).text, "old text");
  assert.equal(A.readArchiveText(w.dir, STEM).text, "new text");
  const cards = A.readCardIndex(w.dir);
  assert.deepEqual([cards[id]?.toolCallIds, cards[STEM]?.toolCallIds], [["old"], ["new"]]);
}

test("a text that cannot be put back yet: the cards and folds that name it wait with it", () => {
  const w = collision();
  let on = true;
  const real = w.aside;
  withFs({ readFileSync: (read) => (path, ...rest) => {
    if (on && String(path).includes(".purge-") && basename(String(path)) === `${STEM}.txt`) throw failure("EIO");
    return read(path, ...rest);
  } }, () => A.recoverAside(w.root));
  on = false;
  assert.ok(!existsSync(real));
  A.recoverAside(w.root);
  checkOld(w);
  assert.deepEqual(readdirSync(w.root), [w.key]);
});

test("the folder it was being put into goes aside in between: the new names are not forgotten", () => {
  const w = collision();
  const index = join(w.dir, "cards.json");
  // The text gets there, the index and the fold do not.
  withFs(failing(`${index}.lock`, ["linkSync", "writeFileSync"]), () => withFs({ writeFileSync: (real) => (path, ...rest) => {
    if (basename(String(path)).startsWith("fold-f1.json") || String(path) === `${index}.lock`) throw failure("EIO");
    return real(path, ...rest);
  }, linkSync: (real) => (from, to) => {
    if (basename(String(to)).startsWith("fold-f1.json") || String(to) === `${index}.lock`) throw failure("EIO");
    return real(from, to);
  } }, () => A.recoverAside(w.root)));
  assert.equal(readdirSync(w.dir).filter((name) => name.endsWith(".txt")).length, 2);
  renameSync(w.dir, w.aside2);
  A.recoverAside(w.root);
  A.recoverAside(w.root);
  checkOld(w);
  assert.deepEqual(readdirSync(w.root), [w.key]);
});

test("put back twice, a child with a higher number than its parent: the parent finds it", () => {
  const w = world();
  fold(w, w.dir, 3, "child");
  fold(w, w.dir, 2, "parent", child(w.dir, "f3"));
  renameSync(w.dir, w.aside);
  mkdirSync(w.dir);
  fold(w, w.dir, 3, "another");
  A.recoverAside(w.root);
  const folds = byTopic(w.dir);
  assert.equal(folds.parent.children[0].id, folds.child.id);
  assert.deepEqual(folds.parent.children[0].pointer, A.pointerOf(w.dir, `fold-${folds.child.id}.json`));
});

test("a backup that is whole after all is put back as cards, by the names their texts have now", () => {
  const w = collision();
  rmSync(join(w.aside, "cards.json"));
  put(w.aside, "cards.json.bad", { [STEM]: { seqs: [1], toolCallIds: ["old"] } });
  put(w.dir, "cards.json.bad", { other: card(3) });
  A.recoverAside(w.root);
  checkOld(w);
  assert.deepEqual(A.readCardIndex(w.dir).other, card(3));
});

test("waiting cards that cannot be deleted aside are put back once, however often it is tried", () => {
  for (const mapped of [false, true]) {
    const w = mapped ? collision() : world();
    if (!mapped) {
      renameSync(w.dir, w.aside);
      mkdirSync(w.dir);
    }
    rmSync(join(w.aside, "cards.json"), { force: true });
    put(w.aside, "cards.json.held-7-0123abcd", { [STEM]: { seqs: [1], toolCallIds: ["old"] } });
    withFs({ unlinkSync: (real) => (path) => {
      if (String(path).includes(".purge-") && basename(String(path)).startsWith("cards.json.held-")) throw failure("EBUSY");
      return real(path);
    } }, () => {
      for (let i = 0; i < 4; i += 1) A.recoverAside(w.root);
    });
    assert.equal(held(w.dir).length, 1, `renamed text: ${mapped}`);
    A.recoverAside(w.root);
    assert.equal(held(w.dir).length, 1);
    assert.deepEqual(readdirSync(w.root), [w.key]);
  }
});

// ------------------------------------------------------------------ raw backups

const raw = (w) => join(w.dir, rawName("call"));
const theirsWhole = (w, body) => assert.equal(captureToolResult({ dir: w.dir, toolCallId: "call", text: body, session: w.key }).ok, true);

test("the folder is swapped before the checksum record is written: another writer's pair stays whole", () => {
  const w = world();
  let done = false;
  const swap = (real) => (path, ...rest) => {
    if (!done && String(rest[0]).endsWith(".meta.json") || !done && String(path).endsWith(".meta.json")) {
      done = true;
      renameSync(w.dir, w.aside);
      mkdirSync(w.dir);
      theirsWhole(w, "what the other writer saw");
    }
    return real(path, ...rest);
  };
  withFs({ writeFileSync: swap, linkSync: swap }, () => captureToolResult({ dir: w.dir, toolCallId: "call", text: "mine", session: w.key }));
  assert.ok(done);
  assert.equal(A.readArchiveText(w.dir, "call").text, "what the other writer saw");
});

test("a checksum record that fails takes back only the text this write made", () => {
  for (const same of [false, true]) {
    const w = world();
    // The folder goes right after the text is there; another writer makes it anew, with the same or another text.
    let step = 0;
    const isMeta = (args) => args.slice(0, 2).some((arg) => String(arg) === `${raw(w)}.meta.json`);
    const patch = (real) => (...args) => {
      if (!isMeta(args) || step === 2) return real(...args);
      if (step === 0) {
        step = 2;
        renameSync(w.dir, w.aside);
        mkdirSync(w.dir);
        theirsWhole(w, same ? "mine" : "theirs");
        step = 1;
        throw failure("ENOENT");
      }
      throw failure("EACCES");
    };
    withFs({ writeFileSync: patch, linkSync: patch }, () => captureToolResult({ dir: w.dir, toolCallId: "call", text: "mine", session: w.key }));
    assert.ok(step > 0);
    assert.equal(A.readArchiveText(w.dir, "call").text, same ? "mine" : "theirs");
  }
});

test("which file was written is known from the write, not looked up after it", () => {
  const w = world();
  let done = false;
  let inMeta = false;
  withFs({
    // Right after the text was written the folder is another one, with another writer's text.
    statSync: (real) => (path, ...rest) => {
      if (!done && String(path) === raw(w) && existsSync(raw(w))) {
        done = true;
        renameSync(w.dir, w.aside);
        mkdirSync(w.dir);
        writeFileSync(raw(w), "another writer's");
      }
      return real(path, ...rest);
    },
    ...Object.fromEntries(["linkSync", "writeFileSync"].map((name) => [name, (real) => (...args) => {
      if (args.slice(0, 2).some((arg) => String(arg).endsWith(".meta.json"))) {
        inMeta = true;
        throw failure("EACCES");
      }
      return real(...args);
    }])),
  }, () => captureToolResult({ dir: w.dir, toolCallId: "call", text: "mine", session: w.key }));
  assert.ok(inMeta);
  const kept = [w.dir, w.aside].filter((dir) => existsSync(join(dir, basename(raw(w))))).map((dir) => readFileSync(join(dir, basename(raw(w))), "utf8"));
  assert.ok(!done || kept.includes("another writer's"));
});

test("the folder is swapped for an empty one right after the checksum record: the text is written there too", () => {
  const w = world();
  let done = false;
  withFs({ linkSync: (real) => (from, to) => {
    if (!done && String(to).endsWith(".meta.json")) {
      done = true;
      renameSync(w.dir, w.aside);
      mkdirSync(w.dir);
      writeFileSync(from, readFileSync(join(w.aside, basename(String(from)))));
    }
    return real(from, to);
  } }, () => assert.equal(captureToolResult({ dir: w.dir, toolCallId: "call", text: "mine", session: w.key }).ok, true));
  assert.ok(done);
  assert.equal(A.readArchiveText(w.dir, "call").text, "mine");
  assert.ok(existsSync(raw(w)));
});
