// Issue #27: presets Strata takes over beyond the four web presets —
// dsh-ops' OPS (PTC) (`preset-ops-ptc` / `ops-ptc`), any agent-preset row that
// carries the stock engine, and presets registered at runtime through the
// `agentPresets` registry rather than a loader row.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fakeContext } from "./helpers/fake-dsh.mjs";

const root = mkdtempSync(join(tmpdir(), "strata-preset-"));
process.env.STRATA_SHADOW_DIR = join(root, "archive");
const { default: Gate, rewritePresetConfig, wrapPresetRegistry } = await import("../gate.js");
after(() => rmSync(root, { recursive: true, force: true }));

const STOCK = "@deepseek-ai/dsh-compaction-basic";
const OURS = "@lightcheng/dsh-strata";
const AGENT_PRESET = "@deepseek-ai/dsh-agent-preset";

/** The other rows of the OPS (PTC) preset, which must come through unchanged. */
function opsSiblings() {
  return [
    { id: "persona", name: "@deepseek-ai/dsh-persona" },
    { id: "tool-bash", name: "@deepseek-ai/dsh-tool-bash", config: { timeoutMs: 120000 } },
    { id: "tool-result-pruner", name: "@deepseek-ai/dsh-tool-result-pruner", config: { keepTokens: 4096 } },
    { id: "command-compact", name: "@deepseek-ai/dsh-command-compact" },
  ];
}

/** The definition dsh-ops hands to `agentPresets.register` (ops-ptc.patch.yml's config). */
function opsDefinition() {
  return {
    id: "ops-ptc",
    name: "OPS (PTC)",
    order: 6,
    plugins: [
      ...opsSiblings(),
      { id: "compaction", name: "cordis:group", config: [{ id: "compaction-basic", name: STOCK }] },
    ],
  };
}

/** The same preset as a loader row (`id: preset-ops-ptc`). */
function opsRow() {
  return { id: "preset-ops-ptc", name: AGENT_PRESET, config: opsDefinition() };
}

function compactionRow(definition) {
  return definition.plugins.find((row) => row.id === "compaction").config[0];
}

// ------------------------------------------------------------ loader rows

test("ops-ptc preset row: the nested stock engine becomes Strata, every other row is unchanged", () => {
  const row = opsRow();
  const before = structuredClone(row);
  const rewritten = rewritePresetConfig(row, true);
  const engine = compactionRow(rewritten.config);
  assert.equal(engine.name, OURS);
  assert.equal(engine.id, "compaction-basic");
  assert.deepEqual(engine.config, { auto: true, thresholdRatio: 0.8, headroomTokens: 65536, retainTokens: 8192, compactionRetries: 0 });
  assert.deepEqual(rewritten.config.plugins.slice(0, 4), opsSiblings());
  assert.deepEqual(row, before, "the input is not mutated");
});

test("ops-ptc by id alone (config.id ops-ptc, no agent-preset name) is a preset too", () => {
  const bare = { id: "preset-ops-ptc", config: opsDefinition() };
  assert.equal(compactionRow(rewritePresetConfig(bare, true).config).name, OURS);
  const plain = opsDefinition();
  assert.equal(compactionRow(rewritePresetConfig(plain, true)).name, OURS);
});

test("any agent-preset row that carries the stock engine is taken over, without an id on the list", () => {
  const row = {
    id: "preset-team-review",
    name: AGENT_PRESET,
    config: { id: "team-review", plugins: [{ id: "compaction-basic", name: STOCK, config: { retainTokens: 1000 } }] },
  };
  const engine = rewritePresetConfig(row, true).config.plugins[0];
  assert.equal(engine.name, OURS);
  assert.equal(engine.config.retainTokens, 1000, "the row's own values win over the defaults");
  assert.equal(engine.config.thresholdRatio, 0.8);
});

