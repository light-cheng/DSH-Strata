// Issue #29: with a next-turn message queued, DSH 0.3's agent loop opens the
// next turn straight after `turn/end` (agent.ts `turn()` / `kick()`) and never
// reports `agent/status: idle`. The turn-end work (folds, L1 card, stale
// runtime-context sweep, dock usage) must still run once per turn, at the next
// turn's first pre-step. Also: ledger figures that were written as 0, and the
// token estimate on a meter without `estimateText` (DSH 0.2 / 0.3).
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { addAssistantText, addToolRound, addUser, fakeContext, FakeSession, filler, tokenMeter } from "./helpers/fake-dsh.mjs";

const root = mkdtempSync(join(tmpdir(), "strata-queued-"));
process.env.STRATA_SHADOW_DIR = join(root, "archive");
process.env.STRATA_MIN_LANDING_TOKENS = "50";
process.env.STRATA_MIN_BENEFIT_TOKENS = "500";
process.env.STRATA_MIN_BENEFIT_RATIO = "0.000001";
process.env.STRATA_EXPECTED_REQUESTS = "200";
const { default: Engine } = await import("../index.js");
const { readActivity } = await import("../lib/activity.js");
const { createBudget } = await import("../lib/budget.js");
after(() => rmSync(root, { recursive: true, force: true }));

/** An agent that, like DSH, refuses maintenance while a turn is driving. */
function liveAgent(session) {
  return {
    session,
    options: {},
    status: "idle",
    maintenanceRuns: 0,
    async runMaintenance(fn) {
      if (this.status !== "idle") throw new Error(`agent "x" already has active work`);
      this.maintenanceRuns += 1;
      this.status = "maintenance";
      try {
        return await fn(new AbortController().signal);
      } finally {
        this.status = "idle";
      }
    },
  };
}

function setup(meter) {
  const ctx = fakeContext(meter ? { services: { tokenMeter: meter } } : {});
  const engine = new Engine(ctx, {});
  const session = new FakeSession({ id: `s-${Math.random().toString(16).slice(2)}`, cwd: join(root, "work") });
  session.listeners.push((s, event) => {
    for (const fn of ctx.handlers.get("session/event") || []) fn(s, event);
  });
  const agent = liveAgent(session);
  return { ctx, engine, session, agent, layer: engine.strataLayer };
}

function conversation(session) {
  addUser(session, "Task one: migrate the config.");
  for (let i = 0; i < 5; i += 1) addToolRound(session, { command: `cat conf/part${i}.yml`, output: filler(`part-${i}`, 6000) });
  addAssistantText(session, "Config migrated.");
  addUser(session, "Task two: tidy logs.");
  for (let i = 0; i < 4; i += 1) addToolRound(session, { command: `gzip ${i}.log`, output: filler(`gz-${i}`, 5000) });
  addAssistantText(session, "Logs compressed.");
  addUser(session, "Task three: write the release note.");
  for (let i = 0; i < 3; i += 1) addToolRound(session, { command: `cat notes/${i}.md`, output: filler(`note-${i}`, 600) });
}

function atRatio(layer, agent, session, ratio) {
  const total = layer.layout(session).totalTokens;
  layer.state(agent).window = Math.round(total / ratio);
}

const autoRows = (layer, session) => layer.layout(session).rows.filter((row) => row.stratum === "fold" && row.auto);

function setStatus(ctx, agent, status) {
  agent.status = status;
  for (const fn of ctx.handlers.get("agent/status") || []) fn({ agent, status });
}

