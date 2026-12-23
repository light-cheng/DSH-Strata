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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const { recordSessionSource, followDeletedSessions, followNotice, formatDay, massBlocked, readSource, SOURCE_FILE, MISSING_FILE, RECHECK_MS, MASS_WAIT_MS, resetFollowState } = await import("../lib/follow.js");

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
      if (name === "sessions") return { get: (id) => loaded.get(id) };
      return undefined;
    },
  };
  return {
    dir, sessionsRoot, archiveRoot, logs, loaded, persistence, ctx,
    failStat(error) { statError = error; },
    /** A DSH session on disk plus its Strata archive (as a past process left it). */
    session(id, { cwd, owner = 999999 } = {}) {
      const log = logPathOf(id, cwd);
      mkdirSync(join(log, ".."), { recursive: true });
      writeFileSync(log, "{}\n");
      const key = id.replace(/[^A-Za-z0-9_-]/g, "");
      const archive = join(archiveRoot, key);
      mkdirSync(archive, { recursive: true });
      writeFileSync(join(archive, "fold-f1.json"), "{}");
      writeFileSync(join(archive, "cut-1-0123abcd.txt"), "text");
      writeFileSync(join(archive, "owner"), String(owner));
      return { id, key, log, archive, sessionDir: join(log, "..") };
    },
    deleteSession(s) { rmSync(s.sessionDir, { recursive: true, force: true }); },
    sweep(now, extra = {}) { return followDeletedSessions(ctx, archiveRoot, { now, ...extra }); },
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
  assert.ok(!existsSync(join(ghost, SOURCE_FILE)));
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
  const s = await tracked(w, "a.b:c~d e");
  assert.equal(s.key, "abcde");
  assert.match(readSource(s.archive).sessionDir, /a\.b~003Ac~007Ed~0020e$/);
  w.deleteSession(s);
  await w.sweep(1_000);
  const r = await w.sweep(1_000 + RECHECK_MS + 1);
  assert.equal(r.deleted, 1);
  assert.ok(!existsSync(s.archive));
});

test("source: two ids that sanitize to the same archive folder → the folder is never followed", async () => {
  resetFollowState();
  const w = world();
  const s = await tracked(w, "x.y");
  const other = w.session("xy");
  await recordSessionSource(w.ctx, "xy", other.archive);
  assert.equal(readSource(s.archive), null, "conflicting source is dropped");
  w.deleteSession(s);
  await w.sweep(1_000);
  await w.sweep(1_000 + RECHECK_MS + 1);
  assert.ok(existsSync(join(s.archive, "cut-1-0123abcd.txt")));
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
  await followDeletedSessions(b.ctx, a.archiveRoot, { now: 1_000 });
  const r = await followDeletedSessions(b.ctx, a.archiveRoot, { now: 1_000 + RECHECK_MS + 1 });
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
  writeFileSync(join(sharedDir, "cut-1-0123abcd.txt"), "text");
  writeFileSync(join(sharedDir, "owner"), "999999");
  assert.equal((await recordSessionSource(b.ctx, "sess-sb", sharedDir)).written, true);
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
  assert.equal(followNotice(w.archiveRoot), null, "all cleared: no notice");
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
  const before = followNotice(w.archiveRoot, t0 + DAY);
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
  const after = followNotice(w.archiveRoot, t0 + 7 * DAY + 1);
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
  const r = await w.sweep(t0 + 2 * DAY + 4 * DAY);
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

  const notice = followNotice(w.archiveRoot);
  assert.equal(notice.count, 4);
  assert.deepEqual(notice.entries.map((e) => e.folder).sort(), gone.map((s) => s.key).sort());

  const { default: Engine } = await import("../index.js");
  const { fakeContext, fakeAgent, FakeSession } = await import("./helpers/fake-dsh.mjs");
  const { runCommand } = await import("../lib/command.js");
  process.env.STRATA_SHADOW_DIR = w.archiveRoot;
  try {
    const engine = new Engine(fakeContext({}), {});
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
    assert.equal(followNotice(w.archiveRoot), null);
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
