// The dock's plain-language line and hover text (0.5).
//
// Built on the server in the UI language the dock reports, from figures that
// already exist: the ledger (reclaimed, net saving, requests to break even),
// the activity record (landings, last rejection, last failure, usage at the
// last turn end) and the fold lines for the session's window. No new
// estimate: the numbers match /strata detail.
//
// "Saved" is the ledger's estimated net saving in this DSH process
// (cache-hit tokens not sent again minus the one-time re-billing, at the
// cache-miss price), not the raw reclaim: the
// reclaim is context room, the net is what the user pays less. Right after a
// landing the net is negative; the line then says when it turns positive.

import { lastActivityRejection, readActivity } from "./activity.js";
import { readLedger } from "./ledger.js";
import { foldLines, readSettings } from "./settings.js";
import { localizeRejection, pct } from "./command.js";
import { resetHint } from "./reset.js";
import { slashPath } from "./archive.js";

const ERROR_MS = 10 * 60 * 1000;

/** Same rounding as /strata detail (one decimal): 0.184 → "18.4%", 0.5 → "50%". */
export const plainPct = pct;

const oneDecimal = (value) => value.toFixed(1);

/**
 * Token counts for the dock: at most one decimal, K below a million and M
 * from there ("1.4M", not "1393.0K"); /strata detail keeps its own format.
 */
export function plainTokens(tokens) {
  if (!Number.isFinite(tokens)) return "∞";
  const sign = tokens < 0 ? "-" : "";
  const abs = Math.abs(tokens);
  if (abs < 1000) return `${sign}${Math.round(abs)}`;
  const k = Math.round(abs / 100) / 10;
  if (k < 1000) return `${sign}${oneDecimal(k)}K`;
  return `${sign}${oneDecimal(Math.round(abs / 100_000) / 10)}M`;
}
const kTokens = plainTokens;

const hhmm = (at) => new Date(at).toTimeString().slice(0, 5);

function eventWhat(event, t) {
  if (event.layer === "L1") return t("plain.whatCard");
  if (event.layer === "ctx") return t("plain.whatCtx");
  // No count of parts: DSH's own compaction row counts records, not folds.
  if (event.layer === "L2") return t(event.auto ? "plain.whatAuto" : "plain.whatModel");
  return t("plain.whatOfficial");
}

/**
 * When the next turn end folds, by the same conditions as l2.js autoFold:
 * reminders follow foldable growth (nudgeGrowthTokens, l2.js nudge), not the
 * auto-fold line;
 * above the force line, or above the auto-fold line once enough reminders
 * went unanswered (none needed with reminders off); after a digest that
 * folded all it could, it also waits for new foldable work (or forcePct).
 */
function nextText(settings, lines, ratio, usage, t) {
  if (!settings.autoFold) return t("plain.nextOff");
  // With the token cap in effect the lines read as tokens (180K), not a share of a large window (18%).
  const at = (share) => (lines.capped && usage.window > 0 ? kTokens(share * usage.window) : plainPct(share));
  const hard = Number.isFinite(lines.forcePct) ? lines.forcePct : settings.forcePct;
  const midTurn = settings.midTurnFold ? t("plain.nextMidTurn", { force: at(lines.autoFoldForcePct) }) : "";
  const stage = settings.nudge && lines.nudgeStage !== false;
  if (ratio < lines.autoFoldPct) {
    return (stage
      ? t("plain.nextNudge", { step: kTokens(settings.nudgeGrowthTokens), pct: at(lines.autoFoldPct), n: settings.autoFoldAfterNudges, force: at(lines.autoFoldForcePct) })
      : t("plain.nextLine", { pct: at(lines.autoFoldPct) })) + midTurn;
  }
  const unanswered = Number(usage.unanswered) || 0;
  const due = ratio >= lines.autoFoldForcePct || !settings.nudge || unanswered >= settings.autoFoldAfterNudges;
  if (!due) {
    return t("plain.nextWaitNudge", { pct: at(lines.autoFoldPct), left: settings.autoFoldAfterNudges - unanswered, force: at(lines.autoFoldForcePct) }) + midTurn;
  }
  const scale = Number(usage.scale) > 0 ? Number(usage.scale) : 1;
  // l2.js compares local estimates (step / scale); the hover shows both sides by the provider's count.
  const grown = (Number(usage.foldable) || 0) - (Number(usage.autoFoldedAt) || 0);
  const waiting = ratio < hard && usage.autoExhausted === true && usage.autoFoldedAt != null
    && grown < settings.nudgeGrowthTokens / scale;
  if (waiting) {
    return t("plain.nextWaitGrowth", { step: kTokens(settings.nudgeGrowthTokens), sofar: kTokens(Math.max(0, grown) * scale), forced: at(hard) }) + midTurn;
  }
  return t("plain.nextAbove", { pct: at(lines.autoFoldPct) }) + midTurn;
}

