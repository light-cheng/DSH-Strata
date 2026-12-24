// Two session ids with one folder name (lib/folder.js): neither writes to,
// changes or deletes the other's archive, and each finds its own.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeAgent, fakeContext, FakeSession } from "./helpers/fake-dsh.mjs";

const base = mkdtempSync(join(tmpdir(), "strata-folder-"));
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const { default: Engine } = await import("../index.js");
const { rotateShadow, sessionDir, shadowFileBody } = await import("../shadow.js");
const { rawName } = await import("../raw.js");
const A = await import("../lib/archive.js");
const { createArchiveService } = await import("../lib/archive-service.js");
const { archiveUpkeep } = await import("../gate.js");
const { runCommand } = await import("../lib/command.js");
const { followDeletedSessions, readSource, recordSessionSource, resetFollowState } = await import("../lib/follow.js");
const { FolderNames } = await import("../lib/folder.js");
const { readArchiveState } = await import("../lib/retention.js");

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 1);
const DEAD = 999_999_999;
const hash = (id) => createHash("sha256").update(id).digest("hex").slice(0, 8);
let n = 0;
writeFileSync(join(base, "case"), "");
const IGNORES_CASE = existsSync(join(base, "CASE"));

function world() {
  const root = join(base, `w${++n}`);
  const archiveRoot = join(root, "archive");
  const sessions = join(root, "sessions");
  const loaded = new Map();
  const log = (id) => join(sessions, "proj", encodeURIComponent(id), "session.v3.jsonl");
  const w = {
    archiveRoot,
    sessions,
    dir: (name) => join(archiveRoot, name),
    ctx: {
      sessions: { get: (id) => loaded.get(id), list: () => [...loaded].map(([id, session]) => ({ id, ...session })) },
      sessionPersistence: { config: { root: sessions }, stat: async (id) => (existsSync(log(id)) ? { location: { kind: "jsonl", path: log(id) } } : undefined) },
    },
    up(id) {
      mkdirSync(dirname(log(id)), { recursive: true });
      writeFileSync(log(id), "{}\n");
    },
    down: (id) => rmSync(dirname(log(id)), { recursive: true }),
    /** DSH has the session loaded, with these tool calls in its log. */
    load: (id, ...calls) => loaded.set(id, { snapshotEvents: () => calls.map((callId) => ({ type: "tool/call", data: { callId, name: "bash", arguments: "{}" } })) }),
    unload: (id) => loaded.delete(id),
    async gone(...ids) {
      for (const id of ids) w.down(id);
      let deleted = 0;
      for (let at = 0; at <= 8 * 24; at += 12) deleted += (await followDeletedSessions(w.ctx, archiveRoot, { now: T0 + at * HOUR })).deleted;
      return deleted;
    },
    async engine(fn) {
      process.env.STRATA_SHADOW_DIR = archiveRoot;
      try {
        return await fn(new Engine(fakeContext({ services: { sessions: w.ctx.sessions, sessionPersistence: w.ctx.sessionPersistence } }), {}));
      } finally {
        delete process.env.STRATA_SHADOW_DIR;
      }
    },
  };
  mkdirSync(archiveRoot, { recursive: true });
  // The engine keeps a session on the archive root it first used: an id of its own per world.
  w.stay = `stay${n}`;
  w.up(w.stay);
  return w;
}

/** Files as 0.5.5 left them: no source.json. */
function text(dir, id, body, name = "cut-1-0123abcd.txt") {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), shadowFileBody(id, body));
}
function raw(dir, call, body) {
  mkdirSync(dir, { recursive: true });
  const bytes = Buffer.from(body);
  writeFileSync(join(dir, rawName(call)), bytes);
  writeFileSync(join(dir, `${rawName(call)}.meta.json`), JSON.stringify({ toolCallId: call, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }));
}
function fold(dir, id, number, summary) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `fold-f${number}.json`), JSON.stringify({ id: `f${number}`, session: id, topic: summary, summary, children: [], cards: [], tools: [], nodes: [] }));
}
const result = (call, content = `output of ${call}`) => ({ type: "tool/result", data: { message: { toolCallId: call, content }, turn: 1 } });
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
/** As a process that has exited leaves it. */
const abandon = (dir) => {
  writeFileSync(join(dir, "owner"), `${DEAD}\n`);
  rmSync(join(dir, `owner.${process.pid}`));
};
const contents = (dir) => Object.fromEntries(readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name), "utf8")]));

