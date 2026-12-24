// A session that switches model mid-way gets the new model's context window:
// the fold lines, the dock's share, the protected tail and DSH's
// official-summary line follow the new route instead of the window cached for
// the first model (1M → 200K left the fold line at 650K).
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { addAssistantText, addToolRound, addUser, fakeAgent, fakeContext, FakeSession, filler } from "./helpers/fake-dsh.mjs";

const root = mkdtempSync(join(tmpdir(), "strata-window-switch-"));
process.env.STRATA_SHADOW_DIR = join(root, "archive");
process.env.STRATA_MIN_BENEFIT_TOKENS = "500";
process.env.STRATA_MIN_BENEFIT_RATIO = "0.000001";
process.env.STRATA_EXPECTED_REQUESTS = "200";
const { default: Engine } = await import("../index.js");
const { foldLines, readSettings } = await import("../lib/settings.js");
const { readActivity } = await import("../lib/activity.js");
after(() => rmSync(root, { recursive: true, force: true }));

const FALLBACK = 128_000;

/** A fake model catalogue: windows and output reservations per model; `failing` models throw. */
function catalogue(models) {
  const calls = [];
  const failing = new Set();
  return {
    calls,
    failing,
    models,
    async resolveModelInfo(provider, model) {
      calls.push(`${provider}/${model}`);
      if (failing.has(model)) throw new Error(`no model info for ${model}`);
      const entry = models[model];
      return entry ? { context: { contextWindow: entry.window }, defaultMaxTokens: entry.maxTokens } : undefined;
    },
  };
}

function setup(env = {}, models = { big: { window: 1_000_000, maxTokens: 64_000 }, small: { window: 200_000, maxTokens: 32_000 } }) {
  const ctx = fakeContext();
  const llm = catalogue(models);
  ctx.llm = llm;
  const engine = new Engine(ctx, {});
  const session = new FakeSession({ id: `s-${Math.random().toString(16).slice(2)}`, cwd: join(root, "work"), provider: "p", model: "big" });
  session.listeners.push((s, event) => {
    for (const fn of ctx.handlers.get("session/event") || []) fn(s, event);
  });
  const layer = engine.strataLayer;
  Object.assign(layer.settings, readSettings({ ...process.env, ...env }), { contextWindow: FALLBACK, protectedTailPct: 0.1 });
  return { ctx, engine, session, agent: fakeAgent(session), layer, llm };
}

const switchTo = (session, model) => {
  session.route = { ...session.route, model };
};

/** Everything that hangs off the window, for one route. */
function assertFollows(layer, agent, session, { window, model, maxTokens }, label) {
  assert.equal(layer.windowOf(agent), window, `${label}: windowOf`);
  const state = layer.state(agent);
  assert.deepEqual(state.route, { provider: "p", model }, `${label}: route`);
  assert.equal(layer.routeOf(agent).maxTokens, maxTokens, `${label}: maxTokens`);
  const expected = foldLines(layer.settings, { window, ...layer.routeOf(agent) });
  assert.deepEqual(layer.foldLines(agent), expected, `${label}: foldLines on the new window`);
  assert.equal(layer.snapshot(agent).window, window, `${label}: status window`);
  assert.equal(layer.layout(session).tail.capTokens, window * 0.1, `${label}: protected tail cap`);
}

test("big → small window (1M → 200K): window, route, maxTokens and the fold lines follow the new model", async () => {
  const { session, agent, layer, llm } = setup();
  assert.equal(await layer.resolveWindow(agent), 1_000_000);
  assert.equal(layer.state(agent).maxTokens, 64_000);
  const bigLine = layer.foldLines(agent).autoFoldPct * layer.windowOf(agent);
  switchTo(session, "small");
  assert.equal(await layer.resolveWindow(agent), 200_000);
  assert.equal(layer.state(agent).maxTokens, 32_000);
  assert.deepEqual(llm.calls, ["p/big", "p/small"]);
  assertFollows(layer, agent, session, { window: 200_000, model: "small", maxTokens: 32_000 }, "after the switch");
  const smallLine = layer.foldLines(agent).autoFoldPct * layer.windowOf(agent);
  assert.ok(smallLine < bigLine && smallLine <= 200_000, `the fold line moved down with the window: ${bigLine} → ${smallLine}`);
});

