// Archives that a cleanup must not delete: an `owner` of 0.5.5 that names this
// very process, is empty, cannot be read or was mixed while written in place; a
// session opened again; a folder that comes back in the middle of a purge. The
// other process is played at the exact step.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fakeAgent, fakeContext, FakeSession } from "./helpers/fake-dsh.mjs";

const base = mkdtempSync(join(tmpdir(), "strata-review-owner-"));
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
process.env.STRATA_SHADOW_DIR = join(base, "engine");
const { default: Engine } = await import("../index.js");
const A = await import("../lib/archive.js");
const { archiveUpkeep } = await import("../gate.js");
const { runCommand } = await import("../lib/command.js");
const { filesOf, sessionDir } = await import("../lib/folder.js");
const { claimOwner, ownerState } = await import("../lib/owner.js");

// Started nine days ago: no restart since the files were written.
os.uptime = () => 9 * 86400;
syncBuiltinESMExports();
const HOUR = 3_600_000;
// Not one that begins with the pid of this process or its parent (they can be small in a container).
const DEAD = [999_999_999, 888_888_888, 777_777_777].find((pid) => ![process.pid, process.ppid].some((real) => String(pid).startsWith(String(real))));
const CUT = "cut-1-0123abcd.txt";
const refused = (code) => Object.assign(new Error(code), { code });
let n = 0;
// Whatever runs on this computer: no pid that DEAD or this process's own begins with. The parent
// is a real other process in some tests; `previewing`, it is none of them either (1 before 12).
let previewing = false;
const kill = process.kill;
process.kill = (pid, signal) => {
  if (signal === 0 && pid !== process.pid && (previewing || pid !== process.ppid) && [DEAD, process.pid].some((own) => String(own).startsWith(String(pid)))) throw refused("ESRCH");
  return kill.call(process, pid, signal);
};

function preview(name, fn) {
  test(name, async () => {
    previewing = true;
    try {
      await fn();
    } finally {
      previewing = false;
    }
  });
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

/** An archive of an ended session, all of it `age` ms old. */
function world(owner, age = 72 * HOUR) {
  const root = join(base, `w${++n}`);
  const dir = join(root, "sess-x");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, CUT), "original text");
  if (owner !== null) writeFileSync(join(dir, "owner"), owner);
  const w = { root, dir, cut: join(dir, CUT), owner: join(dir, "owner") };
  w.age = (ms) => {
    for (const name of readdirSync(dir)) utimesSync(join(dir, name), (Date.now() - ms) / 1000, (Date.now() - ms) / 1000);
  };
  w.age(age);
  const ctx = fakeContext({ services: { workspaceRegistry: { archivedSessionIds: [] }, sessions: { get: () => undefined, list: () => [] } } });
  const layer = { settings: { archiveDir: root }, engine: { ctx, sessionState: new Map() }, dir: () => join(root, "mine"), state: () => ({ key: "mine" }) };
  w.purge = (words) => runCommand(layer, fakeAgent(new FakeSession({ id: "mine" })), words, { language: "en" }).text;
  return w;
}

for (const [name, owner] of [["with the pid this process has now", String(process.pid)], ["left empty", ""], ["that is no pid", "12x"]]) {
  preview(`purge ended: an owner of 0.5.5 ${name} goes only after a preview`, () => {
    const w = world(owner);
    assert.match(w.purge("purge ended confirm"), /have not been shown them yet/);
    assert.ok(existsSync(w.cut));
    assert.match(w.purge("purge ended"), /came from version 0\.5\.5 or earlier/);
    w.purge("purge ended confirm");
    assert.equal(existsSync(w.cut), false);
  });
}

test("an owner of 0.5.5 with the pid this process has now goes by the 24-hour rule", () => {
  const w = world(String(process.pid), HOUR);
  assert.equal(ownerState(w.dir, { byHand: true }), "uncertain");
  w.purge("purge ended");
  w.purge("purge ended confirm");
  assert.ok(existsSync(w.cut));
  assert.equal(ownerState(world(`${process.pid}\n`, HOUR).dir), "here", "this version's own");
});

