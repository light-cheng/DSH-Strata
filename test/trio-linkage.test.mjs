// Trio linkage (0.5.4): strataArchive v1, setImmediate strata/fold-landed with
// archiveRef/createdAt, and tail-only Slate promptTerms without breaking prefix cache.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { addAssistantText, addToolRound, addUser, fakeAgent, fakeContext, FakeSession, filler } from "./helpers/fake-dsh.mjs";

const root = mkdtempSync(join(tmpdir(), "strata-trio-"));
const defaultArchive = join(root, "archive-a");
process.env.DSH_HOME = join(root, "home");
process.env.STRATA_SHADOW_DIR = defaultArchive;
process.env.STRATA_MIN_BENEFIT_TOKENS = "500";
process.env.STRATA_MIN_BENEFIT_RATIO = "0.000001";

const { default: Gate } = await import("../gate.js");
const { default: Engine } = await import("../index.js");
const { formatArchiveRef, parseArchiveRef, redactArchiveText, recordCard, writeFold } = await import("../lib/archive.js");
const { ARCHIVE_SERVICE } = await import("../lib/archive-service.js");
const { captureToolResult, rawName } = await import("../raw.js");
const { setPageConfig } = await import("../lib/settings.js");
const { shadowFileBody } = await import("../shadow.js");
const tools = await import("../tools-plugin.js");

after(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  process.env.STRATA_SHADOW_DIR = defaultArchive;
  setPageConfig(null);
});

function gateContext(layers = [], extraServices = {}) {
  const provided = new Map();
  const store = {};
  for (const [idx, layer] of layers.entries()) {
    store[Symbol(`compaction-${idx}`)] = { name: "compaction", value: { strataLayer: layer } };
  }
  const ctx = fakeContext({
    services: {
      reflect: { provide() {}, store },
      provide(name, value) {
        provided.set(name, value);
      },
      ...extraServices,
    },
  });
  return { ctx, provided };
}

function buildLongSession(id = "trio-s1", cwd = join(root, "repo")) {
  const ctx = fakeContext({ contextWindow: 1_000_000 });
  const engine = new Engine(ctx, {});
  const session = new FakeSession({ id, cwd });
  session.listeners.push((s, event) => {
    for (const fn of ctx.handlers.get("session/event") || []) fn(s, event);
  });
  addUser(session, "Task one: build and test.");
  for (let i = 0; i < 6; i += 1) {
    addToolRound(session, {
      command: `npm test --shard=${i}`,
      output: `${filler(`shard-${i} PASS`, 6000)}`,
    });
  }
  addAssistantText(session, "All shards passed.");
  addUser(session, "Task two: docs.");
  for (let i = 0; i < 3; i += 1) {
    addToolRound(session, { command: `cat docs/${i}.md`, output: filler(`doc-${i}`, 800) });
  }
  addAssistantText(session, "Docs updated.");
  return { ctx, engine, session, agent: fakeAgent(session), layer: engine.strataLayer };
}

