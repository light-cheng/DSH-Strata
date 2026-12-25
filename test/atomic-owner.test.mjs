// Who is using a session archive (lib/owner.js). An `owner` file that cannot
// be judged keeps the archive; the four cleanups that delete originals of
// "ended" sessions all go by the same rule: size-cap rotation, keep-days,
// `/strata purge ended` (and `archived`), and archives following deleted
// sessions.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeAgent, fakeContext, FakeSession } from "./helpers/fake-dsh.mjs";

const base = mkdtempSync(join(tmpdir(), "strata-owner-"));
process.env.STRATA_SHADOW_DIR = join(base, "engine");
const children = new Set();
after(async () => {
  for (const child of [...children]) await stop(child);
  os.uptime = realUptime;
  process.kill = realKill;
  syncBuiltinESMExports();
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const { default: Engine } = await import("../index.js");
const { rotateShadow, shadowFileBody } = await import("../shadow.js");
const { ownerState } = await import("../lib/archive.js");
const { archiveUpkeep } = await import("../gate.js");
const { runCommand } = await import("../lib/command.js");
const { followDeletedSessions, recordSessionSource } = await import("../lib/follow.js");

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Not one that begins with the pid of this process or its parent (they can be small in a container).
const DEAD = [999_999_999, 888_888_888, 777_777_777].find((pid) => ![process.pid, process.ppid].some((real) => String(pid).startsWith(String(real))));
/** `owner` as this version leaves it; 0.5.5 writes no line end. */
const GONE = `${DEAD}\n`;
// The computer was started an hour ago, unless a test says otherwise.
const realUptime = os.uptime;
function startedAgo(ms) {
  os.uptime = () => ms / 1000;
  syncBuiltinESMExports();
}
startedAgo(HOUR);
// No pid that DEAD begins with runs here, but for the one a test names.
let running = 0;
const realKill = process.kill;
process.kill = (pid, signal) => {
  const real = [process.pid, process.ppid, ...[...children].map((child) => child.pid)].includes(pid);
  if (signal !== 0 || pid === DEAD || real || !String(DEAD).startsWith(String(pid))) return realKill.call(process, pid, signal);
  if (pid === running) return true;
  throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
};
const CUT = "cut-1-0123abcd.txt";
let n = 0;

function stop(child) {
  children.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const gone = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  return gone;
}

async function start(role, dir, key, archiveRoot) {
  const child = fork(fileURLToPath(new URL("./fixtures/atomic/child.fixture.mjs", import.meta.url)), [role, dir, key], { env: { ...process.env, STRATA_SHADOW_DIR: archiveRoot }, stdio: "ignore" });
  children.add(child);
  await new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("exit", (code) => reject(new Error(`writer exited early (${code})`)));
  });
  return child;
}

/** Fail fs reads of `file` with `code` while `fn` runs. */
async function withReadError(file, code, fn) {
  const real = fs.readFileSync;
  fs.readFileSync = (path, ...rest) => {
    if (String(path) === file) throw Object.assign(new Error(code), { code });
    return real(path, ...rest);
  };
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    fs.readFileSync = real;
    syncBuiltinESMExports();
  }
}

/**
 * A session archive that every cleanup would delete if nobody uses it: DSH's
 * copy is gone, it is old, and it is over the cap.
 * @param {string | number | null} owner the owner file's text; null: no file
 * @param {{ ownerAge?: number, fileAge?: number, fresh?: string[] }} age ms before now (negative: in the future); fresh: files written just now
 */
