// Which agents a root-scope Strata row may touch.
//
// cordis.patch.yml puts the `compaction-strata` engine and the `strata-tools`
// row in the root context. DSH dispatches agent events through a scope carrier
// (dsh-agent `agentEvents` → dsh-scope `scopeTarget`) that admits every
// untagged context, so root listeners receive `agent/status`, `session/event`
// and `agent/pre-step` for the agents of every preset. A preset that kept the
// stock engine (the chat preset with takeOverChatPreset off, or a preset left
// stock because of a conflict) must not get Strata cards, captures, folds or
// nudges from there.

/**
 * The `compaction` service inside the agent's preset (its isolated group),
 * read through DSH 0.3's `agentPresets.serviceFor(agent, name)`. Undefined
 * when the host has no preset registry (CLI, DSH 0.2) or the agent is not
 * composed under a preset.
 * @param {any} ctx - the root-scope row's context
 * @param {any} agent
 */
export function agentCompaction(ctx, agent) {
  if (!agent || typeof agent !== "object") return undefined;
  try {
    const presets = ctx?.get?.("agentPresets") ?? ctx?.agentPresets;
    if (typeof presets?.serviceFor !== "function") return undefined;
    const own = presets.serviceFor(agent, "compaction");
    return own && typeof own === "object" ? own : undefined;
  } catch {
    return undefined;
  }
}

/**
 * True when the agent's preset runs a compaction engine that is not Strata:
 * root-scope Strata rows then leave the agent alone. Unknown stays false, so
 * those agents are handled as before.
 * @param {any} ctx - the root-scope row's context
 * @param {any} agent
 */
export function foreignAgent(ctx, agent) {
  const own = agentCompaction(ctx, agent);
  if (!own) return false;
  try {
    return !own.strataLayer;
  } catch {
    return false;
  }
}
