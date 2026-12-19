// The root-scope engine (cordis.patch.yml's `compaction-strata` row) sits in
// an untagged context, so DSH's scope filter (dsh-scope `scopeTarget`) hands
// it the `agent/status`, `session/event` and `agent/pre-step` events of every
// agent, in every preset. With takeOverChatPreset off the chat preset keeps
// the stock engine (gate.js), but before this fix the root engine still cut
// cards, captured raw output and wrote cards.json for chat sessions.
//
// An agent whose preset's `compaction` (agentPresets.serviceFor) is not a
// Strata engine is left alone by the root engine and the tools row; agents
// whose compaction is Strata (any preset Strata took over), or whose
// compaction cannot be resolved, are handled as before.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { addAssistantText, addToolRound, addUser, fakeAgent, fakeContext, FakeSession, filler } from "./helpers/fake-dsh.mjs";

const root = mkdtempSync(join(tmpdir(), "strata-root-chat-"));
process.env.STRATA_SHADOW_DIR = join(root, "archive");
process.env.STRATA_MIN_LANDING_TOKENS = "50";
process.env.STRATA_EXPECTED_REQUESTS = "200";
process.env.STRATA_MIN_BENEFIT_TOKENS = "500";
process.env.STRATA_MIN_BENEFIT_RATIO = "0.000001";
const { default: Engine } = await import("../index.js");
const tools = await import("../tools-plugin.js");
after(() => rmSync(root, { recursive: true, force: true }));

/** The stock engine a preset kept (chat with takeOverChatPreset off): no strataLayer. */
const stockCompaction = { name: "BasicCompactionEngine" };

/** An agent composed under a preset whose isolated `compaction` is `own`. */
function agentIn(session, own) {
  const agent = fakeAgent(session);
  agent.presetCompaction = own;
  return agent;
}

/** DSH 0.3's preset registry: serviceFor(agent, name) reads the agent's preset group. */
const agentPresets = {
  serviceFor: (agent, name) => (name === "compaction" ? agent.presetCompaction : undefined),
};

function setup(id) {
  const ctx = fakeContext({ services: { agentPresets } });
  const engine = new Engine(ctx, {});
  const session = new FakeSession({ id, cwd: join(root, "work") });
  session.listeners.push((s, event) => {
    for (const fn of ctx.handlers.get("session/event") || []) fn(s, event);
  });
  return { ctx, engine, session };
}

const status = (ctx, agent, value) => {
  for (const fn of ctx.handlers.get("agent/status") || []) fn({ agent, status: value });
};

