// /strata for people: help, a short status, a sectioned detail and a guarded
// purge, in the UI language. The strata_status tool (for the model) stays the
// compact English text of StrataLayer.status.
//
// DSH shows command output as plain monospace text (no Markdown), so tables
// are aligned with spaces; CJK characters count as two columns.
//
// The command handler gets no locale. The composer dock reports the active UI
// language with each status poll (gui-routes.js); without one, the system
// locale decides.

import { createHash } from "node:crypto"; import { existsSync, readFileSync } from "node:fs";
import { lastActivityError, lastActivityRejection, readActivity } from "./activity.js";
import { buildInfo } from "./version.js";
import { archiveRootFor, archiveTotals, slashPath, listSessionArchives, purgeArchive, purgeSessions, recoverAside } from "./archive.js";
import { readArchiveState, splitByArchiveState } from "./retention.js";
import { kTokens } from "./economics.js";
import { readLedger } from "./ledger.js";
import { idsText } from "./ids.js";
import { openSessions } from "./open-sessions.js";
import { resetHint } from "./reset.js";
import { currentSessionRoot, followNotice, formatDay, noticeFolders } from "./follow.js";
import { renderStatusBlock, statusFacts } from "./diagnosis.js";
import { effectiveTarget, hardLine, shareText, tailCapShare } from "./settings.js";

const LANGUAGES = ["en", "zh"];
const dictionaries = new Map();
let reportedLanguage = "";

function dictionary(language) {
  if (!dictionaries.has(language)) {
    dictionaries.set(language, JSON.parse(readFileSync(new URL(`../locale/command/${language}.json`, import.meta.url), "utf8")));
  }
  return dictionaries.get(language);
}

/** The dock's active UI language (`zh-CN`, `en`, ...). Ignored when malformed. */
export function setUiLanguage(value) {
  const text = String(value || "").trim();
  if (/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(text)) reportedLanguage = text.toLowerCase();
}

/** `zh` or `en`: an explicit tag, else the dock's report, else the system locale. */
export function commandLanguage(explicit) {
  let tag = String(explicit || reportedLanguage || "");
  if (!tag) {
    try {
      tag = Intl.DateTimeFormat().resolvedOptions().locale || "";
    } catch {}
  }
  if (!tag) tag = process.env.LC_ALL || process.env.LANG || "en";
  const primary = tag.toLowerCase().split(/[-_.]/)[0];
  return LANGUAGES.includes(primary) ? primary : "en";
}

/** Translator for one language: t("detail.window"), t("status.usage", { used: "1K" }). */
export function translator(language) {
  const table = dictionary(commandLanguage(language));
  const fallback = dictionary("en");
  const lookup = (root, key) => key.split(".").reduce((node, part) => (node && typeof node === "object" ? node[part] : undefined), root);
  return (key, params = {}) => {
    const text = lookup(table, key) ?? lookup(fallback, key) ?? key;
    return String(text).replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match));
  };
}

// ------------------------------------------------------------------ layout

/** Is this a wide (CJK / full-width) character? */
const isWide = (code) => (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6);

/** Narrow and wide character counts. */
function measure(text) {
  let narrow = 0;
  let wide = 0;
  for (const char of String(text)) {
    if (isWide(char.codePointAt(0) || 0)) wide += 1;
    else narrow += 1;
  }
  return { narrow, wide };
}

/** Terminal columns: CJK and full-width characters take two. */
export function displayWidth(text) {
  const { narrow, wide } = measure(text);
  return narrow + 2 * wide;
}

// A wide character is two terminal columns, but in DSH's web view it is 1em
// against 0.6em for a Latin one, so no count of plain spaces lines up mixed
// text. Padding narrow shortfalls with spaces and wide ones with ideographic
// spaces (U+3000, as wide as a CJK character in both) gives every cell in a
// column the same width wherever it is shown.
const IDEOGRAPHIC_SPACE = "\u3000";
const fill = (cell, column) => {
  const { narrow, wide } = measure(cell);
  return `${" ".repeat(Math.max(0, column.narrow - narrow))}${IDEOGRAPHIC_SPACE.repeat(Math.max(0, column.wide - wide))}`;
};
const columnOf = (cells) => cells.map(measure).reduce((max, m) => ({ narrow: Math.max(max.narrow, m.narrow), wide: Math.max(max.wide, m.wide) }), { narrow: 0, wide: 0 });

/**
 * Rows of cells; the first column is left-aligned, the others right-aligned.
 * @param {string[][]} rows
 */
export function table(rows, indent = "  ") {
  const count = Math.max(0, ...rows.map((row) => row.length));
  const columns = Array.from({ length: count }, (_, index) => columnOf(rows.map((row) => row[index] ?? "")));
  return rows.map((row) => `${indent}${row.map((cell, index) => (index === 0 ? `${cell}${fill(cell, columns[0])}` : `${fill(cell, columns[index])}${cell}`)).join("   ")}`.trimEnd());
}

/** Label / value pairs: labels padded, values left as written. */
function pairs(rows, indent = "  ") {
  const column = columnOf(rows.map(([label]) => label));
  return rows.map(([label, value]) => `${indent}${label}${fill(label, column)}   ${value}`);
}

/** The engine's control state, localized when it is the usual "active (...)". */
const stateOf = (snap, t) => (/^active\b/.test(snap.control) ? t("active") : snap.control);