test("strataArchive v1: exists/get available, redaction, truncation, no paths or exit codes", async () => {
  const sid = "sess:123:abc";
  const engineCtx = fakeContext();
  const engine = new Engine(engineCtx, {});
  const dir = engine.ensureArchiveDir(sid);

  const secretHome = join(homedir(), "projects", "secret-repo", "app.js");
  const cutId = "cut-1734241862-a91c0001";
  writeFileSync(join(dir, `${cutId}.txt`), shadowFileBody(sid, `Read ${secretHome}\nAuthorization: Bearer tok_secret_123456\napi_key=sk-abc1234567890`), { mode: 0o600 });
  const raw = captureToolResult({
    dir,
    toolCallId: "call:tool:1",
    text: `Running in /Users/alice/work/repo\n/var/folders/xx/yy/tmp.log\npassword="hunter222"\n${"x".repeat(400)}`,
    name: "shell",
    pathLabel: "npm test",
    session: sid,
  });
  assert.equal(raw.ok, true);
  const rawStem = rawName("call:tool:1").replace(/\.txt$/, "");
  writeFold(dir, {
    id: "f1",
    tier: 1,
    session: sid,
    createdAt: "2026-12-15T10:00:00.000Z",
    start: 1,
    end: 4,
    range: "s00001-s00004",
    topic: "build test",
    summary: `Checked ${secretHome}`,
    seqs: [1, 2, 3, 4],
    tokens: 500,
    children: [{ kind: "card", id: cutId, seq: 2 }, { kind: "raw", id: "call:tool:1", role: "tool", seq: 3 }],
    cards: [{ id: cutId, seq: 2 }],
    tools: [{ toolCallId: "call:tool:1", name: "shell", label: "npm test" }],
    nodes: [{ seq: 1, ref: "s00001", role: "user", stratum: "raw", text: "Run tests" }],
  });

  const { ctx, provided } = gateContext([engine.strataLayer]);
  new Gate(ctx);
  const budget = provided.get("strataBudget");
  assert.equal(budget.version, 2);
  assert.equal(budget.compat, 1);
  const archive = provided.get(ARCHIVE_SERVICE);
  assert.equal(archive.version, 1);
  assert.equal(archive.compat, 1);

  const ref = formatArchiveRef(sid, cutId);
  assert.match(ref, /^strata:\/\/archive\/sess%3A123%3Aabc\/cut-/);
  const parsed = parseArchiveRef(ref);
  assert.deepEqual(parsed, { sessionId: sid, archiveId: cutId });

  assert.deepEqual(archive.exists(parsed.sessionId, parsed.archiveId), { ok: true, status: "available" });
  const cutRes = await archive.get(parsed.sessionId, parsed.archiveId);
  assert.equal(cutRes.ok, true);
  assert.equal(cutRes.status, "available");
  assert.equal(cutRes.kind, "card");
  assert.equal(cutRes.text.includes(homedir()), false);
  assert.equal(cutRes.text.includes("tok_secret_123456"), false);
  assert.equal(cutRes.text.includes("sk-abc1234567890"), false);
  assert.match(cutRes.text, /<home>[\\/]projects[\\/]secret-repo[\\/]app\.js/);
  assert.match(cutRes.text, /\[redacted\]/);
  assert.equal("path" in cutRes, false);
  assert.equal("dir" in cutRes, false);
  assert.equal("exitCode" in cutRes, false);

  const rawRes = await archive.get(sid, rawStem, { maxChars: 240 });
  assert.equal(rawRes.ok, true);
  assert.equal(rawRes.status, "available");
  assert.equal(rawRes.kind, "raw");
  assert.equal(rawRes.label, "npm test");
  assert.equal(rawRes.truncated, true);
  assert.equal(rawRes.text.includes("/Users/alice"), false);
  assert.equal(rawRes.text.includes("hunter222"), false);
  assert.equal("exitCode" in rawRes, false);

  const foldRes = await archive.get(sid, "f1");
  assert.equal(foldRes.ok, true);
  assert.equal(foldRes.status, "available");
  assert.equal(foldRes.kind, "fold");
  assert.equal(foldRes.partial, false);
  assert.match(foldRes.summary, /<home>[\\/]projects[\\/]secret-repo[\\/]app\.js/);
});

