// Tunables (design §3).
//
// Precedence for every knob: STRATA_* environment variable > the settings page
// (the strata-gate row's Config, published into a process-wide store by
// gate.js) > the built-in default. Internal knobs (price ratio, upgrade factor,
// minimum batch, L1 caps, ...) are environment-only and not on the page.
//
// The engine of a preset row is built from the row the gate rewrites, so it
// never sees the gate's Config directly: the gate publishes its values here and
// every StrataLayer reads them through liveSettings(), which re-reads when the
// page or the environment changes. Mode and line changes therefore apply at the
// next turn end or step of every open session; the archive location applies to
// sessions that start after the change.

function num(env, name, fallback) {
  const value = Number(env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * A share of the window from the environment, read like the settings page:
 * 0.5 and 50 both mean half (a value above 1 is a percentage).
 */
function pct(env, name, fallback) {
  const value = num(env, name, fallback);
  return value === fallback ? fallback : value > 1 ? value / 100 : value;
}

const off = (value) => /^(0|off|false|no)$/i.test(String(value ?? "").trim());
const has = (env, name) => env[name] !== undefined && String(env[name]).trim() !== "";

/**
 * Modes (settings page `mode`, env STRATA_PRESET). "cost" (default) folds late
 * and only at turn end: fewer cache misses, more context carried. "quality"
 * keeps the context small: lower lines and target, and automatic digests may
 * also land mid-turn. "custom" takes the advanced fields of the page.
 * Explicit STRATA_* values override the mode.
 */
export const PRESETS = {
  cost: { autoFoldPct: 0.5, autoFoldForcePct: 0.6, autoFoldTargetPct: 0.3, protectedTailPct: 0.1, nudge: true, midTurnFold: false, midTurnCurrent: false },
  quality: { autoFoldPct: 0.25, autoFoldForcePct: 0.35, autoFoldTargetPct: 0.15, protectedTailPct: 0.1, nudge: true, midTurnFold: true, midTurnCurrent: true },
};
export const MODES = ["cost", "quality", "custom"];

/** Page defaults. Custom starts from the cost values. */
export const PAGE_DEFAULTS = {
  mode: "cost",
  autoFold: true,
  nudge: true,
  autoFoldPct: 50,
  autoFoldForcePct: 60,
  autoFoldTargetPct: 30,
  protectedTailPct: 10,
  midTurnFold: false,
  midTurnCurrent: false,
  autoFoldMaxTokens: 0,
  archiveDir: "",
  archiveMaxMB: 1024,
  archiveCapMB: 0,
  archiveKeepDays: 0,
  dockDetails: false,
  takeOverChatPreset: false,
};

// ------------------------------------------------------------------ store

const STORE = Symbol.for("@lightcheng/dsh-strata/settings-page");
/** @returns {{ values: Record<string, any> | null, version: number }} */
function store() {
  globalThis[STORE] ??= { values: null, version: 0 };
  return globalThis[STORE];
}

/** Unwrap a schemastery volatile reference, leaving plain objects as they are. */
export function unwrapConfig(raw) {
  const value = raw && typeof raw.get === "function" ? raw.get() : raw;
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** Publish the settings page's values (gate.js). null clears them. */
export function setPageConfig(raw) {
  const s = store();
  s.values = raw == null ? null : { ...unwrapConfig(raw) };
  s.version += 1;
}

/** The values the page last published (raw, before defaults). */
export function pageConfig() {
  return store().values;
}

// ------------------------------------------------------------------ resolve

const ratio = (value, fallback, { allowZero = false } = {}) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0)) return fallback;
  return n > 1 ? n / 100 : n;
};