test("an owner that cannot be read when it is told whether 0.5.5 wrote it: nothing is deleted", () => {
  for (const failing of ["readFileSync", "readdirSync"]) {
    const w = world(String(DEAD));
    // The purge asks in this order: ownerState, then leftByOldVersion. Only the second fails.
    const path = failing === "readFileSync" ? w.owner : w.dir;
    let reads = 0;
    const count = { [failing]: (real) => (file, ...rest) => {
      if (String(file) === path) reads += 1;
      return real(file, ...rest);
    } };
    withFs(count, () => A.listSessionArchives(w.root, { byHand: true }));
    const last = reads;
    reads = 0;
    withFs({ [failing]: (real) => (file, ...rest) => {
      if (String(file) === path && ++reads === last) throw refused("EBUSY");
      return real(file, ...rest);
    } }, () => w.purge("purge ended confirm"));
    assert.ok(existsSync(w.cut), failing);
  }
});

test("0.5.5 writes over an owner written in place: the mixed pid is judged by its own beginning, also after the next takeover", () => {
  const w = world("5\n", 0);
  const held = { renameSync: (real) => (from, to) => {
    if (String(to) === w.owner) throw refused("EPERM");
    return real(from, to);
  } };
  withFs(held, () => claimOwner(w.dir));
  // This process played 8236, and has exited; 972 wrote over it and still runs.
  const say = (name, text) => writeFileSync(join(w.dir, name), text);
  for (const name of readdirSync(w.dir).filter((entry) => /^owner\.old-/.test(entry))) {
    const text = readFileSync(join(w.dir, name), "utf8");
    say(name, text.replace(String(process.pid), "8236"));
  }
  rmSync(join(w.dir, `owner.${process.pid}`));
  say("owner", "9726\n");
  w.age(72 * HOUR);
  const state = () => ownerState(w.dir, { byHand: true, alive: (pid) => pid === 972 });
  assert.equal(state(), "uncertain");
  // Another process of this version takes the folder, and exits.
  claimOwner(w.dir);
  rmSync(join(w.dir, `owner.${process.pid}`));
  say("owner", `${DEAD}\n`);
  w.age(72 * HOUR);
  assert.equal(state(), "uncertain", "after a takeover");
});

test("0.5.5 writes the first owner just before ours takes its place: it is kept", () => {
  const w = world(null);
  let done = false;
  const first = (real) => (from, to) => {
    if (!done && String(to) === w.owner) {
      done = true;
      writeFileSync(w.owner, String(process.ppid));
    }
    return real(from, to);
  };
  withFs({ renameSync: first, linkSync: first }, () => claimOwner(w.dir));
  assert.ok(done);
  assert.equal(readFileSync(w.owner, "utf8"), `${process.pid}\n`);
  assert.equal(ownerState(w.dir), "elsewhere");
});

test("0.5.5 writes into the owner that a folder put back replaces: it is kept", () => {
  const w = world(String(DEAD), 0);
  renameSync(w.dir, join(w.root, `.purge-${DEAD}-1-0123abcd.sess-x`));
  mkdirSync(w.dir);
  writeFileSync(w.owner, `${DEAD}\n`);
  let done = false;
  withFs({ renameSync: (real) => (from, to) => {
    if (String(to) === w.owner) {
      done = true;
      writeFileSync(w.owner, String(process.ppid));
    }
    return real(from, to);
  } }, () => A.recoverAside(w.root));
  assert.ok(done);
  assert.equal(ownerState(w.dir), "elsewhere");
});

test("an owner put in place while ours waits for a refused rename is kept too", () => {
  const w = world(`${DEAD}\n`);
  let tries = 0;
  withFs({ renameSync: (real) => (from, to) => {
    if (String(to) === w.owner && ++tries === 1) {
      rmSync(w.owner);
      writeFileSync(w.owner, String(process.ppid));
      throw refused("EBUSY");
    }
    return real(from, to);
  } }, () => claimOwner(w.dir));
  assert.equal(readFileSync(w.owner, "utf8"), `${process.pid}\n`);
  assert.equal(ownerState(w.dir), "elsewhere");
});

test("keep days without DSH's list of open sessions deletes nothing", () => {
  const w = world(`${DEAD}\n`);
  archiveUpkeep({ archiveDir: w.root, archiveKeepDays: 1, archiveMaxMB: 0 });
  assert.ok(existsSync(w.cut));
  archiveUpkeep({ archiveDir: w.root, archiveKeepDays: 1, archiveMaxMB: 0 }, undefined, Date.now(), { sessions: { list: () => [] } });
  assert.equal(existsSync(w.cut), false);
});

