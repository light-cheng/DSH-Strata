// strataBudget v2: lines(session), the auto-fold lines in effect for a session.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "strata-budget-lines-home-"));
process.env.DSH_HOME = home;
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
for (const key of ["STRATA_PRESET", "STRATA_AUTO_FOLD_PCT", "STRATA_AUTO_FOLD_FORCE_PCT", "STRATA_FORCE_PCT"]) delete process.env[key];

const { createBudget } = await import("../lib/budget.js");
const { readSettings, setPageConfig } = await import("../lib/settings.js");
const { StrataLayer } = await import("../lib/l2.js");
const { recordUsage, resetActivity } = await import("../lib/activity.js");
const { strataLayers } = await import("../lib/conflicts.js");

const KEYS = ["autoFoldPct", "autoFoldForcePct", "forcePct", "nudgeStage", "clamped"];

/** A StrataLayer over a stand-in engine that tracks one session. */
function layerWith(sessionId, { window, maxTokens = 16384, settings } = {}) {
  const sessionState = new Map();
  const engine = {
    config: { headroomTokens: 65536, thresholdRatio: 0.8 },
    sessionState,
    stateFor(agent) {
      const key = agent?.session?.id || "default";
      if (!sessionState.has(key)) sessionState.set(key, { key });
      return sessionState.get(key);
    },
  };
  const layer = new StrataLayer(engine, settings);
  const agent = { session: { id: sessionId, requestHeader: () => ({ config: { maxTokens } }) } };
  const state = engine.stateFor(agent);
  state.window = window;
  state.liveAgent = agent;
  return { layer, agent };
}

test("lines: v2 keeps v1's functions and adds lines", () => {
  const budget = createBudget({}, readSettings({}, {}));
  assert.equal(budget.version, 2);
  assert.equal(budget.compat, 1, "v2 only adds lines(): every v1 reader is still served (family rule 2026-12-12)");
  for (const name of ["pressure", "allowance", "countTokens", "lines"]) assert.equal(typeof budget[name], "function", name);
  assert.deepEqual(Object.keys(budget.lines({ id: "nobody" })).sort(), [...KEYS].sort());
});

test("lines: a large window is not lowered and matches layer.foldLines", () => {
  const settings = readSettings({}, {});
  const { layer, agent } = layerWith("big", { window: 1_000_000, settings });
  const budget = createBudget({ layers: () => [layer] }, settings);
  const lines = budget.lines({ id: "big" });
  assert.deepEqual(lines, { autoFoldPct: 0.5, autoFoldForcePct: 0.6, forcePct: 0.75, nudgeStage: true, clamped: false });
  const own = layer.foldLines(agent);
  for (const key of ["autoFoldPct", "autoFoldForcePct", "nudgeStage", "clamped"]) assert.equal(lines[key], own[key], key);
});

test("lines: a small window is lowered below DSH's summary line (clamped), and matches layer.foldLines", () => {
  const settings = readSettings({}, { mode: "quality" });
  // 128K: official line 46,080 (36%); limit 31%. Quality 25% / 35% → 25% / 31%, nudge stage kept.
  const { layer, agent } = layerWith("small", { window: 128_000, settings });
  const lines = createBudget({ layers: () => [layer] }, settings).lines({ id: "small" });
  assert.equal(lines.clamped, true);
  assert.equal(lines.nudgeStage, true);
  assert.equal(lines.autoFoldPct, 0.25);
  assert.ok(Math.abs(lines.autoFoldForcePct - (46_080 / 128_000 - 0.05)) < 1e-9);
  assert.equal(lines.forcePct, 0.75, "the force line is not lowered");
  const own = layer.foldLines(agent);
  for (const key of ["autoFoldPct", "autoFoldForcePct", "nudgeStage", "clamped"]) assert.equal(lines[key], own[key], key);
});

test("lines: nudgeStage false when the lowered lines sit too close; then both lines are equal", () => {
  const settings = readSettings({}, {});
  // 200K: official 59%, force line lowered to 54%, 50% is within 5 points → one line.
  const { layer } = layerWith("tight", { window: 200_000, settings });
  const lines = createBudget({ layers: () => [layer] }, settings).lines({ id: "tight" });
  assert.equal(lines.nudgeStage, false);
  assert.equal(lines.clamped, true);
  assert.equal(lines.autoFoldPct, lines.autoFoldForcePct);
});