/** 0.184 → "18.4%"; the dock uses the same so its numbers read like /strata detail. */
export const pct = (value) => (Number.isFinite(value) ? `${Math.round(value * 1000) / 10}%` : "n/a");
const mb = (bytes) => (bytes / 1024 / 1024).toFixed(1);

// ------------------------------------------------------------------ outcomes

// StrataLayer records why the last turn end did or did not fold as compact
// English (the strata_status tool shows it to the model as is). /strata
// translates the known forms; anything else is shown as written.
const WHY = (t, text) => (text === " (forced)" ? t("outcome.forced") : text === " (above the automatic-fold line)" ? t("outcome.pressured") : "");
const OUTCOMES = [
  [/^off \(STRATA_AUTO_FOLD\)$/, (t) => t("outcome.off")],
  [/^skipped \(([\d.]+%): below ([\d.]+%)\)$/, (t, m) => t("outcome.belowLine", { ratio: m[1], line: m[2] })],
  [/^skipped \(([\d.]+%): below ([\d.]+%) and (\d+) of (\d+) unanswered nudges\)$/, (t, m) => t("outcome.belowForce", { ratio: m[1], force: m[2], unanswered: m[3], needed: m[4] })],
  [/^skipped \(already under the target ~(\S+)\)$/, (t, m) => t("outcome.underTarget", { target: m[1] })],
  [/^skipped \(pending fold (.+) covers the target\)$/, (t, m) => t("outcome.pendingCovers", { ids: m[1] })],
  [/^skipped \(waiting for \+(\S+) \(provider; ~(\S+) local at ×\S+\) foldable growth since the last digest; \+(\S+) local so far\)$/, (t, m) => t("outcome.waitGrowth", { step: m[1], local: m[2], sofar: m[3] })],
  [/^skipped \(target ~(\S+) unreachable: what is left is (in the current turn, )?fixed, protected or already folded\)$/, (t, m) => t("outcome.unreachable", { target: m[1], current: m[2] ? t("outcome.unreachableCurrent") : "" })],
  [/^skipped \(the oldest round (\S+), ~(\S+) provider, would overshoot the target ~(\S+) by more than half\)$/, (t, m) => t("outcome.overshoot", { ref: m[1], tokens: m[2], target: m[3] })],
  [/^skipped \(rejected: ([\s\S]*)\)$/, (t, m) => t("outcome.rejected", { reason: localizeRejection(m[1], t) })],
  [/^skipped \(no foldable run outside pending folds( before the current turn)?\)$/, (t, m) => t("outcome.noRun", { current: m[1] ? t("outcome.noRunCurrent") : "" })],
  [/^proposed (.+?) at ([\d.]+%) \(target ~([^;)\s]+)(?:; (.+?) in the current turn)?\)(?:; stopped before (\S+) \(~(\S+) provider\) to stay near the target)?$/, (t, m) => t("outcome.proposed", { ids: m[1], ratio: m[2], target: m[3] + (m[4] ? t("outcome.inCurrent", { ids: m[4] }) : ""), stop: m[5] ? t("outcome.proposedStop", { ref: m[5], tokens: m[6] }) : "" })],
  [/^proposed (.+?), not landed \(batch ~(\S+) below the (\S+) minimum\)$/, (t, m) => t("outcome.notLandedSmall", { ids: m[1], batch: m[2], min: m[3] })],
  [/^proposed (.+?), not landed \(cache cost: ([\s\S]*)\)$/, (t, m) => t("outcome.notLandedCost", { ids: m[1], why: localizeRejection(m[2], t) })],
  [/^proposed (.+?), dropped \(range changed before landing\)$/, (t, m) => t("outcome.dropped", { ids: m[1] })],
  [/^landed model fold (.+?)( \(forced\)| \(above the automatic-fold line\))?(?:; ([\s\S]*))?$/, (t, m) => t("outcome.landedModel", { ids: m[1], why: WHY(t, m[2] || ""), rest: m[3] ? `；${localizeOutcome(m[3], t)}`.replace(/^；/, t("outcome.forced").startsWith("（") ? "；" : "; ") : "" })],
  [/^landed (.+?) before a step \(([\s\S]*)\)$/, (t, m) => t("outcome.landedMidTurn", { ids: m[1], rest: midTurnRest(m[2], t) })],
  [/^landed (.+?)(?: with model fold (.+?))?( \(forced\)| \(above the automatic-fold line\))?$/, (t, m) => t("outcome.landed", { ids: m[1], model: m[2] ? t("outcome.withModel", { ids: m[2] }) : "", why: WHY(t, m[3] || "") })],
  [/^error: ([\s\S]*)$/, (t, m) => t("outcome.error", { message: m[1] })],
];

// The part of a mid-turn landing after the ids: "[ids ]at 37.0% (target ~350K[; f2 in the current turn])[; stopped …]".
function midTurnRest(text, t) {
  const m = /(?:^|\s)at ([\d.]+%) \(target ~([^;)\s]+)(?:; (.+?) in the current turn)?\)(?:; stopped before (\S+) \(~(\S+) provider\) to stay near the target)?$/.exec(text);
  if (!m) return text;
  return t("outcome.midTurnAt", { ratio: m[1], target: m[2] + (m[3] ? t("outcome.inCurrent", { ids: m[3] }) : ""), stop: m[4] ? t("outcome.proposedStop", { ref: m[4], tokens: m[5] }) : "" });
}