test("a purge that finds no folder deletes nothing in one that comes back", () => {
  const w = world(null);
  const aside = `${w.dir}-aside`;
  renameSync(w.dir, aside);
  const back = (real) => (path, ...rest) => {
    const answer = real(path, ...rest);
    if (String(path) === w.dir && existsSync(aside)) renameSync(aside, w.dir);
    return answer;
  };
  const out = withFs({ existsSync: back }, () => A.purgeArchive(w.dir));
  assert.ok(existsSync(w.cut));
  assert.deepEqual(out, { files: 0, bytes: 0, failed: 0, kept: 0 });
});

test("a purge stops when another folder takes the place of the one it looked at", () => {
  const w = world(null);
  let done = false;
  withFs({ readdirSync: (real) => (path, ...rest) => {
    const names = real(path, ...rest);
    if (String(path) === w.dir && !done && new Error().stack.includes("purgeArchive") && !/filesOf|lookIn/.test(new Error().stack)) {
      done = true;
      renameSync(w.dir, `${w.dir}-first`);
      mkdirSync(w.dir);
      writeFileSync(w.cut, "another original");
    }
    return names;
  } }, () => A.purgeArchive(w.dir));
  assert.ok(done);
  assert.ok(existsSync(w.cut));
});

test("a purge leaves the lock and the temp files of a process at work", () => {
  const w = world(null);
  const theirs = ["cards.json.lock", `cards.json.tmp-${process.ppid}-0123abcd`];
  const dead = [`cards.json.tmp-${DEAD}-0123abcd`, `cards.json.lock.stale-${DEAD}-0123abcd`];
  writeFileSync(join(w.dir, theirs[0]), `${process.ppid} 0123456789abcdef\n`);
  for (const name of [theirs[1], ...dead]) writeFileSync(join(w.dir, name), "{");
  A.purgeArchive(w.dir);
  assert.deepEqual(readdirSync(w.dir).sort(), [...theirs].sort());
});

test("a purge leaves an abandoned index lock too: another process can break it and take it at any moment", () => {
  const w = world(null);
  const lock = join(w.dir, "cards.json.lock");
  writeFileSync(lock, `${DEAD} 0123456789abcdef\n`);
  const fresh = `${process.ppid} fedcba9876543210\n`;
  withFs({ unlinkSync: (real) => (path) => {
    if (String(path) === lock) writeFileSync(lock, fresh);
    return real(path);
  } }, () => A.purgeArchive(w.dir));
  assert.equal(existsSync(w.cut), false);
  assert.equal(readFileSync(lock, "utf8"), `${DEAD} 0123456789abcdef\n`);
  // The next writer breaks it; without one, upkeep deletes it, or the purge of the ended session with its folder.
  A.recordCard(w.dir, "one", { seqs: [1], toolCallIds: [] });
  assert.equal(existsSync(lock), false);
  const old = world(null);
  writeFileSync(join(old.dir, "cards.json.lock"), `${DEAD} 0123456789abcdef\n`);
  old.age(72 * HOUR);
  A.sweepArchiveTemps(old.root);
  assert.equal(existsSync(join(old.dir, "cards.json.lock")), false);
  const ended = world(`${DEAD}\n`);
  writeFileSync(join(ended.dir, "cards.json.lock"), `${DEAD} 0123456789abcdef\n`);
  ended.purge("purge ended confirm");
  assert.equal(existsSync(ended.dir), false);
});

preview("previews of archives that have gone since are forgotten", async () => {
  const { warnedOld } = await import("../lib/command.js");
  const w = world(String(DEAD));
  w.purge("purge ended");
  assert.ok(warnedOld.get(w.dir)?.length < 100, "not the whole listing");
  rmSync(w.dir, { recursive: true });
  w.purge("purge ended");
  assert.equal(warnedOld.has(w.dir), false);
});

test("the folder is looked through once, however many older owners are kept in it", () => {
  const w = world(String(DEAD));
  const looks = () => {
    let count = 0;
    withFs({ readdirSync: (real) => (path, ...rest) => {
      if (String(path) === w.dir) count += 1;
      return real(path, ...rest);
    } }, () => ownerState(w.dir));
    return count;
  };
  const one = looks();
  for (let i = 1; i < 9; i += 1) writeFileSync(join(w.dir, `owner.old-0000000${i}`), String(DEAD - i));
  w.age(72 * HOUR);
  assert.equal(looks(), one);
});