test("an id that loses no character has the folder name it always had", () => {
  const w = world();
  for (const id of ["0190f7a2-6c1e-7d43-9f0e-2b7c5d1a8e44", "session-0190f7a2-6c1e-7d43-9f0e-2b7c5d1a8e44", "session-1", "A_b-C", "default"]) {
    assert.equal(sessionDir(w.archiveRoot, id), w.dir(id));
    raw(w.dir(id), "call-1", "old"); // an old folder that does not say whose it is
    assert.equal(sessionDir(w.archiveRoot, id), w.dir(id));
  }
});

test("an id that loses characters: a hashed name, but for an old folder that is its own", () => {
  const w = world();
  assert.equal(sessionDir(w.archiveRoot, "a.b"), w.dir(`ab-${hash("a.b")}`));
  text(w.dir("ab"), "a.b", "old");
  assert.equal(sessionDir(w.archiveRoot, "a.b"), w.dir("ab"));
  assert.equal(sessionDir(w.archiveRoot, "ab"), w.dir(`ab-${hash("ab")}`));
  fold(w.dir("cd"), "c d", 1, "spaces are in a fold's record");
  assert.equal(sessionDir(w.archiveRoot, "c d"), w.dir("cd"));
  text(w.dir("ef"), "e f", "not in a text's first line");
  assert.equal(sessionDir(w.archiveRoot, "e f"), w.dir(`ef-${hash("e f")}`));
  assert.equal(A.readArchiveText(sessionDir(w.archiveRoot, "e f"), "cut-1-0123abcd").ok, true, "but it can be read");
});

test("once a session has a hashed folder it stays there, also when the other one is gone", () => {
  const w = world();
  text(w.dir("ab"), "a.b", "old");
  const mine = sessionDir(w.archiveRoot, "ab");
  mkdirSync(mine);
  rmSync(w.dir("ab"), { recursive: true });
  assert.equal(sessionDir(w.archiveRoot, "ab"), mine);
  raw(w.dir("ab"), "call-1", "someone's"); // and when there is a new one that does not say whose it is
  assert.equal(sessionDir(w.archiveRoot, "ab"), mine);
});

test("while a cleanup has the folder aside, no second one is made for its session", () => {
  const w = world();
  text(w.dir("ab"), "a.b", "old");
  fs.renameSync(w.dir("ab"), w.dir(`.purge-${process.pid}-${Date.now()}-0123abcd.ab`));
  assert.equal(sessionDir(w.archiveRoot, "a.b"), w.dir("ab"));
  assert.equal(sessionDir(w.archiveRoot, "ab"), w.dir(`ab-${hash("ab")}`));
});

for (const [name, owned] of [["with a text that names it", true], ["with raw backups only", false]]) {
  test(`an old archive of a.b ${name}: ab uses the name, is deleted, and a.b's originals stay`, async () => {
    resetFollowState();
    const w = world();
    const [first, second] = [`a.b${n}`, `ab${n}`];
    w.up(first);
    w.up(second);
    const plain = w.dir(second);
    if (owned) text(plain, first, "the first one's original");
    else raw(plain, "call-of-first", "the first one's original");
    const before = contents(plain);
    let path;
    await w.engine(async (engine) => {
      engine.ensureArchiveDir(w.stay);
      path = engine.captureOne({ id: second }, result("call-of-second")).path;
      await settle();
    });
    assert.equal(dirname(path) === plain, !owned);
    abandon(dirname(path));
    await w.gone(second);
    const now = contents(plain);
    for (const [file, body] of Object.entries(before)) assert.equal(now[file], body, file);
    if (owned) {
      assert.deepEqual(now, before, "nothing written there either");
      assert.equal(existsSync(path), false, "the second one's own archive followed it");
    }
  });
}