test("lines: the route's maxTokens counts (read from the live agent)", () => {
  const settings = readSettings({}, {});
  // DeepSeek V4: 1M window, maxTokens 384K → summary at ~55%, cost lines merge at ~50%.
  const { layer } = layerWith("v4", { window: 1_000_000, maxTokens: 384_000, settings });
  const lines = createBudget({ layers: () => [layer] }, settings).lines({ id: "v4" });
  assert.deepEqual([lines.clamped, lines.nudgeStage], [true, false]);
  assert.ok(Math.abs(lines.autoFoldForcePct - (0.550464 - 0.05)) < 1e-9);
});

test("lines: no engine state → the session's window from activity; nothing → the settings values", () => {
  resetActivity();
  const settings = readSettings({}, {});
  const budget = createBudget({ layers: () => [] }, settings);
  // Window only (no route): official line min(80%, window − 64K headroom); 128K → 48.8%, both cost lines lowered to 43.8%.
  recordUsage("windowed", { totalTokens: 1000, window: 128_000 });
  const windowed = budget.lines({ id: "windowed" });
  assert.deepEqual([windowed.clamped, windowed.nudgeStage], [true, false]);
  assert.ok(Math.abs(windowed.autoFoldForcePct - ((128_000 - 65_536) / 128_000 - 0.05)) < 1e-9);
  const plain = { autoFoldPct: 0.5, autoFoldForcePct: 0.6, forcePct: 0.75, nudgeStage: true, clamped: false };
  assert.deepEqual(budget.lines({ id: "unknown" }), plain);
  assert.deepEqual(budget.lines(undefined), plain);
  assert.deepEqual(budget.lines(null), plain);
  assert.deepEqual(createBudget({}, settings).lines({ id: "unknown" }), plain, "no layers service");
  // A session another engine tracks does not borrow its lines.
  const { layer } = layerWith("other", { window: 128_000, settings });
  assert.deepEqual(createBudget({ layers: () => [layer] }, settings).lines({ id: "unknown" }), plain);
});

test("lines: settings fallback works out nudgeStage from the setting values", () => {
  const same = readSettings({}, { mode: "custom", autoFoldPct: 60, autoFoldForcePct: 60 });
  const lines = createBudget({}, same).lines({ id: "none" });
  assert.deepEqual(lines, { autoFoldPct: 0.6, autoFoldForcePct: 0.6, forcePct: 0.75, nudgeStage: false, clamped: false });
});

test("lines: never throws when the inside fails; falls back to the settings values", () => {
  const settings = readSettings({}, {});
  const plain = { autoFoldPct: 0.5, autoFoldForcePct: 0.6, forcePct: 0.75, nudgeStage: true, clamped: false };
  const throwingLayers = createBudget({ layers: () => { throw new Error("store"); } }, settings);
  assert.deepEqual(throwingLayers.lines({ id: "x" }), plain);
  const brokenLayer = { engine: { sessionState: new Map([["x", {}]]) }, foldLines() { throw new Error("boom"); } };
  assert.deepEqual(createBudget({ layers: () => [brokenLayer] }, settings).lines({ id: "x" }), plain);
  const nanLayer = { engine: { sessionState: new Map([["x", {}]]) }, foldLines: () => ({ autoFoldPct: NaN, autoFoldForcePct: 0.6 }) };
  assert.deepEqual(createBudget({ layers: () => [nanLayer] }, settings).lines({ id: "x" }), plain);
  const hostile = { get id() { throw new Error("getter"); } };
  assert.deepEqual(createBudget({ layers: () => [] }, settings).lines(hostile), plain);
});

test("lines: follows the settings page without fixed settings", () => {
  setPageConfig({ mode: "cost" });
  const budget = createBudget({ layers: () => [] });
  assert.equal(budget.lines({ id: "none" }).autoFoldPct, 0.5);
  setPageConfig({ mode: "quality" });
  assert.deepEqual([budget.lines({ id: "none" }).autoFoldPct, budget.lines({ id: "none" }).autoFoldForcePct], [0.25, 0.35]);
  setPageConfig(null);
});

test("strataLayers: finds Strata engines across the cordis store, skips other compaction and services", () => {
  const { layer } = layerWith("s", { window: 1_000_000, settings: readSettings({}, {}) });
  const store = {
    [Symbol("compaction")]: { name: "compaction", value: { strataLayer: layer } },
    [Symbol("compaction")]: { name: "compaction", value: { compactNow() {} } },
    [Symbol("tokenMeter")]: { name: "tokenMeter", value: { strataLayer: layer } },
  };
  assert.deepEqual(strataLayers({ reflect: { store } }), [layer]);
  assert.deepEqual(strataLayers({}), []);
});
