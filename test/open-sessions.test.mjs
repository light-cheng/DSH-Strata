// Which sessions this DSH process has open is DSH's to say (ctx.sessions), not
// Strata's own table, which forgets the oldest above 64 sessions. No cleanup may
// delete the archive of an open one (lib/open-sessions.js).
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fakeAgent, fakeContext, FakeSession } from "./helpers/fake-dsh.mjs";

const base = mkdtempSync(join(tmpdir(), "strata-open-"));
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
process.env.STRATA_SHADOW_DIR = join(base, "engine");
const { default: Engine } = await import("../index.js");
const { archiveUpkeep } = await import("../gate.js");
const { runCommand } = await import("../lib/command.js");
const { StrataLayer } = await import("../lib/l2.js");
const { followDeletedSessions, recordSessionSource, resetFollowState } = await import("../lib/follow.js");
const { ownerState } = await import("../lib/owner.js");

const HOUR = 3_600_000;
const COUNT = 80;
let n = 0;

/** A DSH process with 80 sessions open, one tool result each. `ctx.sessions` is DSH's own list. */
async function world({ sessions } = {}) {
  const root = join(base, `w${++n}`);
  const logs = join(base, `logs${n}`);
  process.env.STRATA_SHADOW_DIR = root;
  const open = new Map();
  const log = (id) => join(logs, "proj", id, "session.v3.jsonl");
  const ctx = fakeContext({ services: {
    sessions: sessions ?? { async flush() {}, get: (id) => open.get(id), list: () => [...open.values()] },
    workspaceRegistry: { archivedSessionIds: [] },
    sessionPersistence: { config: { root: logs }, stat: async (id) => (existsSync(log(id)) ? { location: { kind: "jsonl", path: log(id) } } : undefined) },
  } });
  const engine = new Engine(ctx, {});
  const agents = Array.from({ length: COUNT }, (_, i) => fakeAgent(new FakeSession({ id: `s${n}-${String(i).padStart(3, "0")}` })));
  const save = (agent, call) => engine.captureOne(agent.session, { type: "tool/result", data: { turn: 1, message: { toolCallId: call, content: "out ".repeat(100) } } });
  for (const agent of agents) {
    const { id } = agent.session;
    mkdirSync(join(log(id), ".."), { recursive: true });
    writeFileSync(log(id), "{}\n");
    open.set(id, agent.session);
    engine.stateFor(agent).liveAgent = agent;
    save(agent, `call-${id}`);
  }
  // Ids are of this world only: an engine keeps to the root it first used for one.
  const w = {
    id: (i) => agents[i].session.id,
    root, logs, open, ctx, engine, agents, save, log,
    layer: new StrataLayer(engine),
    dir: (id) => join(root, id),
    left: () => agents.map((agent) => agent.session.id).filter((id) => existsSync(join(root, id)) && readdirSync(join(root, id)).some((name) => /^raw-.*\.txt$/.test(name))),
    close: (id) => open.delete(id),
    purge: (words, { by = agents.at(-1), language = "en" } = {}) => runCommand(w.layer, by, words, { language }).text,
  };
  return w;
}
const ids = (w) => w.agents.map((agent) => agent.session.id);

for (const command of ["purge ended confirm", "purge ended archived confirm"]) {
  test(`${command}: 80 open sessions stay, whoever sends it; closed ones go`, async () => {
    const w = await world();
    w.purge(command);
    assert.deepEqual(w.left(), ids(w));
    // By the session Strata forgot first: its state is made again, and pushes out another.
    w.purge(command, { by: w.agents[0] });
    assert.deepEqual(w.left(), ids(w));
    // By an agent never seen before.
    w.purge(command, { by: fakeAgent(new FakeSession({ id: `new-${n}` })) });
    assert.deepEqual(w.left(), ids(w));
    // Forgotten, then written to again.
    w.save(w.agents[1], "call-again");
    w.purge(command);
    assert.deepEqual(w.left(), ids(w));
    // This process's marks are in every folder; closed is closed all the same.
    w.close(w.id(0));
    w.close(w.id(78));
    assert.equal(ownerState(w.dir(w.id(78))), "here");
    w.purge(command);
    assert.deepEqual(w.left(), ids(w).filter((id) => ![w.id(0), w.id(78)].includes(id)));
  });

  test(`${command}: a session whose work is not finished stays, closed or not`, async () => {
    const w = await world();
    w.engine.stateFor(w.agents[70]).warming = true;
    w.close(w.id(70));
    w.close(w.id(71));
    w.purge(command);
    assert.deepEqual(w.left(), ids(w).filter((id) => id !== w.id(71)));
  });

  for (const [name, sessions] of [["no service", null], ["no list", { get: () => undefined }], ["a list that throws", { list: () => { throw new Error("no"); } }], ["a list of something else", { list: () => [{}] }], ["no array", { list: () => "sess" }]]) {
    test(`${command}: DSH's open sessions cannot be read (${name}): nothing is deleted, and it says so`, async () => {
      const w = await world({ sessions: sessions ?? {} });
      if (!sessions) {
        const { get } = w.ctx;
        w.ctx.get = (name) => (name === "sessions" ? undefined : get(name));
        w.ctx.sessions = undefined;
      }
      for (const [language, words] of [["en", "Nothing was deleted"], ["zh", "没有删除任何存档"]]) {
        assert.ok(w.purge(command, { language }).includes(words), language);
        assert.ok(w.purge(command.replace(" confirm", ""), { language }).includes(words), language);
      }
      assert.deepEqual(w.left(), ids(w));
    });
  }
}