// Rejection reasons (economics.js landingGate, the L1/L2 StrataRejection
// messages, compress replies) are compact English for the model; people get
// them in the UI language. Unknown forms stay as written.
const afterOf = (t, value, key, never) => (/^~?\d+$/.test(value) ? t(key, { n: value.replace(/^~/, "") }) : t(never));
const REJECTIONS = [
  [/^(?:this fold )?reclaims only ~(\S+) tokens, below the (\S+) minimum per landing$/, (t, m) => t("rejection.small", { tokens: m[1], min: m[2] })],
  [/^the cache miss on ~(\S+) tokens pays back after (~?\d+|never) requests(?:, more than the ~(\d+) allowed \((payback limit|requests expected to remain)\))?$/, (t, m) => t("rejection.payback", {
    miss: m[1],
    after: afterOf(t, m[2], "rejection.paybackAfter", "rejection.paybackNever"),
    limit: m[3] ? t("rejection.paybackLimit", { n: m[3], why: t(m[4] === "payback limit" ? "rejection.limitPayback" : "rejection.limitRemaining") }) : "",
  })],
  [/^the card \(~(\S+) tokens\) is not smaller than the span \(~(\S+) tokens\)$/, (t, m) => t("rejection.cardNotSmaller", { card: m[1], span: m[2] })],
  [/^the summary \(~(\S+) tokens\) is not smaller than the range \(~(\S+) tokens\)$/, (t, m) => t("rejection.summaryNotSmaller", { summary: m[1], range: m[2] })],
  [/^summary is not smaller than the shadowed content \((\d+) >= (\d+)\)$/, (t, m) => t("rejection.shadowNotSmaller", { summary: m[1], range: m[2] })],
  [/^fold is not smaller than its range \((\d+) >= (\d+)\)$/, (t, m) => t("rejection.foldNotSmaller", { fold: m[1], range: m[2] })],
  [/^the selected span is no longer on the surface$/, (t) => t("rejection.spanGone")],
  // fold.js validateRange / stratum.js l2MayFold (compress replies; automatic digests avoid most of these).
  [/^(s\d+) is protected \((the latest user message|the system prompt|the most recent tool rounds)\); end the range before it$/, (t, m) => t("rejection.protected", { ref: m[1], why: t(m[2] === "the latest user message" ? "rejection.whyLastUser" : m[2] === "the system prompt" ? "rejection.whySystem" : "rejection.whyTail") })],
  [/^the range overlaps pending fold (\S+)$/, (t, m) => t("rejection.overlapsPending", { id: m[1] })],
  [/^the range contains an official summary \(full\); those are not folded again$/, (t) => t("rejection.officialSummary")],
  [/^the range contains a T(\d) fold; T(\d) is the highest tier$/, (t, m) => t("rejection.maxTier", { top: m[1], max: m[2] })],
  [/^(s\d+) splits a tool call from its result; start the range at the assistant message that made the call$/, (t, m) => t("rejection.splitsCall", { ref: m[1] })],
  [/^(s\d+) leaves a tool call without its result; end the range after the result$/, (t, m) => t("rejection.leavesCall", { ref: m[1] })],
  [/^(s\d+) is not on the current surface \(see strata_status\)$/, (t, m) => t("rejection.notOnSurface", { ref: m[1] })],
  [/^reclaim ~(\S+) tokens; one-time cache miss on ~(\S+) tokens; pays back after (~\d+ requests|never)$/, (t, m) => t("rejection.estimate", { reclaim: m[1], miss: m[2], after: afterOf(t, m[3].replace(/ requests$/, ""), "rejection.estimateAfter", "rejection.estimateNever") })],
];
const REJECTION_ADVICE = [
  [/; pick a larger range \(strata_status lists the foldable runs\) or leave it$/, "rejection.largerRange"],
  [/; pick a larger range or write a shorter summary$/, "rejection.shorterSummary"],
];

/** A rejection reason in the UI language; an "sA–sB: " range prefix and the compress advice are kept or translated. */
export function localizeRejection(text, t) {
  let value = String(text ?? "").trim();
  const prefix = /^(s\d+–s\d+): /.exec(value);
  if (prefix) value = value.slice(prefix[0].length);
  let advice = "";
  for (const [pattern, key] of REJECTION_ADVICE) {
    if (pattern.test(value)) {
      value = value.replace(pattern, "");
      advice = t(key);
      break;
    }
  }
  for (const [pattern, render] of REJECTIONS) {
    const match = pattern.exec(value);
    if (match) return `${prefix ? `${prefix[1]}: ` : ""}${render(t, match)}${advice}`;
  }
  return String(text ?? "");
}

/** A StrataLayer outcome line in the UI language (unknown forms stay as written). */
export function localizeOutcome(text, t) {
  const value = String(text ?? "");
  for (const [pattern, render] of OUTCOMES) {
    const match = pattern.exec(value);
    if (match) return render(t, match);
  }
  return value;
}

// ------------------------------------------------------------------ texts