test("nodes that are not presets are left alone", () => {
  // An id that is not a preset and no agent-preset name.
  const custom = { id: "liangshen", plugins: [{ name: STOCK }] };
  assert.equal(rewritePresetConfig(custom, true), custom);
  // The bundle's own compaction-basic row.
  const bundle = { id: "compaction-basic", name: STOCK, config: { auto: true } };
  assert.equal(rewritePresetConfig(bundle, true), bundle);
  // A group that is not a preset.
  const group = { id: "compaction", name: "cordis:group", config: [{ id: "compaction-basic", name: STOCK }] };
  assert.equal(rewritePresetConfig(group, true), group);
  // Another plugin whose config happens to carry an id.
  const other = { id: "x", name: "dsh-ops", config: { id: "ops", plugins: [{ name: STOCK }] } };
  assert.equal(rewritePresetConfig(other, true), other);
  // An agent-preset row without the stock engine passes through unchanged.
  const noStock = { id: "preset-lean", name: AGENT_PRESET, config: { id: "lean", plugins: [{ id: "persona", name: "@deepseek-ai/dsh-persona" }] } };
  assert.deepEqual(rewritePresetConfig(noStock, true), noStock);
  // Strata cannot load: nothing changes.
  assert.equal(compactionRow(rewritePresetConfig(opsRow(), false).config).name, STOCK);
});

test("the gate's internal/config hook rewrites the ops-ptc row and logs it once", () => {
  const ctx = fakeContext();
  new Gate(ctx);
  const [hook] = ctx.handlers.get("internal/config");
  const out = hook(null, () => opsRow());
  assert.equal(compactionRow(out.config).name, OURS);
  hook(null, () => opsRow());
  assert.equal(ctx.logs.filter((line) => /预设 preset-ops-ptc 已换包 @lightcheng\/dsh-strata/.test(line)).length, 1);
});

// ------------------------------------------------------------ the agentPresets registry

/** A stand-in for DSH's AgentPresetRegistry: register(definition) is a prototype method using `this`. */
class FakeRegistry {
  constructor() {
    this.definitions = new Map();
    this.calls = [];
  }

  async register(definition) {
    this.calls.push({ self: this, definition });
    this.definitions.set(definition.id, { config: definition });
    return async () => {
      this.definitions.delete(definition.id);
    };
  }
}

test("runtime registration: ops-ptc registered through agentPresets is taken over", async () => {
  const registry = new FakeRegistry();
  const ctx = fakeContext({ services: { agentPresets: registry } });
  new Gate(ctx);
  const definition = opsDefinition();
  const before = structuredClone(definition);
  const release = await registry.register(definition);
  assert.equal(typeof release, "function", "the registry's disposer comes back");
  const [call] = registry.calls;
  assert.equal(call.self, registry, "the original register runs with the caller's `this`");
  assert.equal(compactionRow(call.definition).name, OURS);
  assert.deepEqual(call.definition.plugins.slice(0, 4), opsSiblings());
  assert.deepEqual(definition, before, "dsh-ops' own definition object is not mutated");
  assert.ok(ctx.logs.some((line) => /预设 ops-ptc 已换包 @lightcheng\/dsh-strata thresholdRatio=0\.8/.test(line)));
  // A definition without the stock engine is handed over as is.
  const lean = { id: "lean", plugins: [{ id: "persona", name: "@deepseek-ai/dsh-persona" }] };
  await registry.register(lean);
  assert.equal(registry.calls[1].definition, lean);
});

test("runtime registration: a conflicting engine in the definition leaves it alone", async () => {
  const registry = new FakeRegistry();
  const ctx = fakeContext({ services: { agentPresets: registry } });
  new Gate(ctx);
  const definition = opsDefinition();
  definition.plugins.push({ id: "live", name: "dsh-live-compact/gate" });
  await registry.register(definition);
  assert.equal(registry.calls[0].definition, definition);
  assert.ok(ctx.logs.some((line) => line.includes("dsh-live-compact")));
});

