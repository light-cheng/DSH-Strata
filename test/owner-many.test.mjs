// One session open in two DSH processes: the archive is in use until both have
// gone, whichever wrote last (lib/owner.js).
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { replies } from "./helpers/child.mjs";
import { fakeAgent, fakeContext, FakeSession } from "./helpers/fake-dsh.mjs";

const base = mkdtempSync(join(tmpdir(), "strata-owners-"));
const children = new Set();
after(() => {
  for (const child of children) child.kill("SIGKILL");
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// The computer was started an hour ago; a sandbox may not let us ask.
os.uptime = () => 3600;
syncBuiltinESMExports();

const { archiveUpkeep } = await import("../gate.js");
const { archiveTotals, listSessionArchives, recoverAside, sweepArchiveTemps } = await import("../lib/archive.js");
const { runCommand } = await import("../lib/command.js");
const { followDeletedSessions, recordSessionSource, resetFollowState } = await import("../lib/follow.js");
const { claimOwner, ownerState } = await import("../lib/owner.js");
const { rotateShadow } = await import("../shadow.js");

const HOUR = 3_600_000;
const DEAD = 999_999_999;
let n = 0;
function folder() {
  const root = join(base, `w${++n}`);
  mkdirSync(root);
  return { root, dir: join(root, "sess") };
}

async function open(root) {
  const child = fork(fileURLToPath(new URL("./fixtures/open-session.fixture.mjs", import.meta.url)), [root, "sess"], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  children.add(child);
  const gone = new Promise((resolve) => child.once("exit", () => resolve(children.delete(child))));
  const reply = replies(child);
  await reply();
  return {
    pid: child.pid,
    async tell(message) {
      child.send(message);
      return await reply();
    },
    exit: () => (child.send("exit"), gone),
    kill: () => (child.kill("SIGKILL"), gone),
  };
}

const raws = (dir) => (existsSync(dir) ? readdirSync(dir).filter((name) => /^raw-.*\.txt$/.test(name)).length : 0);
const layer = (root, open = []) => ({
  settings: { archiveDir: root },
  engine: { ctx: fakeContext({ services: { workspaceRegistry: { archivedSessionIds: [] } } }), sessionState: new Map(open.map((id) => [id, {}])) },
  dir: () => join(root, "mine"),
  state: () => ({ key: "mine" }),
});
const purgeEnded = (root) => runCommand(layer(root), fakeAgent(new FakeSession({ id: "mine" })), "purge ended confirm", { language: "en" });

/** Every cleanup there is, long after anything was written. */
const cleanups = {
  "purge ended": (root) => purgeEnded(root),
  "keep days": (root) => archiveUpkeep({ archiveDir: root, archiveKeepDays: 1, archiveMaxMB: 0 }, undefined, Date.now() + 48 * HOUR, { sessions: { list: () => [] } }),
  "size cap": (root) => rotateShadow({ dir: root, incomingBytes: 10, protectPath: "", sessionKey: "mine", cap: 100 }),
};

for (const how of ["exit", "kill"]) {
  test(`the last to write is gone (${how}), a quiet one is still open: every cleanup keeps the archive`, async () => {
    const { root, dir } = folder();
    const [quiet, last] = await Promise.all([open(root), open(root)]);
    await quiet.tell("save");
    await last.tell("save");
    assert.equal(readFileSync(join(dir, "owner"), "utf8"), `${last.pid}\n`, "0.5.5 still reads the last one");
    await last[how]();
    assert.equal(existsSync(join(dir, `owner.${last.pid}`)), how === "kill", "a process that exits takes its mark along");
    for (const [name, clean] of Object.entries(cleanups)) {
      clean(root);
      assert.equal(raws(dir), 2, name);
    }
    assert.equal(ownerState(dir), "elsewhere");
    await quiet[how]();
    assert.equal(ownerState(dir), "free");
    purgeEnded(root);
    assert.equal(existsSync(dir), false, "nothing is left behind");
  });
}

test("this process wrote last and has closed it: still open in the other one", async () => {
  const { root, dir } = folder();
  const quiet = await open(root);
  await quiet.tell("save");
  claimOwner(dir);
  assert.equal(ownerState(dir), "elsewhere");
  purgeEnded(root);
  assert.equal(raws(dir), 1);
  await quiet.exit();
  assert.equal(ownerState(dir), "here");
});

test("the last to write is gone: the one still open keeps the archive in its own cleanups", async () => {
  const { root, dir } = folder();
  const sessions = join(root, "..", `sessions${n}`);
  for (const id of ["sess", "stay"]) {
    mkdirSync(join(sessions, "proj", id), { recursive: true });
    writeFileSync(join(sessions, "proj", id, "session.v3.jsonl"), "{}\n");
  }
  const ctx = { sessionPersistence: { config: { root: sessions }, stat: async (id) => ({ location: { kind: "jsonl", path: join(sessions, "proj", id, "session.v3.jsonl") } }) } };
  const [quiet, last] = await Promise.all([open(root), open(root)]);
  await quiet.tell("save");
  await last.tell("save");
  assert.equal(await quiet.tell({ state: true }), "elsewhere");
  await last.exit();
  assert.equal(await quiet.tell({ state: true }), "here");
  mkdirSync(join(root, "stay"));
  const calls = () => new Set([`call-${quiet.pid}-1`, `call-${last.pid}-1`]);
  for (const id of ["sess", "stay"]) assert.equal((await recordSessionSource(ctx, id, join(root, id), { calls })).reason, "recorded");
  rmSync(join(sessions, "proj", "sess"), { recursive: true });
  for (const clean of ["keep days", "size cap", "follow"]) {
    await quiet.tell({ clean, root: sessions });
    assert.equal(raws(dir), 2, clean);
  }
  await quiet.exit();
});

test("this process's mark: here, unless another runs or cannot be told", () => {
  const { dir } = folder();
  mkdirSync(dir);
  mark(dir, process.pid);
  assert.equal(ownerState(dir), "here");
  writeFileSync(join(dir, "owner"), `${DEAD}\n`);
  assert.equal(ownerState(dir), "here");
  writeFileSync(join(dir, "owner"), "4242");
  assert.equal(ownerState(dir, { alive: () => true }), "elsewhere", "0.5.5 leaves no mark");
  assert.equal(ownerState(dir, { alive: () => undefined }), "uncertain");
  writeFileSync(join(dir, "owner"), "");
  assert.equal(ownerState(dir), "uncertain");
  mark(dir, 4242);
  assert.equal(ownerState(dir, { alive: () => undefined }), "uncertain");
  sweepArchiveTemps(join(dir, ".."));
  assert.ok(existsSync(join(dir, `owner.${process.pid}`)), "never swept by its own process");
});

test("put back: a running 0.5.5 process's owner is not lost to a mark in the new folder", () => {
  const { root, dir } = folder();
  mkdirSync(dir);
  writeFileSync(join(dir, "owner"), String(process.ppid));
  renameSync(dir, join(root, `.purge-${DEAD}-1-0123abcd.sess`));
  mkdirSync(dir);
  mark(dir, process.pid);
  writeFileSync(join(dir, "owner"), `${process.pid}\n`);
  recoverAside(root);
  assert.equal(ownerState(dir), "elsewhere");
});

test("a deleted session's archive waits for both", async () => {
  resetFollowState();
  const { root, dir } = folder();
  const sessions = join(root, "..", `sessions${n}`);
  const log = (id) => join(sessions, "proj", id, "session.v3.jsonl");
  for (const id of ["sess", "stay"]) {
    mkdirSync(join(log(id), ".."), { recursive: true });
    writeFileSync(log(id), "{}\n");
  }
  const ctx = { sessionPersistence: { config: { root: sessions }, stat: async (id) => (existsSync(log(id)) ? { location: { kind: "jsonl", path: log(id) } } : undefined) } };
  const [quiet, last] = await Promise.all([open(root), open(root)]);
  await quiet.tell("save");
  await last.tell("save");
  await last.exit();
  mkdirSync(join(root, "stay"));
  writeFileSync(join(dir, "source.json"), "");
  rmSync(join(dir, "source.json"));
  // The old files are this session's by its log.
  const calls = () => new Set([1].flatMap((i) => [`call-${quiet.pid}-${i}`, `call-${last.pid}-${i}`]));
  assert.equal((await recordSessionSource(ctx, "sess", dir, { calls })).reason, "recorded");
  await recordSessionSource(ctx, "stay", join(root, "stay"));
  rmSync(join(log("sess"), ".."), { recursive: true });
  const look = (from) => [0, 12, 25, 26].reduce((before, at) => before.then(async (sum) => sum + (await followDeletedSessions(ctx, root, { now: Date.now() + (from + at) * HOUR })).deleted), Promise.resolve(0));
  assert.equal(await look(0), 0);
  await quiet.exit();
  assert.equal(await look(100), 1);
  assert.equal(existsSync(dir), false);
});

test("a 0.5.5 process whose pid is written over is not forgotten", async () => {
  const { root, dir } = folder();
  const [old, last] = await Promise.all([open(root), open(root)]);
  await old.tell("old");
  await last.tell("save");
  await last.exit();
  assert.equal(ownerState(dir), "elsewhere");
  purgeEnded(root);
  assert.equal(raws(dir), 1);
  await old.exit();
  // As when it had written last: its pid may be a mix, or another old one's written over.
  assert.equal(ownerState(dir), "uncertain");
  for (const name of readdirSync(dir)) utimesSync(join(dir, name), 1, 1);
  assert.equal(ownerState(dir), "free");
});

test("a 0.5.5 process that writes over ours and exits does not hide us", async () => {
  const { root, dir } = folder();
  const [quiet, old] = await Promise.all([open(root), open(root)]);
  await quiet.tell("save");
  await old.tell("old");
  await old.exit();
  assert.equal(ownerState(dir), "elsewhere");
  await quiet.exit();
});

// ------------------------------------------------------------------ the marks themselves

const mark = (dir, pid) => writeFileSync(join(dir, `owner.${pid}`), "");

test("a mark that cannot be checked keeps the archive; one that is no pid says nothing", () => {
  const { dir } = folder();
  mkdirSync(dir);
  mark(dir, 4242);
  assert.equal(ownerState(dir, { alive: () => undefined }), "uncertain");
  assert.equal(ownerState(dir, { alive: () => false }), "free");
  rmSync(join(dir, "owner.4242"));
  mark(dir, "99999999999");
  mark(dir, "0");
  assert.equal(ownerState(dir, { alive: () => true }), "free");
});

test("a folder whose marks cannot be listed is in use", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const { chmodSync } = await import("node:fs");
  const { dir } = folder();
  mkdirSync(dir);
  chmodSync(dir, 0o300);
  try {
    assert.equal(ownerState(dir), "uncertain");
  } finally {
    chmodSync(dir, 0o700);
  }
});

test("marks: one per process however often it saves, left out of the totals, swept once their process is gone", () => {
  const { root, dir } = folder();
  mkdirSync(dir);
  writeFileSync(join(dir, "cut-1-0123abcd.txt"), "text");
  const before = listSessionArchives(root)[0].files;
  for (let i = 0; i < 3; i += 1) claimOwner(dir);
  mark(dir, DEAD);
  assert.deepEqual(readdirSync(dir).sort(), ["cut-1-0123abcd.txt", "owner", `owner.${process.pid}`, `owner.${DEAD}`].sort());
  assert.equal(listSessionArchives(root)[0].files, before + 1, "owner, as before");
  assert.equal(archiveTotals(root).bytes, 4 + `${process.pid}\n`.length);
  sweepArchiveTemps(root);
  assert.deepEqual(readdirSync(dir).sort(), ["cut-1-0123abcd.txt", "owner", `owner.${process.pid}`]);
});

test("a mark that is gone is made again with the next save", () => {
  const { dir } = folder();
  mkdirSync(dir);
  claimOwner(dir);
  rmSync(join(dir, `owner.${process.pid}`));
  claimOwner(dir);
  assert.ok(existsSync(join(dir, `owner.${process.pid}`)));
});

test("an owner that is no pid stays for 24 hours whatever marks of exited processes are there", () => {
  const { dir } = folder();
  mkdirSync(dir);
  writeFileSync(join(dir, "owner"), "");
  mark(dir, DEAD);
  assert.equal(ownerState(dir), "uncertain");
  for (const name of readdirSync(dir)) utimesSync(join(dir, name), 1, 1);
  assert.equal(ownerState(dir), "free");
});

test("a folder put back over a new one brings its marks", () => {
  const { root, dir } = folder();
  mkdirSync(dir);
  mark(dir, 1);
  writeFileSync(join(dir, "owner"), `${DEAD}\n`);
  renameSync(dir, join(root, `.purge-${DEAD}-1-0123abcd.sess`));
  mkdirSync(dir);
  writeFileSync(join(dir, "owner"), `${DEAD}\n`);
  mark(dir, DEAD);
  recoverAside(root);
  assert.deepEqual(readdirSync(dir).sort(), ["owner", "owner.1", `owner.${DEAD}`]);
  assert.equal(ownerState(dir, { alive: (pid) => pid === 1 }), "elsewhere");
});
