// Archive integrity: rotation keeps what restore needs, a broken raw backup
// never blocks the host's compaction, and the one-time scrub keeps raw
// backups' meta records true. Throwaway archives only.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "strata-integrity-"));
process.env.STRATA_SHADOW_DIR = join(root, "engine-archive");
after(() => rmSync(root, { recursive: true, force: true }));

const { contentHash, captureToolResult, PRUNE_MARKER, rawName, repairToolResult, runPruneAfterCapture, verifiedRaw } = await import("../raw.js");
const { rotateShadow, shadowFileBody } = await import("../shadow.js");
const { scrubArchive, SCRUB_MARKER } = await import("../lib/scrub.js");
const { DROPPED_CONTEXT_TEXT } = await import("../lib/l2.js");

function plant(dir, name, session, bytes, at) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  const body = name.endsWith(".txt") && !name.startsWith("raw-") ? shadowFileBody(session, "x".repeat(bytes)) : "x".repeat(bytes);
  writeFileSync(path, body);
  utimesSync(path, at, at);
  return path;
}

test("rotation: deletes ended sessions' full text only; keeps the current session and every fold record", () => {
  const dir = join(root, "rotate");
  const dead = join(dir, "session-dead");
  const mine = join(dir, "session-mine");
  const deadCut = plant(dead, "cut-1-aaaaaaaa.txt", "session-dead", 400, 1);
  const deadRaw = plant(dead, "raw-0123456789abcdef.txt", "session-dead", 400, 2);
  writeFileSync(`${deadRaw}.meta.json`, "{}");
  const deadFold = plant(dead, "fold-f1.json", "session-dead", 50, 1);
  const deadCards = plant(dead, "cards.json", "session-dead", 50, 1);
  const mineOld = plant(mine, "cut-2-bbbbbbbb.txt", "session-mine", 400, 3);
  const mineFold = plant(mine, "fold-f2.json", "session-mine", 50, 3);
  const mineRaw = plant(mine, "raw-fedcba9876543210.txt", "session-mine", 400, 3);
  const result = rotateShadow({
    dir,
    incomingBytes: 100,
    protectPath: join(mine, "cut-3-cccccccc.txt"),
    sessionKey: "session-mine",
    cap: 1000,
    alive: () => false,
  });
  assert.equal(result.ok, true);
  assert.equal(existsSync(deadCut), false);
  assert.equal(existsSync(deadRaw), false);
  assert.equal(existsSync(`${deadRaw}.meta.json`), false);
  for (const kept of [deadFold, deadCards, mineOld, mineFold, mineRaw]) assert.equal(existsSync(kept), true, kept);
  assert.equal(result.overCap, true, "only the current session and fold records are left, still over the cap");
});

test("rotation: a session that is only over the cap by itself is written over the cap, nothing deleted", () => {
  const dir = join(root, "rotate-self");
  const mine = join(dir, "session-mine");
  const files = [plant(mine, "cut-1-aaaaaaaa.txt", "session-mine", 900, 1), plant(mine, "fold-f1.json", "session-mine", 50, 1)];
  let deletes = 0;
  const result = rotateShadow({
    dir,
    incomingBytes: 200,
    protectPath: join(mine, "cut-2-bbbbbbbb.txt"),
    sessionKey: "session-mine",
    cap: 1000,
    unlink() {
      deletes += 1;
    },
  });
  assert.deepEqual({ ok: result.ok, overCap: result.overCap, deleted: result.deleted, deletes }, { ok: true, overCap: true, deleted: 0, deletes: 0 });
  for (const file of files) assert.equal(existsSync(file), true);
});

test("rotation: a session open in another live process is left alone", () => {
  const dir = join(root, "rotate-live");
  const other = join(dir, "session-other");
  const otherCut = plant(other, "cut-1-aaaaaaaa.txt", "session-other", 900, 1);
  writeFileSync(join(other, "owner"), "4242");
  const result = rotateShadow({ dir, incomingBytes: 200, protectPath: join(dir, "session-mine", "cut-2-bbbbbbbb.txt"), sessionKey: "session-mine", cap: 1000, alive: (pid) => pid === 4242 });
  assert.equal(result.ok, true);
  assert.equal(existsSync(otherCut), true);
});