export function helpText(t) {
  const rows = [
    ["/strata status", t("help.status")],
    ["/strata detail", t("help.detail")],
    ["/strata detail full", t("help.detailFull")],
    ["/strata search <…>", `${t("help.search")}  (${t("help.searchExample")})`],
    ["/strata purge", t("help.purge")],
    ["/strata purge ended", t("help.purgeEnded")],
    ["/strata purge ended archived", t("help.purgeEndedArchived")],
    ["/strata help", t("help.help")],
  ];
  return [t("help.title"), ...pairs(rows)].join("\n");
}

export function purgeWarning(t) {
  return [t("purge.warning"), t("purge.confirm")].join("\n");
}

function warnings(layer, t) {
  const lines = [];
  const configError = layer.engine?.pressureConfigError;
  if (configError) lines.push(t("detail.warning", { text: t("detail.warnConfig", { target: configError.targetKey, message: String(configError.message).slice(0, 300) }) }));
  const failure = layer.engine?.officialFailure;
  if (failure) lines.push(t("detail.warning", { text: t("detail.warnOfficial", { count: failure.count, message: String(failure.message).slice(0, 200) }) }));
  return lines;
}

export function shortStatus(layer, agent, t) {
  const snap = layer.snapshot(agent);
  const s = snap.strata;
  return [
    t("status.title", { state: stateOf(snap, t) }),
    ...warnings(layer, t),
    t("status.usage", { used: kTokens(snap.totalTokens), window: kTokens(snap.window), pct: pct(snap.totalTokens / snap.window) }),
    t("status.layers", { raw: kTokens(s.raw.tokens), card: kTokens(s.card.tokens), fold: kTokens(s.fold.tokens), full: kTokens(s.full.tokens) }),
    t("status.cache", { rate: snap.hitRate === null ? t("detail.noUsage") : pct(snap.hitRate) }),
    t("status.more"),
  ].join("\n");
}

/**
 * @param {any} layer - StrataLayer
 * @param {any} agent
 * @param {(key: string, params?: object) => string} t
 * @param {{ full?: boolean, changes?: number, reset?: { bak: string } | null }} [options]
 */
