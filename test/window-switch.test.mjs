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
});

test("a failed lookup for the new model never keeps the old model's window; it falls back and asks again", async () => {
  const { session, agent, layer, llm } = setup();
  assert.equal(await layer.resolveWindow(agent), 1_000_000);
  llm.failing.add("small");
  switchTo(session, "small");
  // Before anything re-resolves, the old window is not passed off as the new model's.
  assert.notEqual(layer.windowOf(agent), 1_000_000, "windowOf right after the switch");
  assert.equal(await layer.resolveWindow(agent), FALLBACK, "falls back to settings.contextWindow");
  assert.equal(layer.windowOf(agent), FALLBACK);
  assert.equal(layer.layout(session).tail.capTokens, FALLBACK * 0.1);
  assert.deepEqual(layer.state(agent).route, { provider: "p", model: "small" }, "the route is the new one even without a window");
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
