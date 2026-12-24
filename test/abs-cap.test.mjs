// Issue #36: an optional absolute token cap on the fold lines. One number C
// (the fold line); force 1.2C, hard force 1.3C, target ~0.6C, protected tail
// 0.2C; each line is the lower of its percentage line and its cap line. Off
// (the default), everything is exactly as before.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { addAssistantText, addToolRound, addUser, fakeAgent, fakeContext, FakeSession, filler } from "./helpers/fake-dsh.mjs";

const root = mkdtempSync(join(tmpdir(), "strata-abs-cap-"));
process.env.STRATA_SHADOW_DIR = join(root, "archive");
process.env.STRATA_MIN_LANDING_TOKENS = "50";
process.env.STRATA_MIN_BENEFIT_TOKENS = "500";
process.env.STRATA_MIN_BENEFIT_RATIO = "0.000001";
process.env.STRATA_EXPECTED_REQUESTS = "200";
for (const key of ["STRATA_PRESET", "STRATA_AUTO_FOLD_PCT", "STRATA_AUTO_FOLD_FORCE_PCT", "STRATA_AUTO_FOLD_TARGET_PCT", "STRATA_FORCE_PCT", "STRATA_AUTO_FOLD_MAX_TOKENS", "STRATA_PROTECTED_TAIL_PCT"]) delete process.env[key];
const { default: Engine } = await import("../index.js");
const S = await import("../lib/settings.js");
const { readSettings, foldLines, hardLine, foldTarget, tailCapTokens, CAP, CLAMP_MARGIN, MIN_STAGE_GAP, officialLine } = S;
const { createBudget } = await import("../lib/budget.js");
const { StrataLayer } = await import("../lib/l2.js");
after(() => rmSync(root, { recursive: true, force: true }));

const K = 1000;
const route = (window, maxTokens = 32 * K) => ({ window, maxTokens, headroomTokens: 65536, thresholdRatio: 0.8 });
const ROUTES = {
  "1M/32K": route(1_000_000),
  "1M/384K": route(1_000_000, 384 * K),
  "400K/128K": route(400 * K, 128 * K),
  "272K/32K": route(272 * K),
  "200K/8K": route(200 * K, 8 * K),
  "200K/32K": route(200 * K),
};
const MODES = { cost: {}, quality: { mode: "quality" }, custom: { mode: "custom", autoFoldPct: 40, autoFoldForcePct: 55, autoFoldTargetPct: 20, protectedTailPct: 5 } };
const withCap = (page, cap) => readSettings({}, { ...page, autoFoldMaxTokens: cap });
const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 1, `${label}: ${actual} ≈ ${expected}`);
/** The lines in tokens, for one settings object and one route. */
function tokens(settings, r, fixed = 0) {
  const lines = foldLines(settings, r);
  return {
    fold: lines.autoFoldPct * r.window,
    force: lines.autoFoldForcePct * r.window,
    hard: hardLine(settings, r.window),
    hardPct: lines.forcePct * r.window,
    target: foldTarget(settings, r.window, fixed),
    tail: tailCapTokens(settings, r.window),
    lines,
  };
}

/** foldLines as shipped in 0.5.5 (5d48c2b), frozen: the cap off must match it exactly. */
function legacyFoldLines(settings, r) {
  const window = r.window;
  const official = officialLine(r);
  const officialPct = window > 0 ? official / window : 0;
  const limit = Math.max(CLAMP_MARGIN, officialPct - CLAMP_MARGIN);
  const clamp = (value) => (officialPct > 0 && value > limit ? limit : value);
  const autoFoldForcePct = clamp(settings.autoFoldForcePct);
  let autoFoldPct = clamp(settings.autoFoldPct);
  const clamped = autoFoldPct !== settings.autoFoldPct || autoFoldForcePct !== settings.autoFoldForcePct;
  const gap = autoFoldForcePct - autoFoldPct;
  const nudgeStage = !(gap <= 1e-9 || (clamped && gap < MIN_STAGE_GAP - 1e-9));
  if (!nudgeStage) autoFoldPct = autoFoldForcePct;
  return { autoFoldPct, autoFoldForcePct, official, officialPct, clamped, nudgeStage };
}