async function world(owner, { ownerAge = 0, fileAge = 0, fresh = [] } = {}) {
  const dir = join(base, `w${++n}`);
  const archiveRoot = join(dir, "archive");
  const sessionsRoot = join(dir, "sessions");
  const archive = join(archiveRoot, "sess-x");
  const log = join(sessionsRoot, "proj", "sess-x", "session.v3.jsonl");
  mkdirSync(archive, { recursive: true });
  mkdirSync(join(log, ".."), { recursive: true });
  mkdirSync(join(sessionsRoot, "other"), { recursive: true });
  writeFileSync(log, "{}\n");
  const cut = join(archive, CUT);
  writeFileSync(cut, shadowFileBody("sess-x", "original text ".repeat(100)));
  const ctx = fakeContext({
    services: {
      workspaceRegistry: { archivedSessionIds: [] },
      sessions: { get: () => undefined, list: () => [] },
      sessionPersistence: { config: { root: sessionsRoot }, async stat() { return existsSync(log) ? { location: { kind: "jsonl", path: log } } : undefined; } },
    },
  });
  assert.equal((await recordSessionSource(ctx, "sess-x", archive)).written, true);
  if (owner !== null) writeFileSync(join(archive, "owner"), String(owner));
  const now = Date.now();
  for (const name of fs.readdirSync(archive)) {
    const at = (now - (name === "owner" ? ownerAge : fileAge)) / 1000;
    utimesSync(join(archive, name), at, at);
  }
  for (const name of fresh) writeFileSync(join(archive, name), existsSync(join(archive, name)) ? readFileSync(join(archive, name)) : "{}");
  return { archiveRoot, archive, cut, log, ctx, now, ownerFile: join(archive, "owner") };
}

function purge(w, words, language = "en") {
  const ctx = w.ctx;
  const layer = { settings: { archiveDir: w.archiveRoot }, engine: { ctx, sessionState: new Map() }, dir: () => join(w.archiveRoot, "mine"), state: () => ({ key: "mine" }) };
  return runCommand(layer, fakeAgent(new FakeSession({ id: "mine" })), words, { language });
}

/** A timer that is already due (and its look number), so the next look may delete. */
function dueTimer(w) {
  const texts = fs.readdirSync(w.archive).filter((name) => name.endsWith(".txt") || name === "cards.json").sort().map((name) => [name, statSync(join(w.archive, name))]);
  const files = createHash("sha256").update(texts.map(([name, { size, mtimeMs }]) => `${name}\0${size}\0${mtimeMs}`).join("\n")).digest("hex").slice(0, 16);
  writeFileSync(join(w.archiveRoot, ".follow-state.json"), JSON.stringify({ v: 2, seq: 1, invalidSeq: 0, roots: {}, profiles: {}, folders: {} }));
  writeFileSync(join(w.archive, "missing.json"), JSON.stringify({ v: 2, since: 1, accrued: 30 * DAY, lastSeen: Date.now() - 1000, seenSeq: 1, startSeq: 1, mass: false, newest: 8e15, files }));
}

const CLEANUPS = {
  "size-cap rotation": (w) => rotateShadow({ dir: w.archiveRoot, incomingBytes: 10, protectPath: "", sessionKey: "mine", cap: 100 }),
  // Next to no wait, looked at a minute later (Windows file times can run ahead
  // of Date.now()): only the owner rule stands between the file and the delete.
  "keep days": (w) => archiveUpkeep({ archiveDir: w.archiveRoot, archiveKeepDays: 1e-12, archiveMaxMB: 0 }, undefined, Date.now() + 60_000, w.ctx),
  "purge ended": (w) => (purge(w, "purge ended"), purge(w, "purge ended confirm")),
  "purge ended archived": (w) => (purge(w, "purge ended archived"), purge(w, "purge ended archived confirm")),
  "follow deleted": async (w) => {
    rmSync(join(w.log, ".."), { recursive: true, force: true });
    dueTimer(w);
    await followDeletedSessions(w.ctx, w.archiveRoot, { now: Date.now() });
  },
};

