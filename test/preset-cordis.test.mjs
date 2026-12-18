// Issue #27 against real cordis: the gate wraps agentPresets.register through
// cordis's traceable proxy, a plugin registering a preset later (as dsh-ops
// does) gets the rewritten definition, and the registry still sees the
// caller's context as `this.ctx`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { wrapPresetRegistry } from "../gate.js";

const STOCK = "@deepseek-ai/dsh-compaction-basic";
const OURS = "@lightcheng/dsh-strata";

class Registry extends Service {
  constructor(ctx) {
    super(ctx, "agentPresets");
    this.records = [];
  }

  async register(definition) {
    this.records.push({ definition, owner: this.ctx });
    return async () => {};
  }
}

test("real cordis: a later plugin's register goes through the wrapper with its own context", async () => {
  const root = new Context();
  root.plugin(Registry);
  let restore = null;
  // The gate's part.
  root.inject(["agentPresets"], (ctx) => {
    restore = wrapPresetRegistry(ctx.agentPresets, (definition) => ({
      ...definition,
      plugins: definition.plugins.map((row) => (row.name === STOCK ? { ...row, name: OURS } : row)),
    }));
    ctx.effect(() => () => restore?.());
  });
  // dsh-ops' part: registers at runtime from its own context.
  let opsCtx;
  root.plugin({
    name: "dsh-ops",
    inject: ["agentPresets"],
    async apply(ctx) {
      opsCtx = ctx;
      await ctx.agentPresets.register({ id: "ops-ptc", plugins: [{ id: "compaction-basic", name: STOCK }] });
    },
  });
  await root.events.flush?.();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(typeof restore, "function", "the registry service was wrapped");
  const registry = root.get("agentPresets");
  const [record] = registry.records;
  assert.ok(record, "dsh-ops registered");
  assert.equal(record.definition.plugins[0].name, OURS);
  assert.ok(opsCtx, "dsh-ops applied");
  assert.equal(record.owner.fiber, opsCtx.fiber, "the registry sees dsh-ops' context, not the gate's");
});