// ------------------------------------------------------------------ T1–T8: settings

test("T1 off: no cap, 0, empty, negative or junk give exactly the 0.5.5 lines, hard line, target and tail", () => {
  for (const [modeName, page] of Object.entries(MODES)) {
    for (const cap of [undefined, 0, "", -5, "abc", null]) {
      const settings = readSettings({}, cap === undefined ? page : { ...page, autoFoldMaxTokens: cap });
      assert.equal(settings.autoFoldMaxTokens, 0, `${modeName} cap=${cap}: off`);
      for (const [name, r] of Object.entries(ROUTES)) {
        const label = `${modeName} ${name} cap=${String(cap)}`;
        const lines = foldLines(settings, r);
        const legacy = legacyFoldLines(settings, r);
        for (const key of Object.keys(legacy)) assert.equal(lines[key], legacy[key], `${label}: ${key}`);
        assert.equal(lines.forcePct, settings.forcePct, `${label}: hard line`);
        assert.equal(lines.capped, false, `${label}: capped`);
        assert.equal(hardLine(settings, r.window), r.window * settings.forcePct, `${label}: hardLine`);
        assert.equal(foldTarget(settings, r.window, 30 * K), 30 * K + settings.autoFoldTargetPct * (r.window - 30 * K), `${label}: target`);
        assert.equal(tailCapTokens(settings, r.window), settings.protectedTailPct > 0 ? r.window * settings.protectedTailPct : 0, `${label}: tail`);
      }
    }
  }
  // The environment off switch too.
  assert.equal(readSettings({ STRATA_AUTO_FOLD_MAX_TOKENS: "0" }, { autoFoldMaxTokens: 200_000 }).autoFoldMaxTokens, 0);
  assert.equal(readSettings({ STRATA_AUTO_FOLD_MAX_TOKENS: "off" }, { autoFoldMaxTokens: 200_000 }).autoFoldMaxTokens, 0);
});

test("T2 one config, 1M and 200K: the 1M window converges under the cap, the 200K window keeps its percentage lines", () => {
  const settings = withCap({}, 200 * K);
  const big = tokens(settings, ROUTES["1M/32K"], 30 * K);
  near(big.fold, 200 * K, "1M fold");
  near(big.force, 240 * K, "1M force");
  near(big.hard, 260 * K, "1M hard");
  near(big.hardPct, 260 * K, "1M hard via foldLines");
  near(big.target, 132 * K, "1M target");
  near(big.tail, 40 * K, "1M tail");
  assert.deepEqual([big.lines.capped, big.lines.nudgeStage, big.lines.clamped], [true, true, false]);
  const off = readSettings({}, {});
  for (const name of ["200K/8K", "200K/32K"]) {
    const small = foldLines(settings, ROUTES[name]);
    const plain = foldLines(off, ROUTES[name]);
    assert.deepEqual(small, plain, `${name}: same as off`);
    assert.equal(hardLine(settings, 200 * K), 150 * K);
    assert.equal(foldTarget(settings, 200 * K, 30 * K), foldTarget(off, 200 * K, 30 * K));
    assert.equal(tailCapTokens(settings, 200 * K), 20 * K);
  }
  // The suggested value the page fills in.
  assert.equal(CAP.suggested, 180_000);
  const suggested = tokens(withCap({}, CAP.suggested), ROUTES["1M/32K"]);
  near(suggested.fold, 180 * K, "180K fold");
  near(suggested.force, 216 * K, "180K force");
  near(suggested.hard, 234 * K, "180K hard");
  near(suggested.target, 108 * K, "180K target, no fixed overhead");
});