const CASES = [
  // [name, owner text, ages, expected to be kept]
  ["a live process", process.ppid, {}, true],
  ["a live process, idle for days", process.ppid, { ownerAge: 9 * DAY, fileAge: 9 * DAY }, true],
  ["a live process, over a pid one digit longer", `${process.ppid}\n\n`, {}, true],
  ["a live process, over a pid three digits longer", `${process.ppid}\n23\n`, {}, true],
  ["an exited process", GONE, {}, false],
  ["an exited pid without a line end (0.5.5)", DEAD, {}, true],
  ["an exited pid without a line end, 25 h old, computer started since", DEAD, { ownerAge: 25 * HOUR, fileAge: 25 * HOUR }, false],
  ["an exited pid without a line end, 25 h old, with a newer file", DEAD, { ownerAge: 25 * HOUR, fileAge: HOUR }, true],
  ["an exited pid without a line end, 9 days old, computer running since before", DEAD, { ownerAge: 9 * DAY, fileAge: 9 * DAY, up: 10 * DAY }, "by itself"],
  ["the same, and a process runs whose pid it begins with", DEAD, { ownerAge: 9 * DAY, fileAge: 9 * DAY, up: 10 * DAY, running: Number(String(DEAD).slice(0, 4)) }, true],
  ["an exited process, computer running since before", GONE, { ownerAge: 9 * DAY, fileAge: 9 * DAY, up: 10 * DAY }, false],
  ["a running pid without a line end, 9 days old", process.ppid, { ownerAge: 9 * DAY, fileAge: 9 * DAY }, true],
  ["no owner file", null, {}, false],
  ["an empty file", "", {}, true],
  ["a file that is no pid", "12x\n", {}, true],
  ["a zero pid", "0", {}, true],
  ["a pid out of range", "99999999999999", {}, true],
  ["an empty file, 25 h old, with files 25 h old", "", { ownerAge: 25 * HOUR, fileAge: 25 * HOUR }, false],
  ["an invalid file, 25 h old, with files 25 h old", "?", { ownerAge: 25 * HOUR, fileAge: 25 * HOUR }, false],
  ...["source.json", "missing.json", `cards.json.tmp-${DEAD}-0123abcd`, "cards.json.bad"].map((name) => [`an empty file, 25 h old, with only ${name} newer`, "", { ownerAge: 25 * HOUR, fileAge: 25 * HOUR, fresh: [name] }, false]),
  ["an empty file, 25 h old, with a newer card index", "", { ownerAge: 25 * HOUR, fileAge: 25 * HOUR, fresh: ["cards.json"] }, true],
  ["an empty file, 25 h old, with a newer file", "", { ownerAge: 25 * HOUR, fileAge: HOUR }, true],
  ["a newer empty file with files 25 h old", "", { ownerAge: HOUR, fileAge: 25 * HOUR }, true],
  ["an empty file dated in the future", "", { ownerAge: -2 * HOUR, fileAge: 25 * HOUR }, true],
  ["an empty file with a file dated in the future", "", { ownerAge: 25 * HOUR, fileAge: -2 * HOUR }, true],
];

for (const [cleanup, run] of Object.entries(CLEANUPS)) {
  test(`${cleanup}: the owner rule`, async (t) => {
    for (const [name, owner, ages, when] of CASES) {
      // "by itself": only a cleanup nobody has just confirmed keeps it.
      const kept = when === "by itself" ? !cleanup.startsWith("purge ended") : when;
      await t.test(`${name} → ${kept ? "kept" : "deleted"}`, async () => {
        const w = await world(owner, ages);
        startedAgo(ages.up ?? HOUR);
        running = ages.running ?? 0;
        try {
          await run(w);
        } finally {
          running = 0;
          startedAgo(HOUR);
        }
        assert.equal(existsSync(w.cut), kept);
      });
    }
    for (const code of ["EACCES", "EBUSY"]) {
      await t.test(`owner read fails with ${code} → kept, however old`, async () => {
        const w = await world(GONE, { ownerAge: 9 * DAY, fileAge: 9 * DAY });
        await withReadError(w.ownerFile, code, () => run(w));
        assert.equal(existsSync(w.cut), true);
      });
    }
  });
}

test("follow deleted: the owner turning unreadable before the last look keeps the archive", async () => {
  const w = await world(GONE);
  rmSync(join(w.log, ".."), { recursive: true, force: true });
  dueTimer(w);
  const persistence = w.ctx.sessionPersistence;
  const stat = persistence.stat;
  persistence.stat = async (id) => {
    writeFileSync(w.ownerFile, "");
    return stat(id);
  };
  const report = await followDeletedSessions(w.ctx, w.archiveRoot, { now: Date.now() });
  assert.equal(report.deleted, 0);
  assert.equal(existsSync(w.cut), true);
});

test("follow deleted: a leftover owner is judged again right before the delete", async () => {
  for (const back of [false, true]) {
    const w = await world("", { ownerAge: 25 * HOUR, fileAge: 25 * HOUR });
    rmSync(join(w.log, ".."), { recursive: true, force: true });
    dueTimer(w);
    const persistence = w.ctx.sessionPersistence;
    const stat = persistence.stat;
    persistence.stat = async (id) => {
      if (back) writeFileSync(join(w.archive, "raw-0123456789abcdef.txt"), "the session is at work again");
      return stat(id);
    };
    const report = await followDeletedSessions(w.ctx, w.archiveRoot, { now: Date.now() });
    assert.equal(report.deleted, back ? 0 : 1);
    assert.equal(existsSync(w.cut), back);
  }
});