export function detailText(layer, agent, t, options = {}) {
  const snap = layer.snapshot(agent);
  const settings = layer.settings;
  const s = snap.strata;
  const out = [t("detail.title", { state: stateOf(snap, t) }), ...warnings(layer, t)];

  // Settings reset by DSH (lib/reset.js): shown while the hint stands, seen or not.
  const reset = options.reset === undefined ? resetHint() : options.reset;
  if (reset) out.push("", t("detail.reset"), `  ${t("plain.reset", { bak: slashPath(reset.bak) })}`);

  // Sessions waiting out a mass disappearance (lib/follow.js): count, earliest date, how to clean up early.
  const vanished = options.follow === undefined ? followNotice(archiveRootFor(settings), { root: currentSessionRoot(layer.engine?.ctx) }) : options.follow;
  if (vanished) {
    out.push(
      "",
      t("detail.followBlocked"),
      `  ${t("detail.followBlockedBody", { n: vanished.count, date: formatDay(vanished.earliest) })}`,
      `  ${t("detail.followBlockedFirst", { dir: slashPath(vanished.archiveRoot), list: noticeFolders(vanished) })}`,
      `  ${t("detail.followBlockedAlt")}`,
    );
  }

  // 1. Overview
  const fromProvider = Boolean(layer.state?.(agent)?.window);
  out.push("", t("detail.overview"));
  const root = archiveRootFor(settings);
  const totals = archiveTotals(root);
  const over = settings.archiveMaxMB > 0 && totals.bytes > settings.archiveMaxMB * 1048576;
  out.push(...pairs([
    [t("detail.version"), versionText(t)],
    [t("detail.mode"), t("detail.modeValue", { mode: t(`mode.${settings.mode || settings.preset || "cost"}`), source: t(`source.${settings.modeSource || "default"}`) })],
    [t("detail.used"), `~${kTokens(snap.totalTokens)}  (${pct(snap.totalTokens / snap.window)})`],
    [t("detail.window"), `${kTokens(snap.window)}  (${t(fromProvider ? "detail.windowProvider" : "detail.windowFallback")})`],
    [t("detail.fixed"), `~${kTokens(snap.fixedTokens)}  (${pct(snap.fixedTokens / snap.window)})`],
    [t("detail.ratio"), `×${(snap.scale || 1).toFixed(2)}`],
    [t("detail.nudge"), t(settings.nudge ? "on" : "off")],
    [t("detail.archive"), `${mb(snap.archiveBytes)} MB`],
    [t("detail.archiveAll"), t("detail.archiveAllValue", { mb: mb(totals.bytes), n: totals.sessions, cap: over ? t("detail.archiveOver", { cap: settings.archiveMaxMB }) : settings.archiveMaxMB > 0 ? t("detail.archiveCap", { cap: settings.archiveMaxMB }) : "" })],
    [t("detail.archiveDir"), slashPath(root)],
  ]));

  // 2. Layers
  out.push("", t("detail.layers"));
  const row = (label, bucket) => [label, kTokens(bucket.tokens), String(bucket.count)];
  out.push(...table([
    [t("detail.layer"), t("detail.tokens"), t("detail.items")],
    row(t("detail.raw"), s.raw),
    row(t("detail.card"), s.card),
    row(t("detail.fold"), s.fold),
    ...[1, 2, 3].map((tier) => row(t("detail.foldTier", { tier }), s.tiers[tier] || { tokens: 0, count: 0 })),
    row(t("detail.foldAuto"), s.auto),
    row(t("detail.full"), s.full),
    row(t("detail.context"), s.context),
    row(t("detail.stale"), s.stale),
    row(t("detail.dropped"), s.dropped),
  ]));

  // 3. Automatic folds
  // The target the automatic folds use: the token cap, or the fold line less the minimum benefit, may set it below autoFoldTargetPct.
  const target = snap.lines ? effectiveTarget(settings, { window: snap.window }, snap.fixedTokens, snap.lines) : effectiveTarget(settings, { window: snap.window }, snap.fixedTokens);
  // The share of the room left after fixed overhead the target is.
  const room = Math.max(0, snap.window - snap.fixedTokens);
  const targetPct = room > 0 ? (target - snap.fixedTokens) / room : settings.autoFoldTargetPct;
  const tail = snap.layout?.tail;
  const lines = snap.lines || { autoFoldPct: settings.autoFoldPct, autoFoldForcePct: settings.autoFoldForcePct, official: 0, officialPct: 0, clamped: false, nudgeStage: settings.autoFoldPct < settings.autoFoldForcePct };
  // With the token cap in effect the lines read as tokens (180K), not a share of a large window (18%).
  const at = (share) => (lines.capped && snap.window > 0 ? kTokens(share * snap.window) : pct(share));
  const hard = hardLine(settings, snap.window);
  const clampedTo = [...new Set([lines.autoFoldPct, lines.autoFoldForcePct].filter((value, index) => value !== [settings.autoFoldPct, settings.autoFoldForcePct][index]).map(pct))].join(" / ");
  // With reminders off the turn-end rule waits for none: it folds above the
  // auto-fold line (l2.js autoFold), so the rule says so.
  const ruleKey = lines.nudgeStage === false ? "detail.ruleOnSingle" : settings.nudge ? "detail.ruleOn" : "detail.ruleOnNoNudge";
  out.push("", t("detail.auto"));
  out.push(...pairs([
    [t("detail.rule"), settings.autoFold
      ? t(ruleKey, { pct: at(lines.autoFoldPct), nudges: settings.autoFoldAfterNudges, force: at(lines.autoFoldForcePct), target: kTokens(target), targetPct: pct(targetPct) }) +
        // l2.js autoFold: after a digest that folded all it could, the next waits for growth or the hard force line (provider tokens).
        t("detail.ruleGrowth", { step: kTokens(settings.nudgeGrowthTokens), forced: lines.capped || hard < snap.window * settings.forcePct ? kTokens(hard) : pct(settings.forcePct) }) +
        (settings.midTurnFold ? t(settings.midTurnCurrent ? "detail.ruleMidTurnCurrent" : "detail.ruleMidTurn", { force: at(lines.autoFoldForcePct) }) : "") +
        (settings.autoFoldMaxTokens > 0 ? t(lines.capped ? "detail.ruleCapped" : "detail.ruleCapIdle", { cap: kTokens(settings.autoFoldMaxTokens), hard: kTokens(hard) }) : "") +
        (settings.autoFoldMaxTokensRequested > 0 && settings.autoFoldMaxTokensRequested < settings.autoFoldMaxTokens ? t("detail.ruleCapFloor", { asked: kTokens(settings.autoFoldMaxTokensRequested), cap: kTokens(settings.autoFoldMaxTokens) }) : "")
      : t("detail.ruleOff")],
    [t("detail.official"), layer.engine?.pressureConfigError ? t("detail.officialOff")
      : lines.official > 0
      ? t("detail.officialValue", { tokens: kTokens(lines.official), pct: `${Math.round(lines.officialPct * 100)}%` }) + (lines.clamped ? t("detail.officialClamped", { pct: clampedTo }) + (lines.nudgeStage === false && settings.nudge ? t("detail.officialNoStage") : "") : "")
      : t("detail.officialUnknown")],
    [t("detail.last"), snap.lastAutoFold ? localizeOutcome(snap.lastAutoFold.outcome, t) : t("detail.lastNone")],
    ...(settings.midTurnFold ? [[t("detail.midTurn"), t("detail.midTurnValue", {
      landed: snap.midTurnLanded || 0,
      current: settings.midTurnCurrent ? t("detail.midTurnCurrent", { count: snap.midTurnCurrentLanded || 0 }) : "",
      last: snap.lastMidTurnFold ? localizeOutcome(snap.lastMidTurnFold.outcome, t) : t("detail.midTurnNone"),
    })]] : []),
    [t("detail.lastError"), lastErrorText(agent, t)],
    [t("detail.lastRejection"), lastRejectionText(agent, t)],
    [t("detail.tail"), tail
      ? t("detail.tailValue", { rounds: tail.rounds, tokens: kTokens(tail.tokens * (snap.scale || 1)), cap: tail.capped && settings.protectedTailPct ? t("detail.tailCapped", { pct: shareText(tailCapShare(settings, snap.window)) }) : "" })
      : t("detail.tailUnknown")],
  ]));

  // 4. Foldable ranges
  // Ranges are local estimates (like section 2); the header also gives the provider's count.
  out.push("", t("detail.ranges", { tokens: kTokens(snap.foldable), provider: kTokens(snap.foldable * (snap.scale || 1)) }));
  if (!snap.runs.length) out.push(`  ${t("detail.rangesNone")}`);
  // Surface order, not seq order: a run that starts at a fold has its later seq.
  const runs = [...snap.runs].sort((left, right) => (left.rows?.[0]?.index ?? left.start) - (right.rows?.[0]?.index ?? right.start));
  const shown = options.full ? runs : runs.slice(0, 8);
  // A fold's seq is where it was written (when it landed), so a run that
  // starts or ends at one would print backwards (s01040–s00075). Name the fold.
  const refOf = (row, fallback) => (row?.stratum === "fold" && row.id ? t("detail.rangeFoldRef", { id: row.id, ref: row.ref }) : fallback);
  let foldNote = null;
  for (const run of shown) {
    const first = run.rows?.[0];
    const last = run.rows?.at(-1);
    if (!foldNote && (first?.stratum === "fold" || last?.stratum === "fold")) {
      foldNote = t("detail.rangeFoldNote", { example: first?.stratum === "fold" ? refOf(first, run.startRef) : refOf(last, run.endRef), compress: `${run.startRef}–${run.endRef}` });
    }
    out.push(`  ${t("detail.range", {
      start: refOf(first, run.startRef),
      end: refOf(last, run.endRef),
      tokens: kTokens(run.tokens),
      count: run.count,
      cards: run.cards ? t("detail.rangeCards", { n: run.cards }) : "",
      folds: run.folds ? t("detail.rangeFolds", { n: run.folds, tier: Math.min(run.tier, 3) }) : "",
    })}`);
    if (options.full) {
      for (const item of run.rows) out.push(`      ${item.ref}  ${item.stratum === "card" ? `card ${item.id}` : item.stratum === "fold" ? `fold ${item.id} T${item.tier}` : item.role}  ${kTokens(item.tokens)}  ${item.preview || ""}`.trimEnd());
    }
  }
  if (foldNote) out.push(`  ${foldNote}`);
  if (runs.length > shown.length) out.push(`  ${t("detail.rangesMore", { n: runs.length - shown.length })}`);
  if (runs.length && !options.full) out.push(`  ${t("detail.rangesFull")}`);
  if (snap.pending.length) {
    out.push(`  ${t("detail.pending", { list: snap.pending.map((fold) => `${fold.id} T${fold.tier || 1} ~${kTokens(fold.tokens - fold.foldTokens)}`).join(", ") })}`);
  }

  // 5. Cache and cost
  const ledger = readLedger(agent.session?.id, snap.usage.length, { priceMiss: settings.priceMiss, priceHit: settings.priceHit });
  const byLayer = Object.entries(ledger.byLayer).map(([layerName, count]) => `${layerName} ${count}`).join(" · ");
  out.push("", t("detail.cache"));
  out.push(...pairs([
    [t("detail.hitRate"), snap.hitRate === null ? t("detail.noUsage") : pct(snap.hitRate)],
    ...(snap.usage.length ? [[t("detail.hitRecent"), snap.usage.slice(-5).map((item) => pct(item.rate)).join("  ")]] : []),
    [t("detail.landed"), `${ledger.count}${byLayer ? `  (${byLayer})` : ""}`],
    [t("detail.rebilled"), `~${kTokens(ledger.rebilled)}`],
    [t("detail.reclaimed"), t("detail.reclaimedValue", { tokens: kTokens(ledger.reclaimed) })],
    [t("detail.net"), t("detail.netValue", { tokens: signed(ledger.net), ratio: `${settings.priceHit}/${settings.priceMiss}` }) + scaleNote(ledger.scaleMin, ledger.scaleMax, t) + (ledger.net < 0 && ledger.projectedNet > 0 ? t("detail.netEarly") : "")],
    ...paybackRows(ledger, t),
  ]));

  // 6. Recent context changes (the dock's record)
  out.push("", t("detail.changes"));
  const events = readActivity(agent.session?.id).events.slice(-(options.changes || 5));
  if (!events.length) out.push(`  ${t("detail.changesNone")}`);
  const label = (event) =>
    event.layer === "L1" ? t("detail.changeL1")
      : event.layer === "L2" ? t(event.auto ? "detail.changeL2auto" : "detail.changeL2", { tier: event.tier || 1 })
        : event.layer === "ctx" ? t("detail.changeCtx")
          : t("detail.changeOfficial");
  out.push(...table(events.map((event) => [
    `${new Date(event.at).toTimeString().slice(0, 8)}  ${label(event)}${event.id ? `  ${idsText(event.id, t, { count: event.idCount })}` : ""}`,
    event.reclaimed ? t("detail.changeReclaimed", { tokens: kTokens(event.reclaimed) }) : "",
  ])));

  // 7. Diagnostic info: the same block the dshDiagnosisStrata service gives (lib/diagnosis.js), to copy whole.
  const block = diagnosisBlock(agent, settings, reset);
  if (block) out.push("", t("detail.diagnosis"), "```", block, "```");
  return out.join("\n");
}