/** One chat turn as DSH drives it: running, tool rounds, turn/end, idle; then wait for maintenance. */
async function chatTurn(ctx, engine, session, agent) {
  status(ctx, agent, "running");
  addUser(session, "Summarise these pages.");
  for (let i = 0; i < 8; i += 1) {
    addToolRound(session, { name: "web_fetch", command: `https://example.test/${i}`, output: `${filler(`page-${i}`, 12000)}\nMARKER_${i}` });
  }
  addAssistantText(session, "Done.");
  session.append("turn/end", { reason: { kind: "completed" } });
  status(ctx, agent, "idle");
  for (let i = 0; i < 50 && engine.stateFor(agent).warming; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

const archiveOf = (id) => join(process.env.STRATA_SHADOW_DIR, id);
const strataEvents = (session) => session.events.filter((event) => /^compaction\//.test(event.type));

test("root engine leaves an agent on stock compaction alone: no card, no capture, no cards.json", async () => {
  const { ctx, engine, session } = setup("session-chat-stock");
  const agent = agentIn(session, stockCompaction);
  await chatTurn(ctx, engine, session, agent);
  assert.deepEqual(strataEvents(session), [], "no compaction events on the chat session");
  assert.equal(engine.strataLayer.layout(session).rows.some((row) => row.stratum === "card"), false, "no Strata card");
  assert.equal(existsSync(join(archiveOf("session-chat-stock"), "cards.json")), false, "no cards.json");
  assert.equal(existsSync(archiveOf("session-chat-stock")), false, "no archive directory at all (no raw capture)");
});

test("root engine still handles an agent whose own compaction is a Strata engine (chat switch on, standard, ptc…)", async () => {
  const { ctx, engine, session } = setup("session-chat-strata");
  const presetEngine = new Engine(fakeContext(), {});
  const agent = agentIn(session, presetEngine);
  await chatTurn(ctx, engine, session, agent);
  assert.ok(engine.strataLayer.layout(session).rows.some((row) => row.stratum === "card"), `a card landed; logs: ${ctx.logs.join(" | ")}`);
  assert.ok(existsSync(join(archiveOf("session-chat-strata"), "cards.json")), "cards.json written");
});

test("root engine still handles an agent whose compaction cannot be resolved (CLI / older hosts)", async () => {
  const { ctx, engine, session } = setup("session-unknown");
  delete ctx.agentPresets;
  ctx.get = () => undefined;
  const agent = fakeAgent(session);
  await chatTurn(ctx, engine, session, agent);
  assert.ok(engine.strataLayer.layout(session).rows.some((row) => row.stratum === "card"), `a card landed; logs: ${ctx.logs.join(" | ")}`);
});

test("tools row: no fold nudge for an agent on stock compaction; nudges as before otherwise", async () => {
  const ctx = fakeContext({ services: { agentPresets, tools: { register: () => () => {} }, commands: { register: () => () => {} }, systemPrompt: { section: () => () => {} } } });
  const layer = {
    settings: { nudge: true },
    propose() {},
    async resolveWindow() { return 100000; },
    nudge: () => "NUDGE",
  };
  ctx.compaction = { strataLayer: layer };
  tools.apply(ctx);
  const [preStep] = ctx.handlers.get("agent/pre-step");
  const run = (agent) => preStep({ agent, signal: new AbortController().signal }, async () => ({ kind: "enter", messages: [] }));
  const session = new FakeSession({ id: "session-nudge" });
  const stock = await run(agentIn(session, stockCompaction));
  assert.equal(stock.messages.length, 0, "no nudge on a stock-compaction agent");
  const ours = await run(agentIn(session, { strataLayer: layer }));
  assert.equal(ours.messages.length, 1, "nudge for a Strata agent");
});

test("root engine's pressure compaction and summary for a stock-compaction agent are the stock ones (no Strata state, no archive)", async () => {
  const { engine, session } = setup("session-chat-pressure");
  const agent = agentIn(session, stockCompaction);
  const base = Object.getPrototypeOf(Engine.prototype);
  const calls = [];
  const saved = { compactIfNeeded: base.compactIfNeeded, summarize: base.summarize };
  base.compactIfNeeded = async (...args) => (calls.push("compactIfNeeded"), null);
  base.summarize = async (...args) => (calls.push("summarize"), { summary: [{ type: "text", text: "stock" }] });
  try {
    assert.equal(await engine.compactIfNeeded(agent, "pressure", new AbortController().signal), null);
    const result = await engine.summarize({ messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] }, agent);
    assert.deepEqual(result.summary.map((block) => block.text), ["stock"], "no Strata tag on the summary");
  } finally {
    Object.assign(base, saved);
  }
  assert.deepEqual(calls, ["compactIfNeeded", "summarize"]);
  assert.equal(engine.sessionState.has("session-chat-pressure"), false, "no Strata session state");
  assert.equal(existsSync(archiveOf("session-chat-pressure")), false, "no official-summary archive");
});

test("turn-end work and dock usage called directly (any later catch-up path) skip a stock-compaction agent", async () => {
  const { ctx, engine, session } = setup("session-chat-direct");
  const agent = agentIn(session, stockCompaction);
  status(ctx, agent, "running");
  addUser(session, "Summarise these pages.");
  for (let i = 0; i < 8; i += 1) addToolRound(session, { name: "web_fetch", command: `https://example.test/${i}`, output: filler(`page-${i}`, 12000) });
  addAssistantText(session, "Done.");
  session.append("turn/end", { reason: { kind: "completed" } });
  // No idle status: a catch-up path (e.g. a queued next turn) calls these directly.
  await engine.finishTurn(agent);
  await engine.publishUsage(agent);
  assert.deepEqual(strataEvents(session), [], "no compaction events");
  assert.equal(existsSync(archiveOf("session-chat-direct")), false, "no archive directory");
  const { hasActivitySession } = await import("../lib/activity.js");
  assert.equal(hasActivitySession("session-chat-direct"), false, "nothing for the dock (no busy mark, no usage)");
});