test("T3 a cap above the percentage line does not apply; each line is compared on its own", () => {
  const off = readSettings({}, {});
  const high = withCap({}, 300 * K);
  assert.deepEqual(foldLines(high, ROUTES["200K/8K"]), foldLines(off, ROUTES["200K/8K"]));
  assert.equal(hardLine(high, 200 * K), 150 * K);
  const quality = tokens(withCap({ mode: "quality" }, 300 * K), ROUTES["1M/32K"]);
  near(quality.fold, 250 * K, "quality fold stays at 25%");
  near(quality.force, 350 * K, "quality force stays at 35%");
  near(quality.hard, 390 * K, "only the hard line is capped");
  assert.equal(quality.lines.capped, true);
  const cost = tokens(high, ROUTES["1M/32K"]);
  near(cost.fold, 300 * K, "cost fold");
  near(cost.force, 360 * K, "cost force");
});

test("T4 a cap below 64K: the page value and the environment both read as 64K", () => {
  assert.equal(CAP.minTokens, 64_000);
  assert.equal(withCap({}, 20_000).autoFoldMaxTokens, 64_000);
  assert.equal(withCap({}, 20_000).autoFoldMaxTokensRequested, 20_000);
  assert.equal(readSettings({ STRATA_AUTO_FOLD_MAX_TOKENS: "20000" }, {}).autoFoldMaxTokens, 64_000);
  assert.equal(withCap({}, 64_000).autoFoldMaxTokens, 64_000);
  assert.equal(withCap({}, 64_000).autoFoldMaxTokensRequested, 64_000);
  // The environment wins over the page.
  assert.equal(readSettings({ STRATA_AUTO_FOLD_MAX_TOKENS: "150000" }, { autoFoldMaxTokens: 200_000 }).autoFoldMaxTokens, 150_000);
  const lines = tokens(withCap({}, 20_000), ROUTES["1M/32K"], 30 * K);
  near(lines.fold, 64 * K, "floor fold");
  near(lines.target, 30 * K + 0.6 * 34 * K, "floor target over 30K of fixed overhead");
});

test("T5 order invariant: target < fold <= force <= hard, two stages whenever fold < force; a cap only lowers lines", () => {
  let seed = 7;
  const rand = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  for (let i = 0; i < 3000; i += 1) {
    const window = Math.round(32 * K + rand() * 1_968 * K);
    const r = route(window, Math.round(rand() * 0.4 * window));
    const page = [MODES.cost, MODES.quality, { mode: "custom", autoFoldPct: 20 + Math.floor(rand() * 40), autoFoldForcePct: 61 + Math.floor(rand() * 10), autoFoldTargetPct: 5 + Math.floor(rand() * 10) }][i % 3];
    const cap = rand() < 0.15 ? 0 : Math.round(64 * K + rand() * 1_936 * K);
    const settings = withCap(page, cap);
    const off = readSettings({}, page);
    const fixed = Math.round(rand() * 0.9 * Math.min(window * settings.autoFoldTargetPct, settings.autoFoldMaxTokens || Infinity));
    const label = `#${i} W=${window} max=${r.maxTokens} cap=${cap} ${page.mode || "cost"} fixed=${fixed}`;
    const on = tokens(settings, r, fixed);
    const was = tokens(off, r, fixed);
    assert.ok(on.fold <= on.force + 1e-6 && on.force <= on.hard + 1e-6, `${label}: fold ${on.fold} ≤ force ${on.force} ≤ hard ${on.hard}`);
    if (was.target < was.fold) assert.ok(on.target < on.fold, `${label}: target ${on.target} < fold ${on.fold}`);
    if (on.fold < on.force - 1e-6) assert.equal(on.lines.nudgeStage, true, `${label}: two stages`);
    for (const key of ["fold", "force", "hard", "target", "tail"]) assert.ok(on[key] <= was[key] + 1e-6, `${label}: ${key} only lowered`);
    near(on.hard, on.hardPct, `${label}: hardLine = foldLines().forcePct × window`);
  }
});