test("an original that is another session's is not read, nor one of its name in a folder called -", () => {
  const w = world(null);
  const dir = sessionDir(w.root, "sess-x");
  const theirs = "cut-2-0123abcd";
  writeFileSync(join(dir, `${theirs}.txt`), "# strata-session another id:0123456789abcdef\ntheirs");
  mkdirSync(join(dir, "-"));
  writeFileSync(join(dir, "-", `${theirs}.txt`), "not in the archive");
  assert.deepEqual(A.readArchiveText(dir, theirs), { ok: false, reason: `archive entry ${theirs} is missing (it may have been rotated out)` });
  // A raw backup without a checksum record, which gets one, another session's, right after that was seen.
  const raw = "raw-0123456789abcdef";
  const bytes = Buffer.from("their output");
  writeFileSync(join(dir, `${raw}.txt`), bytes);
  writeFileSync(join(dir, "source.json"), JSON.stringify({ v: 1, sessionId: "sess-x", root: w.root, pending: true, unproven: true }));
  const meta = join(dir, `${raw}.txt.meta.json`);
  const read = withFs({ existsSync: (real) => (path) => {
    const there = real(path);
    if (String(path) === meta && !there) writeFileSync(meta, JSON.stringify({ toolCallId: "c", session: "another", bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }));
    return there;
  } }, () => A.readArchiveText(dir, raw));
  assert.deepEqual(read, { ok: false, reason: `archived tool output for ${raw} has no checksum record` });
});

test("a session opened again is in use, also when another process made its archive since", () => {
  const root = join(base, `w${++n}`);
  process.env.STRATA_SHADOW_DIR = root;
  const engine = new Engine(fakeContext(), {});
  const id = `again-${n}`;
  const agent = () => fakeAgent(new FakeSession({ id }));
  const mark = join(root, id, `owner.${process.pid}`);
  const first = agent();
  engine.stateFor(first);
  mkdirSync(join(root, id), { recursive: true });
  writeFileSync(join(root, id, CUT), "written by another process");
  engine.stateFor(first);
  assert.ok(existsSync(mark), "the same session, once there is a folder");
  // Closed; purged and made anew by another process; opened again.
  rmSync(join(root, id), { recursive: true });
  mkdirSync(join(root, id));
  writeFileSync(join(root, id, CUT), "written by another process");
  engine.stateFor(agent());
  assert.ok(existsSync(mark), "another session object");
});

test("an archive that could not be claimed is claimed at the next look, also after the session is opened again", () => {
  const root = join(base, `w${++n}`);
  process.env.STRATA_SHADOW_DIR = root;
  const engine = new Engine(fakeContext(), {});
  const id = `unclaimed-${n}`;
  const dir = join(root, id);
  const make = () => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, CUT), "written by another process");
  };
  const no = (real) => (...args) => {
    if (args.slice(0, 2).some((arg) => String(arg).startsWith(join(dir, "owner")))) throw refused("EIO");
    return real(...args);
  };
  const broken = (agent) => withFs({ writeFileSync: no, openSync: no, linkSync: no }, () => engine.stateFor(agent));
  const claimed = () => existsSync(join(dir, `owner.${process.pid}`)) && readFileSync(join(dir, "owner"), "utf8") === `${process.pid}\n`;
  const agent = () => fakeAgent(new FakeSession({ id }));
  make();
  const first = agent();
  broken(first);
  assert.equal(readdirSync(dir).some((name) => name.startsWith("owner")), false);
  engine.stateFor(first);
  assert.ok(claimed(), "the same session");
  make();
  const second = agent();
  broken(second);
  engine.stateFor(second);
  assert.ok(claimed(), "opened again");
});

test("a folder whose session is no longer remembered, or that cannot be looked at, is not taken for all one's own", () => {
  const root = join(base, `w${++n}`);
  const dir = sessionDir(root, "sess-old");
  mkdirSync(dir, { recursive: true });
  const theirs = "raw-0123456789abcdef.txt";
  writeFileSync(join(dir, theirs), "x");
  writeFileSync(join(dir, `${theirs}.meta.json`), JSON.stringify({ toolCallId: "c", session: "another" }));
  writeFileSync(join(dir, "source.json"), JSON.stringify({ v: 1, sessionId: "sess-old", root, pending: true }));
  assert.equal(filesOf(dir)[0].serves(theirs), false);
  withFs({ statSync: (real) => (path, ...rest) => {
    if (String(path) === dir) throw refused("EIO");
    return real(path, ...rest);
  } }, () => assert.equal(filesOf(dir)[0].serves(theirs), false, "cannot be looked at"));
  for (let i = 0; i < 2100; i += 1) sessionDir(root, `other-${i}`);
  assert.equal(filesOf(dir)[0].serves(theirs), false, "forgotten");
  assert.equal(A.purgeArchive(dir).kept, 2);
});