test("small → big window (200K → 1M)", async () => {
  const { session, agent, layer, llm } = setup();
  switchTo(session, "small");
  assert.equal(await layer.resolveWindow(agent), 200_000);
  switchTo(session, "big");
  assert.equal(await layer.resolveWindow(agent), 1_000_000);
  assert.deepEqual(llm.calls, ["p/small", "p/big"]);
  assertFollows(layer, agent, session, { window: 1_000_000, model: "big", maxTokens: 64_000 }, "after the switch");
});

test("same model: the window is resolved once (control)", async () => {
  const { agent, layer, llm } = setup();
  for (let i = 0; i < 3; i += 1) assert.equal(await layer.resolveWindow(agent), 1_000_000);
  assert.equal(layer.windowOf(agent), 1_000_000);
  layer.foldLines(agent);
  layer.snapshot(agent);
  assert.deepEqual(llm.calls, ["p/big"]);
});

test("a provider switch with the same model name re-resolves too", async () => {
  const { session, agent, layer, llm } = setup({}, { big: { window: 1_000_000, maxTokens: 64_000 } });
  assert.equal(await layer.resolveWindow(agent), 1_000_000);
  llm.models.big = { window: 256_000, maxTokens: 8_000 };
  session.route = { provider: "q", model: "big" };
  assert.equal(await layer.resolveWindow(agent), 256_000);
  assert.deepEqual(llm.calls, ["p/big", "q/big"]);
  assert.deepEqual(layer.state(agent).route, { provider: "q", model: "big" });
  assert.equal(layer.state(agent).maxTokens, 8_000);
  assert.equal(layer.routeOf(agent).maxTokens, 8_000);
});

test("a failed lookup for the new model never keeps the old model's window; it falls back and asks again", async () => {
  const { session, agent, layer, llm } = setup();
  assert.equal(await layer.resolveWindow(agent), 1_000_000);
  llm.failing.add("small");
  switchTo(session, "small");
  // Before anything re-resolves, the old window is not passed off as the new model's.
  assert.notEqual(layer.windowOf(agent), 1_000_000, "windowOf right after the switch");
  assert.equal(layer.layout(session).tail.capTokens, FALLBACK * 0.1, "the tail cap uses the fallback before anything re-resolves");
  assert.equal(await layer.resolveWindow(agent), FALLBACK, "falls back to settings.contextWindow");
  assert.equal(layer.windowOf(agent), FALLBACK);
  assert.equal(layer.layout(session).tail.capTokens, FALLBACK * 0.1);
  assert.deepEqual(layer.state(agent).route, { provider: "p", model: "small" }, "the route is the new one even without a window");
  assert.notEqual(layer.state(agent).maxTokens, 64_000, "the old model's output reservation is gone");
  assert.equal(layer.routeOf(agent).maxTokens, 0, "only the current header's maxTokens (none here) until resolved");
  llm.failing.delete("small");
  assert.equal(await layer.resolveWindow(agent), 200_000, "the next call asks again");
  assert.equal(layer.windowOf(agent), 200_000);
  assert.deepEqual(llm.calls, ["p/big", "p/small", "p/small"]);
});

test("a lookup with no window for the new model falls back too", async () => {
  const { session, agent, layer } = setup();
  assert.equal(await layer.resolveWindow(agent), 1_000_000);
  switchTo(session, "unknown");
  assert.equal(await layer.resolveWindow(agent), FALLBACK);
  assert.equal(layer.windowOf(agent), FALLBACK);
});

