// Folds and archives under stops, refusals and slow archives: a stopped turn
// keeps its unlanded folds and counts the landed ones, a refused fold or card
// leaves no archive file behind, cleanup never takes a session this process
// still has, search reads only what changed, and a full restore says when a
// tool original is missing. Throwaway archives only.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { addAssistantText, addToolRound, addUser, fakeAgent, fakeContext, FakeSession, filler } from "./helpers/fake-dsh.mjs";

const root = mkdtempSync(join(tmpdir(), "strata-robust-"));
process.env.STRATA_SHADOW_DIR = join(root, "archive");
process.env.STRATA_MIN_BENEFIT_TOKENS = "500";
process.env.STRATA_MIN_BENEFIT_RATIO = "0.000001";
process.env.STRATA_EXPECTED_REQUESTS = "200";
const { default: Engine } = await import("../index.js");
const { endedArchives, listDocumentFiles, readArchiveText, readDocumentFile } = await import("../lib/archive.js");
const { archiveUpkeep } = await import("../gate.js");
const { rotateShadow, shadowFileBody } = await import("../shadow.js");
const { LiveIndex, searchIndex } = await import("../lib/search.js");
const { rawName } = await import("../raw.js");
after(() => rmSync(root, { recursive: true, force: true }));

function setup() {
  const ctx = fakeContext();
  const engine = new Engine(ctx, {});
  const session = new FakeSession({ id: `s-${Math.random().toString(16).slice(2)}`, cwd: join(root, "work") });
  session.listeners.push((s, event) => {
    for (const fn of ctx.handlers.get("session/event") || []) fn(s, event);
  });
  return { ctx, engine, session, agent: fakeAgent(session), layer: engine.strataLayer };
}

/** Two finished tasks (one foldable run s00001–s00020) and a current one. */
function twoTasks(session) {
  const ids = [];
  for (const label of ["a", "b"]) {
    addUser(session, `${label}: task`);
    for (let i = 0; i < 4; i += 1) ids.push(addToolRound(session, { command: `run ${label}${i}`, output: filler(`${label}-${i} TOKEN_${label}${i}`, 5000) }));
    addAssistantText(session, `${label} done`);
  }
  addUser(session, "now");
  for (let i = 0; i < 3; i += 1) addToolRound(session, { command: `n${i}`, output: "ok" });
  addAssistantText(session, "ok");
  return ids;
}

function foldFiles(layer, agent) {
  return readdirSync(layer.dir(agent)).filter((name) => /^fold-f\d+\.json$/.test(name)).sort();
}

test("a turn stopped mid-batch keeps the unlanded fold pending and counts the landed one", async () => {
  const { session, agent, layer } = setup();
  twoTasks(session);
  assert.match(layer.propose(agent, "s00001–s00010 task a\nTask a ran four steps."), /pending T1 fold f1/);
  assert.match(layer.propose(agent, "s00011–s00020 task b\nTask b ran four steps."), /pending T1 fold f2/);
  const stop = new AbortController();
  const original = layer.commitFold.bind(layer);
  layer.commitFold = async (...args) => {
    await original(...args);
    stop.abort();
  };
  const baselineBefore = layer.state(agent).baseline;
  await assert.rejects(layer.flush(agent, stop.signal, { force: true }));
  const state = layer.state(agent);
  assert.deepEqual(state.pending.map((fold) => fold.id), ["f1"], "the fold the stop did not reach stays pending");
  assert.ok(layer.layout(session).rows.some((row) => row.stratum === "fold" && row.id === "f2"), "f2 landed");
  assert.notEqual(state.baseline, baselineBefore, "the landed fold is accounted for");
  assert.ok(state.changes.some((change) => change.layer === "L2" && change.id === "f2"));
  assert.deepEqual(foldFiles(layer, agent), ["fold-f2.json"], "the pending fold left no record behind");
  layer.commitFold = original;
  const result = await layer.flush(agent, new AbortController().signal, { force: true });
  assert.deepEqual(result.landed, ["f1"]);
  assert.deepEqual(foldFiles(layer, agent), ["fold-f1.json", "fold-f2.json"]);
});

test("a fold refused or stopped after its record was written leaves no record behind", async () => {
  const { ctx, session, agent, layer } = setup();
  twoTasks(session);
  layer.propose(agent, "s00001–s00020 both tasks\nBoth tasks ran.");
  const fold = layer.state(agent).pending[0];
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(layer.commitFold(agent, fold, layer.layout(session), stop.signal));
  assert.deepEqual(foldFiles(layer, agent), []);
  const estimate = ctx.tokenMeter.estimateMessage;
  ctx.tokenMeter.estimateMessage = () => 10_000_000;
  try {
    await assert.rejects(layer.commitFold(agent, fold, layer.layout(session), new AbortController().signal), /not smaller than its range/);
  } finally {
    ctx.tokenMeter.estimateMessage = estimate;
  }
  assert.deepEqual(foldFiles(layer, agent), []);
  assert.match(layer.search(agent, { query: "both tasks" }), /No archived context matches|raw tool output/);
  assert.doesNotMatch(layer.search(agent, { query: "both tasks" }), /T1 fold/);
});

