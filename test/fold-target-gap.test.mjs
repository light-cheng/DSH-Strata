// The fold target never sits above the fold line (design notes item 9): a
// large fixed overhead (quality, 200K, 30K fixed) used to put the target at
// 55.5K over a 50K fold line, so nothing folded between the two and the first
// proposals were too small to land.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { addAssistantText, addToolRound, addUser, fakeAgent, fakeContext, FakeSession, filler } from "./helpers/fake-dsh.mjs";

const root = mkdtempSync(join(tmpdir(), "strata-target-gap-"));
process.env.STRATA_SHADOW_DIR = join(root, "archive");
const { default: Engine } = await import("../index.js");
const S = await import("../lib/settings.js");
const { detailText, translator } = await import("../lib/command.js");
after(() => rmSync(root, { recursive: true, force: true }));

const K = 1000;
const quality = S.readSettings({ STRATA_PRESET: "quality" });
const cost = S.readSettings({});
const custom = { ...quality, preset: "custom", mode: "custom", autoFoldPct: 0.3, autoFoldForcePct: 0.4, autoFoldTargetPct: 0.2 };
const capped = (settings, cap) => ({ ...settings, autoFoldMaxTokens: cap });
const target = (settings, window, maxTokens, fixed) => S.effectiveTarget(settings, { window, maxTokens }, fixed);

test("effectiveTarget: at most the fold line minus the minimum benefit; where that is under the fixed overhead, the configured target", () => {
  assert.equal(typeof S.effectiveTarget, "function", "settings.js exports effectiveTarget");
  const cases = [
    // [label, settings, window, maxTokens, fixed, expected]
    ["quality 200K / 30K (the reported case)", quality, 200 * K, 32 * K, 30 * K, 45 * K],
    ["quality 200K / 20K (target under the line by less than the minimum)", quality, 200 * K, 32 * K, 20 * K, 45 * K],
    ["quality 200K / 40K", quality, 200 * K, 32 * K, 40 * K, 45 * K],
    ["quality 200K / 60K: line − minimum under the fixed overhead, configured target", quality, 200 * K, 32 * K, 60 * K, 81 * K],
    ["quality 256K / 30K", quality, 256 * K, 32 * K, 30 * K, 59 * K],
    ["quality 400K / 60K", quality, 400 * K, 64 * K, 60 * K, 95 * K],
    ["cost 128K / 10K (clamped fold line 24,064)", cost, 128 * K, 32 * K, 10 * K, 19_064],
    ["cost 128K / 30K: configured target", cost, 128 * K, 32 * K, 30 * K, 59_400],
    ["cost 128K / 60K: configured target", cost, 128 * K, 32 * K, 60 * K, 80_400],
    ["quality 128K / 10K", quality, 128 * K, 32 * K, 10 * K, 19_064],
    ["cost 200K / 40K (clamped fold line 92,464)", cost, 200 * K, 32 * K, 40 * K, 87_464],
    ["custom 30/40/20, 200K / 40K", custom, 200 * K, 32 * K, 40 * K, 55 * K],
    ["token cap on but idle (200K): same as without", capped(quality, 180 * K), 200 * K, 32 * K, 30 * K, 45 * K],
    ["token cap 64K on 1M with 70K fixed: the cap's own target", capped(quality, 64 * K), 1000 * K, 64 * K, 70 * K, 70 * K],
    ["quality 200K / 44K: the edge, 1K above the overhead", quality, 200 * K, 32 * K, 44 * K, 45 * K],
  ];
  for (const [label, settings, window, maxTokens, fixed, expected] of cases) {
    assert.equal(Math.round(target(settings, window, maxTokens, fixed)), expected, label);
  }
});

