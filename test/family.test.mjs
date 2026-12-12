// "Works with" card (DSH family spec): shared lib/family.js, Strata's contract
// table, the read-only route, the two diagnosis facts and the page's rows.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const home = mkdtempSync(join(tmpdir(), "strata-family-home-"));
process.env.DSH_HOME = home;
process.on("exit", () => rmSync(home, { recursive: true, force: true }));

const { strataFamily, familyWord, cleanRow, setFamilySource, currentFamily } = await import("../lib/strata-family.js");
const { statusFacts, renderStatusBlock } = await import("../lib/diagnosis.js");
const { readSettings } = await import("../lib/settings.js");
const { GUI_FAMILY_PATH, registerGuiRoutes } = await import("../lib/gui-routes.js");

const WORDS = new Set(["linked.v1", "linked.v2", "linked.v3", "installed.old", "installed.new", "installed.off", "installed.error", "absent"]);

test("lib/family.js is the DSH-Slate file byte for byte (sha256 in scripts/family-js.md)", () => {
  const md = readFileSync(new URL("../scripts/family-js.md", import.meta.url), "utf8");
  const recorded = md.match(/sha256: `([0-9a-f]{64})`/)?.[1];
  const actual = createHash("sha256").update(readFileSync(new URL("../lib/family.js", import.meta.url))).digest("hex");
  assert.equal(actual, recorded, "lib/family.js changed: copy it whole from DSH-Slate again and update scripts/family-js.md");
  assert.match(md, /commit `[0-9a-f]{7,}`/);
});

/** A context with a Host loader and (optionally) Strata's own strataBudget. */
function ctxWith({ entries = [], loader, budget = { version: 2, allowance() {}, lines() {} } } = {}) {
  const services = { loader: loader ?? { entries: () => entries }, strataBudget: budget };
  return { get: (name) => services[name] };
}
const entry = (name, disabled) => ({ options: { name }, ...(disabled === undefined ? {} : { disabled }) });

test("strataFamily: installed and on → linked with Strata's own contract version", () => {
  const both = strataFamily(ctxWith({ entries: [entry("@lightcheng/dsh-slate"), entry("dsh-mem0")] }));
  assert.deepEqual(both, { slate: { state: "linked", detail: "v2" }, mem0: { state: "linked", detail: "v2" } });
  const v1 = strataFamily(ctxWith({ entries: [entry("dsh-slate")], budget: { version: 1, allowance() {} } }));
  assert.deepEqual(v1.slate, { state: "linked", detail: "v1" });
  assert.deepEqual(v1.mem0, { state: "absent" });
});

test("a later strataBudget keeps linking (family rule 2026-12-12): v3 shows as linked.v3", () => {
  const v3 = strataFamily(ctxWith({ entries: [entry("dsh-slate"), entry("dsh-mem0")], budget: { version: 3, compat: 1, allowance() {}, lines() {} } }));
  assert.deepEqual(v3, { slate: { state: "linked", detail: "v3" }, mem0: { state: "linked", detail: "v3" } });
  assert.equal(familyWord(v3.slate), "linked.v3");
});

test("readers of strataBudget (shared checkContract, Slate's and Mem0's tables) accept this Strata and a compatible v3", async () => {
  const { checkContract } = await import("../lib/family.js");
  const { createBudget } = await import("../lib/budget.js");
  const budget = createBudget({ tokenMeter: { measure: () => ({ totalTokens: 100 }) } }, readSettings());
  // The reader tables as DSH-Slate (src/interop.js) and DSH-Mem0 (lib/family-status.js) declare them.
  const slateReader = { service: "strataBudget", versions: [1, 2], shapeOk: (svc) => typeof svc.pressure === "function" };
  const mem0Reader = { service: "strataBudget", versions: [1, 2], shapeOk: (svc) => typeof svc.allowance === "function" };
  const check = (svc, reader) => {
    const r = checkContract({ get: (n) => (n === "strataBudget" ? svc : undefined) }, reader);
    return r.ok ? `ok.v${r.version}` : r.why;
  };
  for (const reader of [slateReader, mem0Reader]) {
    assert.equal(check(budget, reader), "ok.v2", "today's Strata");
    assert.equal(check({ ...budget, version: 3 }, reader), "ok.v3", "a v3 that only adds");
    assert.equal(check({ ...budget, version: 3, compat: 2 }, reader), "ok.v3", "a v3 that drops v1-only behaviour");
    assert.equal(check({ ...budget, version: 3, compat: 3 }, reader), "new", "a v3 that breaks v2 readers");
  }
});

