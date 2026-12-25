// Archives follow sessions deleted from disk (lib/follow.js).
//
// A fake DSH JSONL session root is laid out the way
// @deepseek-ai/dsh-session-persistence-jsonl 0.3.0-rc.4 does it
// (<root>/<projectKey(cwd)>/<encodeSegment(id)>/session.vN.jsonl, src/format.ts),
// and a fake `sessionPersistence` service answers `config.root` and
// `stat(id).location` from it. Everything lives in a temp directory; Strata's
// code never writes there.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const { claimSourceFolder, recordSessionSource, followDeletedSessions, followNotice, formatDay, massBlocked, onRootConfirmed, readSource, SOURCE_FILE, MISSING_FILE, STATE_FILE, RECHECK_MS, MASS_WAIT_MS, resetFollowState } = await import("../lib/follow.js");
const { shadowFileBody } = await import("../shadow.js");
const { ownerState, purgeSessions } = await import("../lib/archive.js");

const base = mkdtempSync(join(tmpdir(), "strata-follow-"));
after(() => rmSync(base, { recursive: true, force: true }));
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let n = 0;

// --- a fake DSH (mirrors format.ts encodeSegment / projectKey closely enough for test paths)
function encodeSegment(raw) {
  let out = "";
  for (const ch of raw) out += ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch) ? ch : `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
  return out;
}
function projectKey(cwd) {
  return cwd.replace(/[\\/:]+/g, "-").replace(/[^A-Za-z0-9._-]/g, "_");
}

function world({ backend = "jsonl" } = {}) {
  const dir = join(base, `w${++n}`);
  const sessionsRoot = join(dir, "dsh", "sessions");
  const archiveRoot = join(dir, "archive");
  mkdirSync(sessionsRoot, { recursive: true });
  mkdirSync(archiveRoot, { recursive: true });
  const logs = [];
  const loaded = new Map();
  let statError = null;
  let statHook = null;
  let loadedThrows = false;
  let loadedHook = null;
  let sessionsServiceThrows = false;
  const logPathOf = (id, cwd = "/work/proj") => join(sessionsRoot, projectKey(cwd), encodeSegment(id), "session.v3.jsonl");
  const findLog = (id) => {
    for (const project of readdirSync(sessionsRoot)) {
      const file = join(sessionsRoot, project, encodeSegment(id), "session.v3.jsonl");
      if (existsSync(file)) return file;
    }
    return undefined;
  };
  const persistence = {
    config: { root: sessionsRoot },
    async stat(id) {
      if (statError) throw statError;
      if (statHook) {
        const out = await statHook(id);
        if (out && "value" in out) return out.value;
      }
      if (!existsSync(sessionsRoot)) return undefined;
      const path = findLog(id);
      if (!path) return undefined;
      return backend === "jsonl" ? { header: { id }, revision: "r", location: { kind: "jsonl", path } } : { header: { id }, revision: "r" };
    },
  };
  const ctx = {
    logger: { info: (l) => logs.push(`info ${l}`), warn: (l) => logs.push(`warn ${l}`) },
    get(name) {
      if (name === "sessionPersistence") return persistence;
      if (name === "sessions" && sessionsServiceThrows) throw new Error("service lookup");
      if (name === "sessions") return { get: (id) => { if (loadedThrows) throw new Error("registry"); if (loadedHook) { const v = loadedHook(id); if (v !== undefined) return v; } return loaded.get(id); } };
      return undefined;
    },
  };
  return {
    dir, sessionsRoot, archiveRoot, logs, loaded, persistence, ctx,
    failStat(error) { statError = error; },
    hookStat(fn) { statHook = fn; },
    throwLoaded(on) { loadedThrows = on; },
    hookLoaded(fn) { loadedHook = fn; },
    throwSessionsService(on) { sessionsServiceThrows = on; },
    /** The same archive folder seen from a DSH whose session service is gone. */
    noService: { logger: ctx.logger, get: () => undefined },
    /** A DSH session on disk plus its Strata archive (as a past process left it). */
    session(id, { cwd, owner = 999999999 } = {}) {
      const log = logPathOf(id, cwd);
      mkdirSync(join(log, ".."), { recursive: true });
      writeFileSync(log, "{}\n");
      const key = id.replace(/[^A-Za-z0-9_-]/g, "");
      const archive = join(archiveRoot, key);
      mkdirSync(archive, { recursive: true });
      writeFileSync(join(archive, "fold-f1.json"), JSON.stringify({ session: id }));
      writeFileSync(join(archive, "cut-1-0123abcd.txt"), shadowFileBody(id, "text"));
      writeFileSync(join(archive, "owner"), `${owner}\n`);
      return { id, key, log, archive, sessionDir: join(log, "..") };
    },
    deleteSession(s) { rmSync(s.sessionDir, { recursive: true, force: true }); },
    sweep(now, extra = {}) { return followDeletedSessions(ctx, archiveRoot, { now, serviceRetries: 0, ...extra }); },
  };
}

async function tracked(w, id, opts) {
  const s = w.session(id, opts);
  const out = await recordSessionSource(w.ctx, id, s.archive);
  assert.equal(out.written, true, `source recorded for ${id}: ${out.reason}`);
  return s;
}

function sessionsListing(w) {
  const out = [];
  const walk = (dir) => { for (const e of readdirSync(dir, { withFileTypes: true })) { out.push(join(dir, e.name)); if (e.isDirectory()) walk(join(dir, e.name)); } };
  if (existsSync(w.sessionsRoot)) walk(w.sessionsRoot);
  return out.sort();
}

// ------------------------------------------------------------------ source.json

test("source: written only after the session file is found under the configured root", async () => {
  resetFollowState();
  const w = world();
  const s = await tracked(w, "sess-a");
  const source = readSource(s.archive);
  assert.equal(source.sessionId, "sess-a");
  assert.equal(source.root, w.sessionsRoot);
  assert.equal(source.sessionDir, s.sessionDir);
  assert.equal(source.backend, "jsonl");
  assert.equal(source.dshHome, process.env.DSH_HOME);

  const ghost = join(w.archiveRoot, "ghost");
  mkdirSync(ghost);
  const out = await recordSessionSource(w.ctx, "ghost", ghost);
  assert.equal(out.written, false, "no session file → no source");
  assert.equal(readSource(ghost), null, "only the id claim is there: not followed");
});

test("source: sqlite backend (no jsonl location) → nothing recorded, follow-delete stays off", async () => {
  resetFollowState();
  const w = world({ backend: "sqlite" });
  const s = w.session("sess-sql");
  const out = await recordSessionSource(w.ctx, "sess-sql", s.archive);
  assert.equal(out.written, false);
  w.deleteSession(s);
  const r1 = await w.sweep(Date.now());
  const r2 = await w.sweep(Date.now() + 25 * HOUR);
  assert.equal(r1.enabled, false);
  assert.equal(r2.enabled, false);
  assert.ok(existsSync(join(s.archive, "cut-1-0123abcd.txt")));
});

test("source: no sessionPersistence or no config.root → nothing recorded", async () => {
  resetFollowState();
  const w = world();
  const s = w.session("sess-noconf");
  const noRoot = { ...w.ctx, get: (name) => (name === "sessionPersistence" ? { stat: w.persistence.stat } : undefined) };
  assert.equal((await recordSessionSource(noRoot, "sess-noconf", s.archive)).written, false);
  assert.equal((await recordSessionSource({ get: () => undefined }, "sess-noconf", s.archive)).written, false);
});

test("source: a session id with special characters is located through DSH, not guessed", async () => {
  resetFollowState();
  const w = world();
  // A folder of its own from the start: a text's first line has no spaces, so later nothing could tell "d e" from "de".
  const dir = join(w.archiveRoot, "abcde");
  mkdirSync(dir, { recursive: true });
  claimSourceFolder("a.b:c~d e", dir, w.sessionsRoot);
  const s = await tracked(w, "a.b:c~d e");
  assert.equal(s.key, "abcde");
  assert.match(readSource(s.archive).sessionDir, /a\.b~003Ac~007Ed~0020e$/);
  w.deleteSession(s);
  await w.sweep(1_000);
  const r = await w.sweep(1_000 + RECHECK_MS + 1);
  assert.equal(r.deleted, 1);
  assert.ok(!existsSync(s.archive));
});

test("source: another id with the same folder name neither takes the folder nor changes it", async () => {
  resetFollowState();
  const w = world();
  await tracked(w, "sess-stay");
  const s = await tracked(w, "x.y");
  const before = readFileSync(join(s.archive, SOURCE_FILE), "utf8");
  assert.deepEqual(await recordSessionSource(w.ctx, "xy", s.archive), { written: false, reason: "other" });
  assert.equal(readFileSync(join(s.archive, SOURCE_FILE), "utf8"), before);
  w.deleteSession(s);
  await w.sweep(1_000);
  await w.sweep(1_000 + RECHECK_MS + 1);
  assert.ok(!existsSync(s.archive), "still followed");
});

// ------------------------------------------------------------------ follow-delete

test("normal: missing file is marked, deleted only after 24 h on a second look", async () => {
  resetFollowState();
  const w = world();
  const keep = await tracked(w, "sess-keep");
  const gone = await tracked(w, "sess-gone");
  const before = sessionsListing(w);
  w.deleteSession(gone);
  const t0 = 10_000_000;
  const r1 = await w.sweep(t0);
  assert.equal(r1.deleted, 0);
  assert.ok(existsSync(join(gone.archive, MISSING_FILE)), "first sighting only records a time");
  const r2 = await w.sweep(t0 + RECHECK_MS - 1);
  assert.equal(r2.deleted, 0, "inside 24 h nothing is deleted");
  assert.ok(existsSync(join(gone.archive, "cut-1-0123abcd.txt")));
  const r3 = await w.sweep(t0 + RECHECK_MS + 1);
  assert.equal(r3.deleted, 1);
  assert.ok(!existsSync(gone.archive), "Strata's own folder is gone");
  assert.ok(existsSync(join(keep.archive, "cut-1-0123abcd.txt")), "a session still on disk is kept");
  assert.ok(!existsSync(join(keep.archive, MISSING_FILE)));
  assert.deepEqual(sessionsListing(w), before.filter((p) => !p.startsWith(gone.sessionDir)), "DSH's sessions folder is never written");
  assert.ok(w.logs.some((l) => l.startsWith("info") && l.includes("sess-gone")));
});

test("archived in DSH with files still on disk, and unloaded sessions: kept", async () => {
  resetFollowState();
  const w = world();
  const archived = await tracked(w, "sess-archived");
  const idle = await tracked(w, "sess-idle");
  w.loaded.clear();
  await w.sweep(1_000);
  await w.sweep(1_000 + RECHECK_MS + 1);
  for (const s of [archived, idle]) {
    assert.ok(existsSync(join(s.archive, "cut-1-0123abcd.txt")));
    assert.ok(!existsSync(join(s.archive, MISSING_FILE)));
  }
});

test("DSH still has it (stat or loaded) though the file is not where recorded: kept", async () => {
  resetFollowState();
  const w = world();
  const moved = await tracked(w, "sess-moved");
  w.deleteSession(moved);
  // DSH finds it in another project folder.
  const elsewhere = join(w.sessionsRoot, "other-proj", encodeSegment("sess-moved"));
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(elsewhere, "session.v3.jsonl"), "{}\n");
  const live = await tracked(w, "sess-live");
  w.deleteSession(live);
  w.loaded.set("sess-live", {});
  await w.sweep(1_000);
  await w.sweep(1_000 + RECHECK_MS + 1);
  assert.ok(existsSync(join(moved.archive, "cut-1-0123abcd.txt")));
  assert.ok(existsSync(join(live.archive, "cut-1-0123abcd.txt")));
});

test("root missing, unreadable or empty, or a DSH read error: keep, and that look does not count", async () => {
  resetFollowState();
  const w = world();
  await tracked(w, "sess-keepme");
  const gone = await tracked(w, "sess-root");
  w.deleteSession(gone);
  const t0 = 5_000_000;
  await w.sweep(t0);
  const marker = readFileSync(join(gone.archive, MISSING_FILE), "utf8");
  const due = t0 + RECHECK_MS + 1;

  // stat throws
  w.failStat(new Error("EIO"));
  let r = await w.sweep(due);
  assert.equal(r.deleted, 0);
  assert.ok(r.kept);
  w.failStat(null);

  // root unreadable
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    chmodSync(w.sessionsRoot, 0o000);
    try {
      r = await w.sweep(due);
      assert.equal(r.deleted, 0);
      assert.equal(r.kept, "root-unreadable");
    } finally {
      chmodSync(w.sessionsRoot, 0o700);
    }
  }

  // root empty
  const hidden = join(w.dir, "hidden");
  const { renameSync } = await import("node:fs");
  renameSync(w.sessionsRoot, hidden);
  mkdirSync(w.sessionsRoot);
  r = await w.sweep(due);
  assert.equal(r.deleted, 0);
  assert.equal(r.kept, "root-empty");
  rmSync(w.sessionsRoot, { recursive: true });

  // root missing (unmounted disk, other DSH_HOME)
  r = await w.sweep(due);
  assert.equal(r.deleted, 0);
  assert.equal(r.kept, "root-absent");
  renameSync(hidden, w.sessionsRoot);

  assert.equal(readFileSync(join(gone.archive, MISSING_FILE), "utf8"), marker, "bad looks leave the timer as it was");
  assert.ok(existsSync(join(gone.archive, "cut-1-0123abcd.txt")));
  r = await w.sweep(due);
  assert.equal(r.deleted, 0, "the time across bad looks does not count");
  r = await w.sweep(due + RECHECK_MS + 1);
  assert.equal(r.deleted, 1, "24 h between two good looks deletes");
});

test("another DSH_HOME / profile root: archives recorded under a different root are not touched", async () => {
  resetFollowState();
  const a = world();
  const s = await tracked(a, "sess-home-a");
  // Same archive folder, but DSH now runs with another DSH_HOME whose root lacks the session.
  const b = world();
  await tracked(b, "sess-home-b");
  a.deleteSession(s);
  await followDeletedSessions(b.ctx, a.archiveRoot, { now: 1_000, serviceRetries: 0 });
  const r = await followDeletedSessions(b.ctx, a.archiveRoot, { now: 1_000 + RECHECK_MS + 1, serviceRetries: 0 });
  assert.equal(r.deleted, 0);
  assert.ok(existsSync(join(s.archive, "cut-1-0123abcd.txt")));
  assert.ok(!existsSync(join(s.archive, MISSING_FILE)));
});

test("shared archiveDir: only archives from the current root are followed", async () => {
  resetFollowState();
  const a = world();
  const b = world();
  const fromA = await tracked(a, "sess-sa");
  // b's session archived into a's archive folder (shared archiveDir).
  const sb = b.session("sess-sb");
  const sharedDir = join(a.archiveRoot, sb.key);
  mkdirSync(sharedDir, { recursive: true });
  writeFileSync(join(sharedDir, "cut-1-0123abcd.txt"), shadowFileBody("sess-sb", "text"));
  writeFileSync(join(sharedDir, "owner"), "999999999\n");
  assert.equal((await recordSessionSource(b.ctx, "sess-sb", sharedDir)).written, true);
  assert.equal(readSource(sharedDir).root, b.sessionsRoot, "only the root keeps it");
  a.deleteSession(fromA);
  await a.sweep(1_000);
  const r = await a.sweep(1_000 + RECHECK_MS + 1);
  assert.equal(r.deleted, 1, "a's own deleted session follows");
  assert.ok(existsSync(join(sharedDir, "cut-1-0123abcd.txt")), "b's archive is not judged by a's root");
});

test("unknown source (old archives, no source.json): never touched", async () => {
  resetFollowState();
  const w = world();
  await tracked(w, "sess-known");
  const old = w.session("sess-old");
  w.deleteSession(old);
  await w.sweep(1_000);
  await w.sweep(1_000 + RECHECK_MS + 1);
  assert.ok(existsSync(join(old.archive, "cut-1-0123abcd.txt")));
  assert.ok(!existsSync(join(old.archive, MISSING_FILE)));
});

test("recovered midway: the mark is withdrawn and the 24 h start again", async () => {
  resetFollowState();
  const w = world();
  const s = await tracked(w, "sess-back");
  const saved = readFileSync(s.log);
  w.deleteSession(s);
  await w.sweep(1_000);
  assert.ok(existsSync(join(s.archive, MISSING_FILE)));
  mkdirSync(s.sessionDir, { recursive: true });
  writeFileSync(s.log, saved);
  await w.sweep(2_000);
  assert.ok(!existsSync(join(s.archive, MISSING_FILE)), "found again → mark withdrawn");
  w.deleteSession(s);
  await w.sweep(1_000 + RECHECK_MS + 1);
  const r = await w.sweep(1_000 + RECHECK_MS + 2);
  assert.equal(r.deleted, 0, "clock restarted at the new sighting");
  assert.ok(existsSync(join(s.archive, "cut-1-0123abcd.txt")));
});

test("open here or owned by another running DSH: kept", async () => {
  resetFollowState();
  const w = world();
  const mine = await tracked(w, "sess-mine", { owner: process.pid });
  const other = await tracked(w, "sess-other", { owner: process.ppid });
  w.deleteSession(mine);
  w.deleteSession(other);
  await w.sweep(1_000);
  const r = await w.sweep(1_000 + RECHECK_MS + 1);
  assert.equal(r.deleted, 0);
  assert.ok(existsSync(join(mine.archive, "cut-1-0123abcd.txt")));
  assert.ok(existsSync(join(other.archive, "cut-1-0123abcd.txt")));
});

/** n tracked sessions, all deleted from disk; plus `keep` sessions still on disk. */
async function vanished(w, prefix, n, keep = 0) {
  const gone = [];
  for (let i = 0; i < n; i++) gone.push(await tracked(w, `${prefix}${i}`));
  const kept = [];
  for (let i = 0; i < keep; i++) kept.push(await tracked(w, `${prefix}keep${i}`));
  const saved = gone.map((s) => readFileSync(s.log));
  for (const s of gone) w.deleteSession(s);
  const restore = (i) => { mkdirSync(gone[i].sessionDir, { recursive: true }); writeFileSync(gone[i].log, saved[i]); };
  return { gone, kept, restore };
}
const kept = (s) => existsSync(join(s.archive, "cut-1-0123abcd.txt"));
const timer = (s) => JSON.parse(readFileSync(join(s.archive, MISSING_FILE), "utf8"));

test("mass (rule 1): over the threshold the whole batch waits 7 days, then goes; one tick short keeps it", async () => {
  resetFollowState();
  const w = world();
  const { gone } = await vanished(w, "sess-m7-", 4);
  const t0 = 1_000_000;
  let r = await w.sweep(t0);
  assert.equal(r.blocked, true);
  assert.equal(r.deleted, 0);
  assert.ok(gone.every((s) => timer(s).mass === true), "the batch is marked as a mass disappearance");
  r = await w.sweep(t0 + RECHECK_MS + 1);
  assert.equal(r.deleted, 0, "24 h is not enough for a mass batch");
  r = await w.sweep(t0 + MASS_WAIT_MS - 1);
  assert.equal(r.deleted, 0, "one tick short of 7 days: kept");
  assert.ok(gone.every(kept));
  r = await w.sweep(t0 + MASS_WAIT_MS);
  assert.equal(r.deleted, 4, "a full 7 days: the batch goes");
  assert.ok(gone.every((s) => !existsSync(s.archive)));
  assert.equal(followNotice(w.archiveRoot, { root: w.sessionsRoot }), null, "all cleared: no notice");
});

test("mass (rule 2): one session back within 7 days is cancelled alone; a later disappearance starts over", async () => {
  resetFollowState();
  const w = world();
  const { gone, restore } = await vanished(w, "sess-m2-", 4, 16);
  const t0 = 2_000_000;
  await w.sweep(t0);
  restore(0);
  await w.sweep(t0 + DAY);
  assert.ok(!existsSync(join(gone[0].archive, MISSING_FILE)), "its pending delete is cancelled");
  assert.ok(gone.slice(1).every((s) => timer(s).mass), "the others keep waiting");
  const r = await w.sweep(t0 + MASS_WAIT_MS);
  assert.equal(r.deleted, 3);
  assert.ok(kept(gone[0]));
  w.deleteSession(gone[0]);
  const t1 = t0 + MASS_WAIT_MS + 1;
  await w.sweep(t1);
  assert.equal(timer(gone[0]).accrued, 0, "starts from zero");
  await w.sweep(t1 + RECHECK_MS - 1);
  assert.ok(kept(gone[0]), "alone now: the 24 h clock, from the new sighting");
  await w.sweep(t1 + RECHECK_MS);
  assert.ok(!existsSync(gone[0].archive));
});

test("mass (rule 3): time across bad looks is not counted; the delete date moves out", async () => {
  resetFollowState();
  const w = world();
  const { gone } = await vanished(w, "sess-m3-", 4);
  const t0 = 3_000_000;
  await w.sweep(t0);
  await w.sweep(t0 + DAY);
  assert.equal(timer(gone[0]).accrued, DAY);
  const before = followNotice(w.archiveRoot, { root: w.sessionsRoot, now: t0 + DAY });
  const { renameSync } = await import("node:fs");
  const away = join(w.dir, "away");
  renameSync(w.sessionsRoot, away);
  for (let d = 2; d <= 7; d++) {
    const r = await w.sweep(t0 + d * DAY);
    assert.equal(r.kept, "root-absent");
  }
  renameSync(away, w.sessionsRoot);
  let r = await w.sweep(t0 + 7 * DAY + 1);
  assert.equal(r.deleted, 0, "6 days with the folder away do not count: not due");
  assert.equal(timer(gone[0]).accrued, DAY, "nothing added across the bad looks");
  const after = followNotice(w.archiveRoot, { root: w.sessionsRoot, now: t0 + 7 * DAY + 1 });
  assert.equal(after.earliest - before.earliest, 6 * DAY + 1, "the date moved out by the paused time");
  r = await w.sweep(t0 + 13 * DAY);
  assert.equal(r.deleted, 0);
  r = await w.sweep(t0 + 13 * DAY + 1);
  assert.equal(r.deleted, 4, "7 days of good looks in total");
});

test("mass (rule 4): timers survive a restart; a broken timer starts over; a clock going back adds nothing", async () => {
  resetFollowState();
  const w = world();
  const { gone, kept: [anchor] } = await vanished(w, "sess-m4-", 4, 1);
  const t0 = 4_000_000;
  await w.sweep(t0);
  await w.sweep(t0 + 3 * DAY);
  // Restart: a new process confirms the root again from a live session.
  resetFollowState();
  assert.equal((await recordSessionSource(w.ctx, anchor.id, anchor.archive)).written, true);
  writeFileSync(join(gone[3].archive, MISSING_FILE), "{broken");
  // Clock goes back for one look.
  await w.sweep(t0 + 2 * DAY);
  assert.equal(timer(gone[0]).accrued, 3 * DAY, "going back adds nothing");
  assert.equal(timer(gone[3]).accrued, 0, "a broken timer starts over");
  assert.equal(timer(gone[3]).mass, true, "and is still part of the mass batch");
  let r = await w.sweep(t0 + 6 * DAY);
  assert.equal(r.deleted, 0, "the repeated day after the clock went back is not counted twice (3 + 3 = 6 days)");
  r = await w.sweep(t0 + 7 * DAY);
  assert.equal(r.deleted, 3, "the persisted 3 days + 4 more = 7: those go");
  assert.ok(kept(gone[3]), "the restarted one waits its own 7 days");
});

test("mass (rule 5): once in a mass batch, a session keeps the 7 days though the others come back", async () => {
  resetFollowState();
  const w = world();
  const { gone, restore } = await vanished(w, "sess-m5-", 4, 16);
  const t0 = 5_000_000;
  await w.sweep(t0);
  restore(1);
  restore(2);
  restore(3);
  await w.sweep(t0 + HOUR);
  let r = await w.sweep(t0 + RECHECK_MS + 1);
  assert.equal(r.blocked, false, "one missing is below the threshold now");
  assert.equal(r.deleted, 0, "but it stays on the 7-day clock");
  assert.equal(timer(gone[0]).mass, true);
  r = await w.sweep(t0 + MASS_WAIT_MS);
  assert.equal(r.deleted, 1);
});

test("mass (rule 6): the last look before deleting still applies", async () => {
  resetFollowState();
  const w = world();
  const { gone } = await vanished(w, "sess-m6-", 4);
  const t0 = 6_000_000;
  await w.sweep(t0);
  writeFileSync(join(gone[0].archive, "owner"), String(process.ppid));
  const r = await w.sweep(t0 + MASS_WAIT_MS);
  assert.equal(r.deleted, 3, "the one now owned by a running DSH stays");
  assert.ok(kept(gone[0]));
});

test("mass notice: log and /strata detail (zh/en) give the count, the earliest date and how to clean up first", async () => {
  resetFollowState();
  const w = world();
  const { gone, restore } = await vanished(w, "sess-note", 4);
  const t0 = Date.now();
  await w.sweep(t0);
  const warn = w.logs.filter((l) => l.startsWith("warn")).at(-1);
  const day = formatDay(t0 + MASS_WAIT_MS);
  assert.ok(warn.includes("4") && warn.includes(day), "log: count and earliest date");
  assert.ok(warn.includes(w.archiveRoot) && warn.indexOf(w.archiveRoot) < warn.indexOf("/strata purge ended"), "log: delete the folders first");
  for (const s of gone) assert.ok(warn.includes(s.key));
  assert.match(warn, /全部已结束会话/);

  const notice = followNotice(w.archiveRoot, { root: w.sessionsRoot });
  assert.equal(notice.count, 4);
  assert.deepEqual(notice.entries.map((e) => e.folder).sort(), gone.map((s) => s.key).sort());

  const { default: Engine } = await import("../index.js");
  const { fakeContext, fakeAgent, FakeSession } = await import("./helpers/fake-dsh.mjs");
  const { runCommand } = await import("../lib/command.js");
  process.env.STRATA_SHADOW_DIR = w.archiveRoot;
  try {
    const engine = new Engine(fakeContext({ services: { sessionPersistence: w.persistence } }), {});
    const agent = fakeAgent(new FakeSession({ id: "detail-note", cwd: w.dir }));
    const detail = (language) => runCommand(engine.strataLayer, agent, "detail", { language }).text;
    let zh = detail("zh");
    let en = detail("en");
    assert.match(zh, /4 个会话的文件不见了/);
    assert.match(en, /4 sessions' files are gone/);
    for (const text of [zh, en]) {
      assert.ok(text.includes(day), "earliest delete date");
      assert.ok(text.includes(w.archiveRoot.replace(/\\/g, "/")));
      for (const s of gone) assert.ok(text.includes(s.key));
      assert.ok(text.indexOf(gone[0].key) < text.indexOf("/strata purge ended"));
    }
    assert.match(zh, /全部已结束会话/);
    assert.match(en, /every ended session/);

    // A fifth vanishes two days later: different dates are listed per session.
    const late = await tracked(w, "sess-notelate");
    w.deleteSession(late);
    await w.sweep(t0 + 2 * DAY);
    en = detail("en");
    assert.ok(en.includes(`${late.key} (${formatDay(t0 + 2 * DAY + MASS_WAIT_MS)})`), "the later one has its own date");
    assert.ok(en.includes(`${gone[0].key} (${formatDay(t0 + MASS_WAIT_MS)})`));

    // All back → the notice is gone.
    for (let i = 0; i < gone.length; i++) restore(i);
    mkdirSync(late.sessionDir, { recursive: true });
    writeFileSync(late.log, "{}\n");
    await w.sweep(t0 + 3 * DAY);
    assert.equal(followNotice(w.archiveRoot, { root: w.sessionsRoot }), null);
    assert.doesNotMatch(detail("en"), /files are gone/);
    assert.doesNotMatch(detail("zh"), /文件不见了/);
  } finally {
    delete process.env.STRATA_SHADOW_DIR;
  }
});

test("mass rule: one missing archive is never blocked; 2–3 only when within 20%", () => {
  assert.equal(massBlocked(1, 1), false, "deleting the only session");
  assert.equal(massBlocked(1, 2), false);
  assert.equal(massBlocked(2, 5), true, "2 of 5 = 40%");
  assert.equal(massBlocked(2, 10), false, "2 of 10 = 20%");
  assert.equal(massBlocked(3, 15), false);
  assert.equal(massBlocked(3, 14), true);
  assert.equal(massBlocked(4, 100), true, "more than 3 always blocks");
  assert.equal(massBlocked(0, 0), false);
});

test("follow-delete stays off until this process has seen a jsonl session file under the root", async () => {
  resetFollowState();
  const w = world();
  const s = w.session("sess-unconfirmed");
  writeFileSync(join(s.archive, SOURCE_FILE), JSON.stringify({ v: 1, sessionId: s.id, root: w.sessionsRoot, sessionDir: s.sessionDir, backend: "jsonl", dshHome: "x" }));
  w.deleteSession(s);
  const r = await w.sweep(1_000);
  assert.equal(r.enabled, false);
  assert.ok(!existsSync(join(s.archive, MISSING_FILE)));
});

test("engine: saving an archive records the session's source once DSH has the file", async () => {
  resetFollowState();
  const w = world();
  process.env.STRATA_SHADOW_DIR = w.archiveRoot;
  try {
    const { default: Engine } = await import("../index.js");
    const { fakeContext } = await import("./helpers/fake-dsh.mjs");
    const ctx = fakeContext({ services: { sessionPersistence: w.persistence } });
    const engine = new Engine(ctx, {});
    // Not on disk yet: nothing recorded, tried again later.
    engine.saveShadow([{ role: "user", content: "hi" }], false, undefined, "sess-engine");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(readSource(join(w.archiveRoot, "sess-engine")), null);
    const s = w.session("sess-engine", { owner: process.pid });
    engine.saveShadow([{ role: "user", content: "hi again" }], false, undefined, "sess-engine");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(readSource(s.archive)?.sessionDir, s.sessionDir);
  } finally {
    delete process.env.STRATA_SHADOW_DIR;
  }
});

// ------------------------------------------------------------------ OCR round (#40 review): unsure → keep, and the look does not move timers

const canChmod = process.platform !== "win32" && process.getuid?.() !== 0;

test("ocr 1: a purge that cannot remove every file keeps source.json and missing.json, counts nothing, warns", { skip: !canChmod }, async () => {
  resetFollowState();
  const w = world();
  await tracked(w, "sess-o1keep");
  const s = await tracked(w, "sess-o1");
  w.deleteSession(s);
  await w.sweep(1_000);
  chmodSync(s.archive, 0o500);
  let r;
  try {
    r = await w.sweep(1_000 + RECHECK_MS);
  } finally {
    chmodSync(s.archive, 0o700);
  }
  assert.equal(r.deleted, 0, "not counted as deleted");
  assert.ok(existsSync(join(s.archive, SOURCE_FILE)) && existsSync(join(s.archive, MISSING_FILE)), "tracking files kept for a retry");
  assert.ok(w.logs.some((l) => l.startsWith("warn") && l.includes("sess-o1")), "a warning");
  r = await w.sweep(1_000 + RECHECK_MS + HOUR);
  assert.equal(r.deleted, 1, "the retry finishes it");

  // purgeSessions reports it, so /strata purge ended can say so.
  const d = join(w.archiveRoot, "o1-direct");
  mkdirSync(d);
  writeFileSync(join(d, "cut-1-0123abcd.txt"), "x");
  writeFileSync(join(d, SOURCE_FILE), "{}");
  chmodSync(d, 0o500);
  let out;
  try {
    out = purgeSessions([{ dir: d, key: "o1-direct" }]);
  } finally {
    chmodSync(d, 0o700);
  }
  assert.equal(out.sessions, 0);
  assert.equal(out.incomplete, 1);
  assert.ok(existsSync(join(d, SOURCE_FILE)));
});

test("ocr 1: /strata purge ended says when an archive could not be fully removed", { skip: !canChmod }, async () => {
  const { default: Engine } = await import("../index.js");
  const { fakeContext, fakeAgent, FakeSession } = await import("./helpers/fake-dsh.mjs");
  const { runCommand } = await import("../lib/command.js");
  const w = world();
  const d = join(w.archiveRoot, "o1-cmd");
  mkdirSync(d);
  writeFileSync(join(d, "cut-1-0123abcd.txt"), "x");
  process.env.STRATA_SHADOW_DIR = w.archiveRoot;
  chmodSync(d, 0o500);
  try {
    const engine = new Engine(fakeContext({ services: { workspaceRegistry: { archivedSessionIds: [] } } }), {});
    const agent = fakeAgent(new FakeSession({ id: "o1-runner", cwd: w.dir }));
    const text = runCommand(engine.strataLayer, agent, "purge ended confirm", { language: "en" }).text;
    assert.match(text, /could not be fully removed/);
    const zh = runCommand(engine.strataLayer, agent, "purge ended confirm", { language: "zh" }).text;
    assert.match(zh, /没删干净/);
  } finally {
    chmodSync(d, 0o700);
    delete process.env.STRATA_SHADOW_DIR;
  }
});

test("ocr 2: the notice lists only valid, unconflicted, unused archives of the current root; no root → no advice", async () => {
  resetFollowState();
  const w = world();
  const { gone } = await vanished(w, "sess-o2-", 4);
  await w.sweep(1_000);
  // Another root's mass timer in the same archive folder, a conflicted one, and one in use elsewhere.
  writeFileSync(join(gone[1].archive, SOURCE_FILE), JSON.stringify({ v: 1, conflict: true }));
  writeFileSync(join(gone[2].archive, "owner"), String(process.ppid));
  const foreign = join(w.archiveRoot, "foreign");
  mkdirSync(foreign);
  writeFileSync(join(foreign, SOURCE_FILE), JSON.stringify({ v: 1, sessionId: "foreign", backend: "jsonl", root: join(w.dir, "elsewhere"), sessionDir: join(w.dir, "elsewhere", "p", "foreign"), dshHome: "x" }));
  writeFileSync(join(foreign, MISSING_FILE), readFileSync(join(gone[0].archive, MISSING_FILE)));
  const notice = followNotice(w.archiveRoot, { root: w.sessionsRoot });
  assert.deepEqual(notice.entries.map((e) => e.folder).sort(), [gone[0].key, gone[3].key].sort());
  assert.equal(followNotice(w.archiveRoot, {}), null, "no current root: no list, no advice");
});

test("ocr 3: the last check before deleting reads only the candidate folder", { skip: !canChmod }, async () => {
  resetFollowState();
  const w = world();
  await tracked(w, "sess-o3keep");
  const s = await tracked(w, "sess-o3");
  const sibling = await tracked(w, "sess-o3sib");
  w.deleteSession(s);
  await w.sweep(1_000);
  let calls = 0;
  w.hookStat(async (id) => {
    if (id === "sess-o3" && ++calls === 2) chmodSync(sibling.archive, 0o000);
  });
  let r;
  try {
    r = await w.sweep(1_000 + RECHECK_MS);
  } finally {
    chmodSync(sibling.archive, 0o700);
    w.hookStat(null);
  }
  assert.equal(r.deleted, 1, "an unrelated unreadable folder does not matter to the last check");
});

test("ocr 4: a confirmed recovery cancels the timer even when another session's check fails", async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 6; i++) await tracked(w, `sess-o4f${i}`);
  const a = await tracked(w, "sess-o4");
  const b = await tracked(w, "sess-o4b");
  const saved = readFileSync(a.log);
  w.deleteSession(a);
  await w.sweep(1_000);
  await w.sweep(1_000 + 23 * HOUR);
  mkdirSync(a.sessionDir, { recursive: true });
  writeFileSync(a.log, saved);
  w.deleteSession(b);
  w.hookStat(async (id) => { if (id === "sess-o4b") throw new Error("EIO"); });
  const r = await w.sweep(1_000 + 24 * HOUR);
  w.hookStat(null);
  assert.equal(r.kept, "io-error");
  assert.ok(!existsSync(join(a.archive, MISSING_FILE)), "a's timer is gone");
  w.deleteSession(a);
  await w.sweep(1_000 + 30 * HOUR);
  await w.sweep(1_000 + 31.5 * HOUR);
  assert.ok(kept(a), "a second absence of 1.5 h does not delete");
});

test("ocr 5: recording a source with the log on disk cancels an old timer, also when the source is unchanged", async () => {
  resetFollowState();
  const w = world();
  await tracked(w, "sess-o5keep");
  const a = await tracked(w, "sess-o5");
  const saved = readFileSync(a.log);
  w.deleteSession(a);
  await w.sweep(1_000);
  await w.sweep(1_000 + 23 * HOUR);
  mkdirSync(a.sessionDir, { recursive: true });
  writeFileSync(a.log, saved);
  assert.equal((await recordSessionSource(w.ctx, a.id, a.archive)).reason, "unchanged");
  assert.ok(!existsSync(join(a.archive, MISSING_FILE)));
  w.deleteSession(a);
  await w.sweep(1_000 + 25 * HOUR);
  assert.ok(kept(a));
});

test("ocr 6: the same id under another root is a conflict, never an overwrite", async () => {
  resetFollowState();
  const a = world();
  const s = await tracked(a, "sess-o6");
  const b = world();
  const sb = b.session("sess-o6");
  const out = await recordSessionSource(b.ctx, "sess-o6", s.archive);
  assert.equal(out.reason, "conflict");
  assert.equal(readSource(s.archive), null, "no longer followed");
  b.deleteSession(sb);
  await followDeletedSessions(b.ctx, a.archiveRoot, { now: 1_000, serviceRetries: 0 });
  await followDeletedSessions(b.ctx, a.archiveRoot, { now: 1_000 + 2 * RECHECK_MS, serviceRetries: 0 });
  assert.ok(kept(s), "root A's session is still on disk: its archive stays");
});

test("ocr 7: an archive root or folder that cannot be listed makes the look invalid", { skip: !canChmod }, async () => {
  resetFollowState();
  const w = world();
  await tracked(w, "sess-o7keep");
  const other = await tracked(w, "sess-o7other");
  const a = await tracked(w, "sess-o7");
  w.deleteSession(a);
  await w.sweep(1_000);
  chmodSync(other.archive, 0o000);
  let r;
  try {
    r = await w.sweep(1_000 + 20 * HOUR);
  } finally {
    chmodSync(other.archive, 0o700);
  }
  assert.ok(r.kept, "an unreadable folder: invalid");
  chmodSync(w.archiveRoot, 0o300);
  try {
    r = await w.sweep(1_000 + 22 * HOUR);
  } finally {
    chmodSync(w.archiveRoot, 0o700);
  }
  assert.ok(r.kept, "an unlistable archive root: invalid");
  r = await w.sweep(1_000 + 25 * HOUR);
  assert.equal(r.deleted, 0, "the span across those looks is not counted");
  assert.equal(timer(a).accrued, 0);
});

test("ocr 8: a loaded-session lookup that throws makes the look invalid", async () => {
  resetFollowState();
  const w = world();
  await tracked(w, "sess-o8keep");
  const a = await tracked(w, "sess-o8");
  w.deleteSession(a);
  await w.sweep(1_000);
  w.throwLoaded(true);
  const r = await w.sweep(1_000 + 25 * HOUR);
  w.throwLoaded(false);
  assert.equal(r.kept, "io-error");
  assert.ok(kept(a));
});

test("ocr 9: what changes during the last stat is caught before deleting (files back, owner taken)", async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 12; i++) await tracked(w, `sess-o9keep${i}`);
  const a = await tracked(w, "sess-o9");
  const b = await tracked(w, "sess-o9b");
  const savedA = readFileSync(a.log);
  w.deleteSession(a);
  w.deleteSession(b);
  await w.sweep(1_000);
  const calls = new Map();
  w.hookStat(async (id) => {
    const n = (calls.get(id) || 0) + 1;
    calls.set(id, n);
    if (n !== 2) return undefined;
    if (id === "sess-o9") { mkdirSync(a.sessionDir, { recursive: true }); writeFileSync(a.log, savedA); return { value: undefined }; }
    if (id === "sess-o9b") { writeFileSync(join(b.archive, "owner"), String(process.ppid)); return { value: undefined }; }
  });
  const r = await w.sweep(1_000 + 25 * HOUR);
  w.hookStat(null);
  assert.equal(r.deleted, 0);
  assert.ok(kept(a), "files came back during the last stat");
  assert.ok(kept(b), "another DSH took the archive during the last stat");
});

test("ocr 10: a clock going back and forth never counts a span twice; a failed look during it still pauses", async () => {
  resetFollowState();
  const w = world();
  await tracked(w, "sess-o10keep");
  const a = await tracked(w, "sess-o10");
  w.deleteSession(a);
  await w.sweep(1_000);
  await w.sweep(1_000 + 23 * HOUR);
  await w.sweep(1_000 + 21 * HOUR);
  await w.sweep(1_000 + 23 * HOUR);
  assert.ok(kept(a), "real absence 23 h");
  assert.equal(timer(a).accrued, 23 * HOUR);
  // A failed look with an earlier clock than the last good look still breaks the span.
  w.failStat(new Error("EIO"));
  await w.sweep(1_000 + 22 * HOUR);
  w.failStat(null);
  await w.sweep(1_000 + 26 * HOUR);
  assert.ok(kept(a), "the span across the failed look is not counted");
  assert.equal(timer(a).accrued, 23 * HOUR);
});

test("ocr 11: a timer that just turned mass is not deleted in that look; it is in the notice; the next good look may delete", async () => {
  resetFollowState();
  const w = world();
  const { gone } = await vanished(w, "sess-o11-", 1, 20);
  const others = [];
  for (let i = 0; i < 3; i++) others.push(await tracked(w, `sess-o11x${i}`));
  await w.sweep(1_000);
  for (const s of others) w.deleteSession(s);
  const logs = w.logs.length;
  let r = await w.sweep(1_000 + 8 * DAY);
  assert.equal(r.deleted, 0, "the old timer has 8 days but just turned mass");
  assert.ok(kept(gone[0]));
  const warn = w.logs.slice(logs).find((l) => l.startsWith("warn"));
  assert.ok(warn && warn.includes(gone[0].key), "the warning includes it");
  r = await w.sweep(1_000 + 8 * DAY + HOUR);
  assert.ok(!existsSync(gone[0].archive), "the next good look deletes it (7 days counted)");
});

test("ocr 12: a folder is claimed when first used; a different id there is told so before any DSH lookup", async () => {
  resetFollowState();
  const w = world();
  // xy uses the folder first, before DSH has its log.
  const dir = join(w.archiveRoot, "xy");
  mkdirSync(dir, { recursive: true });
  claimSourceFolder("xy", dir, w.sessionsRoot);
  w.session("x.y");
  assert.equal((await recordSessionSource(w.ctx, "x.y", dir)).reason, "other");
  assert.equal(JSON.parse(readFileSync(join(dir, SOURCE_FILE), "utf8")).sessionId, "xy");
  // The other order: x.y recorded, then xy asks synchronously, with DSH never answering.
  const w2 = world();
  const s2 = await tracked(w2, "a.b");
  w2.hookStat(() => new Promise(() => {}));
  assert.equal(claimSourceFolder("ab", s2.archive), "other");
  assert.equal(readSource(s2.archive).sessionId, "a.b");
});

test("ocr 13: a failed last check discards this look's time; a look one minute later does not delete", async () => {
  resetFollowState();
  const w = world();
  await tracked(w, "sess-o13keep");
  const a = await tracked(w, "sess-o13");
  w.deleteSession(a);
  await w.sweep(1_000);
  let n = 0;
  w.hookStat(async (id) => { if (id === "sess-o13" && ++n === 2) throw new Error("EIO"); });
  const r = await w.sweep(1_000 + 25 * HOUR);
  w.hookStat(null);
  assert.equal(r.kept, "io-error");
  assert.equal(timer(a).accrued, 0, "nothing committed");
  await w.sweep(1_000 + 25 * HOUR + 60_000);
  assert.ok(kept(a));
});

test("ocr 14: a timer that cannot be removed on recovery is cancelled for good", { skip: !canChmod }, async () => {
  resetFollowState();
  const w = world();
  await tracked(w, "sess-o14keep");
  const a = await tracked(w, "sess-o14");
  const saved = readFileSync(a.log);
  w.deleteSession(a);
  await w.sweep(1_000);
  await w.sweep(1_000 + 23 * HOUR);
  mkdirSync(a.sessionDir, { recursive: true });
  writeFileSync(a.log, saved);
  chmodSync(a.archive, 0o500);
  try {
    await w.sweep(1_000 + 23.5 * HOUR);
  } finally {
    chmodSync(a.archive, 0o700);
  }
  assert.ok(existsSync(join(a.archive, MISSING_FILE)), "the stale file is still there");
  w.deleteSession(a);
  await w.sweep(1_000 + 24 * HOUR);
  await w.sweep(1_000 + 25.5 * HOUR);
  assert.ok(kept(a), "the old 23 h are not reused");
  assert.ok(timer(a).accrued < RECHECK_MS);
});

test("ocr 15: a malformed timer starts over on the 7-day clock, never 24 h", async () => {
  resetFollowState();
  const w = world();
  await tracked(w, "sess-o15keep");
  const a = await tracked(w, "sess-o15");
  const b = await tracked(w, "sess-o15b");
  w.deleteSession(a);
  w.deleteSession(b);
  await w.sweep(1_000);
  const t = timer(a);
  writeFileSync(join(a.archive, MISSING_FILE), JSON.stringify({ ...t, mass: "yes" }));
  writeFileSync(join(b.archive, MISSING_FILE), JSON.stringify({ ...timer(b), accrued: 30 * DAY }));
  await w.sweep(1_000 + HOUR);
  for (const s of [a, b]) {
    assert.equal(timer(s).mass, true, "conservative: 7 days");
    assert.equal(timer(s).accrued, 0);
  }
  const r = await w.sweep(1_000 + HOUR + 2 * RECHECK_MS);
  assert.equal(r.deleted, 0);
});

test("ocr 16: ownerState tells free, here, elsewhere and uncertain; uncertain owners are never deleted", async () => {
  const w = world();
  const d = join(w.archiveRoot, "own");
  mkdirSync(d);
  assert.equal(ownerState(d), "free", "no owner file");
  writeFileSync(join(d, "owner"), "999999999\n");
  assert.equal(ownerState(d), "free", "a pid that is gone");
  writeFileSync(join(d, "owner"), `${process.pid}\n`);
  assert.equal(ownerState(d), "here");
  writeFileSync(join(d, "owner"), String(process.ppid));
  assert.equal(ownerState(d), "elsewhere");
  for (const junk of ["", "  ", "abc", "-4", "1.5"]) {
    writeFileSync(join(d, "owner"), junk);
    assert.equal(ownerState(d), "uncertain", JSON.stringify(junk));
  }
  if (canChmod) {
    writeFileSync(join(d, "owner"), "999999999\n");
    chmodSync(join(d, "owner"), 0o000);
    assert.equal(ownerState(d), "uncertain", "unreadable");
    chmodSync(join(d, "owner"), 0o600);
  }

  resetFollowState();
  await tracked(w, "sess-o16keep");
  const a = await tracked(w, "sess-o16");
  w.deleteSession(a);
  writeFileSync(join(a.archive, "owner"), "garbage");
  await w.sweep(1_000);
  await w.sweep(1_000 + 2 * RECHECK_MS);
  assert.ok(kept(a));
});

// ------------------------------------------------------------------ review round 2: every archive entry claims and records; recheck right before each delete

async function withEngine(w, fn) {
  process.env.STRATA_SHADOW_DIR = w.archiveRoot;
  try {
    const { default: Engine } = await import("../index.js");
    const { fakeContext } = await import("./helpers/fake-dsh.mjs");
    const engine = new Engine(fakeContext({ services: { sessionPersistence: w.persistence } }), {});
    return await fn(engine);
  } finally {
    delete process.env.STRATA_SHADOW_DIR;
  }
}
const toolEvent = (id, text = "raw tool text") => ({ type: "tool/result", data: { message: { toolCallId: id, content: text }, turn: 1 } });
const settle = () => new Promise((r) => setTimeout(r, 20));

test("entry: raw capture of a sanitize twin goes to a folder of its own", async () => {
  resetFollowState();
  const w = world();
  await tracked(w, "sess-stay");
  const s = await tracked(w, "x.y");
  const before = readdirSync(s.archive).sort();
  let path;
  await withEngine(w, async (engine) => {
    path = engine.captureOne({ id: "xy" }, toolEvent("t-xy-1")).path;
    await settle();
  });
  assert.match(path, /[\\/]xy-[0-9a-f]{8}[\\/]raw-/);
  assert.deepEqual(readdirSync(s.archive).sort(), before);
  w.deleteSession(s);
  await w.sweep(1_000);
  await w.sweep(1_000 + 2 * RECHECK_MS);
  assert.ok(!existsSync(s.archive), "x.y's archive still follows");
  assert.ok(existsSync(path), "xy's raw text survives");
});

test("entry: raw capture of the same id under another root marks a conflict", async () => {
  resetFollowState();
  const a = world();
  const s = await tracked(a, "sess-e2");
  const b = world();
  b.session("sess-e2");
  await withEngine({ ...b, archiveRoot: a.archiveRoot }, async (engine) => {
    engine.captureOne({ id: "sess-e2" }, toolEvent("t-e2"));
    await settle();
  });
  assert.equal(readSource(s.archive), null);
});

test("entry: a session that only ever saved raw text gets a source; so does ensureArchiveDir", async () => {
  resetFollowState();
  const w = world();
  const s = w.session("sess-e3raw");
  const e = w.session("sess-e3ens");
  await withEngine(w, async (engine) => {
    engine.captureOne({ id: "sess-e3raw" }, toolEvent("t-e3"));
    engine.ensureArchiveDir("sess-e3ens");
    await settle();
  });
  assert.equal(readSource(s.archive)?.sessionDir, s.sessionDir);
  assert.equal(readSource(e.archive)?.sessionDir, e.sessionDir);
});

test("entry: raw capture asks DSH at most once a minute per session and never fails over the claim", async () => {
  resetFollowState();
  const w = world();
  let stats = 0;
  w.hookStat(async (id) => { if (id === "sess-e4") stats += 1; });
  await withEngine(w, async (engine) => {
    for (let i = 0; i < 30; i++) {
      assert.equal(engine.captureOne({ id: "sess-e4" }, toolEvent(`t-e4-${i}`)).ok, true);
      await new Promise((r) => setImmediate(r));
    }
    await settle();
    assert.equal(stats, 1, "not on disk yet: one lookup, then wait");
    // A source.json that cannot be read as a file: the claim fails, the capture does not.
    const dir = join(w.archiveRoot, "sess-e4b");
    mkdirSync(join(dir, SOURCE_FILE), { recursive: true });
    assert.equal(engine.captureOne({ id: "sess-e4b" }, toolEvent("t-e4b")).ok, true);
  });
  w.hookStat(null);
});

test("delete: each archive is checked again right before its own delete", async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 12; i++) await tracked(w, `sess-d1f${i}`);
  const a = await tracked(w, "sess-d1a");
  const b = await tracked(w, "sess-d1b");
  w.deleteSession(a);
  w.deleteSession(b);
  await w.sweep(1_000);
  // Whichever goes second is loaded again once the first one's archive is gone (no reliance on listing order).
  const other = { "sess-d1a": b, "sess-d1b": a };
  w.hookLoaded((id) => (other[id] && !existsSync(other[id].archive) ? {} : undefined));
  const r = await w.sweep(1_000 + 25 * HOUR);
  w.hookLoaded(null);
  assert.equal(r.deleted, 1);
  assert.equal([a, b].filter((x) => existsSync(x.archive)).length, 1, "exactly one survives");
});

test("delete: an error midway counts what was deleted, keeps the rest and adds no time", async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 12; i++) await tracked(w, `sess-d2f${i}`);
  const a = await tracked(w, "sess-d2a");
  const b = await tracked(w, "sess-d2b");
  w.deleteSession(a);
  w.deleteSession(b);
  await w.sweep(1_000);
  const other = { "sess-d2a": b, "sess-d2b": a };
  w.hookLoaded((id) => { if (other[id] && !existsSync(other[id].archive)) throw new Error("registry"); return undefined; });
  const r = await w.sweep(1_000 + 25 * HOUR);
  w.hookLoaded(null);
  assert.equal(r.deleted, 1, "the first was deleted and is counted");
  assert.equal(r.kept, "io-error");
  const survivor = [a, b].find((x) => existsSync(x.archive));
  assert.ok(survivor && kept(survivor));
  assert.equal(timer(survivor).accrued, 0, "this look's time is not added");
});

// ------------------------------------------------------------------ OCR round 2 (#40, e159e35)

/** An archive folder with only owner and source (ensureArchiveDir before any save). */
async function emptyTracked(w, id) {
  const s = w.session(id);
  for (const f of ["fold-f1.json", "cut-1-0123abcd.txt"]) rmSync(join(s.archive, f));
  const out = await recordSessionSource(w.ctx, id, s.archive);
  assert.equal(out.written, true);
  return s;
}
const stateOf = (w) => JSON.parse(readFileSync(join(w.archiveRoot, STATE_FILE), "utf8"));

test("r2 1: folders without archive content do not count toward the mass threshold; they are still timed and cleaned", async () => {
  resetFollowState();
  const w = world();
  const a = await tracked(w, "sess-r1a");
  const b = await tracked(w, "sess-r1b");
  for (let i = 0; i < 8; i++) await emptyTracked(w, `sess-r1e${i}`);
  w.deleteSession(a);
  w.deleteSession(b);
  const r = await w.sweep(1_000);
  assert.equal(r.followed, 2, "only the two with content count");
  assert.equal(r.blocked, true, "2 of 2 is a mass disappearance");
  await w.sweep(1_000 + 25 * HOUR);
  assert.ok(kept(a) && kept(b), "7 days, not 24 h");

  // An empty folder on its own is still followed and cleaned after 24 h.
  resetFollowState();
  const w2 = world();
  for (let i = 0; i < 12; i++) await tracked(w2, `sess-r1f${i}`);
  const e = await emptyTracked(w2, "sess-r1lone");
  w2.deleteSession(e);
  await w2.sweep(1_000);
  await w2.sweep(1_000 + 25 * HOUR);
  assert.ok(!existsSync(e.archive));
});

test("r2 2: after a restart the backend is confirmed from a recorded source still on disk", async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 12; i++) await tracked(w, `sess-r2f${i}`);
  const a = await tracked(w, "sess-r2a");
  w.deleteSession(a);
  await w.sweep(1_000);
  resetFollowState();
  const r = await w.sweep(1_000 + 25 * HOUR);
  assert.equal(r.enabled, true);
  assert.equal(r.deleted, 1);
});

test("r2 2: still unconfirmed → no break, no timer change; the first confirmation calls back once", async () => {
  resetFollowState();
  const w = world();
  const a = await tracked(w, "sess-r2b");
  w.deleteSession(a);
  await w.sweep(1_000);
  const before = readFileSync(join(a.archive, MISSING_FILE), "utf8");
  const stateBefore = stateOf(w);
  resetFollowState();
  const r = await w.sweep(1_000 + HOUR);
  assert.equal(r.reason, "backend-unconfirmed");
  assert.equal(readFileSync(join(a.archive, MISSING_FILE), "utf8"), before);
  assert.deepEqual(stateOf(w), stateBefore, "no break recorded, no sequence taken");
  let calls = 0;
  onRootConfirmed(() => { calls += 1; });
  await tracked(w, "sess-r2c");
  await tracked(w, "sess-r2d");
  assert.equal(calls, 1);
});

test("r2 3: a missing session root in another profile does not pause this root's timers", async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 12; i++) await tracked(w, `sess-r3f${i}`);
  const a = await tracked(w, "sess-r3a");
  const other = world();
  await tracked(other, "sess-r3other");
  rmSync(other.sessionsRoot, { recursive: true, force: true });
  w.deleteSession(a);
  await w.sweep(1_000);
  const rb = await followDeletedSessions(other.ctx, w.archiveRoot, { now: 1_000 + 12 * HOUR, serviceRetries: 0 });
  assert.equal(rb.kept, "root-absent");
  const r = await w.sweep(1_000 + 25 * HOUR);
  assert.equal(r.deleted, 1);
});

test("r2 5: ownerState is free only for a confirmed ESRCH", () => {
  const w = world();
  const d = join(w.archiveRoot, "own5");
  mkdirSync(d);
  for (const pid of ["4294967296", "2147483648", "9007199254740991"]) {
    writeFileSync(join(d, "owner"), pid);
    assert.equal(ownerState(d), "uncertain", pid);
  }
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    writeFileSync(join(d, "owner"), "1");
    assert.equal(ownerState(d), "elsewhere", "EPERM: someone else's live process");
  }
});

test("r2 8: a claim from another root marks a conflict before any log exists; an old rootless claim counts as unreadable", async () => {
  resetFollowState();
  const a = world();
  const s = await tracked(a, "sess-r8");
  const b = world();
  assert.equal(claimSourceFolder("sess-r8", s.archive, b.sessionsRoot), "conflict");
  assert.equal(readSource(s.archive), null);

  const d = join(a.archiveRoot, "sess-r8old");
  mkdirSync(d);
  writeFileSync(join(d, SOURCE_FILE), JSON.stringify({ v: 1, sessionId: "sess-r8old", pending: true }));
  assert.equal(claimSourceFolder("sess-r8old", d, a.sessionsRoot), "conflict");
});

test("r2 10: a timer another process changed during the last stat is not deleted; state saves keep the larger numbers", async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 12; i++) await tracked(w, `sess-r10f${i}`);
  const a = await tracked(w, "sess-r10");
  w.deleteSession(a);
  await w.sweep(1_000);
  let n = 0;
  w.hookStat(async (id) => {
    if (id !== "sess-r10" || ++n !== 2) return undefined;
    const t = JSON.parse(readFileSync(join(a.archive, MISSING_FILE), "utf8"));
    writeFileSync(join(a.archive, MISSING_FILE), JSON.stringify({ ...t, mass: true }));
    const st = stateOf(w);
    writeFileSync(join(w.archiveRoot, STATE_FILE), JSON.stringify({ ...st, seq: st.seq + 50, invalidSeq: st.seq + 40 }));
    return undefined;
  });
  const r = await w.sweep(1_000 + 25 * HOUR);
  w.hookStat(null);
  assert.equal(r.deleted, 0);
  assert.ok(kept(a));
  const st = stateOf(w);
  assert.ok(st.seq >= 52 && st.invalidSeq >= 41, "the other process's numbers survive");
});

test("r2 11: a recovery seen in the last stat cancels at once, even if a later candidate fails", async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 12; i++) await tracked(w, `sess-r11f${i}`);
  const a = await tracked(w, "sess-r11a");
  const b = await tracked(w, "sess-r11b");
  w.deleteSession(a);
  w.deleteSession(b);
  await w.sweep(1_000);
  const counts = new Map();
  const first = { id: null };
  w.hookStat(async (id) => {
    if (id !== a.id && id !== b.id) return undefined;
    const c = (counts.get(id) || 0) + 1;
    counts.set(id, c);
    if (c !== 2) return undefined;
    if (!first.id) {
      first.id = id;
      return { value: { header: { id }, location: { kind: "jsonl", path: "/elsewhere" } } };
    }
    throw new Error("EIO");
  });
  const r = await w.sweep(1_000 + 25 * HOUR);
  w.hookStat(null);
  assert.equal(r.kept, "io-error");
  const recovered = first.id === a.id ? a : b;
  assert.ok(!existsSync(join(recovered.archive, MISSING_FILE)), "the recovered one's timer is gone");
});

test("r2 12: an archive taken during the last stat has its timer cancelled", async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 12; i++) await tracked(w, `sess-r12f${i}`);
  const a = await tracked(w, "sess-r12");
  w.deleteSession(a);
  await w.sweep(1_000);
  let n = 0;
  w.hookStat(async (id) => {
    if (id === "sess-r12" && ++n === 2) writeFileSync(join(a.archive, "owner"), String(process.ppid));
    return undefined;
  });
  await w.sweep(1_000 + 25 * HOUR);
  w.hookStat(null);
  assert.ok(!existsSync(join(a.archive, MISSING_FILE)), "cancelled, not written back");
  writeFileSync(join(a.archive, "owner"), "999999999\n");
  await w.sweep(1_000 + 25 * HOUR + 60_000);
  assert.ok(kept(a));
});

test("r2 13: a source.json that cannot be read makes the look invalid", { skip: !canChmod }, async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 12; i++) await tracked(w, `sess-r13f${i}`);
  const a = await tracked(w, "sess-r13a");
  const b = await tracked(w, "sess-r13b");
  w.deleteSession(a);
  await w.sweep(1_000);
  chmodSync(join(b.archive, SOURCE_FILE), 0o000);
  let r;
  try {
    r = await w.sweep(1_000 + 25 * HOUR);
  } finally {
    chmodSync(join(b.archive, SOURCE_FILE), 0o600);
  }
  assert.ok(r.kept, "invalid");
  assert.ok(kept(a));
  assert.equal(timer(a).accrued, 0);
});

test("r2 14: an unavailable session service records a break; the first good look after it adds no time", async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 12; i++) await tracked(w, `sess-r14f${i}`);
  const a = await tracked(w, "sess-r14");
  w.deleteSession(a);
  await w.sweep(1_000);
  const r0 = await followDeletedSessions(w.noService, w.archiveRoot, { now: 1_000 + HOUR, serviceRetries: 0 });
  assert.equal(r0.reason, "service-unavailable");
  const throwing = { logger: w.ctx.logger, get: (name) => { if (name === "sessionPersistence") throw new Error("down"); return undefined; } };
  assert.equal((await followDeletedSessions(throwing, w.archiveRoot, { now: 1_000 + 2 * HOUR, serviceRetries: 0 })).reason, "service-unavailable");
  await w.sweep(1_000 + 25 * HOUR);
  assert.ok(kept(a), "the gap across the break is not counted");
  assert.equal(timer(a).accrued, 0);
});

test("r2 14: a service that is late at startup gets short retries and records no break", async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 12; i++) await tracked(w, `sess-r14s${i}`);
  const a = await tracked(w, "sess-r14late");
  w.deleteSession(a);
  await w.sweep(1_000);
  let tries = 0;
  const late = { logger: w.ctx.logger, get: (name) => (++tries > 2 ? w.ctx.get(name) : undefined) };
  const r = await followDeletedSessions(late, w.archiveRoot, { now: 1_000 + 25 * HOUR, serviceRetries: 3, serviceRetryMs: 1 });
  assert.equal(r.enabled, true);
  assert.equal(r.deleted, 1);
});

test("r2 14: a profile that is explicitly not JSONL is only off, and blocks nobody", async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 12; i++) await tracked(w, `sess-r14q${i}`);
  const a = await tracked(w, "sess-r14sql");
  w.deleteSession(a);
  await w.sweep(1_000);
  resetFollowState();
  const sqlite = { logger: w.ctx.logger, get: (name) => (name === "sessionPersistence" ? { config: { root: w.sessionsRoot }, stat: async (id) => ({ header: { id }, location: { kind: "sqlite", path: "/db" } }) } : undefined) };
  const rq = await followDeletedSessions(sqlite, w.archiveRoot, { now: 1_000 + HOUR, serviceRetries: 0 });
  assert.equal(rq.reason, "not-jsonl");
  const r = await w.sweep(1_000 + 25 * HOUR);
  assert.equal(r.deleted, 1);
});

test("r2 15: a removed or replaced folder resets the engine's claim and source caches", async () => {
  resetFollowState();
  const w = world();
  w.session("sess-r15");
  const archive = join(w.archiveRoot, "sess-r15");
  rmSync(archive, { recursive: true });
  await withEngine(w, async (engine) => {
    const save = async (id, call) => {
      const { path } = engine.captureOne({ id }, toolEvent(call));
      await settle();
      return path;
    };
    await save("sess-r15", "t-r15-1");
    assert.equal(readSource(archive)?.sessionId, "sess-r15");
    // Purged by hand; the same session saves again.
    rmSync(archive, { recursive: true, force: true });
    await save("sess-r15", "t-r15-2");
    assert.equal(readSource(archive)?.sessionId, "sess-r15", "recorded again");
    // Removed again, and a twin claims the recreated folder first.
    rmSync(archive, { recursive: true, force: true });
    mkdirSync(archive, { recursive: true });
    assert.equal(claimSourceFolder("sess-r.15", archive, w.sessionsRoot), "ok");
    assert.match(await save("sess-r15", "t-r15-3"), /sess-r15-[0-9a-f]{8}/);
  });
  assert.deepEqual(readdirSync(archive), [SOURCE_FILE], "the twin's folder is left alone");
});

test("r2 16: the notice leaves out sessions that are back, and gives no advice when the root cannot be read", async () => {
  resetFollowState();
  const w = world();
  const { gone } = await vanished(w, "sess-r16-", 4, 16);
  await w.sweep(1_000);
  const saved = gone[0];
  mkdirSync(saved.sessionDir, { recursive: true });
  writeFileSync(saved.log, "{}\n");
  const notice = followNotice(w.archiveRoot, { root: w.sessionsRoot, now: 1_000 + HOUR });
  assert.ok(!notice.entries.some((e) => e.folder === saved.key));
  rmSync(w.sessionsRoot, { recursive: true, force: true });
  assert.equal(followNotice(w.archiveRoot, { root: w.sessionsRoot, now: 1_000 + HOUR }), null);
});

test("r2 17: a mass mark that cannot be written to missing.json survives in the state file, also across a restart", { skip: !canChmod }, async () => {
  resetFollowState();
  const w = world();
  const others = [];
  for (let i = 0; i < 3; i++) others.push(await tracked(w, `sess-r17o${i}`));
  const a = await tracked(w, "sess-r17a");
  for (let i = 0; i < 12; i++) await tracked(w, `sess-r17f${i}`);
  w.deleteSession(a);
  await w.sweep(1_000);
  await w.sweep(1_000 + 23 * HOUR);
  chmodSync(join(a.archive, MISSING_FILE), 0o444);
  const saved = others.map((o) => readFileSync(o.log));
  for (const o of others) w.deleteSession(o);
  try {
    await w.sweep(1_000 + 23.5 * HOUR);
  } finally {
    chmodSync(join(a.archive, MISSING_FILE), 0o600);
  }
  others.forEach((o, i) => { mkdirSync(o.sessionDir, { recursive: true }); writeFileSync(o.log, saved[i]); });
  resetFollowState();
  await recordSessionSource(w.ctx, others[0].id, others[0].archive);
  await w.sweep(1_000 + 25 * HOUR);
  assert.ok(kept(a), "still on the 7-day clock");
});

test("r2 20: a sessions service lookup that throws makes the look invalid", async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 12; i++) await tracked(w, `sess-r20f${i}`);
  const a = await tracked(w, "sess-r20");
  w.deleteSession(a);
  await w.sweep(1_000);
  w.throwSessionsService(true);
  const r = await w.sweep(1_000 + 25 * HOUR);
  w.throwSessionsService(false);
  assert.equal(r.kept, "io-error");
  assert.ok(kept(a));
});

test("r2 21: a cancel that can be written neither as a removal nor a cancel file survives a restart via the state file", { skip: !canChmod }, async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 12; i++) await tracked(w, `sess-r21f${i}`);
  const a = await tracked(w, "sess-r21");
  const saved = readFileSync(a.log);
  w.deleteSession(a);
  await w.sweep(1_000);
  await w.sweep(1_000 + 23 * HOUR);
  mkdirSync(a.sessionDir, { recursive: true });
  writeFileSync(a.log, saved);
  chmodSync(a.archive, 0o500);
  chmodSync(w.archiveRoot, 0o500);
  try {
    await w.sweep(1_000 + 23.5 * HOUR);
  } finally {
    chmodSync(w.archiveRoot, 0o700);
    chmodSync(a.archive, 0o700);
  }
  resetFollowState();
  assert.equal((await recordSessionSource(w.ctx, "sess-r21f0", join(w.archiveRoot, "sess-r21f0"))).written, true);
  w.deleteSession(a);
  await w.sweep(1_000 + 24 * HOUR);
  await w.sweep(1_000 + 25.5 * HOUR);
  assert.ok(kept(a), "the old 23 h are not reused");
});

test("r2 2: the gate looks again as soon as the backend is first confirmed", async () => {
  resetFollowState();
  const w = world();
  // The only recorded session is gone, so a restarted process cannot confirm the backend from it.
  const a = await tracked(w, "sess-r2ga");
  w.deleteSession(a);
  await w.sweep(Date.now() - 26 * HOUR);
  resetFollowState();
  process.env.STRATA_SHADOW_DIR = w.archiveRoot;
  const handlers = new Map();
  const disposers = [];
  const ctx = { ...w.ctx, get: w.ctx.get, logger: w.ctx.logger, on: (name, fn) => handlers.set(name, fn), effect: (fn) => disposers.push(fn()), provide: () => {}, plugin: () => {}, inject: () => {} };
  try {
    const { default: StrataGate } = await import("../gate.js");
    new StrataGate(ctx, {});
    handlers.get("loader/volatile-update")?.();
    await settle();
    assert.ok(kept(a), "not confirmed yet: nothing happens");
    const b = w.session("sess-r2gb");
    assert.equal((await recordSessionSource(w.ctx, b.id, b.archive)).written, true);
    for (let i = 0; i < 50 && kept(a); i++) await settle();
    assert.ok(!existsSync(a.archive), "the first confirmation triggered a look");
  } finally {
    for (const d of disposers) try { d?.(); } catch {}
    delete process.env.STRATA_SHADOW_DIR;
  }
});

// ------------------------------------------------------------------ review round 3: profile-scoped breaks; retries never hold the process

test("r3 1: a break goes to this profile's own root, not another profile's in the same DSH_HOME", async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 12; i++) await tracked(w, `sess-p1f${i}`);
  const a = await tracked(w, "sess-p1a");
  const other = world();
  await tracked(other, "sess-p1other");
  w.deleteSession(a);
  await w.sweep(1_000, { profile: "pa" });
  await followDeletedSessions(other.ctx, w.archiveRoot, { now: 1_000 + HOUR, profile: "pb", serviceRetries: 0 });
  const r = await followDeletedSessions(w.noService, w.archiveRoot, { now: 2 * HOUR, profile: "pa", serviceRetries: 0 });
  assert.equal(r.reason, "service-unavailable");
  await w.sweep(1_000 + 25 * HOUR, { profile: "pa" });
  assert.ok(kept(a), "pa's own root got the break");
});

test("r3 1: with no profile name, every root this DSH_HOME recorded gets the break", async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 12; i++) await tracked(w, `sess-p2f${i}`);
  const a = await tracked(w, "sess-p2a");
  const other = world();
  await tracked(other, "sess-p2other");
  w.deleteSession(a);
  await w.sweep(1_000, { profile: "pa" });
  await followDeletedSessions(other.ctx, w.archiveRoot, { now: 1_000 + HOUR, profile: "pb", serviceRetries: 0 });
  await followDeletedSessions(w.noService, w.archiveRoot, { now: 2 * HOUR, profile: "", serviceRetries: 0 });
  await w.sweep(1_000 + 25 * HOUR, { profile: "pa" });
  assert.ok(kept(a));
});

test("r3 2: service retries stop when asked and never keep the process alive", async () => {
  resetFollowState();
  const w = world();
  const stop = new AbortController();
  const started = Date.now();
  const pending = followDeletedSessions(w.noService, w.archiveRoot, { now: 1_000, serviceRetries: 3, serviceRetryMs: 5_000, signal: stop.signal });
  setTimeout(() => stop.abort(), 10);
  const r = await pending;
  assert.equal(r.reason, "stopped");
  assert.ok(Date.now() - started < 2_000, "returns without waiting out the retries");
  assert.ok(!existsSync(join(w.archiveRoot, STATE_FILE)), "no break recorded");

  const { spawnSync } = await import("node:child_process");
  const url = new URL("../lib/follow.js", import.meta.url).href;
  const code = `import(${JSON.stringify(url)}).then((F) => { F.followDeletedSessions({ get: () => undefined }, ${JSON.stringify(w.archiveRoot)}, { serviceRetries: 3, serviceRetryMs: 20000 }); });`;
  const t = Date.now();
  const out = spawnSync(process.execPath, ["--input-type=module", "-e", code], { timeout: 15_000 });
  assert.equal(out.status, 0, String(out.stderr));
  assert.ok(Date.now() - t < 10_000, "the process exits without waiting for the retry timer");
});

/** Call `step` right after the last check before a delete has asked whether the session is loaded. */
function atLastCheck(w, step) {
  let calls = 0;
  w.hookLoaded((id) => {
    if (new Error().stack.includes("lastCheck")) step(id, ++calls);
    return undefined;
  });
}

test("written to between the last check and the delete, by a process that is gone again: kept", async () => {
  for (const change of [(s) => writeFileSync(join(s.archive, "cut-2-0123abcd.txt"), "new"), (s) => rmSync(join(s.archive, MISSING_FILE))]) {
    resetFollowState();
    const w = world();
    const stay = await tracked(w, "sess-stay");
    const s = await tracked(w, "sess-race");
    w.deleteSession(s);
    await w.sweep(1_000);
    let calls = 0;
    atLastCheck(w, (id, call) => {
      calls = call;
      if (call === 1) change(s);
    });
    const report = await w.sweep(1_000 + RECHECK_MS + 1);
    assert.ok(calls >= 1);
    assert.equal(report.deleted, 0);
    assert.ok(existsSync(join(s.archive, "cut-1-0123abcd.txt")));
    assert.ok(existsSync(stay.archive));
  }
});

test("a check that fails after an archive was kept stops the look: nothing more is deleted, no time counts", async () => {
  resetFollowState();
  const w = world();
  for (let i = 0; i < 10; i += 1) await tracked(w, `sess-stay-${i}`);
  const gone = [await tracked(w, "sess-g1"), await tracked(w, "sess-g2")];
  for (const s of gone) w.deleteSession(s);
  await w.sweep(1_000);
  const timers = () => gone.map((s) => readFileSync(join(s.archive, MISSING_FILE), "utf8"));
  const before = timers();
  // The first folder changes, though not by use, so it is kept; the session list fails at the check after that, and is back for the next archive.
  const asked = [];
  atLastCheck(w, (id, call) => {
    asked.push(id);
    if (call === 1) utimesSync(join(gone[0].archive, MISSING_FILE), 1, 1);
    if (call === 2) throw new Error("registry");
  });
  const report = await w.sweep(1_000 + RECHECK_MS + 1);
  assert.equal(report.deleted, 0);
  assert.equal(report.kept, "io-error");
  assert.deepEqual(asked, ["sess-g1", "sess-g1"]);
  assert.deepEqual(timers(), before);
});