/** This session's status block, or "" when it cannot be built. */
function diagnosisBlock(agent, settings, reset) {
  try {
    return renderStatusBlock(statusFacts({ settings, sessionId: agent.session?.id || "", reset }), { version: buildInfo().version });
  } catch {
    return "";
  }
}

/** Which ratio the ledger's local estimates were converted at: "(按 ×1.18 换算)", or a range when it moved. */
function scaleNote(from, to, t) {
  if (!(from > 0) || !(to > 0)) return "";
  const a = from.toFixed(2);
  const b = to.toFixed(2);
  return a === b ? t("detail.scaleNote", { scale: a }) : t("detail.scaleNoteRange", { from: a, to: b });
}

const signed = (tokens) => `${tokens < 0 ? "−" : tokens > 0 ? "+" : ""}${kTokens(Math.abs(tokens))}`;

/** Why the last change landed: the cost check (with its request guess) or a line that skips it. */
function landingText(last, t) {
  if (last.landing === "forced") return t("detail.landingForced");
  if (last.landing === "pressured") return t("detail.landingPressured");
  if (last.landing === "cost") return t("detail.landingCost", { remaining: last.remaining });
  return "";
}

/** Payback of the last change, requests until the net turns positive, and the projected net. */
function paybackRows(ledger, t) {
  const last = ledger.last;
  if (!last) return [];
  const id = last.id ? idsText(last.id, t, { count: last.idCount }) : last.layer;
  const landing = landingText(last, t);
  const note = scaleNote(last.scale, last.scale, t);
  const rows = [[t("detail.payback"),
    (last.payback === 0 ? t("detail.paybackFree", { id })
      : Number.isFinite(last.payback) ? t("detail.paybackValue", { id, payback: last.payback, since: last.since, landing })
        : t("detail.paybackNever", { id, landing })) + note]];
  rows.push([t("detail.breakEven"),
    ledger.toBreakEven === 0 ? t("detail.breakEvenDone")
      : Number.isFinite(ledger.toBreakEven) ? t("detail.breakEvenValue", { n: ledger.toBreakEven, per: kTokens(ledger.perRequest) })
        : t("detail.breakEvenNever")]);
  rows.push([t("detail.projected"), t("detail.projectedValue", { tokens: signed(ledger.projectedNet) })]);
  return rows;
}