test("T6 272K: a cap up to 209K keeps the hard line under 272K; 210K does not (guards the ratios)", () => {
  for (const page of [MODES.cost, MODES.quality]) {
    assert.ok(hardLine(withCap(page, 209 * K), 1_000_000) < 272 * K);
    assert.ok(hardLine(withCap(page, 210 * K), 1_000_000) >= 272 * K);
  }
  assert.deepEqual([CAP.forceRatio, CAP.hardRatio, CAP.targetRatio, CAP.tailRatio], [1.2, 1.3, 0.6, 0.2]);
});

test("T6b the 150000 suggestion for models that charge more past 200K: force 180K, hard 195K, both under 200K", () => {
  for (const page of [MODES.cost, MODES.quality]) {
    const settings = withCap(page, 150 * K);
    const lines = foldLines(settings, ROUTES["1M/32K"]);
    near(lines.autoFoldForcePct * 1_000_000, 180 * K, "force");
    near(hardLine(settings, 1_000_000), 195 * K, "hard");
    assert.ok(hardLine(settings, 1_000_000) < 200 * K);
    assert.ok(lines.autoFoldForcePct * 1_000_000 < 200 * K);
  }
});

test("T7 nudge stage: the cap alone never drops it; the official-summary clamp still does", () => {
  const v4 = ROUTES["1M/384K"];
  assert.equal(foldLines(readSettings({}, {}), v4).nudgeStage, false, "off: 50% / 50% merged under DSH's summary line");
  const capped = tokens(withCap({}, 200 * K), v4);
  near(capped.fold, 200 * K, "V4 fold");
  near(capped.force, 240 * K, "V4 force");
  assert.deepEqual([capped.lines.nudgeStage, capped.lines.capped, capped.lines.clamped], [true, true, false], "the cap sets the lines, not the clamp");
  const small = foldLines(withCap({}, 200 * K), ROUTES["200K/32K"]);
  assert.deepEqual([small.nudgeStage, small.clamped, small.capped], [false, true, false]);
});

test("T8 with the clamp: 400K / 128K keeps the clamped fold and force lines; hard line and target are capped", () => {
  const lines = tokens(withCap({}, 200 * K), ROUTES["400K/128K"], 30 * K);
  const off = tokens(readSettings({}, {}), ROUTES["400K/128K"], 30 * K);
  near(lines.fold, off.fold, "fold = clamp");
  near(lines.force, off.force, "force = clamp");
  assert.ok(off.fold > 186 * K && off.fold < 187 * K);
  assert.equal(lines.lines.clamped, true);
  near(lines.hard, 260 * K, "hard");
  near(lines.target, 132 * K, "target");
  near(lines.tail, 40 * K, "tail");
});

// ------------------------------------------------------------------ T9–T13: the engine

function setup(cap, { mode } = {}) {
  const ctx = fakeContext();
  const engine = new Engine(ctx, {});
  const session = new FakeSession({ id: `s-${Math.random().toString(16).slice(2)}`, cwd: join(root, "work") });
  session.listeners.push((s, event) => {
    for (const fn of ctx.handlers.get("session/event") || []) fn(s, event);
  });
  const layer = engine.strataLayer;
  Object.assign(layer.settings, readSettings(process.env, mode ? { mode } : {}));
  // Toy sessions are a few tens of K tokens: set the cap directly (the 64K floor is read-time only).
  layer.settings.autoFoldMaxTokens = cap;
  return { ctx, engine, session, agent: fakeAgent(session), layer };
}