test("an owner whose process cannot be checked is in use for every cleanup, however old", async () => {
  const real = process.kill;
  for (const [cleanup, run] of Object.entries(CLEANUPS)) {
    const w = await world(GONE, { ownerAge: 9 * DAY, fileAge: 9 * DAY });
    process.kill = (pid, signal) => {
      if (pid === DEAD) throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
      return real.call(process, pid, signal);
    };
    try {
      assert.equal(ownerState(w.archive), "uncertain");
      await run(w);
    } finally {
      process.kill = real;
    }
    assert.equal(existsSync(w.cut), true, cleanup);
  }
});

test("ownerState: the four answers", async () => {
  for (const [owner, ages, state] of [[`${process.pid}\n`, {}, "here"], [process.pid, {}, "uncertain"], [process.ppid, {}, "elsewhere"], [GONE, {}, "free"], [DEAD, {}, "uncertain"], [null, {}, "free"], ["", {}, "uncertain"], ["", { ownerAge: 25 * HOUR, fileAge: 25 * HOUR }, "free"]]) {
    assert.equal(ownerState((await world(owner, ages)).archive), state);
  }
  const w = await world(GONE);
  assert.equal(await withReadError(w.ownerFile, "EACCES", () => ownerState(w.archive)), "uncertain");
});

test("follow deleted: its own timer file does not make a leftover owner look fresh", async () => {
  const w = await world("", { ownerAge: 25 * HOUR, fileAge: 25 * HOUR });
  rmSync(join(w.log, ".."), { recursive: true, force: true });
  const now = Date.now();
  await followDeletedSessions(w.ctx, w.archiveRoot, { now });
  assert.ok(existsSync(join(w.archive, "missing.json")), "timer started");
  await followDeletedSessions(w.ctx, w.archiveRoot, { now: now + 6 * HOUR });
  assert.equal(JSON.parse(readFileSync(join(w.archive, "missing.json"), "utf8")).accrued, 6 * HOUR, "the timer goes on");
});

// 0.5.5 empties the file and then writes, and either process can do both
// between the two steps of the other.
test("two running 0.5.5 processes mix their pids: kept, also when both are quiet for days", async () => {
  const w = await world(null);
  const [a, b] = [fs.openSync(w.ownerFile, "w"), fs.openSync(w.ownerFile, "w")];
  fs.writeSync(b, "8236");
  fs.writeSync(a, "972");
  fs.closeSync(a);
  fs.closeSync(b);
  assert.equal(readFileSync(w.ownerFile, "utf8"), "9726");
  const alive = (pid) => pid === 972 || pid === 8236;
  assert.equal(ownerState(w.archive, { alive }), "uncertain");
  startedAgo(4 * DAY);
  try {
    // Written three days ago, by a process that may be open since.
    for (const file of [w.ownerFile, w.cut]) utimesSync(file, (w.now - 3 * DAY) / 1000, (w.now - 3 * DAY) / 1000);
    assert.equal(ownerState(w.archive, { alive }), "uncertain", "no process of then can be ruled out");
    startedAgo(2 * DAY);
    assert.equal(ownerState(w.archive, { alive }), "free", "started since: whoever wrote it has exited");
  } finally {
    startedAgo(HOUR);
  }
});

test("mixed pids and a confirmed purge: the last writer is found by its pid, the other one is not", async () => {
  const w = await world("9726", { ownerAge: 3 * DAY, fileAge: 3 * DAY });
  startedAgo(4 * DAY);
  const state = (...pids) => ownerState(w.archive, { byHand: true, alive: (pid) => pids.includes(pid) });
  try {
    assert.equal(state(972, 8236), "uncertain");
    assert.equal(state(972), "uncertain");
    // The known limit (docs/design.md): 8236 cannot be read off "9726".
    assert.equal(state(8236), "free");
    assert.equal(ownerState(w.archive, { alive: (pid) => pid === 8236 }), "uncertain", "no cleanup does it by itself");
    for (const file of [w.ownerFile, w.cut]) utimesSync(file, (w.now - 23 * HOUR) / 1000, (w.now - 23 * HOUR) / 1000);
    assert.equal(state(), "uncertain", "touched in the last 24 hours");
  } finally {
    startedAgo(HOUR);
  }
});