test("wrapPresetRegistry: through a cordis-style proxy, once, and restorable", async () => {
  const registry = new FakeRegistry();
  // cordis hands plugins a traceable proxy; the raw service sits behind cordis.original.
  const proxy = new Proxy(registry, {
    get(target, prop) {
      if (prop === Symbol.for("cordis.original")) return target;
      return Reflect.get(target, prop);
    },
  });
  const rewrite = (definition) => ({ ...definition, rewritten: true });
  const restore = wrapPresetRegistry(proxy, rewrite);
  assert.equal(typeof restore, "function");
  assert.equal(wrapPresetRegistry(proxy, rewrite), null, "a second gate does not wrap twice");
  await proxy.register({ id: "a", plugins: [] });
  assert.equal(registry.calls[0].definition.rewritten, true);
  restore();
  assert.equal(Object.hasOwn(registry, "register"), false, "the prototype method is back");
  await registry.register({ id: "b", plugins: [] });
  assert.equal(registry.calls[1].definition.rewritten, undefined);
  assert.equal(wrapPresetRegistry(undefined, rewrite), null);
  assert.equal(wrapPresetRegistry({}, rewrite), null);
});

/** FakeRegistry plus the private revision machinery of DSH's AgentPresetRegistry. */
class RevisionRegistry extends FakeRegistry {
  constructor({ failOurs = false } = {}) {
    super();
    this.failOurs = failOurs;
    this.collected = [];
  }

  async register(definition) {
    this.calls.push({ self: this, definition });
    const record = { config: definition, context: "ops-ctx", ready: Promise.resolve() };
    this.definitions.set(definition.id, record);
    record.ready = this.activate(record);
    await record.ready;
    return async () => {
      this.definitions.delete(definition.id);
      if (record.generation) {
        record.generation.retired = true;
        this.collected.push(record.generation);
      }
    };
  }

  async activate(record) {
    const engine = compactionRow(record.config).name;
    if (this.failOurs && engine === OURS) {
      record.broken = "mount failed";
      return;
    }
    record.generation = { engine, retired: false };
  }

  async collect(generation) {
    this.collected.push(generation);
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test("a preset registered before the gate is taken over in place; its old revision is retired", async () => {
  const registry = new RevisionRegistry();
  const release = await registry.register(opsDefinition());
  const record = registry.definitions.get("ops-ptc");
  const stock = record.generation;
  const ctx = fakeContext({ services: { agentPresets: registry } });
  new Gate(ctx);
  await settle();
  assert.equal(registry.definitions.get("ops-ptc"), record, "same record: dsh-ops' disposer still applies");
  assert.equal(compactionRow(record.config).name, OURS);
  assert.equal(record.generation.engine, OURS);
  assert.equal(stock.retired, true);
  assert.deepEqual(registry.collected, [stock]);
  assert.equal(record.context, "ops-ctx", "still owned by the registering plugin");
  assert.ok(ctx.logs.some((line) => /预设 ops-ptc 已换包/.test(line)));
  assert.equal(ctx.logs.filter((line) => /在 Strata 之前注册/.test(line)).length, 0);
  await release();
  assert.equal(registry.definitions.has("ops-ptc"), false);
  assert.equal(record.generation.retired, true, "the release retires the Strata revision");
});

test("a late takeover whose mount fails goes back to the working stock revision and says so", async () => {
  const registry = new RevisionRegistry({ failOurs: true });
  await registry.register(opsDefinition());
  const record = registry.definitions.get("ops-ptc");
  const stock = record.generation;
  const config = record.config;
  const ctx = fakeContext({ services: { agentPresets: registry } });
  new Gate(ctx);
  await settle();
  assert.equal(record.config, config);
  assert.equal(record.generation, stock);
  assert.equal(stock.retired, false);
  assert.equal(record.broken, undefined);
  assert.ok(ctx.logs.some((line) => /^warn strata: 预设 ops-ptc 在 Strata 之前注册且无法就地接管/.test(line)), ctx.logs.join("\n"));
});

test("a late preset on a registry without the revision internals is reported, not silently stock", async () => {
  const registry = new FakeRegistry();
  await registry.register(opsDefinition());
  const ctx = fakeContext({ services: { agentPresets: registry } });
  new Gate(ctx);
  await settle();
  assert.ok(ctx.logs.some((line) => /^warn strata: 预设 ops-ptc 在 Strata 之前注册且无法就地接管/.test(line)), ctx.logs.join("\n"));
  assert.equal(ctx.logs.filter((line) => /在 Strata 之前注册/.test(line)).length, 1, "once, though the gate looks twice");
});
