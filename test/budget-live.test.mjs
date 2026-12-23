// strataBudget (interop §2) follows the settings page: the token cap (#36) can
// be turned on or off on the page while DSH runs, and pressure() / allowance()
// must read the same settings lines() does.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "strata-budget-live-"));
process.env.STRATA_SHADOW_DIR = join(root, "archive");
delete process.env.STRATA_AUTO_FOLD_MAX_TOKENS;
const { createBudget } = await import("../lib/budget.js");
const { recordUsage } = await import("../lib/activity.js");
const { setPageConfig } = await import("../lib/settings.js");
const { default: StrataGate } = await import("../gate.js");
after(() => rmSync(root, { recursive: true, force: true }));

/** A gate on a settings-page config object, and the save path: edit the object, then DSH's volatile update. */
function gateWith(config) {
  const handlers = new Map();
  const disposers = [];
  const ctx = { logger: { info() {}, warn() {}, error() {} }, get: () => undefined, on: (name, fn) => handlers.set(name, fn), effect: (fn) => disposers.push(fn()), provide: () => {}, plugin: () => {}, inject: () => {} };
  new StrataGate(ctx, config);
  return {
    save(changes) {
      Object.assign(config, changes);
      handlers.get("loader/volatile-update")?.();
    },
    dispose() {
      for (const d of disposers) try { d?.(); } catch {}
    },
  };
}

const sessionAt = (id, totalTokens, window) => {
  recordUsage(id, { totalTokens, window });
  return { id };
};
const meter = (totalTokens) => ({ measure: () => ({ totalTokens }) });

test("pressure and allowance follow the page: cap 64K on at start, then turned off", () => {
  const gate = gateWith({ autoFoldMaxTokens: 64_000 });
  try {
    const budget = createBudget({ tokenMeter: meter(450_000), layers: () => [] });
    const session = sessionAt("live-on-off", 450_000, 1_000_000);
    assert.equal(budget.pressure(session).stage, "critical", "450K is over the capped hard line (83.2K)");
    assert.equal(budget.allowance(session, "mem0:recall", 4000), 512);
    gate.save({ autoFoldMaxTokens: 0 });
    assert.equal(budget.pressure(session).stage, "normal", "cap off: 45% of 1M is under the 65% L1 stop line");
    assert.equal(budget.allowance(session, "mem0:recall", 4000), 4000);
    assert.equal(budget.lines(session).forcePct, 0.75, "lines() agrees");
  } finally {
    gate.dispose();
  }
});

test("pressure and allowance follow the page: no cap at start, then 64K turned on", () => {
  const gate = gateWith({});
  try {
    const budget = createBudget({ tokenMeter: meter(450_000), layers: () => [] });
    const session = sessionAt("live-off-on", 450_000, 1_000_000);
    assert.equal(budget.pressure(session).stage, "normal");
    assert.equal(budget.allowance(session, "mem0:recall", 4000), 4000);
    gate.save({ autoFoldMaxTokens: 64_000 });
    assert.equal(budget.pressure(session).stage, "critical");
    assert.equal(budget.allowance(session, "mem0:recall", 4000), 512);
    assert.ok(Math.abs(budget.lines(session).forcePct - 0.0832) < 1e-9, "lines() agrees");
  } finally {
    gate.dispose();
  }
});

test("pressure never throws when the live settings cannot be read; it falls back to the settings at creation", () => {
  setPageConfig({});
  const budget = createBudget({ tokenMeter: meter(450_000), layers: () => [] });
  const session = sessionAt("live-throw", 450_000, 1_000_000);
  const store = globalThis[Symbol.for("@lightcheng/dsh-strata/settings-page")];
  const saved = { ...store };
  store.values = new Proxy({}, { get() { throw new Error("page store"); }, has() { throw new Error("page store"); }, ownKeys() { throw new Error("page store"); } });
  store.version += 1;
  try {
    let result;
    assert.doesNotThrow(() => { result = budget.pressure(session); });
    assert.deepEqual([result.stage, result.window, result.totalTokens], ["normal", 1_000_000, 450_000], "the settings at creation");
    assert.doesNotThrow(() => budget.allowance(session, "mem0:recall", 4000));
    assert.equal(budget.allowance(session, "mem0:recall", 4000), 4000);
  } finally {
    store.values = saved.values;
    store.version += 1;
    setPageConfig(null);
  }
});