test("a process of another user does not make an old pid look used", async () => {
  const w = await world(DEAD, { ownerAge: 3 * DAY, fileAge: 3 * DAY });
  const real = process.kill;
  const answer = (code) => {
    process.kill = (pid, signal) => {
      if (pid === Number(String(DEAD)[0]) && signal === 0) throw Object.assign(new Error(code), { code });
      return real.call(process, pid, signal);
    };
    try {
      return ownerState(w.archive, { byHand: true });
    } finally {
      process.kill = real;
    }
  };
  assert.equal(answer("EPERM"), "free");
  assert.equal(answer("EINVAL"), "uncertain", "cannot be told");
});

test("purge ended says why an archive of 0.5.5 is kept, before and after the confirm", async () => {
  for (const [language, words] of [["en", "Kept 1 archive(s) left by an older Strata"], ["zh", "保留了 1 个旧版 Strata"]]) {
    for (const command of ["purge ended", "purge ended confirm", "purge ended archived", "purge ended archived confirm"]) {
      const w = await world(DEAD);
      assert.ok(purge(w, command, language).text.includes(words), command);
      assert.ok(existsSync(w.cut));
      const other = await world(process.ppid);
      assert.ok(!purge(other, command, language).text.includes(words), "one in use is not one of them");
    }
  }
});

// What a confirmed purge may get wrong: two DSH with 0.5.5 had the session open
// and the one still open has been quiet. The user is told before the confirm.
test("purge ended says before the confirm how many archives 0.5.5 left", async () => {
  const quiet = { ownerAge: 3 * DAY, fileAge: 3 * DAY };
  const add = (w, key, owner, age) => {
    const dir = join(w.archiveRoot, key);
    mkdirSync(dir);
    for (const [name, text] of [["owner", String(owner)], [CUT, shadowFileBody(key, "")]]) {
      writeFileSync(join(dir, name), text);
      utimesSync(join(dir, name), (w.now - age) / 1000, (w.now - age) / 1000);
    }
  };
  startedAgo(9 * DAY);
  try {
    for (const [language, words, kept] of [["en", (count) => `Of the archives to delete, ${count} came from version 0.5.5 or earlier`, "Kept 1 archive(s) left by an older Strata"], ["zh", (count) => `要删除的存档中，有 ${count} 个由 0.5.5 或更早的版本留下`, "保留了 1 个旧版 Strata"]]) {
      const any = words("").split(/ {2}/)[0];
      for (const command of ["purge ended", "purge ended archived"]) {
        const text = (w, more = "") => purge(w, command + more, language).text;
        const lines = (w) => text(w).split("\n");
        const label = `${language} ${command}`;

        const old = await world(DEAD, quiet);
        assert.equal(lines(old).length, 3, label);
        assert.ok(lines(old)[1].startsWith(words(1)), `${label}: right after what will be deleted`);
        assert.ok(existsSync(old.cut));
        assert.ok(!text(old, " confirm").includes(any), `${label}: nothing left to warn of after the delete`);
        assert.equal(existsSync(old.cut), false);

        // An older DSH may have opened it again since, and written nothing.
        startedAgo(HOUR);
        assert.ok(text(await world(DEAD, quiet)).includes(words(1)), `${label}: also after a restart`);
        startedAgo(9 * DAY);

        for (const owner of [GONE, null]) assert.ok(!text(await world(owner, quiet)).includes(any), `${label}: none of 0.5.5`);
        for (const [owner, age] of [[DEAD, {}], [process.ppid, quiet]]) assert.ok(!text(await world(owner, age)).includes(any), `${label}: a kept one is not one to delete`);

        // Two old ones to delete, one of this version, one old one that is kept.
        const mixed = await world(DEAD, quiet);
        add(mixed, "sess-old", DEAD, 2 * DAY);
        add(mixed, "sess-new", GONE, 2 * DAY);
        add(mixed, "sess-fresh", DEAD, HOUR);
        assert.ok(lines(mixed)[0].includes(language === "en" ? "3 session(s)" : "3 个会话"), label);
        assert.ok(lines(mixed)[1].startsWith(words(2)), label);
        assert.ok(lines(mixed)[2].startsWith(kept), label);

        // Archived in DSH: only `archived` deletes it, so only then it counts.
        const archived = await world(DEAD, quiet);
        add(archived, "sess-old", DEAD, 2 * DAY);
        archived.ctx.get("workspaceRegistry").archivedSessionIds.push("sess-x");
        assert.ok(text(archived).includes(words(command === "purge ended" ? 1 : 2)), label);
      }
    }
  } finally {
    startedAgo(HOUR);
  }
});