test("a session opened from an earlier run and not touched by Strata yet is open too", async () => {
  const w = await world();
  const [idle, gone] = [`idle-${n}`, `gone-${n}`];
  for (const id of [idle, gone]) {
    mkdirSync(w.dir(id));
    writeFileSync(join(w.dir(id), "cut-1-0123abcd.txt"), "text");
    utimesSync(join(w.dir(id), "cut-1-0123abcd.txt"), 1, 1);
  }
  w.open.set(idle, { id: idle });
  const there = () => [idle, gone].filter((id) => existsSync(join(w.dir(id), "cut-1-0123abcd.txt")));
  w.purge("purge ended archived confirm");
  assert.deepEqual(there(), [idle]);
  archiveUpkeep({ archiveDir: w.root, archiveKeepDays: 1, archiveMaxMB: 0 }, undefined, Date.now() + 48 * HOUR, w.ctx);
  assert.deepEqual(there(), [idle]);
  process.env.STRATA_SHADOW_MAX_BYTES = "10";
  try {
    w.engine.saveShadow([{ role: "user", content: "text" }], false, join(w.dir(w.id(79)), "cut-2-0123abcd.txt"), w.id(79));
  } finally {
    delete process.env.STRATA_SHADOW_MAX_BYTES;
  }
  assert.deepEqual(there(), [idle]);
});

/** Take away what this process left in the folder, so that only DSH's list speaks for the session. */
function unmark(w) {
  for (const id of ids(w)) for (const name of readdirSync(w.dir(id))) if (name.startsWith("owner")) unlinkSync(join(w.dir(id), name));
}

test("keep days: 80 open sessions stay, with or without this process's marks", async () => {
  const w = await world();
  const clean = (ctx) => archiveUpkeep({ archiveDir: w.root, archiveKeepDays: 1, archiveMaxMB: 0 }, undefined, Date.now() + 48 * HOUR, ctx);
  clean(w.ctx);
  assert.deepEqual(w.left(), ids(w));
  unmark(w);
  clean(w.ctx);
  assert.deepEqual(w.left(), ids(w));
  clean(fakeContext({ services: { sessions: { list: () => { throw new Error("no"); } } } }));
  assert.deepEqual(w.left(), ids(w), "cannot be read");
  w.close(w.id(3));
  clean(w.ctx);
  assert.deepEqual(w.left(), ids(w).filter((id) => id !== w.id(3)));
});

test("size cap: 80 open sessions keep their originals, with or without this process's marks", async () => {
  const w = await world();
  let cut = 0;
  const write = () => w.engine.saveShadow([{ role: "user", content: "text" }], false, join(w.dir(w.id(79)), `cut-${++cut}-0123abcd.txt`), w.id(79));
  process.env.STRATA_SHADOW_MAX_BYTES = "10";
  try {
    write();
    assert.deepEqual(w.left(), ids(w));
    unmark(w);
    write();
    assert.deepEqual(w.left(), ids(w));
    const list = w.ctx.sessions.list;
    w.ctx.get("sessions").list = () => { throw new Error("no"); };
    write();
    assert.deepEqual(w.left(), ids(w), "cannot be read");
    w.ctx.get("sessions").list = list;
    w.close(w.id(3));
    write();
    assert.deepEqual(w.left(), ids(w).filter((id) => id !== w.id(3)));
  } finally {
    delete process.env.STRATA_SHADOW_MAX_BYTES;
  }
});

test("follow deleted: 80 open sessions stay when their files are gone, with or without this process's marks", async () => {
  const w = await world();
  resetFollowState();
  for (const id of ids(w)) assert.equal((await recordSessionSource(w.ctx, id, w.dir(id), { calls: () => new Set([`call-${id}`]) })).written, true);
  let now = Date.now();
  const look = async () => { for (let i = 0; i < 20; i += 1) await followDeletedSessions(w.ctx, w.root, { now: (now += 12 * HOUR) }); };
  for (const id of ids(w).slice(1)) rmSync(join(w.log(id), ".."), { recursive: true });
  await look();
  assert.deepEqual(w.left(), ids(w));
  unmark(w);
  await look();
  assert.deepEqual(w.left(), ids(w));
  w.close(w.id(3));
  await look();
  assert.deepEqual(w.left(), ids(w).filter((id) => id !== w.id(3)));
});

test("sessions of another compaction engine are left alone, however many", async () => {
  const w = await world();
  const foreign = Array.from({ length: COUNT }, (_, i) => fakeAgent(new FakeSession({ id: `other${n}-${i}` })));
  w.ctx.agentPresets = { serviceFor: () => ({}) };
  for (const agent of foreign) assert.equal(w.engine.leavesAlone(agent), true);
  assert.deepEqual(foreign.filter((agent) => !w.engine.foreignSession(agent.session)).map((agent) => agent.session.id), []);
});
