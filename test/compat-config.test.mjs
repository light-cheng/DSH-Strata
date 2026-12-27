import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fakeAgent, fakeContext, FakeSession } from "./helpers/fake-dsh.mjs";

const { PRESET_ENGINE_CONFIG } = await import("../gate.js");
const { default: Entry, constructWithConfigCompat } = await import("../shell.js");
const { default: Engine } = await import("../index.js");
const { takeover } = await import("../lib/takeover.js");

test("PRESET_ENGINE_CONFIG and cordis.patch.yml do not carry compactionRetries", () => {
  assert.equal("compactionRetries" in PRESET_ENGINE_CONFIG, false);
  const patchText = readFileSync(join(import.meta.dirname, "..", "cordis.patch.yml"), "utf8");
  assert.equal(patchText.includes("compactionRetries"), false);
});

test("StrataEntry strips unknown BasicCompactionConfig keys (e.g. legacy compactionRetries) and stays active", () => {
  class Strict040Engine extends Engine {
    constructor(ctx, cfg) {
      if (cfg && Object.hasOwn(cfg, "compactionRetries")) {
        throw new Error('BasicCompactionConfig: unknown key "compactionRetries"');
      }
      super(ctx, cfg);
    }
  }

  const ctx = fakeContext();
  const originalConfig = { ...PRESET_ENGINE_CONFIG, compactionRetries: 0 };
  const engine = new Entry(ctx, originalConfig, { Engine: Strict040Engine });

  assert.ok(engine instanceof Strict040Engine);
  assert.equal(takeover().mode, "active");
  assert.equal(originalConfig.compactionRetries, 0, "does not mutate caller config");
  assert.ok(ctx.logs.some((line) => line.includes('unknown') || line.includes('compactionRetries')));
});

test("fallback Stock strips unknown BasicCompactionConfig keys when Strata yields to a conflict", () => {
  class Strict040Stock {
    constructor(ctx, cfg) {
      if (cfg && Object.hasOwn(cfg, "compactionRetries")) {
        throw new Error('BasicCompactionConfig: unknown key "compactionRetries"');
      }
      this.ctx = ctx;
      this.cfg = cfg;
    }
  }

  process.env.STRATA_FAKE_CONFLICT = "dsh-live-compact";
  try {
    const ctx = fakeContext();
    const stock = new Entry(ctx, { ...PRESET_ENGINE_CONFIG, compactionRetries: 0 }, { Stock: Strict040Stock });
    assert.ok(stock instanceof Strict040Stock);
    assert.equal("compactionRetries" in stock.cfg, false);
    assert.equal(takeover().mode, "stock");
  } finally {
    delete process.env.STRATA_FAKE_CONFLICT;
  }
});

test("constructWithConfigCompat caps unknown-key retries at 8 and preserves real config errors", async () => {
  class ManyUnknowns {
    constructor(_ctx, cfg) {
      const unknown = Object.keys(cfg).find((key) => key.startsWith("extra"));
      if (unknown) throw new Error(`BasicCompactionConfig: unknown key "${unknown}"`);
    }
  }

  const nineKeys = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`extra${i}`, i]));
  assert.throws(
    () => constructWithConfigCompat(ManyUnknowns, fakeContext(), nineKeys),
    /BasicCompactionConfig: unknown key "extra8"/,
  );

  const eightKeys = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`extra${i}`, i]));
  assert.doesNotThrow(() => constructWithConfigCompat(ManyUnknowns, fakeContext(), eightKeys));

  const bad = new Entry(fakeContext(), { thresholdRatio: 0.1, retainRatio: 0.5, compactionRetries: 0 });
  assert.equal(takeover().mode, "unavailable");
  assert.match(bad.reason, /retainRatio \(0\.5\) must be less than/);
  await assert.rejects(bad.compactNow(fakeAgent(new FakeSession()), new AbortController().signal), /未接管/);
});