test("effectiveTarget: combinations without a gap keep the old target, value for value", () => {
  const modes = [["cost", cost], ["quality", quality], ["custom", custom]];
  let unchanged = 0;
  let lowered = 0;
  for (const [name, base] of modes) for (const cap of [0, 64 * K, 180 * K]) for (const [window, maxTokens] of [[128 * K, 32 * K], [200 * K, 32 * K], [256 * K, 32 * K], [400 * K, 64 * K], [1000 * K, 64 * K], [1000 * K, 384 * K], [2000 * K, 128 * K]]) for (let fixed = 0; fixed <= 120 * K; fixed += 5 * K) {
    const settings = capped(base, cap);
    const route = { window, maxTokens };
    const lines = S.foldLines(settings, route);
    const line = lines.autoFoldPct * window;
    const old = S.foldTarget(settings, window, fixed);
    const minimum = S.minBenefitFor(settings, window);
    const next = S.effectiveTarget(settings, route, fixed);
    const label = `${name} cap=${cap} W=${window} max=${maxTokens} fixed=${fixed}`;
    if (line - old >= minimum) {
      assert.equal(next, old, `${label}: no gap, unchanged`);
      unchanged += 1;
    } else {
      if (line - minimum < fixed) {
        assert.equal(next, old, `${label}: line − minimum under the overhead, configured target`);
      } else {
        assert.equal(next, line - minimum, `${label}: lowered`);
        assert.ok(next < old && next >= fixed, `${label}: between the overhead and the old target`);
      }
      lowered += 1;
    }
  }
  assert.ok(unchanged > 500 && lowered > 50, `both kinds covered: ${unchanged} unchanged, ${lowered} lowered`);
});

/** A session with ~`fixed` tokens of system prompt and finished tasks up to ~`total`, then a live task. */
function session({ settings, fixed, total, window, models }) {
  const ctx = fakeContext({ contextWindow: window });
  if (models) {
    ctx.llm = {
      async resolveModelInfo(provider, model) {
        const entry = models[model];
        return entry ? { context: { contextWindow: entry.window }, defaultMaxTokens: entry.maxTokens } : undefined;
      },
    };
  }
  const engine = new Engine(ctx, {});
  const s = new FakeSession({ id: `t-${Math.random().toString(16).slice(2)}`, cwd: join(root, "work"), provider: "p", model: models ? Object.keys(models)[0] : "deepseek-test" });
  s.listeners.push((x, event) => {
    for (const fn of ctx.handlers.get("session/event") || []) fn(x, event);
  });
  const agent = fakeAgent(s);
  const layer = engine.strataLayer;
  Object.assign(layer.settings, settings);
  s.append("system/message", { role: "system", content: [{ type: "text", text: filler("system prompt", fixed * 4) }] });
  for (let i = 0; layer.layout(s).totalTokens < total - 3 * K; i += 1) {
    addUser(s, `Task ${i}`);
    addToolRound(s, { command: `cat f${i}`, output: filler(`out-${i}`, 6 * K) });
    addAssistantText(s, `done ${i}`);
  }
  addUser(s, "Live task");
  addToolRound(s, { command: "cat live", output: filler("live", 2 * K) });
  if (!models) layer.state(agent).window = window;
  return { layer, agent, session: s };
}

const targetNote = (layer, agent) => (/target ~([\d.]+K)/.exec(layer.state(agent).lastAutoFold?.outcome || "") || [])[1];

test("quality 200K with 30K fixed: at the fold line a fold is proposed, it passes the minimum benefit, and it lands", async () => {
  const { layer, agent, session: s } = session({ settings: quality, fixed: 30 * K, total: 52 * K, window: 200 * K });
  const total = layer.layout(s).totalTokens;
  assert.ok(total >= 50 * K && total < 55.5 * K, `between the fold line and the old target: ${total}`);
  layer.state(agent).unanswered = 2;
  const ids = layer.autoFold(agent);
  assert.ok(ids.length > 0, `proposed at the fold line: ${layer.state(agent).lastAutoFold?.outcome}`);
  const batch = layer.state(agent).pending.reduce((sum, fold) => sum + (fold.tokens - fold.foldTokens), 0);
  assert.ok(batch >= S.minBenefitFor(layer.settings, 200 * K), `batch ~${batch} passes the minimum benefit`);
  assert.equal(targetNote(layer, agent), "45.0K");
  // /strata detail and the status show the target the fold used.
  assert.match(detailText(layer, agent, translator("en")), /45\.0K/);
  assert.match(layer.status(agent), /target ~45\.0K/);
  // With a cheap cache check the turn end lands it.
  layer.settings.expectedRequests = 200;
  const second = session({ settings: { ...quality, expectedRequests: 200 }, fixed: 30 * K, total: 52 * K, window: 200 * K });
  second.layer.state(second.agent).unanswered = 2;
  const before = second.layer.layout(second.session).totalTokens;
  await second.layer.turnEnd(second.agent, new AbortController().signal);
  assert.ok(second.layer.layout(second.session).totalTokens < before - 4 * K, "the turn end folded");
});