test("strataArchive v1: partial on fold, rotated on deleted child, missing on purged/invalid", async () => {
  const engineCtx = fakeContext();
  const engine = new Engine(engineCtx, {});
  const sid = "sess-rot-1";
  const dir = engine.ensureArchiveDir(sid);
  const cutId = "cut-1734241862-deadbeef";
  writeFileSync(join(dir, `${cutId}.txt`), shadowFileBody(sid, "card text"), { mode: 0o600 });
  recordCard(dir, cutId, { seqs: [2], toolCallIds: ["call-rot-1"] });
  writeFold(dir, {
    id: "f1",
    tier: 1,
    session: sid,
    createdAt: "2026-12-15T10:00:00.000Z",
    start: 1,
    end: 3,
    range: "s00001-s00003",
    topic: "rotated topic",
    summary: "Kept fold summary after rotation.",
    seqs: [1, 2, 3],
    tokens: 300,
    children: [{ kind: "card", id: cutId, seq: 2 }],
    cards: [{ id: cutId, seq: 2 }],
    tools: [],
    nodes: [{ seq: 1, ref: "s00001", role: "user", stratum: "raw", text: "Start" }],
  });
  // Simulate 128 MB rotation deleting the cut file while keeping fold-f1.json and cards.json.
  unlinkSync(join(dir, `${cutId}.txt`));

  const { ctx, provided } = gateContext([engine.strataLayer]);
  new Gate(ctx);
  const archive = provided.get(ARCHIVE_SERVICE);

  assert.deepEqual(archive.exists(sid, "f1"), { ok: true, status: "available" });
  const foldRes = await archive.get(sid, "f1");
  assert.equal(foldRes.ok, true);
  assert.equal(foldRes.status, "available");
  assert.equal(foldRes.partial, true);
  assert.match(foldRes.summary, /Kept fold summary/);

  assert.deepEqual(archive.exists(sid, cutId), { ok: false, status: "rotated" });
  const rotatedRes = await archive.get(sid, cutId);
  assert.equal(rotatedRes.ok, false);
  assert.equal(rotatedRes.status, "rotated");
  assert.equal(rotatedRes.foldId, "f1");
  assert.match(rotatedRes.summary, /Kept fold summary/);

  assert.deepEqual(archive.exists(sid, "official-foo"), { ok: false, status: "missing" });
  assert.equal((await archive.get(sid, "official-foo")).status, "missing");
  assert.deepEqual(archive.exists(sid, "official-1734241862-deadbeef"), { ok: false, status: "rotated" });
  for (const bad of ["../etc/passwd", "a/b", "a\\b", "sess%3A1", "cut-1-00000000", "f999"]) {
    assert.deepEqual(archive.exists(sid, bad), { ok: false, status: "missing" });
    const res = await archive.get(sid, bad);
    assert.equal(res.ok, false);
    assert.equal(res.status, "missing");
  }
  assert.deepEqual(archive.exists("bad/session", "f1"), { ok: false, status: "missing" });
  assert.equal((await archive.get("no-such-session", "f1")).status, "missing");
  assert.equal(parseArchiveRef("strata://archive/bad%ZZ/f1"), null);
  assert.equal(parseArchiveRef("strata://archive/../f1"), null);
});

test("strataArchive v1: checks session pinnedRoots before current settings archiveDir", async () => {
  const rootA = join(root, "pinned-a");
  const rootB = join(root, "switched-b");
  process.env.STRATA_SHADOW_DIR = rootA;
  const engineCtx = fakeContext();
  const engine = new Engine(engineCtx, {});
  const pinnedSid = "sess-pinned-a";
  const dirA = engine.ensureArchiveDir(pinnedSid);
  writeFold(dirA, {
    id: "f1",
    tier: 1,
    session: pinnedSid,
    createdAt: "2026-12-15T10:00:00.000Z",
    start: 1,
    end: 2,
    range: "s00001-s00002",
    topic: "from root A",
    summary: "Stored in pinned root A",
    seqs: [1, 2],
    tokens: 200,
    children: [],
    cards: [],
    tools: [],
    nodes: [],
  });

  // User switches archiveDir in settings to rootB mid-process.
  delete process.env.STRATA_SHADOW_DIR;
  setPageConfig({ archiveDir: rootB });
  const unpinnedSid = "sess-unpinned-b";
  const dirB = join(rootB, unpinnedSid);
  mkdirSync(dirB, { recursive: true });
  writeFold(dirB, {
    id: "f1",
    tier: 1,
    session: unpinnedSid,
    createdAt: "2026-12-15T10:05:00.000Z",
    start: 1,
    end: 2,
    range: "s00001-s00002",
    topic: "from root B",
    summary: "Stored in new root B",
    seqs: [1, 2],
    tokens: 200,
    children: [],
    cards: [],
    tools: [],
    nodes: [],
  });

  const { ctx, provided } = gateContext([engine.strataLayer]);
  new Gate(ctx, { archiveDir: rootB });
  const archive = provided.get(ARCHIVE_SERVICE);

  const resA = await archive.get(pinnedSid, "f1");
  assert.equal(resA.status, "available");
  assert.equal(resA.summary, "Stored in pinned root A");
  assert.equal(engine.pinnedArchiveDir(unpinnedSid), null, "reading unpinned session must not mutate pinnedRoots");

  const resB = await archive.get(unpinnedSid, "f1");
  assert.equal(resB.status, "available");
  assert.equal(resB.summary, "Stored in new root B");
  assert.equal(engine.pinnedArchiveDir(unpinnedSid), null);
});