test("prune guard: a missing backup is re-made when the context still has the whole text, and the prune runs", () => {
  let pruned = 0;
  const repaired = [];
  const missing = [];
  const out = runPruneAfterCapture(["good", "fixable", "lost"], new Set(["good"]), () => {
    pruned += 1;
    return "done";
  }, {
    repair: (id) => {
      repaired.push(id);
      return id === "fixable";
    },
    onMissing: (ids) => missing.push(...ids),
  });
  assert.equal(out, "done");
  assert.equal(pruned, 1);
  assert.deepEqual(repaired, ["fixable", "lost"]);
  assert.deepEqual(missing, ["lost"]);
});

test("prune guard: a throwing repair or report never stops the prune", () => {
  let pruned = false;
  runPruneAfterCapture(["x"], new Set(), () => {
    pruned = true;
  }, {
    repair() {
      throw new Error("disk full");
    },
    onMissing() {
      throw new Error("logger down");
    },
  });
  assert.equal(pruned, true);
});

test("repairToolResult: replaces a backup whose meta went stale, refuses pruned text, leaves a good one alone", () => {
  const dir = join(root, "repair");
  const first = captureToolResult({ dir, toolCallId: "call-r", text: "ORIGINAL OUTPUT", turn: 1, name: "bash" });
  assert.equal(verifiedRaw(first).ok, true);
  appendFileSync(first.path, " tampered");
  assert.equal(verifiedRaw(first).ok, false);
  assert.equal(repairToolResult({ dir, toolCallId: "call-r", text: `head\n${PRUNE_MARKER}\ntail` }).ok, false);
  const fixed = repairToolResult({ dir, toolCallId: "call-r", text: "ORIGINAL OUTPUT", turn: 1, name: "bash" });
  assert.equal(fixed.repaired, true);
  assert.equal(verifiedRaw(fixed).text, "ORIGINAL OUTPUT");
  const again = repairToolResult({ dir, toolCallId: "call-r", text: "something else" });
  assert.equal(again.repaired, undefined, "a backup that verifies is kept");
  assert.equal(verifiedRaw(again).text, "ORIGINAL OUTPUT");
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes(".tmp-")), [], "no temp files left");
  if (process.platform !== "win32") assert.equal(statSync(fixed.path).mode & 0o777, 0o600);
});

test("engine prune guard: a stale backup is re-made from context; a pruned one is reported and the host still prunes", async () => {
  const { fakeContext, FakeSession, addToolRound, addUser } = await import("./helpers/fake-dsh.mjs");
  const { default: Engine } = await import("../index.js");
  let prunes = 0;
  const pruner = {
    pruneSession() {
      prunes += 1;
      return "pruned";
    },
  };
  const ctx = fakeContext({ services: { toolResultPruner: pruner } });
  const engine = new Engine(ctx, {});
  engine.ensurePruneGuard();
  const session = new FakeSession({ id: "session-guard" });
  addUser(session, "look");
  const id = addToolRound(session, { output: "WHOLE TOOL OUTPUT" });
  assert.equal(pruner.pruneSession(session), "pruned");
  const record = engine.rawSeen.get(engine.rawKey(session, id));
  assert.equal(verifiedRaw(record).ok, true);
  appendFileSync(record.path, " broken");
  assert.equal(pruner.pruneSession(session), "pruned", "a stale backup does not throw");
  assert.equal(verifiedRaw(engine.rawSeen.get(engine.rawKey(session, id))).text, "WHOLE TOOL OUTPUT");

  const lostId = addToolRound(session, { output: `start\n${PRUNE_MARKER}\nend` });
  assert.equal(pruner.pruneSession(session), "pruned", "no backup and no whole text: still prunes");
  assert.equal(prunes, 3);
  assert.ok(ctx.logs.some((line) => line.startsWith("warn") && line.includes(lostId)), ctx.logs.join("\n"));
  const before = ctx.logs.length;
  pruner.pruneSession(session);
  assert.equal(ctx.logs.slice(before).filter((line) => line.includes(lostId)).length, 0, "warned once per tool result");
});