/**
 * Both texts in one go; the dock picks one by its switch (dockDetails) and
 * whether a new notice is still on show: `short` is the chip's steady state
 * (no product name, at most 12 CJK characters), `line` the full sentence (the
 * chip with details on, the 8 s notice, the hover card's first sentence and
 * the aria-label). `kind` names the line's template, so the dock can tell a
 * new state ("early" → "saved") from a number that merely moved. `last` and
 * `details` split `hover` (kept for older docks); `rejection` and `error`
 * carry their time, so the dock can tell a new one.
 * @param {string} sessionId
 * @param {(key: string, params?: object) => string} t
 * `resetHint` is true while the settings-reset hint (lib/reset.js) is in the
 * details and the dock has not acknowledged it; it shows there only once.
 * @param {{ settings?: any, now?: number, reset?: { bak: string, seen?: boolean } | null }} [options]
 * @returns {{ kind: string, short: string, line: string, hover: string[], last: string, details: string[], rejection: { at: number, text: string } | null, error: { at: number, text: string } | null, resetHint: boolean }}
 */
export function plainStatus(sessionId, t, { settings = readSettings(), now = Date.now(), reset = resetHint() } = {}) {
  const activity = readActivity(sessionId);
  const usage = activity.usage;
  const ledger = readLedger(sessionId, usage?.requests || 0, { priceMiss: settings.priceMiss, priceHit: settings.priceHit });
  const ratio = usage && usage.window > 0 ? usage.totalTokens / usage.window : NaN;

  let line;
  let short;
  let kind;
  // The ledger and events live in this process; after a restart the surface may already hold folds.
  const folds = (usage?.tiers || []).reduce((sum, n) => sum + (Number(n) || 0), 0);
  const cards = Number(usage?.cards) || 0;
  const earlier = ledger.count === 0 && folds + cards > 0;
  if (ledger.count > 0 && ledger.net >= 0) {
    kind = "saved";
    line = t("plain.lineSaved", { tokens: kTokens(ledger.net), count: ledger.count });
    short = t("plain.shortSaved", { tokens: kTokens(ledger.net) });
  } else if (ledger.count > 0 && Number.isFinite(ledger.toBreakEven)) {
    kind = "early";
    line = t("plain.lineEarly", { count: ledger.count, n: ledger.toBreakEven });
    short = t("plain.shortCount", { count: ledger.count });
  } else if (ledger.count > 0) {
    kind = "count";
    line = t("plain.lineCount", { count: ledger.count });
    short = t("plain.shortCount", { count: ledger.count });
  } else if (Number.isFinite(ratio)) {
    kind = "idle";
    line = t(earlier ? "plain.lineIdleRestart" : "plain.lineIdle", { pct: plainPct(ratio) });
    short = t("plain.shortIdle", { pct: plainPct(ratio) });
  } else {
    kind = "waiting";
    line = t("plain.lineWaiting");
    short = t("plain.shortWaiting");
  }

  const hover = [];
  const last = activity.events.at(-1);
  hover.push(!last
    ? earlier ? t("plain.lastNoneRestart", { folds, cards }) : t("plain.lastNone")
    : last.reclaimed
      ? t("plain.last", { time: hhmm(last.at), what: eventWhat(last, t), tokens: kTokens(last.reclaimed) })
      : t("plain.lastNoTokens", { time: hhmm(last.at), what: eventWhat(last, t) }));
  if (Number.isFinite(ratio)) {
    hover.push(t("plain.usage", { pct: plainPct(ratio), used: kTokens(usage.totalTokens), window: kTokens(usage.window) }));
    const lines = foldLines(settings, { window: usage.window, ...(usage.route || {}) });
    hover.push(nextText(settings, lines, ratio, usage, t));
  }
  const error = activity.error && now - activity.error.at < ERROR_MS ? activity.error : null;
  const rejection = lastActivityRejection(sessionId);
  // No raw error text here: it is English and technical; /strata detail has it.
  const errorText = error
    ? t(error.timeout ? "plain.errorTimeout" : "plain.error", { time: hhmm(error.at), what: t(error.layer === "L1" ? "plain.rejectionCard" : "plain.rejectionFold") })
    : "";
  const rejectionText = rejection
    ? t("plain.rejection", { time: hhmm(rejection.at), what: t(rejection.layer === "L1" ? "plain.rejectionCard" : "plain.rejectionFold"), reason: localizeRejection(rejection.message, t) })
    : "";
  if (error) hover.push(errorText);
  else if (rejection && (!last || rejection.at > last.at)) hover.push(rejectionText);
  else if (ledger.count > 0) hover.push(t("plain.savedNote", { reclaimed: kTokens(ledger.reclaimed) }));
  const showReset = Boolean(reset && !reset.seen);
  if (showReset) hover.push(resetText(reset, t));
  return {
    kind,
    short,
    line,
    hover,
    last: hover[0],
    details: hover.slice(1),
    rejection: rejection ? { at: rejection.at, text: rejectionText } : null,
    error: error ? { at: error.at, text: errorText } : null,
    resetHint: showReset,
  };
}

/** The settings-reset hint (lib/reset.js), in the UI language; /strata detail uses the same text. */
export function resetText(reset, t) {
  return t("plain.reset", { bak: slashPath(reset.bak) });
}

/** The one-time first-run note, in the UI language. */
export function introText(t, settings = readSettings()) {
  return { text: t("plain.intro", { mode: t(`mode.${settings.mode || "cost"}`) }), close: t("plain.introClose") };
}