test("strataFamily: not installed, disabled, other packages → absent", () => {
  assert.deepEqual(strataFamily(ctxWith({ entries: [] })), { slate: { state: "absent" }, mem0: { state: "absent" } });
  const disabled = strataFamily(ctxWith({ entries: [entry("@lightcheng/dsh-slate", true), entry("dsh-mem0", true)] }));
  assert.deepEqual(disabled, { slate: { state: "absent" }, mem0: { state: "absent" } }, "turned off in DSH counts as not installed");
  const lookalike = strataFamily(ctxWith({ entries: [entry("dsh-slate-extra"), entry("not-dsh-mem0"), entry("@lightcheng/dsh-strata")] }));
  assert.deepEqual(lookalike, { slate: { state: "absent" }, mem0: { state: "absent" } });
});

test("strataFamily: loader missing, malformed or throwing → absent; never throws", () => {
  const empty = { slate: { state: "absent" }, mem0: { state: "absent" } };
  assert.deepEqual(strataFamily(ctxWith({ loader: null })), empty);
  assert.deepEqual(strataFamily({ get: (name) => (name === "loader" ? { entries: 1 } : { version: 2, allowance() {} }) }), empty);
  assert.deepEqual(strataFamily(ctxWith({ loader: { entries() { throw new Error("loader"); } } })), empty);
  assert.deepEqual(strataFamily({ get() { throw new Error("get"); } }), empty);
  assert.deepEqual(strataFamily(null), empty);
});

test("strataFamily: Strata not providing strataBudget → installed.off for an installed sibling", () => {
  const off = strataFamily(ctxWith({ entries: [entry("dsh-slate")], budget: null }));
  assert.deepEqual(off.slate, { state: "installed", detail: "off" });
  assert.deepEqual(off.mem0, { state: "absent" });
});

test("familyWord / cleanRow: only the fixed words go out", () => {
  assert.equal(familyWord({ state: "linked", detail: "v2" }), "linked.v2");
  assert.equal(familyWord({ state: "installed", detail: "error" }), "installed.error");
  assert.equal(familyWord({ state: "absent", detail: "x" }), "absent");
  assert.equal(familyWord({ state: "linked", detail: "/Users/me" }), "absent");
  assert.equal(familyWord({ state: "installed", detail: "weird path" }), "installed.old");
  assert.equal(familyWord(null), "absent");
  assert.deepEqual(cleanRow({ state: "linked", detail: "v2", extra: "x" }), { state: "linked", detail: "v2" });
});

test("diagnosis: x.family_slate and x.family_mem0 come last, eleven x. fields, fixed words only", () => {
  const facts = statusFacts({ settings: readSettings({}, {}), sessionId: "s-fam", conflicts: [], reset: null, family: { slate: { state: "linked", detail: "v2" }, mem0: { state: "installed", detail: "off" } } });
  const keys = Object.keys(facts);
  assert.deepEqual(keys.slice(-2), ["x.family_slate", "x.family_mem0"]);
  assert.equal(facts["x.family_slate"], "linked.v2");
  assert.equal(facts["x.family_mem0"], "installed.off");
  const full = statusFacts({ settings: readSettings({}, {}), sessionId: "", conflicts: [], reset: null, family: { slate: { state: "absent" }, mem0: { state: "bogus" } } });
  assert.equal(full["x.family_mem0"], "absent");
  for (const key of ["x.family_slate", "x.family_mem0"]) assert.ok(WORDS.has(full[key]), key);
  // All nine others plus the two family fields: eleven, under the format's twelve.
  const block = renderStatusBlock({ "x.mode": "cost", "x.mode_source": "default", "x.auto_fold_pct": "50%", "x.context_pct": "42%", "x.fold_count": 1, "x.last_issue": "none", "x.last_issue_at": "2026-12-03T00:00:00.000Z", "x.conflict": "none", "x.settings_reset": "no", "x.family_slate": "linked.v2", "x.family_mem0": "absent" }, { version: "0.0.0" });
  assert.match(block, /x\.family_slate: linked\.v2/);
  assert.match(block, /x\.family_mem0: absent/);
  assert.equal((block.match(/^x\./gm) || []).length, 11);
});

test("diagnosis: no family source → the two fields are left out; the gate's source is read on each call", () => {
  setFamilySource(null);
  assert.equal(currentFamily(), null);
  const none = statusFacts({ settings: readSettings({}, {}), sessionId: "", conflicts: [], reset: null });
  assert.equal("x.family_slate" in none, false);
  let calls = 0;
  setFamilySource(() => { calls += 1; return { slate: { state: "absent" }, mem0: { state: "linked", detail: "v2" } }; });
  const facts = statusFacts({ settings: readSettings({}, {}), sessionId: "", conflicts: [], reset: null });
  assert.equal(facts["x.family_mem0"], "linked.v2");
  statusFacts({ settings: readSettings({}, {}), sessionId: "", conflicts: [], reset: null });
  assert.equal(calls, 2);
  setFamilySource(() => { throw new Error("boom"); });
  assert.equal(currentFamily(), null);
  setFamilySource(null);
});