test("a card the size check refuses leaves no cut file behind", async () => {
  const { ctx, engine, session, agent, layer } = setup();
  addUser(session, "Run the test suite.");
  for (let i = 0; i < 8; i += 1) addToolRound(session, { command: `npm test -- shard ${i}`, output: `${filler(`shard-${i}`, 12000)}\nMARKER_${i}` });
  addAssistantText(session, "All shards pass.");
  // The card passes the size check before it is written, then the landing
  // check (after summarize wrote the cut file) refuses it.
  const estimate = ctx.tokenMeter.estimateMessage;
  const summarize = engine.summarize.bind(engine);
  let summarized = false;
  engine.summarize = async (...args) => {
    const result = await summarize(...args);
    summarized = true;
    return result;
  };
  ctx.tokenMeter.estimateMessage = (message) => (summarized ? 10_000_000 : estimate(message));
  try {
    await engine.finishTurn(agent);
  } finally {
    ctx.tokenMeter.estimateMessage = estimate;
    engine.summarize = summarize;
  }
  assert.ok(summarized, "the cut reached summarize");
  assert.ok(!layer.layout(session).rows.some((row) => row.stratum === "card"), "no card landed");
  assert.ok(ctx.logs.some((line) => /cut rejected/.test(line)), ctx.logs.join("\n"));
  const cuts = readdirSync(layer.dir(agent)).filter((name) => name.startsWith("cut-"));
  assert.deepEqual(cuts, []);
});

test("archive upkeep never deletes a session this process owns, however long it was idle", () => {
  const archive = join(root, "upkeep");
  const mine = join(archive, "session-idle");
  const gone = join(archive, "session-gone");
  for (const [dir, owner] of [[mine, process.pid], [gone, 999_999_999]]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "owner"), String(owner));
    const file = join(dir, "cut-1-aaaaaaaa.txt");
    writeFileSync(file, shadowFileBody(dir, "old"));
    utimesSync(file, 1, 1);
  }
  const old = Date.now() + 30 * 24 * 3600 * 1000;
  assert.deepEqual(endedArchives(archive, { olderThanMs: 1, now: old, keepOwnedHere: true }).map((row) => row.key), ["session-gone"]);
  assert.deepEqual(endedArchives(archive, { olderThanMs: 1, now: old }).map((row) => row.key).sort(), ["session-gone", "session-idle"], "purge ended passes its open sessions instead");
  const result = archiveUpkeep({ archiveDir: archive, archiveKeepDays: 1, archiveMaxMB: 0 }, undefined, old, { workspaceRegistry: { archivedSessionIds: [] } });
  assert.equal(result.removed.sessions, 1);
  assert.equal(existsSync(join(mine, "cut-1-aaaaaaaa.txt")), true);
  assert.equal(existsSync(join(gone, "cut-1-aaaaaaaa.txt")), false);
});

test("rotation counts a session whose owner exists but cannot be signalled (EPERM) as live", () => {
  const dir = join(root, "eperm");
  const other = join(dir, "session-other");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "owner"), "1");
  const file = join(other, "cut-1-aaaaaaaa.txt");
  writeFileSync(file, shadowFileBody("session-other", "x".repeat(900)));
  const realKill = process.kill;
  process.kill = (pid, signal) => {
    if (pid === 1 && signal === 0) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    return realKill.call(process, pid, signal);
  };
  try {
    rotateShadow({ dir, incomingBytes: 200, protectPath: join(dir, "session-mine", "cut-2-bbbbbbbb.txt"), sessionKey: "session-mine", cap: 1000 });
  } finally {
    process.kill = realKill;
  }
  assert.equal(existsSync(file), true);
});

test("search reads only files that are new or changed since the last search", () => {
  const dir = join(root, "search", "session-s");
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 5; i += 1) writeFileSync(join(dir, `cut-${i}-aaaaaaa${i}.txt`), shadowFileBody("session-s", `item ${i} alpha${i}`));
  const index = new LiveIndex();
  let reads = 0;
  const read = (file) => {
    reads += 1;
    return readDocumentFile(dir, file);
  };
  index.sync(listDocumentFiles(dir), read);
  assert.equal(reads, 5);
  assert.equal(searchIndex(index.view(), "alpha3")[0].id, "cut-3-aaaaaaa3");
  reads = 0;
  index.sync(listDocumentFiles(dir), read);
  assert.equal(reads, 0, "nothing changed, nothing read");
  writeFileSync(join(dir, "cut-9-bbbbbbbb.txt"), shadowFileBody("session-s", "item 9 omega"));
  appendFileSync(join(dir, "cut-1-aaaaaaa1.txt"), " beta");
  rmSync(join(dir, "cut-0-aaaaaaa0.txt"));
  index.sync(listDocumentFiles(dir), read);
  assert.equal(reads, 2, "one new file and one changed file");
  assert.equal(index.size, 5);
  assert.equal(searchIndex(index.view(), "omega")[0].id, "cut-9-bbbbbbbb");
  assert.equal(searchIndex(index.view(), "beta")[0].id, "cut-1-aaaaaaa1");
  assert.deepEqual(searchIndex(index.view(), "alpha0"), [], "a removed file leaves the index");
});

test("a tool original that fails its checksum is not served as the original, and full restore says so", async () => {
  const { engine, session, agent, layer } = setup();
  const ids = twoTasks(session);
  layer.propose(agent, "s00001–s00020 both tasks\nBoth tasks ran.");
  await engine.finishTurn(agent);
  const dir = layer.dir(agent);
  const raw = join(dir, rawName(ids[1]));
  assert.equal(readArchiveText(dir, ids[1]).ok, true);
  appendFileSync(raw, " tampered");
  const read = readArchiveText(dir, ids[1]);
  assert.equal(read.ok, false);
  assert.match(read.reason, /does not match its checksum/);
  const full = layer.decompress(agent, { id: "f1", full: true });
  assert.match(full, new RegExp(`\\[tool ${ids[0]} original\\]`));
  assert.match(full, new RegExp(`\\[tool ${ids[1]}\\] original unavailable: .*checksum.*may be pruned`));
  rmSync(`${raw}.meta.json`);
  assert.match(readArchiveText(dir, ids[1]).reason, /no checksum record/);
});