/** The last L1/L2 failure of this process: layer, id, time, Strata's own message (already scrubbed). */
function lastErrorText(agent, t) {
  const error = lastActivityError(agent.session?.id);
  if (!error) return t("detail.lastErrorNone");
  const what = `${t(error.layer === "L1" ? "detail.lastErrorL1" : "detail.lastErrorL2")}${error.id ? ` ${idsText(error.id, t, { count: error.idCount })}` : ""}`;
  const current = readActivity(agent.session?.id).error;
  const red = current && current.at === error.at && Date.now() - error.at < 10 * 60 * 1000;
  return t("detail.lastErrorValue", {
    time: new Date(error.at).toTimeString().slice(0, 8),
    what,
    message: `${error.message}${error.timeout ? t("detail.lastErrorTimeout") : ""}`,
    dock: red ? t("detail.lastErrorDock") : "",
  });
}

/** Package version, commit (or why there is none) and the code hash (lib/version.js). */
export function versionText(t, info = buildInfo()) {
  const source = t(`detail.versionSource.${info.source || ""}`);
  return t("detail.versionValue", {
    version: info.version || "?",
    commit: info.commit ? t("detail.versionCommit", { commit: info.commit.slice(0, 7), source }) : t("detail.versionNoCommit", { source }),
    code: info.code,
  });
}

/** The last landing a check refused (too small, does not pay back, not smaller than its range): neutral, never red. */
function lastRejectionText(agent, t) {
  const rejection = lastActivityRejection(agent.session?.id);
  if (!rejection) return t("detail.lastRejectionNone");
  const what = `${t(rejection.layer === "L1" ? "detail.lastErrorL1" : "detail.lastErrorL2")}${rejection.id ? ` ${idsText(rejection.id, t, { count: rejection.idCount })}` : ""}`;
  return t("detail.lastRejectionValue", { time: new Date(rejection.at).toTimeString().slice(0, 8), what, message: localizeRejection(rejection.message, t) });
}

/**
 * Archives of sessions that are neither this one, open in this process, nor
 * written by another live DSH; and how many are kept only because 0.5.5 or
 * earlier wrote their `owner` last (lib/owner.js). null: DSH does not say
 * which sessions are open. One this process has closed is ended, its mark or not.
 */
function endedRows(layer, agent) {
  const { known, names: open } = openSessions(layer.engine?.ctx, layer.engine);
  if (!known) return null;
  if (agent?.session?.id) open.addSession(agent.session.id);
  // This session's own folder, wherever its root is pinned.
  const own = layer.dir?.(agent);
  recoverAside(archiveRootFor(layer.settings));
  const rows = listSessionArchives(archiveRootFor(layer.settings), { byHand: true }).filter((row) => row.dir !== own && !open.has(row.key));
  return { ended: rows.filter((row) => !row.liveElsewhere), old: rows.filter((row) => row.liveElsewhere && row.oldOwner && row.files > 0).length };
}

/** Archives of 0.5.5 a preview has warned of: folder → a digest of what was in it then (`print`). @type {Map<string, string>} */
export const warnedOld = new Map();
const digestOf = (print) => createHash("sha256").update(print).digest("hex").slice(0, 32);

/**
 * /strata purge ended [archived] [confirm]. Without `archived`, sessions archived
 * in DSH are kept, and so is every session while DSH's archive state cannot be
 * read (lib/retention.js). `archived` takes them too, behind its own confirm.
 * An archive 0.5.5 or earlier left goes by the 24-hour rule alone (lib/owner.js):
 * only after a preview in this process has named it, as it still is.
 */