/** The token cap as entered (environment, else page), 0 when off or not a positive number. */
function capInput(env, p) {
  const raw = has(env, "STRATA_AUTO_FOLD_MAX_TOKENS") ? (off(env.STRATA_AUTO_FOLD_MAX_TOKENS) ? 0 : env.STRATA_AUTO_FOLD_MAX_TOKENS) : p.autoFoldMaxTokens;
  if (raw === null || raw === undefined || raw === "" || typeof raw === "boolean") return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

const capOf = (requested) => (requested > 0 ? Math.max(requested, CAP.minTokens) : 0);

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {Record<string, any> | null} [page] - settings page values (raw)
 */
export function readSettings(env = process.env, page = pageConfig()) {
  const p = page && typeof page === "object" ? page : {};
  const pageHas = (key) => p[key] !== undefined && p[key] !== null && p[key] !== "";
  const envMode = has(env, "STRATA_PRESET") ? String(env.STRATA_PRESET).trim().toLowerCase() : "";
  const pageMode = pageHas("mode") ? String(p.mode).trim().toLowerCase() : "";
  const modeOf = (value) => (MODES.includes(value) ? value : "cost");
  const mode = envMode ? modeOf(envMode) : pageMode ? modeOf(pageMode) : "cost";
  // The page always carries every key (its Config fills defaults), so the
  // default mode reads as "default", not "page".
  const modeSource = envMode ? "env" : pageMode && pageMode !== PAGE_DEFAULTS.mode ? "page" : "default";
  // Custom starts from cost and takes the page's advanced fields.
  const base = mode === "custom"
    ? {
      autoFoldPct: ratio(p.autoFoldPct, PRESETS.cost.autoFoldPct),
      autoFoldForcePct: ratio(p.autoFoldForcePct, PRESETS.cost.autoFoldForcePct),
      autoFoldTargetPct: ratio(p.autoFoldTargetPct, PRESETS.cost.autoFoldTargetPct),
      protectedTailPct: ratio(p.protectedTailPct, PRESETS.cost.protectedTailPct, { allowZero: true }),
      midTurnFold: typeof p.midTurnFold === "boolean" ? p.midTurnFold : PAGE_DEFAULTS.midTurnFold,
      midTurnCurrent: typeof p.midTurnCurrent === "boolean" ? p.midTurnCurrent : PAGE_DEFAULTS.midTurnCurrent,
    }
    : PRESETS[mode];
  const flag = (name, fallback) => (has(env, name) ? !off(env[name]) : fallback);
  const pageFlag = (key, fallback) => (typeof p[key] === "boolean" ? p[key] : fallback);
  // Mid-turn digests: quality or custom only (cost stays turn-end only).
  const midTurnAllowed = mode !== "cost";
  const midTurnFold = midTurnAllowed && flag("STRATA_MID_TURN_FOLD", base.midTurnFold);
  return {
    /** "cost", "quality" or "custom" (see PRESETS). Kept as `preset` for older readers. */
    preset: mode,
    mode,
    /** Where the mode came from: "env", "page" or "default". */
    modeSource,
    /** L2 nudges (the model is asked to fold). Off leaves folding to automatic digests; compress stays available. */
    nudge: flag("STRATA_NUDGE", pageFlag("nudge", base.nudge)),
    /** Quality / custom: land automatic digests of earlier turns before a step when context is above the force line. */
    midTurnFold,
    /** With mid-turn digests: also digest the current turn's completed tool rounds outside the protected tail. */
    midTurnCurrent: midTurnFold && flag("STRATA_MID_TURN_CURRENT", base.midTurnCurrent),
    /** Fallback window when the routed model reports none. */
    contextWindow: num(env, "STRATA_CONTEXT_WINDOW", 1_000_000),
    /** L1 stops above this share of the window (design: 0.65, was a fixed 650K). */
    l1StopRatio: num(env, "STRATA_L1_STOP_RATIO", 0.65),
    /** Nudge when foldable tokens grew this much since the last fold / nudge. */
    nudgeGrowthTokens: num(env, "STRATA_NUDGE_GROWTH_TOKENS", 50_000),
    /** Above this share of the window, nudge every turn and land folds regardless of cost. */
    forcePct: pct(env, "STRATA_FORCE_PCT", 0.75),
    /** An ignored nudge re-arms after this share of nudgeGrowthTokens (below forcePct). */
    nudgeRearmRatio: num(env, "STRATA_NUDGE_REARM_RATIO", 0.5),
    /** ... and after this share above forcePct. */
    nudgeForcedRearmRatio: num(env, "STRATA_NUDGE_FORCED_REARM_RATIO", 0.25),
    /** Model-free folds (automatic extractive digests). STRATA_AUTO_FOLD=off disables them. */
    autoFold: has(env, "STRATA_AUTO_FOLD") ? !off(env.STRATA_AUTO_FOLD) : pageFlag("autoFold", true),
    /** Fold automatically at turn end above this share once autoFoldAfterNudges nudges went unanswered ... */
    autoFoldPct: pct(env, "STRATA_AUTO_FOLD_PCT", base.autoFoldPct),
    autoFoldAfterNudges: num(env, "STRATA_AUTO_FOLD_AFTER_NUDGES", 2),
    /** ... and above this share regardless of nudges. */
    autoFoldForcePct: pct(env, "STRATA_AUTO_FOLD_FORCE_PCT", base.autoFoldForcePct),
    /** Fold the oldest runs until the context would drop to about this share. */
    autoFoldTargetPct: pct(env, "STRATA_AUTO_FOLD_TARGET_PCT", base.autoFoldTargetPct),
    /** Optional absolute cap on the fold line, in tokens (0 = off, the default; every mode). Below CAP.minTokens it reads as CAP.minTokens. STRATA_AUTO_FOLD_MAX_TOKENS wins (0 or off turns it off). */
    autoFoldMaxTokens: capOf(capInput(env, p)),
    /** The cap as entered, before the CAP.minTokens floor (0 = off); /strata detail says when the floor applied. */
    autoFoldMaxTokensRequested: capInput(env, p),
    /** A digest keeps at most this share of the folded text (characters), at least 1200 characters. */
    autoDigestRatio: num(env, "STRATA_AUTO_DIGEST_RATIO", 0.12),
    /** Minimum batch reclaim; smaller batches stay pending. max(this, window × minBenefitRatio). */
    minBenefitTokens: num(env, "STRATA_MIN_BENEFIT_TOKENS", 5_000),
    minBenefitRatio: num(env, "STRATA_MIN_BENEFIT_RATIO", 0.01),
    /** Smallest reclaim (provider tokens) of one landing: an L1 card or a single fold. Smaller ones are rejected, not failed (eval/landing-gate.mjs). */
    minLandingTokens: num(env, "STRATA_MIN_LANDING_TOKENS", 2_000),
    /** A landing that pays back only after more requests than this is not worth its cache miss, whatever the remaining-request guess (eval/landing-gate.mjs). */
    maxPaybackRequests: num(env, "STRATA_MAX_PAYBACK_REQUESTS", 100),
    /** The minimum-gain gate above (size floor, L1 cost check, minimum batch under pressure). STRATA_LANDING_GATE=off restores 0.4.1 (evals only). */
    landingGate: flag("STRATA_LANDING_GATE", true),
    /** Upgrades (T1→T2→T3) sit further forward, so they need a bigger batch (design §4). */
    upgradeBenefitFactor: num(env, "STRATA_UPGRADE_BENEFIT_FACTOR", 1.5),
    /** Relative prices per token: cache miss and cache hit. Only the ratio matters. */
    priceMiss: num(env, "STRATA_PRICE_MISS", 1),
    priceHit: num(env, "STRATA_PRICE_HIT", 0.1),
    /** Override for the expected number of remaining model requests. */
    expectedRequests: num(env, "STRATA_EXPECTED_REQUESTS", 0),
    /** decompress returns at most this many characters inline. */
    restoreMaxChars: num(env, "STRATA_RESTORE_MAX_CHARS", 24_000),
    /** A pending fold is dropped after this many deferred turn ends. */
    maxDeferTurns: num(env, "STRATA_MAX_DEFER_TURNS", 3),
    keepRounds: num(env, "STRATA_KEEP_ROUNDS", 3),
    /** Cap on the protected tail, as a share of the window in provider tokens; 0 or off disables it. The newest round always stays. */
    protectedTailPct: has(env, "STRATA_PROTECTED_TAIL_PCT")
      ? (off(env.STRATA_PROTECTED_TAIL_PCT) ? 0 : pct(env, "STRATA_PROTECTED_TAIL_PCT", base.protectedTailPct))
      : base.protectedTailPct,
    /** Stale runtime-context tokens that justify their own sweep: max(this, window × minBenefitRatio). */
    staleSweepTokens: num(env, "STRATA_STALE_SWEEP_TOKENS", 8_000),
    /** Archive root ("" = <DSH_HOME>/strata). STRATA_SHADOW_DIR wins. New sessions only. */
    archiveDir: has(env, "STRATA_SHADOW_DIR") ? String(env.STRATA_SHADOW_DIR) : typeof p.archiveDir === "string" ? p.archiveDir.trim() : "",
    /** Warn when all archives together exceed this many MB (0 = never). The warning deletes nothing; the optional size cap (archiveCapMB / STRATA_SHADOW_MAX_MB) is separate (shadow.js). */
    archiveMaxMB: has(env, "STRATA_ARCHIVE_MAX_MB") ? Math.max(0, Number(env.STRATA_ARCHIVE_MAX_MB) || 0) : Number.isFinite(Number(p.archiveMaxMB)) && p.archiveMaxMB !== null && p.archiveMaxMB !== "" ? Math.max(0, Number(p.archiveMaxMB)) : PAGE_DEFAULTS.archiveMaxMB,
    /** Optional archive size cap in MB (0 = none, the default): above it the oldest full-text files of ended, unarchived sessions are deleted. STRATA_SHADOW_MAX_BYTES / STRATA_SHADOW_MAX_MB win (shadow.js shadowMaxBytes). */
    archiveCapMB: Number.isFinite(Number(p.archiveCapMB)) && p.archiveCapMB !== null && p.archiveCapMB !== "" ? Math.max(0, Number(p.archiveCapMB)) : PAGE_DEFAULTS.archiveCapMB,
    /** Delete archives of ended sessions untouched for this many days (0 = never, the default). Sessions archived in DSH expire too. */
    /** Display only: the status-bar chip always shows the full sentence (off: a short status; new notices stay 8 s). STRATA_DOCK_DETAILS=on/off wins. */
    dockDetails: flag("STRATA_DOCK_DETAILS", pageFlag("dockDetails", PAGE_DEFAULTS.dockDetails)),
    /** Take over DSH 0.3's built-in chat preset too (off: it keeps stock compaction). Read when presets load: a restart applies it. */
    takeOverChatPreset: flag("STRATA_TAKE_OVER_CHAT_PRESET", pageFlag("takeOverChatPreset", PAGE_DEFAULTS.takeOverChatPreset)),
    archiveKeepDays: has(env, "STRATA_ARCHIVE_KEEP_DAYS") ? Math.max(0, Number(env.STRATA_ARCHIVE_KEEP_DAYS) || 0) : Math.max(0, Number(p.archiveKeepDays) || 0),
  };
}

/** @typedef {ReturnType<typeof readSettings>} StrataSettings */

/**
 * Settings that follow the settings page: returns `holder.cached` while the
 * page did not change, else a fresh object. The environment is read when the
 * holder is first used and again on each page change. Each holder (a
 * StrataLayer) keeps its own object, so a test that edits one does not leak.
 * @param {{ cached?: StrataSettings, cachedVersion?: number }} holder
 */
export function liveSettings(holder) {
  const version = store().version;
  if (!holder.cached || holder.cachedVersion !== version) {
    holder.cached = readSettings();
    holder.cachedVersion = version;
  }
  return holder.cached;
}

/** @param {StrataSettings} settings @param {number} window @param {boolean} [upgrade] */
export function minBenefitFor(settings, window, upgrade = false) {
  const base = Math.max(settings.minBenefitTokens, Math.floor(window * settings.minBenefitRatio));
  return upgrade ? Math.ceil(base * settings.upgradeBenefitFactor) : base;
}

// ------------------------------------------------------------------ small windows

/** How far below DSH's official-summary line the clamped lines sit. */
export const CLAMP_MARGIN = 0.05;

/**
 * The absolute token cap (issue #36): the user enters one number C, the fold
 * line. The other lines follow from it with these ratios (cost mode's own
 * proportions), the same in every mode: force line 1.2C, hard force line
 * (forcePct) 1.3C, target fixed + 0.6 (C − fixed), protected tail 0.2C. Each
 * line is the lower of its percentage line and its cap line, so a cap above a
 * percentage line leaves it alone. 1.3C stays under a 272K price step up to
 * C = 209K. The page suggests 180K and refuses values under 64K.
 */
export const CAP = Object.freeze({ forceRatio: 1.2, hardRatio: 1.3, targetRatio: 0.6, tailRatio: 0.2, minTokens: 64_000, suggested: 180_000 });

/** The cap in effect, in tokens (0 = off). */
const capTokens = (settings) => (settings.autoFoldMaxTokens > 0 ? settings.autoFoldMaxTokens : 0);

/**
 * The hard force line in tokens: above it nudges repeat every turn and folds
 * land whatever the cache cost. window × forcePct, capped at 1.3C.
 * @param {StrataSettings} settings @param {number} window
 */
export function hardLine(settings, window) {
  const line = window * settings.forcePct;
  const cap = capTokens(settings);
  return cap > 0 ? Math.min(line, cap * CAP.hardRatio) : line;
}

/**
 * Where automatic folds stop: fixed overhead plus autoFoldTargetPct of the room
 * it leaves, capped at fixed + 0.6 (C − fixed).
 * @param {StrataSettings} settings @param {number} window @param {number} fixed - fixed overhead, provider tokens
 */
export function foldTarget(settings, window, fixed = 0) {
  const target = fixed + settings.autoFoldTargetPct * Math.max(0, window - fixed);
  const cap = capTokens(settings);
  return cap > 0 ? Math.min(target, fixed + CAP.targetRatio * Math.max(0, cap - fixed)) : target;
}

/**
 * The target automatic folds bring the context down to, for one route: the
 * configured target (foldTarget), but never above the fold line in effect
 * minus the minimum benefit (minBenefitFor). Where that ceiling sits below
 * the fixed overhead (the fold line is at the overhead itself), the configured
 * target stays: a target at the overhead is never reachable (the protected tail
 * and the current turn sit above it), so it would only delay folds. A large
 * fixed overhead (quality, 200K, 30K fixed: 55.5K over a 50K line) or a fold
 * line lowered below DSH's summary line used to leave the
 * target at or just under the line: nothing folded between the two, and what
 * folded just above it was too small to land. Where the line sits at least the
 * minimum benefit above the configured target, the target is unchanged.
 * @param {StrataSettings} settings
 * @param {{ window: number, maxTokens?: number, headroomTokens?: number, thresholdRatio?: number }} route
 * @param {number} [fixed] - fixed overhead, provider tokens
 * @param {ReturnType<typeof foldLines>} [lines] - foldLines(settings, route), when already at hand
 */
export function effectiveTarget(settings, route, fixed = 0, lines = foldLines(settings, route)) {
  const window = route.window;
  const target = foldTarget(settings, window, fixed);
  if (!(window > 0)) return target;
  const ceiling = lines.autoFoldPct * window - minBenefitFor(settings, window);
  return target <= ceiling || ceiling < fixed ? target : ceiling;
}

/**
 * The protected tail's cap in provider tokens (0 = none): window ×
 * protectedTailPct, capped at 0.2C. A tail percentage of 0 stays uncapped.
 * @param {StrataSettings} settings @param {number} window
 */
export function tailCapTokens(settings, window) {
  if (!(settings.protectedTailPct > 0)) return 0;
  const line = window * settings.protectedTailPct;
  const cap = capTokens(settings);
  return cap > 0 ? Math.min(line, cap * CAP.tailRatio) : line;
}

/**
 * The protected tail's cap as a share of the window (0 = none): the cap in
 * effect (tailCapTokens, the token cap included) over the window; with no
 * window known, protectedTailPct. strata_status and /strata detail both show it.
 * @param {StrataSettings} settings @param {number} window
 */
export function tailCapShare(settings, window) {
  if (!(settings.protectedTailPct > 0)) return 0;
  return window > 0 ? tailCapTokens(settings, window) / window : settings.protectedTailPct;
}

/**
 * A share as a percentage, one decimal from 1% up and two significant digits
 * below it, so a small share does not read as 0% (0.0064 → "0.64%").
 * @param {number} value
 */
export function shareText(value) {
  if (!Number.isFinite(value)) return "n/a";
  if (value > 0 && value < 0.01) return `${Number((value * 100).toPrecision(2))}%`;
  return `${Math.round(value * 1000) / 10}%`;
}

/**
 * DSH's official summary (L∞) fires at min(thresholdRatio × window,
 * window − maxTokens − headroom) (compaction-basic resolveCompactSpec).
 * @param {{ window: number, maxTokens?: number, headroomTokens?: number, thresholdRatio?: number }} input
 * @returns {number} tokens; 0 when the window leaves no pressure budget
 */
export function officialLine({ window, maxTokens = 0, headroomTokens = 65536, thresholdRatio = 0.8 }) {
  if (!(window > 0)) return 0;
  return Math.max(0, Math.floor(Math.min(window * thresholdRatio, window - (maxTokens || 0) - (headroomTokens || 0))));
}

/** Below this gap between the auto-fold and force lines, the nudge stage has no room and is dropped. */
export const MIN_STAGE_GAP = 0.05;

/**
 * The auto-fold and force lines for one window. When the official-summary line
 * sits below a configured line, that line drops to (official − 5 points), so
 * Strata folds before DSH summarizes. The target follows the line in effect
 * (effectiveTarget): never above it minus the minimum benefit.
 *
 * This is not only small windows: DeepSeek V4 reports maxTokens 384K, so a 1M
 * window summarizes at 1M − 384K − 64K ≈ 550.5K (55%) and the cost lines
 * (50% / 60%) both land on 50%.
 *
 * When lowering leaves the auto-fold line within MIN_STAGE_GAP of the force line
 * (or at or above it), the nudge stage is dropped: the auto-fold line moves up
 * to the force line, so the rule is one line ("above X") and folds no earlier
 * than the force line. Strata does not fold earlier than configured to keep a
 * nudge stage. `nudgeStage` says whether the two-stage rule still applies.
 *
 * With the token cap (CAP) on, each line is also capped (fold C, force 1.2C);
 * `clamped` then says the official-summary line is what set a line, `capped`
 * that the cap lowered one (the hard line included). The cap alone never drops
 * the nudge stage: its gap is 0.2C, a few points of a large window. `forcePct`
 * is the hard force line in effect (hardLine), as a share of the window; `cap`
 * the cap in tokens when it lowered a line, else 0.
 * @param {StrataSettings} settings
 * @param {{ window: number, maxTokens?: number, headroomTokens?: number, thresholdRatio?: number }} route
 */
export function foldLines(settings, route) {
  const window = route.window;
  const official = officialLine(route);
  const officialPct = window > 0 ? official / window : 0;
  const limit = Math.max(CLAMP_MARGIN, officialPct - CLAMP_MARGIN);
  const clamp = (value) => (officialPct > 0 && value > limit ? limit : value);
  const cap = window > 0 ? capTokens(settings) : 0;
  const capAt = (value, ratio) => (cap > 0 ? Math.min(value, (cap * ratio) / window) : value);
  const forceClamped = clamp(settings.autoFoldForcePct);
  const foldClamped = clamp(settings.autoFoldPct);
  const autoFoldForcePct = capAt(forceClamped, CAP.forceRatio);
  let autoFoldPct = capAt(foldClamped, 1);
  const forcePct = window > 0 ? hardLine(settings, window) / window : settings.forcePct;
  // Clamped: the official-summary line set a line (not a lower cap).
  const clamped = (foldClamped !== settings.autoFoldPct && autoFoldPct === foldClamped) || (forceClamped !== settings.autoFoldForcePct && autoFoldForcePct === forceClamped);
  const capped = autoFoldPct !== foldClamped || autoFoldForcePct !== forceClamped || forcePct !== settings.forcePct;
  // The 5-point rule applies where the clamp set both lines; the cap's own gap is 0.2C.
  const clampDecides = clamped && autoFoldPct === foldClamped && autoFoldForcePct === forceClamped;
  const gap = autoFoldForcePct - autoFoldPct;
  const nudgeStage = !(gap <= 1e-9 || (clampDecides && gap < MIN_STAGE_GAP - 1e-9));
  if (!nudgeStage) autoFoldPct = autoFoldForcePct;
  return { autoFoldPct, autoFoldForcePct, official, officialPct, clamped, nudgeStage, forcePct, capped, cap: capped ? cap : 0 };
}
