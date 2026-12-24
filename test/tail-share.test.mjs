// The protected tail's cap as strata_status and /strata detail show it: the cap
// in effect (0.2C with the token cap, #36), not the protectedTailPct setting.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { addAssistantText, addToolRound, addUser, fakeAgent, fakeContext, FakeSession, filler } from "./helpers/fake-dsh.mjs";

const root = mkdtempSync(join(tmpdir(), "strata-tail-share-"));
process.env.STRATA_SHADOW_DIR = join(root, "archive");
const { default: Engine } = await import("../index.js");
const { readSettings, shareText, tailCapShare } = await import("../lib/settings.js");
const { detailText, translator } = await import("../lib/command.js");
after(() => rmSync(root, { recursive: true, force: true }));

const cost = readSettings({}, {});
const capped = { ...cost, autoFoldMaxTokens: 180_000 };

test("tailCapShare: the cap in effect over the window", () => {
  assert.ok(Math.abs(tailCapShare(capped, 1_000_000) - 0.036) < 1e-12, "token cap on 1M: 0.2 × 180K = 36K, 3.6%");
  assert.equal(tailCapShare(capped, 200_000), 0.1, "token cap not binding on 200K: 10%");
  assert.equal(tailCapShare(cost, 1_000_000), 0.1, "no token cap: 10%");
  assert.equal(tailCapShare(capped, 0), 0.1, "window unknown: the setting");
  assert.equal(tailCapShare({ ...capped, protectedTailPct: 0 }, 1_000_000), 0, "protectedTailPct 0: no cap");
});

test("shareText: small shares keep two significant digits", () => {
  assert.deepEqual([0.1, 0.036, 0.0064, 0.0005, 0, 0.25].map(shareText), ["10%", "3.6%", "0.64%", "0.05%", "0%", "25%"]);
});

function layerAt(settings, window) {
  const ctx = fakeContext({ contextWindow: window });
  const engine = new Engine(ctx, {});
  const session = new FakeSession({ id: `tail-${Math.random().toString(16).slice(2)}`, cwd: join(root, "work") });
  const agent = fakeAgent(session);
  const layer = engine.strataLayer;
  Object.assign(layer.settings, settings);
  addUser(session, "Task one");
  for (let i = 0; i < 12; i += 1) addToolRound(session, { command: `cat ${i}`, output: filler(`o${i}`, 40_000) });
  addAssistantText(session, "done");
  addUser(session, "Task two");
  // The current task outgrows the tail cap (36K on 1M with the token cap, 20K on 200K), so the tail is capped.
  for (let i = 0; i < 6; i += 1) addToolRound(session, { command: `cat live${i}`, output: filler(`live-${i}`, 80_000) });
  layer.state(agent).window = window;
  return { layer, agent };
}

const tailOf = (text) => text.split("\n").find((line) => line.startsWith("Protected tail:")) || "";

test("strata_status: the tail cap reads the token cap's 3.6% on 1M, 10% where the cap does not bind, none at 0", () => {
  const on = layerAt(capped, 1_000_000);
  const line = tailOf(on.layer.status(on.agent));
  assert.match(line, /capped at 3\.6% of the window/, line);
  assert.doesNotMatch(line, /10%/, line);
  assert.match(detailText(on.layer, on.agent, translator("en")), /3\.6%/);
  const idle = layerAt(capped, 200_000);
  assert.match(tailOf(idle.layer.status(idle.agent)), /capped at 10% of the window/);
  assert.match(detailText(idle.layer, idle.agent, translator("en")), /10%/);
  const none = layerAt({ ...capped, protectedTailPct: 0 }, 1_000_000);
  assert.match(tailOf(none.layer.status(none.agent)), /no cap/);
});