test("strata/fold-landed: setImmediate after flushPending, archiveRef + createdAt, listener error isolation", async () => {
  const { ctx, engine, session, agent, layer } = buildLongSession("sess:fold:1");
  const received = [];
  ctx.emit = (name, payload) => {
    received.push([name, payload]);
    if (received.length === 1) throw new Error("boom in listener");
  };
  const run = layer.snapshot(agent).runs.sort((a, b) => b.tokens - a.tokens)[0];
  layer.propose(agent, `${run.startRef}–${run.endRef} build fix\nAll 6 shards passed.`);

  const flushRes = await layer.flush(agent);
  assert.deepEqual(flushRes.landed, ["f1"]);
  assert.equal(received.length, 0, "not emitted before setImmediate macrotask");

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(received.length, 1);
  const [evName, payload] = received[0];
  assert.equal(evName, "strata/fold-landed");
  assert.equal(payload.foldId, "f1");
  assert.equal(payload.auto, false);
  assert.equal(payload.archiveRef, formatArchiveRef("sess:fold:1", "f1"));
  assert.match(payload.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  const foldRecord = JSON.parse(readFileSync(join(engine.archiveDir("sess:fold:1"), "fold-f1.json"), "utf8"));
  assert.equal(payload.createdAt, foldRecord.createdAt);

  // Rejected / dropped fold must not emit strata/fold-landed.
  const beforeCount = received.length;
  layer.propose(agent, `${run.startRef}–${run.endRef} bogus\nx`);
  await layer.flush(agent, undefined, { only: ["f999"] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(received.length, beforeCount);
});

test("compress promptTerms: appended at nudge and strata_status tails, maxChars 800, prefix cache & autoFold untouched", async () => {
  let termsState = { terms: ["cursor pagination", "order (not receipt)"], rules: ["Keep offset for one release"], text: "" };
  let promptCalls = 0;
  const slateService = {
    version: 1,
    compat: 1,
    available: () => true,
    promptTerms(target) {
      promptCalls += 1;
      assert.equal(target.maxChars, 800);
      return termsState;
    },
  };

  const baseCtx = fakeContext({ contextWindow: 1_000_000, services: { slateContext: slateService } });
  const engine = new Engine(baseCtx, {});
  const registeredTools = new Map();
  const sections = [];
  const toolsCtx = fakeContext({
    services: {
      compaction: engine,
      slateContext: slateService,
      tools: { register(tool) { registeredTools.set(tool.name, tool); return () => {}; } },
      commands: { register() { return () => {}; } },
      systemPrompt: { section(s) { sections.push(s); return () => {}; } },
    },
  });
  tools.apply(toolsCtx);

  const session = new FakeSession({ id: "s-terms", cwd: join(root, "repo") });
  addUser(session, "process every file");
  for (let i = 0; i < 40; i += 1) addToolRound(session, { command: `step ${i}`, output: filler(`o${i}`, 6000), turn: 1 });
  const agent = fakeAgent(session);

  // Capture static prefix artifacts before Slate terms change.
  const guidanceBefore = sections[0].text;
  const compressBefore = JSON.stringify(registeredTools.get("compress"));

  // Check strata_status tail includes Slate terms & rules.
  const statusText = await registeredTools.get("strata_status").execute({}, { agent });
  assert.match(statusText, /\[Slate project terms & rules for compress\]/);
  assert.match(statusText, /Terms: cursor pagination, order \(not receipt\)/);
  assert.match(statusText, /Rules: Keep offset for one release/);

  // Update Slate terms to an overlong string and verify hard 800-char clamp + intact prefix messages.
  termsState = { text: `Terms: ${"A".repeat(1500)}` };
  const [preStep] = toolsCtx.handlers.get("agent/pre-step");
  const priorMsg = { role: "user", content: [{ type: "text", text: "keep me byte-identical" }] };
  const decision = { kind: "enter", messages: [priorMsg] };
  const out = await preStep({ agent, signal: new AbortController().signal, step: 41 }, async () => decision);
  assert.equal(out.messages[0], priorMsg, "existing prefix message reference untouched");
  assert.equal(out.messages.length, 2);
  const noticeText = out.messages[1].content[0].text;
  const marker = "[Slate project terms & rules for compress]\n";
  const appended = noticeText.slice(noticeText.indexOf(marker) + marker.length);
  assert.ok(appended.length <= 800, `expected <= 800 chars, got ${appended.length}`);
  assert.ok(appended.endsWith("…"));

  // Static system prompt & compress tool definition stay byte-for-byte identical.
  assert.equal(sections[0].text, guidanceBefore);
  assert.equal(JSON.stringify(registeredTools.get("compress")), compressBefore);

  // Model-free autoFold/digest never calls slateContext.promptTerms.
  const callsBeforeDigest = promptCalls;
  const runs = engine.strataLayer.snapshot(agent).runs;
  const digestWithSlate = engine.strataLayer.digest(session, runs[0]);
  assert.equal(promptCalls, callsBeforeDigest, "digest never reads slateContext");

  // Standalone degradation (no slateContext, incompatible compat, or throwing slateContext): same digest, no errors.
  const plainEngine = new Engine(fakeContext({ contextWindow: 1_000_000 }), {});
  const plainCtx = fakeContext({
    services: {
      compaction: plainEngine,
      slateContext: { version: 1, available: () => true, promptTerms() { throw new Error("slate down"); } },
      tools: { register() { return () => {}; } },
      commands: { register() { return () => {}; } },
      systemPrompt: { section() { return () => {}; } },
    },
  });
  tools.apply(plainCtx);
  const digestWithoutSlate = plainEngine.strataLayer.digest(session, runs[0]);
  assert.equal(digestWithSlate, digestWithoutSlate);
  assert.doesNotMatch(plainEngine.strataLayer.status(agent, { ctx: plainCtx }), /\[Slate project terms/);

  // Incompatible newer Slate (version 2, compat 2) must fall back to standalone via checkContract;
  // compatible newer Slate (version 2, compat 1) keeps linking.
  const incompatCtx = fakeContext({
    services: {
      slateContext: { version: 2, compat: 2, available: () => true, promptTerms: () => ({ text: "SHOULD_NOT_APPEAR" }) },
    },
  });
  assert.doesNotMatch(plainEngine.strataLayer.status(agent, { ctx: incompatCtx }), /SHOULD_NOT_APPEAR/);
  const compatCtx = fakeContext({
    services: {
      slateContext: { version: 2, compat: 1, available: () => true, promptTerms: () => ({ text: "COMPAT_V2_OK" }) },
    },
  });
  assert.match(plainEngine.strataLayer.status(agent, { ctx: compatCtx }), /COMPAT_V2_OK/);

  // Path and token redaction regression assertions.
  const redacted = redactArchiveText([
    'token="abcdef123456"',
    "ghp_1234567890abcdef",
    "github_pat_11ABCDEF0123456789",
    "npm_1234567890abcdef",
    "hf_1234567890abcdef",
    "sk_live_1234567890abcdef",
    "GH_TOKEN=my_secret_value_123",
    "NPM_TOKEN=other_secret_123",
    "OPENAI_API_KEY=custom_key_12345",
    "/private/var/folders/xx/yy/tmp.log",
    "/private/tmp/build-123.log",
    "C:/Users/alice/work/app.js",
  ].join("\n"));
  for (const leaked of ["abcdef123456", "ghp_", "github_pat_", "npm_", "hf_", "sk_live_", "my_secret_value_123", "other_secret_123", "custom_key_12345", "/private", "alice"]) {
    assert.equal(redacted.includes(leaked), false, `expected ${leaked} to be redacted in:\n${redacted}`);
  }
  assert.match(redacted, /GH_TOKEN=\[redacted\]/);
  assert.match(redacted, /NPM_TOKEN=\[redacted\]/);
  assert.match(redacted, /OPENAI_API_KEY=\[redacted\]/);
  assert.match(redacted, /<tmp>\n<tmp>/);
  assert.match(redacted, /^<home>\/work\/app\.js$/m);
});