function conversation(session) {
  addUser(session, "Task one: migrate the config. Decision: keep PORT=8443.");
  for (let i = 0; i < 5; i += 1) addToolRound(session, { command: `cat conf/part${i}.yml`, output: filler(`part-${i}`, 6000) });
  addAssistantText(session, "Config migrated.");
  addUser(session, "Task two: tidy logs.");
  for (let i = 0; i < 4; i += 1) addToolRound(session, { command: `gzip ${i}.log`, output: filler(`gz-${i}`, 5000) });
  addAssistantText(session, "Logs compressed.");
  addUser(session, "Task three: write the release note.");
  for (let i = 0; i < 3; i += 1) addToolRound(session, { command: `cat notes/${i}.md`, output: filler(`note-${i}`, 600) });
}

/** A 1M window with the cap set so the context sits at `share` of the hard line (1.3C). */
function atHardShare(share, opts) {
  const s = setup(0, opts);
  conversation(s.session);
  s.layer.state(s.agent).window = 1_000_000;
  const total = s.layer.layout(s.session).totalTokens;
  s.layer.settings.autoFoldMaxTokens = Math.round(total / (CAP.hardRatio * share));
  return { ...s, total };
}

test("T9 the hard line follows the cap: above it the cost check is waived and the nudge says fold now; below it neither", async () => {
  const above = atHardShare(1.02);
  above.layer.settings.expectedRequests = 1;
  above.layer.settings.priceHit = 0.0001;
  assert.ok(above.layer.autoFold(above.agent).length >= 1);
  const landed = await above.layer.flush(above.agent);
  assert.ok(landed.landed.length >= 1, "above 1.3C the cost check is waived (the 75% line is 750K here)");
  const nudged = atHardShare(1.02);
  assert.match(nudged.layer.nudge(nudged.agent) || "", /please fold something now/);

  const below = atHardShare(0.95);
  below.layer.settings.expectedRequests = 1;
  below.layer.settings.priceHit = 0.0001;
  const ids = below.layer.autoFold(below.agent);
  assert.ok(ids.length >= 1, "above the force line (1.2C) it proposes");
  const kept = await below.layer.flush(below.agent);
  assert.deepEqual(kept.landed, [], "under the hard line the cost check still applies");
  const calm = atHardShare(0.95);
  assert.doesNotMatch(calm.layer.nudge(calm.agent) || "", /please fold something now/);
});

test("T10 mid-turn: quality mode digests before a step above 1.2C on a 1M window; cost mode never does", () => {
  for (const [mode, expected] of [["quality", true], ["cost", false]]) {
    const s = setup(0, { mode });
    conversation(s.session);
    s.layer.state(s.agent).window = 1_000_000;
    const total = s.layer.layout(s.session).totalTokens;
    s.layer.settings.autoFoldMaxTokens = Math.round(total / 1.25); // force line 1.2C sits just under the total
    const lines = s.layer.foldLines(s.agent);
    assert.ok(total >= lines.autoFoldForcePct * 1_000_000, `${mode}: above the capped force line`);
    if (expected) assert.ok(s.layer.autoFold(s.agent, { midTurn: true }).length >= 1, "quality: a mid-turn digest of earlier turns");
    assert.equal(s.layer.settings.midTurnFold, expected, `${mode}: mid-turn digests ${expected ? "on" : "off"}`);
  }
});

test("T11 target and protected tail: digests stop near fixed + 0.6 (C − fixed); the tail is capped at 0.2C; tail 0 stays uncapped", () => {
  const s = atHardShare(1.02);
  const cap = s.layer.settings.autoFoldMaxTokens;
  const layout = s.layer.layout(s.session);
  assert.equal(layout.tail.capTokens, Math.min(1_000_000 * 0.1, cap * 0.2), "tail cap 0.2C");
  const target = foldTarget(s.layer.settings, 1_000_000, layout.fixedTokens || 0);
  near(target, (layout.fixedTokens || 0) + 0.6 * (cap - (layout.fixedTokens || 0)), "target");
  assert.ok(s.layer.autoFold(s.agent).length >= 1);
  const need = s.layer.state(s.agent).pending.reduce((sum, fold) => sum + (fold.tokens - fold.foldTokens), 0);
  assert.ok(need >= (s.total - target) * 0.5, `folds toward the capped target: reclaims ${need} of ${s.total - target}`);
  assert.match(s.layer.status(s.agent), new RegExp(`target ~${Math.round(target / 1000)}(\\.\\d)?K`));
  s.layer.settings.protectedTailPct = 0;
  assert.equal(s.layer.layout(s.session).tail.capTokens, 0, "tail cap off stays off");
});

