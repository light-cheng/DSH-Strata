// Smaller fixes from the quality review: percentage variables, restores kept
// out of git, one set of archive file names, the tool-call index grown once,
// and a status poll that changes nothing.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { addAssistantText, addToolRound, addUser, fakeAgent, fakeContext, FakeSession, filler } from "./helpers/fake-dsh.mjs";

const root = mkdtempSync(join(tmpdir(), "strata-cleanup-"));
process.env.STRATA_SHADOW_DIR = join(root, "archive");
process.env.STRATA_MIN_BENEFIT_TOKENS = "500";
process.env.STRATA_MIN_BENEFIT_RATIO = "0.000001";
process.env.STRATA_EXPECTED_REQUESTS = "200";
const { default: Engine } = await import("../index.js");
const { readSettings } = await import("../lib/settings.js");
const names = await import("../lib/names.js");
const { isPluginShadowName } = await import("../shadow.js");
const { rawName } = await import("../raw.js");
const { commandLanguage, setUiLanguage } = await import("../lib/command.js");
const { GUI_LANGUAGE_PATH, GUI_STATUS_PATH, registerGuiRoutes } = await import("../lib/gui-routes.js");
after(() => rmSync(root, { recursive: true, force: true }));

test("a _PCT variable reads 50 as half, like the settings page", () => {
  const half = readSettings({ STRATA_AUTO_FOLD_PCT: "50", STRATA_AUTO_FOLD_FORCE_PCT: "60", STRATA_AUTO_FOLD_TARGET_PCT: "30", STRATA_FORCE_PCT: "75", STRATA_PROTECTED_TAIL_PCT: "10" }, null);
  assert.equal(half.autoFoldPct, 0.5);
  assert.equal(half.autoFoldForcePct, 0.6);
  assert.equal(half.autoFoldTargetPct, 0.3);
  assert.equal(half.forcePct, 0.75);
  assert.equal(half.protectedTailPct, 0.1);
  const share = readSettings({ STRATA_AUTO_FOLD_PCT: "0.45", STRATA_FORCE_PCT: "1" }, null);
  assert.equal(share.autoFoldPct, 0.45);
  assert.equal(share.forcePct, 1, "1 is the whole window, as on the page");
  assert.equal(readSettings({ STRATA_PROTECTED_TAIL_PCT: "off" }, null).protectedTailPct, 0);
  assert.equal(readSettings({ STRATA_AUTO_FOLD_PCT: "nonsense" }, null).autoFoldPct, readSettings({}, null).autoFoldPct);
});

function setup() {
  const ctx = fakeContext();
  const engine = new Engine(ctx, {});
  const cwd = join(root, `work-${Math.random().toString(16).slice(2)}`);
  const session = new FakeSession({ id: `s-${Math.random().toString(16).slice(2)}`, cwd });
  session.listeners.push((s, event) => {
    for (const fn of ctx.handlers.get("session/event") || []) fn(s, event);
  });
  return { ctx, engine, session, cwd, agent: fakeAgent(session), layer: engine.strataLayer };
}

test("decompress toFile keeps the restore folder out of git", async () => {
  const { engine, session, cwd, agent, layer } = setup();
  addUser(session, "a: task");
  for (let i = 0; i < 4; i += 1) addToolRound(session, { command: `run ${i}`, output: filler(`a-${i}`, 5000) });
  addAssistantText(session, "a done");
  addUser(session, "now");
  for (let i = 0; i < 3; i += 1) addToolRound(session, { command: `n${i}`, output: "ok" });
  addAssistantText(session, "ok");
  layer.propose(agent, "s00001–s00010 task a\nTask a ran four steps.");
  await engine.finishTurn(agent);
  const out = layer.decompress(agent, { id: "f1", full: true, toFile: true });
  assert.match(out, /Restored f1 \(originals\) to \.strata\/restore\/f1-full\.txt/);
  const ignore = join(cwd, ".strata", ".gitignore");
  assert.match(readFileSync(ignore, "utf8"), /^\*$/m);
  assert.ok(existsSync(join(cwd, ".strata", "restore", "f1-full.txt")));
});