function purgeEnded(layer, agent, t, { confirmed, includeArchived }) {
  // Deleted in some other way since.
  for (const dir of warnedOld.keys()) if (!existsSync(dir)) warnedOld.delete(dir);
  const found = endedRows(layer, agent);
  if (!found) return { kind: "success", text: t("purgeEnded.openUnknown") };
  const { ended, old: keptOld } = found;
  const { removable, archived, unknown } = splitByArchiveState(ended, readArchiveState(layer.engine?.ctx));
  const held = [...archived, ...unknown];
  const rows = includeArchived ? ended : removable;
  const oldNote = keptOld ? t("purgeEnded.keptOld", { sessions: keptOld }) : "";
  const keptNote = includeArchived ? oldNote : [
    oldNote,
    archived.length ? t("purgeEnded.keptArchived", { sessions: archived.length }) : "",
    unknown.length ? t("purgeEnded.keptUnknown", { sessions: unknown.length }) : "",
    held.length ? t("purgeEnded.includeArchived") : "",
  ].filter(Boolean).join("\n");
  if (!rows.length) return { kind: "success", text: [t("purgeEnded.none"), keptNote].filter(Boolean).join("\n") };
  if (!confirmed) {
    const bytes = rows.reduce((sum, row) => sum + row.bytes, 0);
    const warning = includeArchived ? t("purgeEnded.warningArchived", { sessions: rows.length, mb: mb(bytes), archived: held.length }) : t("purgeEnded.warning", { sessions: rows.length, mb: mb(bytes) });
    const old = rows.filter((row) => row.oldOwner);
    for (const row of old) warnedOld.set(row.dir, digestOf(row.print));
    const oldWarning = old.length ? t("purgeEnded.oldVersion", { sessions: old.length }) : "";
    return { kind: "success", text: [warning, oldWarning, keptNote, t(includeArchived ? "purgeEnded.confirmArchived" : "purgeEnded.confirm")].filter(Boolean).join("\n") };
  }
  const go = rows.filter((row) => !row.oldOwner || warnedOld.get(row.dir) === digestOf(row.print));
  const unseen = rows.length - go.length;
  const unseenNote = unseen ? t("purgeEnded.oldUnseen", { sessions: unseen, command: `/strata purge ended${includeArchived ? " archived" : ""}` }) : "";
  if (!go.length) return { kind: "success", text: [unseenNote, keptNote].filter(Boolean).join("\n") };
  const removed = purgeSessions(go, { byHand: true });
  for (const row of go) warnedOld.delete(row.dir);
  const broken = removed.incomplete + removed.cut;
  const partial = broken ? t("purgeEnded.incomplete", { sessions: broken }) : "";
  const whole = removed.kept - removed.cut;
  const inUse = whole ? t("purgeEnded.kept", { sessions: whole }) : "";
  return { kind: "success", text: [t("purgeEnded.done", { sessions: removed.sessions, files: removed.files, mb: mb(removed.bytes) }), unseenNote, inUse, partial, keptNote].filter(Boolean).join("\n") };
}

/**
 * /strata [help | status | detail [full] | search <words> | purge [ended [archived]] [confirm]]
 * @param {any} layer - StrataLayer
 * @param {any} agent
 * @param {string} input - text after /strata
 * @param {{ language?: string }} [options]
 */
export function runCommand(layer, agent, input, options = {}) {
  const t = translator(options.language);
  const [verb = "", ...rest] = String(input || "").trim().split(/\s+/).filter(Boolean);
  switch (verb.toLowerCase()) {
    case "":
    case "help":
    case "?":
      return { kind: "success", text: helpText(t) };
    case "status":
      return { kind: "success", text: shortStatus(layer, agent, t) };
    case "detail":
      return { kind: "success", text: detailText(layer, agent, t, { full: /^(full|all)$/i.test(rest[0] || "") }) };
    case "search":
      if (!rest.length) return { kind: "error", text: t("searchUsage") };
      return { kind: "success", text: layer.search(agent, { query: rest.join(" "), limit: 10 }) };
    case "purge": {
      // Exact forms only; anything else (extra words included) shows usage and deletes nothing.
      const form = rest.map((word) => word.toLowerCase()).join(" ");
      switch (form) {
        case "":
          return { kind: "success", text: purgeWarning(t) };
        case "confirm": {
          const removed = purgeArchive(layer.dir(agent));
          return { kind: "success", text: [t("purge.done", { files: removed.files, mb: mb(removed.bytes) }), removed.kept ? t("purge.keptOthers", { files: removed.kept }) : ""].filter(Boolean).join("\n") };
        }
        case "ended":
          return purgeEnded(layer, agent, t, { includeArchived: false, confirmed: false });
        case "ended confirm":
          return purgeEnded(layer, agent, t, { includeArchived: false, confirmed: true });
        case "ended archived":
          return purgeEnded(layer, agent, t, { includeArchived: true, confirmed: false });
        case "ended archived confirm":
          return purgeEnded(layer, agent, t, { includeArchived: true, confirmed: true });
        default:
          return { kind: "error", text: t("purgeUsage") };
      }
    }
    default:
      return { kind: "error", text: `${t("unknown", { verb })}\n${helpText(t)}` };
  }
}