test("T12 after a model switch the capped lines follow the new window (1M → 200K → 1M)", async () => {
  const ctx = fakeContext();
  const models = { big: { window: 1_000_000, maxTokens: 8_000 }, small: { window: 200_000, maxTokens: 8_000 } };
  const calls = [];
  ctx.llm = { async resolveModelInfo(provider, model) { calls.push(model); return { context: { contextWindow: models[model].window }, defaultMaxTokens: models[model].maxTokens }; } };
  const engine = new Engine(ctx, {});
  const session = new FakeSession({ id: `s-${Math.random().toString(16).slice(2)}`, cwd: join(root, "work"), provider: "p", model: "big" });
  const agent = fakeAgent(session);
  const layer = engine.strataLayer;
  Object.assign(layer.settings, readSettings(process.env, {}));
  layer.settings.autoFoldMaxTokens = 200 * K;
  const linesAt = async () => {
    const window = await layer.resolveWindow(agent);
    const lines = layer.foldLines(agent);
    return [window, Math.round(lines.autoFoldPct * window / K), Math.round(lines.autoFoldForcePct * window / K), Math.round(lines.forcePct * window / K)];
  };
  assert.deepEqual(await linesAt(), [1_000_000, 200, 240, 260]);
  session.route = { ...session.route, model: "small" };
  assert.deepEqual(await linesAt(), [200_000, 100, 116, 150]);
  session.route = { ...session.route, model: "big" };
  assert.deepEqual(await linesAt(), [1_000_000, 200, 240, 260]);
  assert.deepEqual(calls, ["big", "small", "big"]);
});

test("T13 the settings page applies at once: setting the cap changes the next foldLines without a restart", () => {
  const sessionState = new Map();
  const layer = new StrataLayer({ config: {}, sessionState, stateFor(agent) { const key = agent.session.id; if (!sessionState.has(key)) sessionState.set(key, { key }); return sessionState.get(key); } });
  const agent = { session: { id: "t13", requestHeader: () => ({ config: { maxTokens: 8_000 } }) } };
  layer.state(agent).window = 1_000_000;
  try {
    S.setPageConfig({ autoFoldMaxTokens: 0 });
    near(layer.foldLines(agent).autoFoldPct * 1_000_000, 500 * K, "off");
    S.setPageConfig({ autoFoldMaxTokens: 180_000 });
    near(layer.foldLines(agent).autoFoldPct * 1_000_000, 180 * K, "on");
  } finally {
    S.setPageConfig(null);
  }
});

// ------------------------------------------------------------------ T15: strataBudget

test("T15 strataBudget.lines: forcePct is the capped hard line; keys and compat unchanged", () => {
  const sessionState = new Map();
  const engine = { config: { headroomTokens: 65536, thresholdRatio: 0.8 }, sessionState, stateFor(agent) { const key = agent.session.id; if (!sessionState.has(key)) sessionState.set(key, { key }); return sessionState.get(key); } };
  const settings = withCap({}, 200 * K);
  const layer = new StrataLayer(engine, settings);
  const agent = { session: { id: "t15", requestHeader: () => ({ config: { maxTokens: 8_000 } }) } };
  const state = engine.stateFor(agent);
  state.window = 1_000_000;
  state.liveAgent = agent;
  const budget = createBudget({ layers: () => [layer] }, settings);
  const lines = budget.lines(agent.session);
  assert.deepEqual(Object.keys(lines).sort(), ["autoFoldForcePct", "autoFoldPct", "clamped", "forcePct", "nudgeStage"]);
  assert.equal(budget.compat, 1);
  near(lines.autoFoldPct * 1_000_000, 200 * K, "fold");
  near(lines.forcePct * 1_000_000, 260 * K, "hard");
  const off = createBudget({ layers: () => [layer] }, readSettings({}, {}));
  assert.equal(off.lines({ id: "nobody" }).forcePct, 0.75);
});