test("files that cannot be told keep an archive from being followed, until they can", async () => {
  resetFollowState();
  const w = world();
  await recordSessionSource(w.ctx, w.stay, (mkdirSync(w.dir(w.stay)), w.dir(w.stay)));
  w.up("sess");
  raw(w.dir("sess"), "call-1", "old");
  const record = () => recordSessionSource(w.ctx, "sess", w.dir("sess"));
  assert.deepEqual(await record(), { written: true, reason: "unproven" });
  text(w.dir("sess"), "sess", "new"); // what it writes itself proves nothing about the rest
  assert.equal((await record()).reason, "unproven");
  assert.equal(readSource(w.dir("sess")), null);
  w.load("sess", "call-2");
  assert.equal((await record()).reason, "unproven", "another call");
  w.load("sess", "call-1", "call-2");
  assert.equal((await record()).reason, "recorded");
  assert.equal(readSource(w.dir("sess")).sessionId, "sess");
  w.unload("sess");
  assert.equal((await record()).reason, "unchanged");
  assert.equal(await w.gone("sess"), 1);
});

test("the engine proves an old archive by the calls in the session's log", async () => {
  resetFollowState();
  const w = world();
  w.up("sess");
  raw(w.dir("sess"), "call-1", "old");
  const events = ["call-1", "call-2"].map((callId) => ({ type: "tool/call", data: { callId, name: "bash", arguments: "{}" } }));
  await w.engine(async (engine) => {
    engine.captureOne({ id: "sess", snapshotEvents: () => events }, result("call-2"));
    await settle();
  });
  assert.equal(readSource(w.dir("sess"))?.sessionId, "sess");
});

test("a followed folder that 0.5.5 has since put another session's text into is kept", async () => {
  resetFollowState();
  const w = world();
  await recordSessionSource(w.ctx, w.stay, (mkdirSync(w.dir(w.stay)), w.dir(w.stay)));
  w.up("ab");
  text(w.dir("ab"), "ab", "own");
  assert.equal((await recordSessionSource(w.ctx, "ab", w.dir("ab"))).reason, "recorded");
  text(w.dir("ab"), "a.b", "the other's", "cut-2-0123abcd.txt");
  assert.equal(await w.gone("ab"), 0);
  assert.ok(existsSync(join(w.dir("ab"), "cut-2-0123abcd.txt")));
});

test("old files put back into a folder claimed meanwhile make it unproven, not a conflict", async () => {
  const w = world();
  w.up("sess");
  const aside = w.dir(`.purge-${DEAD}-1-0123abcd.sess`);
  raw(aside, "call-1", "old");
  mkdirSync(w.dir("sess"));
  assert.equal((await recordSessionSource(w.ctx, "sess", w.dir("sess"))).reason, "recorded");
  A.recoverAside(w.archiveRoot);
  assert.equal(existsSync(aside), false);
  assert.ok(existsSync(join(w.dir("sess"), rawName("call-1"))));
  assert.equal(readSource(w.dir("sess")), null);
  w.load("sess", "call-1");
  assert.equal((await recordSessionSource(w.ctx, "sess", w.dir("sess"))).reason, "recorded");
});

test("an unproven archive can still be purged by hand", async () => {
  const w = world();
  w.up("sess");
  raw(w.dir("sess"), "call-1", "old");
  assert.equal((await recordSessionSource(w.ctx, "sess", w.dir("sess"))).reason, "unproven");
  const ctx = fakeContext({ services: { workspaceRegistry: { archivedSessionIds: [] } } });
  runCommand({ settings: { archiveDir: w.archiveRoot }, engine: { ctx, sessionState: new Map() }, dir: () => w.dir("mine"), state: () => ({ key: "mine" }) }, fakeAgent(new FakeSession({ id: "mine" })), "purge ended confirm", { language: "en" });
  assert.equal(existsSync(w.dir("sess")), false);
});