// The 24-hour rule rests on the user having been told to close older DSH first.
for (const [language, words] of [["en", (count, command) => `Kept ${count} archive(s) from version 0.5.5 or earlier: you have not been shown them yet, or they changed since. Send ${command} to see them, then confirm again.`], ["zh", (count, command) => `保留了 ${count} 个由 0.5.5 或更早的版本留下的存档：还没有提示过你，或者提示之后有变动。请先发送 ${command} 看提示，再确认。`]]) {
  for (const command of ["/strata purge ended", "/strata purge ended archived"]) {
    test(`an archive of 0.5.5 goes only after a preview that named it (${command}, ${language})`, async () => {
      const quiet = { ownerAge: 3 * DAY, fileAge: 3 * DAY };
      const show = (w, by = command) => purge(w, by.slice("/strata ".length), language).text;
      const confirm = (w) => show(w, `${command} confirm`);
      const kept = (w, count = 1) => {
        const text = confirm(w);
        assert.ok(text.includes(words(count, command)), text);
        assert.ok(existsSync(w.cut));
        return text;
      };
      startedAgo(9 * DAY);
      try {
        const direct = await world(DEAD, quiet);
        assert.ok(!/Deleted|已删除|No archives|没有可清理/.test(kept(direct)), "nothing went, and it does not say there was nothing");
        kept(direct);
        show(direct);
        assert.ok(!confirm(direct).includes(words(1, command)));
        assert.equal(existsSync(direct.cut), false);

        // Under 24 hours at the preview, over at the confirm.
        const young = await world(DEAD, { ownerAge: 24 * HOUR - 60_000, fileAge: 24 * HOUR - 60_000 });
        show(young);
        const realNow = Date.now;
        Date.now = () => realNow() + 2 * 60_000;
        try {
          kept(young);
        } finally {
          Date.now = realNow;
        }

        // Changed since: another text; another old process took it over.
        for (const change of [(w) => writeFileSync(join(w.archive, "cut-2-0123abcd.txt"), "more"), (w) => writeFileSync(w.ownerFile, String(DEAD - 1))]) {
          const w = await world(DEAD, quiet);
          show(w);
          change(w);
          for (const name of fs.readdirSync(w.archive)) utimesSync(join(w.archive, name), (w.now - 2 * DAY) / 1000, (w.now - 2 * DAY) / 1000);
          kept(w);
          show(w);
          confirm(w);
          assert.equal(existsSync(w.cut), false);
        }

        // Others go at once, as before.
        const mixed = await world(DEAD, quiet);
        const other = join(mixed.archiveRoot, "sess-new");
        mkdirSync(other);
        writeFileSync(join(other, "owner"), GONE);
        writeFileSync(join(other, CUT), "text");
        assert.match(kept(mixed), language === "en" ? /^Deleted the archives of 1 / : /^已删除 1 /);
        assert.equal(existsSync(other), false);
      } finally {
        startedAgo(HOUR);
      }
    });
  }
}

test("a preview that leaves out archived sessions is none for them", async () => {
  startedAgo(9 * DAY);
  try {
    const w = await world(DEAD, { ownerAge: 3 * DAY, fileAge: 3 * DAY });
    w.ctx.get("workspaceRegistry").archivedSessionIds.push("sess-x");
    purge(w, "purge ended");
    purge(w, "purge ended archived confirm");
    assert.ok(existsSync(w.cut));
    purge(w, "purge ended archived");
    purge(w, "purge ended confirm");
    assert.ok(existsSync(w.cut));
    purge(w, "purge ended archived confirm");
    assert.equal(existsSync(w.cut), false);
  } finally {
    startedAgo(HOUR);
  }
});