// ------------------------------------------------------------------ T14: texts

test("T14 dock hover and /strata detail: capped lines read as tokens; off reads exactly as before", async () => {
  const { plainStatus } = await import("../lib/plain.js");
  const { recordUsage } = await import("../lib/activity.js");
  const { translator, runCommand } = await import("../lib/command.js");
  const zh = translator("zh-CN");
  const en = translator("en");
  const id = `t14-${Math.random().toString(16).slice(2)}`;
  recordUsage(id, { totalTokens: 39_000, window: 1_000_000, requests: 3, route: { maxTokens: 16_000 } });
  const off = plainStatus(id, zh, { settings: readSettings({}, {}) });
  assert.equal(off.hover.at(-1) === undefined ? "" : off.hover.find((line) => line.startsWith("下次")), "下次：可折叠内容每再多约 50.0K，提醒模型折叠一次；占用过了 50% 且有 2 次提醒没回应，或涨到 60%，就在轮末自动整理");
  const on = plainStatus(id, zh, { settings: withCap({}, 180_000) });
  assert.equal(on.hover.find((line) => line.startsWith("下次")), "下次：可折叠内容每再多约 50.0K，提醒模型折叠一次；占用过了 180.0K 且有 2 次提醒没回应，或涨到 216.0K，就在轮末自动整理");
  assert.match(plainStatus(id, en, { settings: withCap({}, 180_000) }).hover.find((line) => line.startsWith("Next")), /past 180\.0K .* at 216\.0K/);

  // /strata detail on a 1M session with the cap set directly on the layer.
  const s = setup(180_000);
  conversation(s.session);
  s.layer.state(s.agent).window = 1_000_000;
  const detailZh = runCommand(s.layer, s.agent, "detail", { language: "zh-CN" }).text;
  assert.match(detailZh, /轮末超过 180\.0K 且连续 2 次提醒没有回应，或超过 216\.0K 时/);
  assert.match(detailZh, /折叠上限 180\.0K 生效：硬强制线 234\.0K/);
  assert.match(detailZh, /或占用超过 234\.0K（强制线，兜底）/);
  const detailEn = runCommand(s.layer, s.agent, "detail", { language: "en" }).text;
  assert.match(detailEn, /token cap 180\.0K in effect: hard force line 234\.0K/);
  // Set but not applying on a 200K window; below the floor, said so.
  const small = setup(300_000);
  conversation(small.session);
  small.layer.state(small.agent).window = 200_000;
  assert.match(runCommand(small.layer, small.agent, "detail", { language: "zh-CN" }).text, /折叠上限 300\.0K 已设置，但这个窗口按百分比算出的线更低，没有生效/);
  const floor = setup(0);
  Object.assign(floor.layer.settings, withCap({}, 20_000));
  conversation(floor.session);
  floor.layer.state(floor.agent).window = 1_000_000;
  assert.match(runCommand(floor.layer, floor.agent, "detail", { language: "zh-CN" }).text, /填的上限 20\.0K 低于最小值，按 64\.0K 算/);
  // Off: no cap wording at all.
  const plain = setup(0);
  conversation(plain.session);
  plain.layer.state(plain.agent).window = 1_000_000;
  assert.doesNotMatch(runCommand(plain.layer, plain.agent, "detail", { language: "zh-CN" }).text, /折叠上限/);
  assert.match(runCommand(plain.layer, plain.agent, "detail", { language: "zh-CN" }).text, /或占用超过 75%（强制线，兜底）/);
});