// ------------------------------------------------------------------ reading

/** `a.b` and `ab` both wrote to `ab` under 0.5.5; each now has what it saves in its own folder. */
function shared() {
  const w = world();
  text(w.dir("ab"), "a.b", "pear of a.b", "cut-1-0123abcd.txt");
  text(w.dir("ab"), "ab", "apple of ab", "cut-2-0123abcd.txt");
  fold(w.dir("ab"), "a.b", 1, "pear fold");
  fold(w.dir("ab"), "ab", 2, "apple fold");
  raw(w.dir("ab"), "call-of-ab", "apple output");
  const dir = sessionDir(w.archiveRoot, "ab");
  assert.equal(dir, w.dir(`ab-${hash("ab")}`));
  text(dir, "ab", "apple of ab, new", "cut-3-0123abcd.txt");
  return { w, dir };
}

test("recall: a session's new folder and its files in the old one, never the other's", () => {
  const { dir } = shared();
  assert.equal(A.readArchiveText(dir, "cut-3-0123abcd").text, "apple of ab, new");
  assert.equal(A.readArchiveText(dir, "cut-2-0123abcd").text, "apple of ab");
  assert.equal(A.readArchiveText(dir, "call-of-ab").text, "apple output");
  assert.equal(A.readArchiveText(dir, "cut-1-0123abcd").ok, false);
  assert.equal(A.readFold(dir, "f2").summary, "apple fold");
  assert.equal(A.readFold(dir, "f1"), null);
  assert.equal(A.pointerOf(dir, "cut-2-0123abcd.txt").missing, undefined);
  assert.equal(A.pointerOf(dir, "cut-1-0123abcd.txt").missing, true);
  assert.equal(A.lastFoldNumber(dir), 2, "a new fold takes no number of an old one");
});

test("the card list: the same", () => {
  const { w, dir } = shared();
  writeFileSync(join(w.dir("ab"), "cards.json"), JSON.stringify({ "cut-1-0123abcd": { seqs: [1] }, "cut-2-0123abcd": { seqs: [2] } }));
  assert.deepEqual(Object.keys(A.readCardIndex(dir)), ["cut-2-0123abcd"]);
});

test("a raw backup that may be a.b's is still found by its call after ab took the old folder", async () => {
  const w = world();
  raw(w.dir("ab"), "call-of-a.b", "a.b's output");
  await recordSessionSource(w.ctx, "ab", (w.up("ab"), w.dir("ab")));
  const dir = sessionDir(w.archiveRoot, "a.b");
  assert.notEqual(dir, w.dir("ab"));
  assert.equal(A.readArchiveText(dir, "call-of-a.b").text, "a.b's output");
  assert.deepEqual(A.listDocuments(dir), [], "not listed: it cannot be told whose it is");
});

test("search: the same", () => {
  const { dir } = shared();
  assert.deepEqual(A.listDocuments(dir).map((doc) => doc.id).sort(), ["cut-2-0123abcd", "cut-3-0123abcd", "f2"]);
  assert.deepEqual(A.listFolds(dir).map((record) => record.id), ["f2"]);
});

test("strata://archive links and the archive service: the same", async () => {
  const { w } = shared();
  const service = createArchiveService({ fallbackRoot: () => w.archiveRoot });
  const open = async (session, id) => {
    const ref = A.parseArchiveRef(A.formatArchiveRef(session, id));
    return service.get(ref.sessionId, ref.archiveId);
  };
  assert.equal((await open("ab", "cut-2-0123abcd")).text, "apple of ab");
  assert.equal((await open("ab", "cut-3-0123abcd")).text, "apple of ab, new");
  assert.equal((await open("ab", "cut-1-0123abcd")).status, "missing");
  assert.equal((await open("a.b", "cut-1-0123abcd")).text, "pear of a.b");
  assert.equal((await open("a.b", "cut-3-0123abcd")).status, "missing");
  assert.equal((await open("ab", "f2")).summary, "apple fold");
  assert.deepEqual(service.exists("ab", "f1"), { ok: false, status: "missing" });
});