/** DSH's `agent/pre-step` waterfall over every registered handler. */
async function preStep(ctx, agent) {
  const handlers = ctx.handlers.get("agent/pre-step") || [];
  const signal = new AbortController().signal;
  const run = (index) => (index >= handlers.length ? Promise.resolve({ kind: "enter", messages: [] }) : handlers[index]({ agent, messages: [], turn: 2, step: 1, signal, modelSelection: {} }, () => run(index + 1)));
  return run(0);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("the first pre-step after a switch publishes the new window to the dock", async () => {
  const { ctx, engine, session, agent, layer } = setup();
  addUser(session, "hello");
  addAssistantText(session, "hi");
  await layer.resolveWindow(agent);
  await engine.publishUsage(agent);
  assert.equal(readActivity(session.id).usage.window, 1_000_000);
  switchTo(session, "small");
  await preStep(ctx, agent);
  await settle();
  const usage = readActivity(session.id).usage;
  assert.equal(usage.window, 200_000, "the dock's share is out of the new window");
  assert.equal(usage.route.maxTokens, 32_000, "the dock's lines use the new route");
});

function turn(session, label, rounds, chars) {
  addUser(session, `${label}: next batch`);
  for (let i = 0; i < rounds; i += 1) addToolRound(session, { command: `pwsh -c step ${label}.${i}`, output: filler(`${label}-${i}`, chars) });
  addAssistantText(session, `${label} done`);
}

test("a mid-turn fold right after a switch measures against the new window", async () => {
  const stock = Object.getPrototypeOf(Engine.prototype);
  const original = stock.compactIfNeeded;
  try {
    stock.compactIfNeeded = async () => null;
    const { session, agent, layer, engine, llm } = setup({ STRATA_PRESET: "quality" });
    for (let t = 0; t < 3; t += 1) turn(session, `old${t}`, 6, 16_000);
    session.append("turn/start", { turn: "turn-current" });
    addUser(session, "current");
    for (let i = 0; i < 8; i += 1) addToolRound(session, { command: `pwsh ${i}`, output: filler(`c${i}`, 16_000) });
    const total = layer.layout(session).totalTokens;
    // 10% of the big window (no digest), 45% of the small one (above quality's 35% force line).
    llm.models.big.window = Math.round(total / 0.1);
    llm.models.small.window = Math.round(total / 0.45);
    await engine.compactIfNeeded(agent, "pressure", new AbortController().signal);
    assert.ok(!(layer.state(agent).midTurnLanded >= 1), "nothing to digest on the big window");
    switchTo(session, "small");
    await engine.compactIfNeeded(agent, "pressure", new AbortController().signal);
    assert.equal(layer.windowOf(agent), llm.models.small.window);
    assert.ok(layer.state(agent).midTurnLanded >= 1, `digests landed on the new window (${layer.state(agent).lastMidTurnFold?.outcome})`);
  } finally {
    stock.compactIfNeeded = original;
  }
});

test("a switch clears the old window's regrowth hold and keeps the nudge bookkeeping", async () => {
  const { session, agent, layer } = setup();
  await layer.resolveWindow(agent);
  const state = layer.state(agent);
  Object.assign(state, { autoExhausted: true, autoFoldedAt: 1234, baseline: 5678, nudgedAt: 42, unanswered: 2, nudges: 3 });
  switchTo(session, "small");
  await layer.resolveWindow(agent);
  assert.equal(state.autoExhausted, false, "the hold was a verdict against the old window's target");
  assert.deepEqual([state.autoFoldedAt, state.baseline, state.nudgedAt, state.unanswered, state.nudges], [1234, 5678, 42, 2, 3]);
  // The same model again does not clear it.
  state.autoExhausted = true;
  await layer.resolveWindow(agent);
  assert.equal(state.autoExhausted, true);
});

/** A catalogue whose lookups finish only when the test says so, in any order. */
function manualCatalogue(models) {
  const lookups = [];
  return {
    lookups,
    models,
    resolveModelInfo(provider, model) {
      let finish;
      let fail;
      const promise = new Promise((resolve, reject) => {
        finish = () => resolve({ context: { contextWindow: models[model].window }, defaultMaxTokens: models[model].maxTokens });
        fail = () => reject(new Error(`no model info for ${model}`));
      });
      lookups.push({ model: `${provider}/${model}`, finish, fail });
      return promise;
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a late lookup for a model the session already left is dropped (lookups finish in reverse order)", async () => {
  const { session, agent, layer, ctx } = setup();
  const llm = manualCatalogue({ big: { window: 1_000_000, maxTokens: 64_000 }, small: { window: 200_000, maxTokens: 32_000 } });
  ctx.llm = llm;
  const first = layer.resolveWindow(agent);
  await tick();
  llm.lookups[0].finish();
  assert.equal(await first, 1_000_000);
  switchTo(session, "small");
  const late = layer.resolveWindow(agent); // waits for small
  await tick();
  switchTo(session, "big");
  const back = layer.resolveWindow(agent); // big again: asks again
  await tick();
  assert.deepEqual(llm.lookups.map((item) => item.model), ["p/big", "p/small", "p/big"]);
  llm.lookups[2].finish();
  assert.equal(await back, 1_000_000);
  llm.lookups[1].finish(); // small answers last
  const lateWindow = await late;
  assert.notEqual(lateWindow, 200_000, "the caller waiting on small is not handed small's window after the switch back");
  assert.equal(lateWindow, 1_000_000, "it gets the current model's window");
  const state = layer.state(agent);
  assert.equal(state.window, 1_000_000);
  assert.deepEqual(state.route, { provider: "p", model: "big" });
  assert.equal(state.maxTokens, 64_000);
  assert.equal(layer.windowOf(agent), 1_000_000);
  assert.equal(layer.routeOf(agent).maxTokens, 64_000);
});

test("a late failed lookup for a model the session already left changes nothing", async () => {
  const { session, agent, layer, ctx } = setup();
  const llm = manualCatalogue({ big: { window: 1_000_000, maxTokens: 64_000 }, small: { window: 200_000, maxTokens: 32_000 } });
  ctx.llm = llm;
  const first = layer.resolveWindow(agent);
  await tick();
  llm.lookups[0].finish();
  await first;
  switchTo(session, "small");
  const late = layer.resolveWindow(agent);
  await tick();
  switchTo(session, "big");
  const back = layer.resolveWindow(agent);
  await tick();
  llm.lookups[2].finish();
  await back;
  llm.lookups[1].fail();
  assert.equal(await late, 1_000_000);
  assert.deepEqual(layer.state(agent).route, { provider: "p", model: "big" });
  assert.equal(layer.state(agent).maxTokens, 64_000);
});

test("an older lookup for the same model does not overwrite a newer one", async () => {
  const { session, agent, layer, ctx } = setup();
  const llm = manualCatalogue({ big: { window: 1_000_000, maxTokens: 64_000 }, small: { window: 200_000, maxTokens: 32_000 } });
  ctx.llm = llm;
  const old = layer.resolveWindow(agent); // big, slow
  await tick();
  switchTo(session, "small");
  const mid = layer.resolveWindow(agent);
  await tick();
  switchTo(session, "big");
  llm.models.big = { window: 900_000, maxTokens: 16_000 };
  const fresh = layer.resolveWindow(agent);
  await tick();
  llm.lookups[2].finish();
  assert.equal(await fresh, 900_000);
  llm.models.big = { window: 1_000_000, maxTokens: 64_000 };
  llm.lookups[0].finish();
  assert.equal(await old, 900_000);
  llm.lookups[1].finish();
  await mid;
  assert.equal(layer.windowOf(agent), 900_000);
  assert.equal(layer.state(agent).maxTokens, 16_000);
});

test("the dock ends on the current model's window when lookups finish in reverse order", async () => {
  const { engine, session, agent, layer, ctx } = setup();
  const llm = manualCatalogue({ big: { window: 1_000_000, maxTokens: 64_000 }, small: { window: 200_000, maxTokens: 32_000 } });
  ctx.llm = llm;
  addUser(session, "hello");
  addAssistantText(session, "hi");
  const first = engine.publishUsage(agent);
  await tick();
  llm.lookups[0].finish();
  await first;
  switchTo(session, "small");
  const late = engine.publishUsage(agent);
  await tick();
  switchTo(session, "big");
  const back = engine.publishUsage(agent);
  await tick();
  llm.lookups[2].finish();
  await back;
  llm.lookups[1].finish();
  await late;
  assert.equal(readActivity(session.id).usage.window, 1_000_000);
  assert.equal(readActivity(session.id).usage.route.maxTokens, 64_000);
});

test("a first lookup that fails still records the route, so a later switch is seen", async () => {
  const { session, agent, layer, llm } = setup();
  llm.failing.add("big");
  assert.equal(await layer.resolveWindow(agent), FALLBACK);
  assert.deepEqual(layer.state(agent).route, { provider: "p", model: "big" }, "route recorded before the lookup");
  layer.state(agent).autoExhausted = true;
  llm.failing.add("small");
  switchTo(session, "small");
  assert.equal(await layer.resolveWindow(agent), FALLBACK);
  assert.deepEqual(layer.state(agent).route, { provider: "p", model: "small" });
  assert.equal(layer.state(agent).autoExhausted, false, "the switch cleared the hold");
});

test("a hold set on the fallback window is cleared once the real window resolves", async () => {
  const { agent, layer, llm } = setup();
  llm.failing.add("big");
  assert.equal(await layer.resolveWindow(agent), FALLBACK);
  layer.state(agent).autoExhausted = true; // an automatic fold judged against the fallback
  assert.equal(await layer.resolveWindow(agent), FALLBACK, "still failing: nothing changes");
  assert.equal(layer.state(agent).autoExhausted, true);
  llm.failing.delete("big");
  assert.equal(await layer.resolveWindow(agent), 1_000_000);
  assert.equal(layer.state(agent).autoExhausted, false);
});

test("right after a switch, before any lookup, the fold lines use the new model's policy and header", async () => {
  const { engine, session, agent, layer } = setup();
  engine.config = { ...engine.config, modelPolicies: [
    { provider: "p", model: "big", headroomTokens: 300_000, thresholdRatio: 0.5 },
    { provider: "p", model: "small", headroomTokens: 10_000, thresholdRatio: 0.9 },
  ] };
  await layer.resolveWindow(agent);
  assert.equal(layer.routeOf(agent).headroomTokens, 300_000);
  switchTo(session, "small");
  const route = layer.routeOf(agent);
  assert.deepEqual(route, { maxTokens: 0, headroomTokens: 10_000, thresholdRatio: 0.9 }, "small's policy; no old output reservation");
  assert.deepEqual(layer.foldLines(agent), foldLines(layer.settings, { window: FALLBACK, ...route }));
  session.route = { ...session.route, maxTokens: 4_000 };
  assert.equal(layer.routeOf(agent).maxTokens, 4_000, "the current header's maxTokens counts");
});

test("switching back to a model used before asks again and uses the new answer", async () => {
  const { session, agent, layer, llm } = setup();
  assert.equal(await layer.resolveWindow(agent), 1_000_000);
  switchTo(session, "small");
  assert.equal(await layer.resolveWindow(agent), 200_000);
  llm.models.big = { window: 800_000, maxTokens: 12_000 };
  switchTo(session, "big");
  assert.equal(await layer.resolveWindow(agent), 800_000);
  assert.equal(layer.state(agent).maxTokens, 12_000);
  assert.deepEqual(llm.calls, ["p/big", "p/small", "p/big"]);
});

test("with a token cap (#36), the capped lines follow the switch: 1M capped → 200K on percentages → 1M capped again", async () => {
  const { hardLine, tailCapTokens } = await import("../lib/settings.js");
  const { session, agent, layer } = setup({ STRATA_AUTO_FOLD_MAX_TOKENS: "180000" });
  assert.equal(layer.settings.autoFoldMaxTokens, 180_000);
  const check = (window, capped, label) => {
    const lines = layer.foldLines(agent);
    assert.deepEqual(lines, foldLines(layer.settings, { window, ...layer.routeOf(agent) }), `${label}: foldLines on the new window`);
    assert.equal(lines.capped, capped, `${label}: capped`);
    assert.equal(layer.layout(session).tail.capTokens, tailCapTokens(layer.settings, window), `${label}: protected tail cap`);
    return { fold: Math.round(lines.autoFoldPct * window), force: Math.round(lines.autoFoldForcePct * window), hard: Math.round(hardLine(layer.settings, window)) };
  };
  assert.equal(await layer.resolveWindow(agent), 1_000_000);
  assert.deepEqual(check(1_000_000, true, "1M"), { fold: 180_000, force: 216_000, hard: 234_000 });
  switchTo(session, "small");
  assert.equal(await layer.resolveWindow(agent), 200_000);
  const small = check(200_000, false, "200K");
  assert.ok(small.fold < 180_000 && small.hard <= 200_000 * layer.settings.forcePct, `200K keeps its lower percentage lines: ${JSON.stringify(small)}`);
  switchTo(session, "big");
  assert.equal(await layer.resolveWindow(agent), 1_000_000);
  assert.deepEqual(check(1_000_000, true, "back to 1M"), { fold: 180_000, force: 216_000, hard: 234_000 });
});
