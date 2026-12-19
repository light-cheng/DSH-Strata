// Issue #27: switching a session from one preset to another (ptc → ops-ptc)
// keeps its Strata record. Each preset mounts its own engine; the archive
// directory is keyed by session id only, so the second engine reads the cards,
// folds and cut/raw files the first one wrote and keeps numbering after them.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { addAssistantText, addToolRound, addUser, fakeAgent, fakeContext, FakeSession, filler } from "./helpers/fake-dsh.mjs";

const root = mkdtempSync(join(tmpdir(), "strata-switch-"));
process.env.STRATA_SHADOW_DIR = join(root, "archive");
process.env.STRATA_MIN_BENEFIT_TOKENS = "500";
process.env.STRATA_MIN_BENEFIT_RATIO = "0.000001";
process.env.STRATA_EXPECTED_REQUESTS = "200";
const { default: Engine } = await import("../index.js");
const { listFolds, readCardIndex, resolveSafeSessionDir } = await import("../lib/archive.js");
const { stratumOf } = await import("../lib/stratum.js");
after(() => rmSync(root, { recursive: true, force: true }));

/** One preset's engine on the shared session, as DSH mounts one per preset. */
function mount(session) {
  const ctx = fakeContext();
  const engine = new Engine(ctx, {});
  session.listeners.push((s, event) => {
    for (const fn of ctx.handlers.get("session/event") || []) fn(s, event);
  });
  return { engine, layer: engine.strataLayer, agent: fakeAgent(session) };
}

function task(session, label, rounds = 8) {
  addUser(session, `Task ${label}: run the suite.`);
  for (let i = 0; i < rounds; i += 1) addToolRound(session, { command: `npm test -- ${label} ${i}`, output: `${filler(`${label}-${i} PASS MARK_${label}_${i}`, 12000)}\n[exit code: 0]` });
  addAssistantText(session, `${label} done.`);
}

const strata = (session, kind) => session.surface.nodes.filter((seq) => stratumOf(session.eventAt(seq)).stratum === kind);

test("ptc → ops-ptc on one session: the second engine reads and extends the first one's archive", async () => {
  const session = new FakeSession({ id: "7efc8c3a-464d-419b-a0f5-7aeb28d346f2", cwd: join(root, "work") });

  // Under ptc: cards at turn end, then a fold.
  const ptc = mount(session);
  task(session, "alpha");
  await ptc.engine.finishTurn(ptc.agent);
  const dir = ptc.engine.archiveDir(session.id);
  assert.equal(dir, resolveSafeSessionDir(process.env.STRATA_SHADOW_DIR, session.id), "the directory is the session id's");
  const firstCards = Object.keys(readCardIndex(dir));
  assert.ok(firstCards.length > 0, "ptc wrote cards");
  const cutFiles = readdirSync(dir).filter((name) => /^cut-/.test(name));
  assert.ok(cutFiles.length > 0, "ptc archived the cut spans");
  task(session, "beta", 6);
  await ptc.engine.finishTurn(ptc.agent);
  const run = ptc.layer.snapshot(ptc.agent).runs.sort((a, b) => b.tokens - a.tokens)[0];
  assert.ok(run, "there is a foldable run");
  assert.match(ptc.layer.propose(ptc.agent, `${run.startRef}–${run.endRef} alpha suite\nRan the alpha suite; every shard passed.`), /pending T1 fold f1/);
  await ptc.engine.finishTurn(ptc.agent);
  assert.ok(existsSync(join(dir, "fold-f1.json")));
  const surfaceCards = strata(session, "card").length;
  const surfaceFolds = strata(session, "fold").length;
  assert.equal(surfaceFolds, 1);
  const rawBefore = readdirSync(dir).filter((name) => /^raw-/.test(name)).sort();
  const cardsBefore = readFileSync(join(dir, "cards.json"), "utf8");
  const foldBefore = readFileSync(join(dir, "fold-f1.json"), "utf8");

  // agent-preset/selected: ops-ptc. DSH mounts the ops-ptc preset's engine.
  session.append("agent-preset/selected", { agentPreset: "ops-ptc" });
  const ops = mount(session);
  assert.equal(ops.engine.archiveDir(session.id), dir, "same directory under the new preset");

  // Nothing was cleared or rewritten by the switch.
  assert.equal(readFileSync(join(dir, "cards.json"), "utf8"), cardsBefore);
  assert.equal(readFileSync(join(dir, "fold-f1.json"), "utf8"), foldBefore);
  assert.deepEqual(readdirSync(dir).filter((name) => /^raw-/.test(name)).sort(), rawBefore);
  assert.deepEqual(listFolds(dir).map((fold) => fold.id), ["f1"]);

  // The new engine sees and restores what ptc folded and cut.
  const layout = ops.layer.layout(session).rows;
  assert.equal(layout.filter((row) => row.stratum === "fold").length, surfaceFolds);
  assert.equal(layout.filter((row) => row.stratum === "card").length, surfaceCards);
  assert.match(ops.layer.decompress(ops.agent, { id: "f1", full: true }), /MARK_alpha_\d/);
  assert.match(ops.layer.decompress(ops.agent, { id: cutFiles[0].replace(/\.txt$/, "") }), /PASS/);

  // And it keeps going: new cards add to the index, the next fold is f2.
  task(session, "gamma");
  await ops.engine.finishTurn(ops.agent);
  const afterCards = Object.keys(readCardIndex(dir));
  for (const id of firstCards) assert.ok(afterCards.includes(id), `card ${id} kept`);
  assert.ok(afterCards.length > firstCards.length, "ops-ptc added cards");
  const next = ops.layer.snapshot(ops.agent).runs.sort((a, b) => b.tokens - a.tokens)[0];
  assert.ok(next, "there is another foldable run");
  assert.match(ops.layer.propose(ops.agent, `${next.startRef}–${next.endRef} later work\nMore suites ran and passed.`), /pending T\d fold f2/);
  await ops.engine.finishTurn(ops.agent);
  assert.deepEqual(listFolds(dir).map((fold) => fold.id).sort(), ["f1", "f2"]);
  assert.equal(readFileSync(join(dir, "fold-f1.json"), "utf8"), foldBefore, "f1 is not overwritten");
});