test("the service finds what is only in the old folder, before the session has a new one", async () => {
  const w = world();
  raw(w.dir("ab"), "call-1", "output");
  const service = createArchiveService({ fallbackRoot: () => w.archiveRoot });
  assert.equal((await service.get("a.b", "call-1")).text, "output");
  assert.equal(existsSync(sessionDir(w.archiveRoot, "a.b")), false, "reading makes no folder");
});

// ------------------------------------------------------------------ cleanups

test("cleanups keep a session under either name and in any case", () => {
  const names = new FolderNames(["A.b"]);
  for (const name of ["Ab", "ab", `Ab-${hash("A.b")}`, `ab-${hash("A.b")}`]) assert.ok(names.has(name), name);
  assert.ok(!names.has("abc"));
  assert.ok(readArchiveState({ workspaceRegistry: { archivedSessionIds: ["A.b"] } }).ids.has(`ab-${hash("A.b")}`));
});

test("no cleanup touches the hashed folder of an open or archived session", async () => {
  for (const [archivedSessionIds, open] of [[["a.b"], []], [[], ["a.b"]]]) {
    const w = world();
    const dir = sessionDir(w.archiveRoot, "a.b");
    text(dir, "a.b", "x".repeat(500));
    text(w.dir("ended"), "ended", "x".repeat(500));
    for (const folder of [dir, w.dir("ended")]) utimesSync(join(folder, "cut-1-0123abcd.txt"), 1, 1);
    const ctx = fakeContext({ services: { workspaceRegistry: { archivedSessionIds }, sessions: { list: () => open.map((id) => ({ id })) } } });
    const layer = { settings: { archiveDir: w.archiveRoot }, engine: { ctx, sessionState: new Map() }, dir: () => w.dir("mine"), state: () => ({ key: "mine" }) };
    runCommand(layer, fakeAgent(new FakeSession({ id: "mine" })), "purge ended confirm", { language: "en" });
    assert.equal(existsSync(w.dir("ended")), false);
    assert.ok(existsSync(dir));
    text(w.dir("ended"), "ended", "x".repeat(500));
    rotateShadow({ dir: w.archiveRoot, incomingBytes: 10, protectPath: "", sessionKey: open[0] ?? "mine", cap: 100, keepSession: (key) => readArchiveState(ctx).ids.has(key) });
    assert.equal(existsSync(join(w.dir("ended"), "cut-1-0123abcd.txt")), false);
    assert.ok(existsSync(join(dir, "cut-1-0123abcd.txt")));
  }
});

test("a hashed folder is followed, expires and is counted like any other", async () => {
  resetFollowState();
  const w = world();
  w.up("hash.ed");
  await w.engine(async (engine) => {
    engine.ensureArchiveDir(w.stay);
    engine.captureOne({ id: "hash.ed" }, result("call-1"));
    await settle();
  });
  const dir = sessionDir(w.archiveRoot, "hash.ed");
  assert.equal(readSource(dir)?.sessionId, "hash.ed");
  assert.ok(A.listSessionArchives(w.archiveRoot).some((row) => row.dir === dir && row.bytes > 0));
  abandon(dir);
  assert.equal(await w.gone("hash.ed"), 1);
  assert.equal(existsSync(dir), false);
  text(dir, "hash.ed", "old");
  utimesSync(join(dir, "cut-1-0123abcd.txt"), 1, 1);
  archiveUpkeep({ archiveDir: w.archiveRoot, archiveKeepDays: 1, archiveMaxMB: 0 });
  assert.equal(existsSync(dir), false);
});