test("one set of archive names: rotation, purge, scrub and search agree", () => {
  const raw = rawName("call-1");
  const kinds = {
    cut: "cut-1765400000000-0123abcd.txt",
    official: "official-1765400000000-0123abcd.txt",
    shadow: "shadow-1765400000000-0123abcd.txt",
    raw,
    meta: `${raw}.meta.json`,
    fold: "fold-f12.json",
    cards: "cards.json",
    legacy: "1765400000000-0123abcd-89abcdef.txt",
    other: "notes.txt",
  };
  const by = (re) => Object.entries(kinds).filter(([, name]) => re.test(name)).map(([kind]) => kind);
  assert.deepEqual(by(names.ROTATION_FILE), ["cut", "official", "shadow", "raw", "fold", "cards", "legacy"]);
  assert.deepEqual(by(names.SESSION_FILE), ["cut", "official", "shadow", "raw", "meta", "fold", "cards"]);
  assert.deepEqual(by(names.SCRUB_FILE), ["cut", "official", "shadow", "raw", "fold"]);
  assert.deepEqual(by(names.OFFICIAL_FILE), ["official"]);
  assert.equal(isPluginShadowName(kinds.legacy), true);
  assert.equal(isPluginShadowName(kinds.other), false);
  assert.equal(names.TEXT_FILE.exec(kinds.cut)[1], "cut-1765400000000-0123abcd");
  assert.equal(names.RAW_FILE.exec(raw)[1], raw.replace(/\.txt$/, ""));
  assert.equal(names.FOLD_FILE.exec(kinds.fold)[1], "12");
});

test("capturing tool results indexes the session's calls once, not once per result", () => {
  const { engine, session } = setup();
  addUser(session, "go");
  let reads = 0;
  const snapshot = session.snapshotEvents.bind(session);
  session.snapshotEvents = () => {
    reads += 1;
    return snapshot();
  };
  const ids = [];
  for (let i = 0; i < 40; i += 1) ids.push(addToolRound(session, { command: `step ${i}`, output: `out ${i}` }));
  const seenBefore = reads;
  reads = 0;
  engine.rawSeen.clear();
  engine.captureSession(session);
  // captureSession reads the events once to list results; the call index then
  // already holds every call, so no result reads the history again.
  assert.equal(reads, 1, `restore re-read the history ${reads} times`);
  assert.ok(seenBefore <= ids.length, "live capture reads at most once per new result");
  const record = engine.rawSeen.get(engine.rawKey(session, ids[39]));
  assert.equal(record.ok, true);
  assert.match(readFileSync(record.path, "utf8"), /out 39/);
});

function routes() {
  const list = [];
  const child = {
    webServer: { register: (route) => list.push(route) },
    effect: (fn) => fn(),
    get: () => ({ requestRejection: () => undefined }),
    logger: {},
  };
  registerGuiRoutes({ inject(_names, fn) { fn(child); } }, "9.9.9");
  return (path) => list.find((route) => route.path === path);
}

function call(route, url, method = "GET") {
  const res = { headers: {}, statusCode: 0, body: "", headersSent: false, writableEnded: false, setHeader(k, v) { this.headers[k] = v; }, end(b = "") { this.body = b; } };
  route.handler({ url, method }, res);
  return res;
}

test("the status poll changes nothing; the dock reports its language with a POST", () => {
  const route = routes();
  setUiLanguage("en");
  const status = call(route(GUI_STATUS_PATH), `${GUI_STATUS_PATH}?session=session-x&lang=zh-CN`);
  assert.equal(status.statusCode, 200);
  assert.equal(commandLanguage(), "en", "GET status leaves /strata's language alone");
  const language = route(GUI_LANGUAGE_PATH);
  assert.equal(call(language, `${GUI_LANGUAGE_PATH}?lang=zh-CN`, "GET").statusCode, 405);
  assert.equal(call(language, `${GUI_LANGUAGE_PATH}?lang=zh-CN`, "POST").statusCode, 200);
  assert.equal(commandLanguage(), "zh");
  call(language, `${GUI_LANGUAGE_PATH}?lang=not a tag!`, "POST");
  assert.equal(commandLanguage(), "zh", "a malformed tag is ignored");
  setUiLanguage("en");
});