/** DSH's `agent/pre-step` waterfall over every registered handler. */
async function preStep(ctx, agent, { turn, step }) {
  const handlers = ctx.handlers.get("agent/pre-step") || [];
  const signal = new AbortController().signal;
  let entered = 0;
  const run = (index) => {
    if (index >= handlers.length) {
      entered += 1;
      return Promise.resolve({ kind: "enter", messages: [] });
    }
    return handlers[index]({ agent, messages: [], turn, step, signal, modelSelection: {} }, () => run(index + 1));
  };
  const decision = await run(0);
  return { decision, entered };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function waitIdle(engine, agent) {
  for (let i = 0; i < 100 && engine.stateFor(agent).warming; i += 1) await settle();
}

test("queued next turn (no idle between turns): the turn-end work runs at the next turn's first pre-step, inside the open turn", async () => {
  const { ctx, engine, session, agent, layer } = setup();
  setStatus(ctx, agent, "running");
  session.append("turn/start", { turn: 1 });
  conversation(session);
  atRatio(layer, agent, session, 0.7); // above the 60% force line
  session.append("turn/end", { turn: 1, reason: { kind: "completed" } });
  // DSH: `if (!this.inbox.hasPending) return false` is false, so the driver opens turn 2 at once.
  session.append("turn/start", { turn: 2 });
  assert.equal(autoRows(layer, session).length, 0);
  const { decision, entered } = await preStep(ctx, agent, { turn: 2, step: 1 });
  assert.equal(decision.kind, "enter");
  assert.equal(entered, 1, "the step still enters once");
  assert.ok(autoRows(layer, session).length >= 1, "the force-line fold landed before turn 2's first request");
  // The fake session rejects compaction events that do not name the open turn.
  const starts = session.events.filter((event) => event.type === "compaction/start");
  assert.ok(starts.length >= 1 && starts.every((event) => event.data.turn === 2));
  assert.equal(agent.maintenanceRuns, 0, "no maintenance while the driver runs");
  const usage = readActivity(session.id).usage;
  assert.equal(usage.totalTokens, layer.layout(session).totalTokens, "dock usage is the folded figure, not the stale one");
});

test("one finishTurn per turn end: idle and pre-step do not repeat a handled turn", async () => {
  const { ctx, engine, session, agent } = setup();
  let runs = 0;
  const original = engine.finishTurn.bind(engine);
  engine.finishTurn = (...args) => {
    runs += 1;
    return original(...args);
  };
  setStatus(ctx, agent, "running");
  session.append("turn/start", { turn: 1 });
  conversation(session);
  session.append("turn/end", { turn: 1, reason: { kind: "completed" } });
  setStatus(ctx, agent, "idle");
  await waitIdle(engine, agent);
  assert.equal(runs, 1, "the idle path ran it");
  // A repeated idle (e.g. maintenance finishing) without a new turn end does nothing.
  setStatus(ctx, agent, "idle");
  await waitIdle(engine, agent);
  assert.equal(runs, 1);
  // The next turn's pre-steps: turn 1 was handled at idle.
  setStatus(ctx, agent, "running");
  session.append("turn/start", { turn: 2 });
  await preStep(ctx, agent, { turn: 2, step: 1 });
  assert.equal(runs, 1, "pre-step does not repeat the idle path's turn");
  addUser(session, "more");
  session.append("turn/end", { turn: 2, reason: { kind: "completed" } });
  session.append("turn/start", { turn: 3 });
  await preStep(ctx, agent, { turn: 3, step: 1 });
  assert.equal(runs, 2, "queued turn 2 is handled at turn 3's first pre-step");
  await preStep(ctx, agent, { turn: 3, step: 2 });
  assert.equal(runs, 2, "and only once");
  session.append("turn/end", { turn: 3, reason: { kind: "completed" } });
  setStatus(ctx, agent, "idle");
  await waitIdle(engine, agent);
  assert.equal(runs, 3, "turn 3 ends idle: the idle path handles it");
});

test("pre-step without a pending turn end keeps the dock usage current", async () => {
  const { ctx, session, agent, layer } = setup();
  setStatus(ctx, agent, "running");
  session.append("turn/start", { turn: 1 });
  addUser(session, "start");
  await preStep(ctx, agent, { turn: 1, step: 1 });
  await settle();
  const first = readActivity(session.id).usage?.totalTokens;
  assert.equal(first, layer.layout(session).totalTokens);
  addToolRound(session, { command: "cat big", output: filler("big", 20_000) });
  await preStep(ctx, agent, { turn: 1, step: 2 });
  await settle();
  const second = readActivity(session.id).usage?.totalTokens;
  assert.ok(second > first, "usage follows the steps, not the last turn end");
  assert.equal(second, layer.layout(session).totalTokens);
});

test("ledger: a paid stale-context sweep records the re-billed tokens from its first drop", async () => {
  process.env.STRATA_STALE_SWEEP_TOKENS = "1000";
  try {
    const { session, agent, layer } = setup();
    for (let turn = 0; turn < 3; turn += 1) {
      addUser(session, `Question ${turn}`);
      session.append("user/message", {
        role: "user",
        content: [{ type: "text", text: `Current runtime context.\n\n${filler(`RECALL_${turn}`, 6000)}` }],
        source: { kind: "runtime-context", form: "snapshot", sections: [{ name: "mem0:recall", text: "x" }] },
      });
      for (let i = 0; i < 2; i += 1) addToolRound(session, { command: `s ${turn}.${i}`, output: filler(`o-${turn}-${i}`, 4000) });
    }
    addUser(session, "live");
    session.append("user/message", {
      role: "user",
      content: [{ type: "text", text: `Current runtime context.\n\n${filler("LIVE", 600)}` }],
      source: { kind: "runtime-context", form: "snapshot", sections: [{ name: "mem0:recall", text: "y" }] },
    });
    const layout = layer.layout(session);
    const stale = layout.rows.filter((row) => row.stale);
    const fromFirst = layout.rows.slice(stale[0].index).reduce((sum, row) => sum + row.tokens, 0);
    const result = await layer.sweepStale(agent);
    assert.equal(result.mode, "sweep");
    const change = layer.state(agent).changes.at(-1);
    assert.equal(change.layer, "ctx");
    assert.equal(change.tokensFromStart, Math.round(fromFirst * (layout.scale || 1)));
    assert.ok(change.tokensFromStart > change.reclaimed);
  } finally {
    delete process.env.STRATA_STALE_SWEEP_TOKENS;
  }
});

test("ledger: a free stale-context sweep (after an earlier prefix break) re-bills nothing extra", async () => {
  const { session, agent, layer } = setup();
  for (let turn = 0; turn < 3; turn += 1) {
    addUser(session, `Question ${turn}`);
    session.append("user/message", {
      role: "user",
      content: [{ type: "text", text: `Current runtime context.\n\n${filler(`RECALL_${turn}`, 6000)}` }],
      source: { kind: "runtime-context", form: "snapshot", sections: [{ name: "mem0:recall", text: "x" }] },
    });
  }
  const stale = layer.layout(session).rows.filter((row) => row.stale);
  const result = await layer.sweepStale(agent, { fromIndex: stale[0].index });
  assert.equal(result.mode, "free");
  assert.equal(layer.state(agent).changes.at(-1).tokensFromStart, 0);
});

test("ledger: an official (L∞) summary records the tokens from its start, measured before it landed", async () => {
  const { engine, session, agent, layer } = setup();
  conversation(session);
  const before = tokenMeter.measure(session);
  const startSeq = before.nodes[1].seq;
  const expected = before.nodes.slice(1).reduce((sum, node) => sum + node.tokens, 0);
  const stock = Object.getPrototypeOf(Engine.prototype);
  const original = stock.compactIfNeeded;
  stock.compactIfNeeded = async () => ({ shadowedRange: { start: startSeq, end: before.nodes[5].seq }, shadowedTokenCount: 1234, shadowedSeqs: [] });
  try {
    await engine.compactIfNeeded(agent, "pressure", new AbortController().signal);
  } finally {
    stock.compactIfNeeded = original;
  }
  const change = layer.state(agent).changes.at(-1);
  assert.equal(change.layer, "L∞");
  assert.equal(change.reclaimed, 1234);
  assert.equal(change.tokensFromStart, expected);
});

test("token estimate: a DSH 0.2/0.3 meter (measure + estimateMessage, no estimateText) is used for text, chars/4 last", () => {
  const seen = [];
  const meter = {
    measure: tokenMeter.measure,
    estimateMessage(message) {
      seen.push(message);
      return 777;
    },
  };
  const { layer } = setup(meter);
  assert.equal(layer.estimateTokens("hello world"), 777);
  assert.equal(seen.at(-1).role, "user");
  assert.equal(seen.at(-1).content[0].text, "hello world");
  const budget = createBudget({ tokenMeter: meter }, {});
  assert.equal(budget.countTokens("abc"), 777);
  // No meter at all, or one that throws: chars / 4.
  assert.equal(createBudget({}, {}).countTokens("abcdefgh"), 2);
  assert.equal(createBudget({ tokenMeter: { estimateMessage() { throw new Error("x"); } } }, {}).countTokens("abcdefgh"), 2);
});