test("/strata purge deletes the session's own folder, not the one with its plain name", async () => {
  const w = world();
  text(w.dir("purged"), "pur.ged", "the other's original");
  await w.engine(async (engine) => {
    const { path } = engine.captureOne({ id: "purged" }, result("call-1"));
    const layer = { engine, settings: { archiveDir: w.archiveRoot }, dir: () => engine.archiveDir("purged"), state: () => ({ key: "purged" }) };
    runCommand(layer, fakeAgent(new FakeSession({ id: "purged" })), "purge confirm", { language: "en" });
    assert.equal(existsSync(path), false);
  });
  assert.ok(existsSync(join(w.dir("purged"), "cut-1-0123abcd.txt")));
});

// ------------------------------------------------------------------ a disk that ignores case

test("Ab and ab: the second one gets a folder of its own", { skip: !IGNORES_CASE && "this disk tells case apart" }, async () => {
  const w = world();
  await w.engine(async (engine) => {
    const first = engine.captureOne({ id: "Ab" }, result("call-Ab")).path;
    const second = engine.captureOne({ id: "ab" }, result("call-ab")).path;
    await settle();
    assert.equal(basename(dirname(first)), "Ab");
    assert.equal(basename(dirname(second)), `ab-${hash("ab")}`);
  });
  // An old folder that says nothing but its name.
  raw(w.dir("Cd"), "call-1", "old");
  assert.equal(sessionDir(w.archiveRoot, "cd"), w.dir(`cd-${hash("cd")}`));
  assert.equal(sessionDir(w.archiveRoot, "Cd"), w.dir("Cd"));
});

test("the folder is claimed by another id between the look and the claim: another folder, and the claim stands", async () => {
  const w = world();
  const file = join(w.dir("late"), "source.json");
  const real = fs.linkSync;
  fs.linkSync = (from, to) => {
    if (String(to) === file && !existsSync(file)) writeFileSync(file, JSON.stringify({ v: 1, sessionId: "se.ss", root: w.sessions, pending: true }));
    return real(from, to);
  };
  syncBuiltinESMExports();
  try {
    await w.engine(async (engine) => {
      assert.equal(basename(dirname(engine.captureOne({ id: "late" }, result("call-1")).path)), `late-${hash("late")}`);
    });
  } finally {
    fs.linkSync = real;
    syncBuiltinESMExports();
  }
  assert.deepEqual(contents(w.dir("late")), { "source.json": JSON.stringify({ v: 1, sessionId: "se.ss", root: w.sessions, pending: true }) });
});

test("two processes use Ab<i> and ab<i> for the first time at once: two folders each time", { skip: !IGNORES_CASE && "this disk tells case apart", timeout: 60_000 }, async () => {
  const w = world();
  const rounds = 150;
  const children = ["Ab", "ab"].map((prefix) => {
    const child = fork(fileURLToPath(new URL("./fixtures/folder-race.fixture.mjs", import.meta.url)), [w.archiveRoot, w.sessions, prefix, rounds], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const next = () => new Promise((resolve, reject) => {
      child.once("message", resolve);
      child.once("error", reject);
    });
    return { next, ready: next() };
  });
  await Promise.all(children.map((child) => child.ready));
  const done = children.map((child) => child.next());
  for (let i = 0; i < rounds; i += 1) {
    writeFileSync(join(w.archiveRoot, `.go-${i}`), "");
    await new Promise((resolve) => setImmediate(resolve));
  }
  const [upper, lower] = await Promise.all(done);
  const plain = { upper: 0, lower: 0 };
  for (let i = 0; i < rounds; i += 1) {
    assert.equal(readFileSync(upper[i], "utf8"), `output of Ab${i}`);
    assert.equal(readFileSync(lower[i], "utf8"), `output of ab${i}`);
    const [a, b] = [dirname(upper[i]), dirname(lower[i])];
    assert.notEqual(a.toLowerCase(), b.toLowerCase(), `round ${i}`);
    for (const [dir, id] of [[a, `Ab${i}`], [b, `ab${i}`]]) assert.equal(JSON.parse(readFileSync(join(dir, "source.json"), "utf8")).sessionId, id);
    plain[basename(a) === `Ab${i}` ? "upper" : "lower"] += 1;
  }
  assert.equal(plain.upper + plain.lower, rounds);
});