test("a model switch re-derives the target from the new window's fold line", async () => {
  const models = { big: { window: 1000 * K, maxTokens: 64 * K }, small: { window: 200 * K, maxTokens: 32 * K } };
  const { layer, agent, session: s } = session({ settings: quality, fixed: 30 * K, total: 52 * K, window: 1000 * K, models });
  const big = await layer.resolveWindow(agent);
  assert.equal(big, 1000 * K);
  layer.state(agent).unanswered = 2;
  const route = { window: big, ...layer.routeOf(agent) };
  const fixed = layer.layout(s).fixedTokens;
  assert.equal(S.effectiveTarget(layer.settings, route, fixed), S.foldTarget(layer.settings, big, fixed), "1M: no gap, unchanged");
  assert.deepEqual(layer.autoFold(agent), [], "1M: far below the fold line");
  s.route = { ...s.route, model: "small" };
  assert.equal(await layer.resolveWindow(agent), 200 * K);
  layer.state(agent).unanswered = 2;
  assert.ok(layer.autoFold(agent).length > 0, `200K: proposed (${layer.state(agent).lastAutoFold?.outcome})`);
  assert.equal(targetNote(layer, agent), "45.0K");
});

test("the edge (quality 200K, 44K fixed, new target 45K): a target the protected tail puts out of reach does not stop folds the old target allowed", () => {
  const { layer, agent, session: s } = session({ settings: quality, fixed: 44 * K, total: 72 * K, window: 200 * K });
  const layout = layer.layout(s);
  const fixed = layout.fixedTokens;
  const target = S.effectiveTarget(layer.settings, { window: 200 * K, ...layer.routeOf(agent) }, fixed);
  assert.equal(Math.round(target), 45 * K);
  assert.ok(target - fixed < 2 * K, "the new target sits a little above the overhead");
  layer.state(agent).unanswered = 2;
  const ids = layer.autoFold(agent);
  const outcome = layer.state(agent).lastAutoFold?.outcome || "";
  assert.doesNotMatch(outcome, /unreachable/);
  assert.ok(ids.length > 0, `folds what it can: ${outcome}`);
  // Everything foldable outside the protected tail is proposed (best effort toward the target).
  const reclaim = layer.state(agent).pending.reduce((sum, fold) => sum + (fold.tokens - fold.foldTokens), 0);
  assert.ok(reclaim >= S.minBenefitFor(layer.settings, 200 * K), `reclaims ~${reclaim}`);
});

test("the token cap (#36) on a 1M window: status and /strata detail show the target kept under the capped fold line", () => {
  const settings = capped(cost, 64 * K);
  const route = { window: 1000 * K, maxTokens: 64 * K };
  // Capped line 64K, minimum benefit 10K: the cap's own target (45K + 0.6 × 19K = 56.4K) is lowered to 54K.
  assert.equal(S.foldTarget(settings, 1000 * K, 45 * K), 56_400);
  assert.equal(S.effectiveTarget(settings, route, 45 * K), 54 * K);
  const { layer, agent, session: s } = session({ settings, fixed: 45 * K, total: 62 * K, window: 1000 * K });
  const fixed = layer.layout(s).fixedTokens;
  const expected = S.effectiveTarget(layer.settings, { window: 1000 * K, ...layer.routeOf(agent) }, fixed);
  assert.ok(expected < S.foldTarget(layer.settings, 1000 * K, fixed), `lowered: ${expected} (fixed ${fixed})`);
  const shown = `${(expected / 1000).toFixed(1)}K`;
  assert.match(layer.status(agent), new RegExp(`target ~${shown.replace(".", "\\.")}`));
  assert.match(layer.status(agent), /lowered to stay the minimum benefit under the fold line/);
  assert.match(detailText(layer, agent, translator("en")), new RegExp(shown.replace(".", "\\.")));
  assert.doesNotMatch(detailText(layer, agent, translator("en")), new RegExp(`${(S.foldTarget(layer.settings, 1000 * K, fixed) / 1000).toFixed(1).replace(".", "\\.")}K`));
});