function familyRoute(family, { rejection } = {}) {
  const routes = [];
  const child = {
    webServer: { register(route) { routes.push(route); return () => {}; } },
    get(name) { return name === "connection" ? { requestRejection: () => rejection } : undefined; },
    effect(fn) { fn(); },
  };
  registerGuiRoutes({ inject(_names, fn) { fn(child); } }, "9.9.9", { family });
  return routes.find((route) => route.path === GUI_FAMILY_PATH);
}

function call(route, method = "GET") {
  const res = { headers: {}, statusCode: 0, body: "", setHeader(k, v) { this.headers[k] = v; }, end(b = "") { this.body = b; } };
  route.handler({ url: GUI_FAMILY_PATH, method }, res);
  return res;
}

test("family route: GET only, fence respected, 503 when the family cannot be read", () => {
  const rows = { slate: { state: "linked", detail: "v2" }, mem0: { state: "absent" } };
  const ok = call(familyRoute(() => rows));
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(JSON.parse(ok.body), rows);
  assert.equal(ok.headers["cache-control"], "no-store");
  assert.equal(call(familyRoute(() => rows), "POST").statusCode, 405);
  assert.equal(call(familyRoute(() => rows, { rejection: 403 })).statusCode, 403);
  assert.equal(call(familyRoute(() => null)).statusCode, 503);
  assert.equal(call(familyRoute(() => { throw new Error("x"); })).statusCode, 503);
  assert.equal(call(familyRoute(undefined)).statusCode, 503);
});

function loadClient() {
  let mod;
  const createElement = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() });
  const react = { createElement, useEffect() {}, useLayoutEffect() {}, useRef() {}, useState() {} };
  const window = { __ModuleLoader__: { load: ({ factory }) => { mod = factory(() => react); } } };
  runInNewContext(readFileSync(new URL("../client.js", import.meta.url), "utf8"), { window });
  return mod.__test;
}

function text(node) {
  if (node == null || node === false) return "";
  if (typeof node === "string") return node;
  if (typeof node.type === "function") return text(node.type(node.props));
  return (node.children || []).map(text).join("");
}

test("settings page: Works with card rows in zh and en, Slate's sentence by Strata's contract version", () => {
  const { settingsEn, settingsZh, familyRows, familyTextKey, FamilyCard } = loadClient();
  assert.deepEqual(Object.keys(settingsZh).sort(), Object.keys(settingsEn).sort());
  const rows = familyRows({ slate: { state: "linked", detail: "v2" }, mem0: { state: "linked", detail: "v2" } });
  const zh = (key) => settingsZh[key];
  const en = (key) => settingsEn[key];
  const zhCard = text(FamilyCard({ t: zh, rows }));
  assert.match(zhCard, /^联动/);
  assert.match(zhCard, /DSH-Slate已联动 · Slate 看板显示每个会话的上下文用量，它的提醒会给 Strata 的折叠提醒让路，快到折叠线时还会提醒写交接/);
  assert.match(zhCard, /DSH-Mem0已联动 · Mem0 的召回会随上下文用量自动缩减/);
  assert.ok(zhCard.indexOf("DSH-Slate") < zhCard.indexOf("DSH-Mem0"), "Slate row first");
  const enCard = text(FamilyCard({ t: en, rows }));
  assert.match(enCard, /^Works with/);
  assert.match(enCard, /Linked · Slate’s board shows each session’s context usage, its reminders give way to Strata’s fold reminders, and sessions are reminded to write a hand-off before they fold/);
  assert.match(enCard, /Linked · Mem0’s recall shrinks as the context fills up/);
  // v1, absent, installed.
  assert.equal(familyTextKey("familySlate", { state: "linked", detail: "v1" }), "familySlateLinkedV1");
  assert.equal(zh("familySlateLinkedV1"), "Slate 看板显示每个会话的上下文用量，它的提醒会给 Strata 的折叠提醒让路");
  const absent = familyRows({ slate: { state: "absent" }, mem0: { state: "absent" } });
  assert.match(text(FamilyCard({ t: zh, rows: absent })), /DSH-Slate未安装 · 安装后在看板上看每个会话的上下文用量DSH-Mem0未安装 · 安装后，记忆召回会随上下文用量自动缩减/);
  assert.match(text(FamilyCard({ t: en, rows: absent })), /Not installed · install it to see each session’s context usage on its board/);
  const installed = familyRows({ slate: { state: "installed", detail: "off" }, mem0: { state: "installed", detail: "old" } });
  assert.match(text(FamilyCard({ t: zh, rows: installed })), /已安装 · Slate 这一版还不能和 Strata 联动，更新后自动联动/);
  assert.match(text(FamilyCard({ t: en, rows: installed })), /Installed · this Mem0 can’t work with Strata yet; it links once updated/);
});