// ------------------------------------------------------------------ real processes

// Two writers of this version, as when two DSH processes have one session open:
// each keeps putting its own pid back, so the file really is rewritten all the
// time. Two writers of 0.5.5, which rewrite it anyway and can mix their pids into
// one that has exited: without a line end, that is not believed.
for (const [role, count] of [["owner-engine", 2], ["owner-055", 2]]) {
  test(`real processes (${role}): another process's cleanup never deletes a running session's original`, { timeout: 60_000 }, async () => {
    const archiveRoot = join(base, `real-${role}`);
    const dir = join(archiveRoot, "sess-live");
    mkdirSync(dir, { recursive: true });
    const cut = join(dir, CUT);
    writeFileSync(cut, "original text ".repeat(100));
    const writers = await Promise.all(Array.from({ length: count }, () => start(role, dir, "sess-live", archiveRoot)));
    let looks = 0;
    const end = Date.now() + 2500;
    while (Date.now() < end && existsSync(cut)) {
      for (let i = 0; i < 20; i += 1) {
        rotateShadow({ dir: archiveRoot, incomingBytes: 10, protectPath: "", sessionKey: "sess-mine", cap: 100 });
        looks += 1;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    const kept = existsSync(cut);
    const text = readFileSync(join(dir, "owner"), "utf8");
    for (const child of writers) assert.equal(child.exitCode, null, "the session was running all along");
    await Promise.all(writers.map(stop));
    assert.ok(kept, `the running session's original was deleted after ${looks} looks (owner now ${JSON.stringify(text)}, writers ${writers.map((child) => child.pid)})`);
    // Both gone: the same call deletes it, so the loop above really could have.
    writeFileSync(join(dir, "owner"), GONE);
    rotateShadow({ dir: archiveRoot, incomingBytes: 10, protectPath: "", sessionKey: "sess-mine", cap: 100 });
    assert.equal(existsSync(cut), false);
  });
}

// ------------------------------------------------------------------ writing owner

test("owner: written once, left alone while it is right, taken over and repaired", () => {
  const engine = new Engine(fakeContext(), {});
  const dir = engine.ensureArchiveDir("sess-write");
  const file = join(dir, "owner");
  assert.equal(readFileSync(file, "utf8"), `${process.pid}\n`);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  utimesSync(file, 1000, 1000);
  engine.ensureArchiveDir("sess-write");
  assert.equal(statSync(file).mtimeMs, 1000_000, "same pid: not rewritten");
  for (const other of [String(DEAD), "", "12x"]) {
    writeFileSync(file, other);
    engine.ensureArchiveDir("sess-write");
    assert.equal(readFileSync(file, "utf8"), `${process.pid}\n`);
  }
  const kept = fs.readdirSync(dir).filter((name) => /^owner\.old-[0-9a-f]{8}$/.test(name));
  assert.deepEqual(kept.map((name) => readFileSync(join(dir, name), "utf8")).sort(), ["", "12x", String(DEAD)], "what cannot be believed is kept");
  assert.deepEqual(fs.readdirSync(dir).filter((name) => !kept.includes(name)).sort(), ["owner", `owner.${process.pid}`], "no temp files");
});

test("owner: a rename that keeps failing falls back to writing in place", () => {
  const engine = new Engine(fakeContext(), {});
  const file = join(engine.ensureArchiveDir("sess-fallback"), "owner");
  writeFileSync(file, String(DEAD));
  const real = fs.renameSync;
  let tries = 0;
  fs.renameSync = () => {
    tries += 1;
    throw Object.assign(new Error("EPERM"), { code: "EPERM" });
  };
  syncBuiltinESMExports();
  try {
    engine.ensureArchiveDir("sess-fallback");
  } finally {
    fs.renameSync = real;
    syncBuiltinESMExports();
  }
  assert.ok(tries > 1, "the rename was retried");
  assert.equal(readFileSync(file, "utf8"), `${process.pid}\n`);
  assert.deepEqual(fs.readdirSync(join(file, "..")).map((name) => name.replace(/old-.*/, "old")).sort(), ["owner", `owner.${process.pid}`, "owner.old", "owner.old"].sort(), "no temp files; what it said, and that this one was written in place");
});