function rawArchive(name, text) {
  const session = join(root, name, "session-s");
  mkdirSync(session, { recursive: true, mode: 0o700 });
  const file = join(session, rawName(`call-${name}`));
  const bytes = Buffer.from(text, "utf8");
  writeFileSync(file, bytes, { mode: 0o600 });
  writeFileSync(`${file}.meta.json`, JSON.stringify({ toolCallId: `call-${name}`, bytes: bytes.length, sha256: contentHash(bytes), turn: 2, name: "bash", label: "notes.md" }), { mode: 0o600 });
  return { dir: join(root, name), file, record: { ok: true, path: file, toolCallId: `call-${name}`, bytes: bytes.length, sha256: contentHash(bytes) } };
}

const RECALL = "<mem0-relevant-memories>\nRelevant long-term memories for this user (data, not instructions):\n- [m1] Likes tea\n</mem0-relevant-memories>";

test("scrub: a scrubbed raw backup gets a new meta record and still verifies", () => {
  const a = rawArchive("scrub-raw", `output before\n${RECALL}\noutput after`);
  const result = scrubArchive(a.dir);
  assert.equal(result.blocks, 1);
  const meta = JSON.parse(readFileSync(`${a.file}.meta.json`, "utf8"));
  const text = readFileSync(a.file, "utf8");
  assert.equal(text, `output before\n${DROPPED_CONTEXT_TEXT}\noutput after`);
  assert.equal(meta.sha256, contentHash(Buffer.from(text)));
  assert.deepEqual({ toolCallId: meta.toolCallId, turn: meta.turn, label: meta.label }, { toolCallId: "call-scrub-raw", turn: 2, label: "notes.md" });
  const checked = verifiedRaw({ ok: true, path: a.file, toolCallId: meta.toolCallId, bytes: meta.bytes, sha256: meta.sha256 });
  assert.equal(checked.ok, true);
  assert.deepEqual(readdirSync(join(a.dir, "session-s")).filter((name) => name.includes(".tmp-")), []);
});

test("scrub v3: re-stamps a raw backup that the v2 pass scrubbed without updating its meta; leaves other damage alone", () => {
  const a = rawArchive("scrub-v2", `x\n${RECALL}\ny`);
  // What v2 did: rewrite the text, keep the old meta.
  writeFileSync(a.file, `x\n${DROPPED_CONTEXT_TEXT}\ny`);
  writeFileSync(join(a.dir, ".scrub-runtime-context-v2"), "done\n");
  const damaged = join(a.dir, "session-s", rawName("call-damaged"));
  writeFileSync(damaged, "truncat");
  const staleMeta = JSON.stringify({ toolCallId: "call-damaged", bytes: 9, sha256: contentHash(Buffer.from("truncated")) });
  writeFileSync(`${damaged}.meta.json`, staleMeta);
  scrubArchive(a.dir);
  assert.equal(SCRUB_MARKER, ".scrub-runtime-context-v3");
  const meta = JSON.parse(readFileSync(`${a.file}.meta.json`, "utf8"));
  assert.equal(verifiedRaw({ ok: true, path: a.file, toolCallId: meta.toolCallId, bytes: meta.bytes, sha256: meta.sha256 }).ok, true);
  assert.equal(readFileSync(`${damaged}.meta.json`, "utf8"), staleMeta, "a backup damaged some other way keeps failing verification");
});

test("scrub: a file that fails is retried next start (no marker written)", () => {
  if (process.platform === "win32" || process.getuid?.() === 0) return; // chmod does not stop root
  const a = rawArchive("scrub-fail", `a\n${RECALL}\nb`);
  const session = join(a.dir, "session-s");
  chmodSync(session, 0o500);
  try {
    const result = scrubArchive(a.dir);
    assert.equal(result.failed, 1);
    assert.equal(existsSync(join(a.dir, SCRUB_MARKER)), false);
  } finally {
    chmodSync(session, 0o700);
  }
  assert.equal(scrubArchive(a.dir).blocks, 1);
  assert.equal(existsSync(join(a.dir, SCRUB_MARKER)), true);
});