test("settings page: the card is hidden when the family cannot be read", () => {
  const { familyRows, FamilyCard } = loadClient();
  assert.equal(FamilyCard({ t: (k) => k, rows: null }), null);
  assert.equal(familyRows(null), null);
  assert.equal(familyRows({ slate: { state: "linked" } }), null, "both rows needed");
  assert.equal(familyRows({ slate: { state: "maybe" }, mem0: { state: "absent" } }), null);
});

test("settings page: the card uses host tokens only; linked is label-primary 600, others label-secondary 500", () => {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  const css = source.split("\n").filter((line) => line.includes(".strata-family")).join("\n");
  assert.match(css, /\.strata-family-state\{color:var\(--dsw-alias-label-secondary\);font-weight:500\}/);
  assert.match(css, /\.strata-family-state\[data-state="linked"\]\{color:var\(--dsw-alias-label-primary\);font-weight:600\}/);
  assert.match(css, /grid-template-columns:84px/);
  assert.doesNotMatch(css, /#[0-9a-f]{3,6}|rgb|state-success|state-error|brand/i, "no colours beyond the label tokens");
  // Card after the archive card, before the save buttons.
  const page = source.slice(source.indexOf("function SettingsPage"));
  assert.ok(page.indexOf("t('archive')") < page.indexOf("h(FamilyCard") && page.indexOf("h(FamilyCard") < page.indexOf("strata-actions"));
});

test("settings page: floating save bar shows only with edits or a failed save, never read-only", () => {
  const { SaveBar, settingsEn, settingsZh } = loadClient();
  const base = { t: (k) => settingsEn[k], writable: true, dirty: false, phase: "idle", message: "", onSave() {}, onDiscard() {} };
  assert.equal(SaveBar(base), null, "clean: hidden");
  assert.equal(SaveBar({ ...base, phase: "saved", message: "Saved" }), null, "saved: bar gone, notice stays on the reset row");
  assert.equal(SaveBar({ ...base, dirty: true, writable: false }), null, "read-only: hidden");
  const bar = SaveBar({ ...base, dirty: true });
  assert.equal(bar.props.className, "strata-savebar");
  assert.equal(text(bar), "Unsaved changesDiscardSave settings");
  assert.equal(text(SaveBar({ ...base, t: (k) => settingsZh[k], dirty: true })), "有未保存的修改放弃保存设置");
  const buttons = bar.children.filter((c) => c && c.type === "button");
  assert.equal(buttons.length, 2);
  assert.ok(buttons.every((b) => b.props.disabled === false));
});

test("settings page: save bar cancels via onDiscard, shows saving, and keeps the error while edits remain", () => {
  const { SaveBar, settingsEn } = loadClient();
  let discarded = 0, saved = 0;
  const base = { t: (k) => settingsEn[k], writable: true, dirty: true, phase: "idle", message: "", onSave() { saved += 1; }, onDiscard() { discarded += 1; } };
  const [discard, save] = SaveBar(base).children.filter((c) => c && c.type === "button");
  discard.props.onClick();
  save.props.onClick();
  assert.deepEqual([discarded, saved], [1, 1]);
  const saving = SaveBar({ ...base, phase: "saving" });
  assert.match(text(saving), /Saving…/);
  assert.ok(saving.children.filter((c) => c && c.type === "button").every((b) => b.props.disabled === true), "both disabled while saving");
  const failed = SaveBar({ ...base, phase: "error", message: "Revision conflict" });
  assert.match(text(failed), /Revision conflict/);
  assert.match(text(failed), /Discard/, "bar stays with its buttons after a failed save");
  const failedClean = SaveBar({ ...base, dirty: false, phase: "error", message: "" });
  assert.equal(text(failedClean), settingsEn.saveFailed, "error alone still shows, with the fallback text");
});

test("settings page: save bar is sticky, host tokens only, after the actions row", () => {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  const css = source.split("\n").filter((line) => /\.strata-(savebar|dot)/.test(line)).join("\n");
  assert.match(css, /\.strata-savebar\{position:sticky;bottom:12px;/);
  assert.match(css, /max-width:100%/);
  assert.doesNotMatch(css.replace(/rgba\(0,0,0,\.16\)|#d97706/g, ""), /#[0-9a-f]{3,6}|rgb/i);
  const page = source.slice(source.indexOf("function SettingsPage"));
  assert.ok(page.indexOf("strata-actions") < page.indexOf("h(SaveBar"));
});
