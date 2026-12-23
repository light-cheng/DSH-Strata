// Shared token budget for plugins that inject context (interop §2).
//
// Provided once at the root as the cordis service `strataBudget`. DSH-Mem0
// (or any plugin) injects it optionally and asks how much it may add this
// turn; without Strata it keeps its own limits. Counting uses DSH's tokenMeter,
// the same meter Strata's thresholds use.
//
// v2 adds lines(session): the auto-fold lines in effect for one session, the
// same numbers `/strata detail` shows. DSH-Slate reads them to ask for a
// hand-over before Strata folds.
//
// Versions only add (DSH family rule, user 2026-12-12): Slate and Mem0 keep
// linking with a newer version as long as `compat` stays at or below the
// version they know. A change that breaks older readers raises `compat`.

import { appendFileSync } from "node:fs";
import { readActivity } from "./activity.js";
import { foldLines, hardLine, liveSettings, readSettings } from "./settings.js";
import { meterTextTokens } from "./tokens.js";

const CRITICAL_CAP = 512;

/**
 * The settings values as lines, for when no session window is known.
 * @param {ReturnType<typeof readSettings>} settings
 */
function settingLines(settings) {
  // Window 0: no official-summary line, so nothing is lowered.
  const { autoFoldPct, autoFoldForcePct, nudgeStage } = foldLines(settings, { window: 0 });
  return { autoFoldPct, autoFoldForcePct, forcePct: settings.forcePct, nudgeStage, clamped: false };
}

/**
 * @param {{ tokenMeter?: { measure(session: any): { totalTokens: number } }, layers?: () => Iterable<any> }} services
 *   `layers` lists the live StrataLayer of every preset engine (gate.js reads them from the cordis store).
 * @param {ReturnType<typeof readSettings>} [fixed] - fixed settings (tests); omitted, every call follows the settings page and environment (the token cap can change while DSH runs)
 */
export function createBudget(services, fixed) {
  // The settings at creation: the fallback when the live ones cannot be read.
  const settings = fixed ?? readSettings();
  const liveHolder = {};
  // liveSettings reads the page values gate.js publishes in memory and the
  // environment; no I/O. It rereads only after a page save.
  const currentSettings = () => fixed ?? liveSettings(liveHolder);
  const safeSettings = () => {
    try {
      return currentSettings();
    } catch {
      return settings;
    }
  };
  const windowOf = (session, live) => {
    const usage = readActivity(session?.id).usage;
    return usage?.window > 0 ? usage.window : live.contextWindow;
  };
  // Contract with DSH-Mem0 (interop §2): synchronous, no I/O, never throws.
  // One read of the live settings per call: the window fallback, the hard
  // force line (token cap) and the L1 stop line all come from it.
  const pressure = (session) => {
    const live = safeSettings();
    try {
      const window = windowOf(session, live);
      let totalTokens = 0;
      try {
        totalTokens = services.tokenMeter?.measure(session)?.totalTokens ?? 0;
      } catch {
        totalTokens = readActivity(session?.id).usage?.totalTokens ?? 0;
      }
      const ratio = window > 0 ? totalTokens / window : 0;
      const stage = window > 0 && totalTokens >= hardLine(live, window) ? "critical" : ratio >= live.l1StopRatio ? "tight" : "normal";
      return { totalTokens, window, ratio, stage };
    } catch {
      return { totalTokens: 0, window: live?.contextWindow ?? settings.contextWindow, ratio: 0, stage: "normal" };
    }
  };
  /**
   * How many tokens the named section may use this turn.
   * normal: all of `wanted`; tight (≥ L1 stop line): half, except summary sections
   * (names ending in ":profile"); critical (≥ force line): at most 512.
   */
  // Test-only trace (joint test J5): one JSON line per allowance call. Off
  // unless STRATA_BUDGET_TRACE names a file; the no-I/O contract holds otherwise.
  const trace = (record) => {
    const file = process.env.STRATA_BUDGET_TRACE;
    if (!file) return;
    try {
      appendFileSync(file, `${JSON.stringify({ at: Date.now(), ...record })}\n`, { mode: 0o600 });
    } catch {}
  };
  const allowance = (session, name, wanted) => {
    const want = Math.max(0, Math.floor(Number(wanted) || 0));
    try {
      const p = pressure(session);
      let granted = want;
      if (p.stage === "critical") granted = Math.min(want, CRITICAL_CAP);
      else if (p.stage === "tight" && !String(name || "").endsWith(":profile")) granted = Math.floor(want / 2);
      trace({ session: session?.id, name: String(name || ""), wanted: want, allowance: granted, stage: p.stage, ratio: Math.round(p.ratio * 1000) / 1000, totalTokens: p.totalTokens, window: p.window });
      return granted;
    } catch {
      return want;
    }
  };
  /** Same counting as Strata's thresholds (DSH tokenMeter, lib/tokens.js); falls back to chars / 4. */
  const countTokens = (text) => {
    const value = String(text ?? "");
    const counted = meterTextTokens(services.tokenMeter, value);
    if (Number.isFinite(counted)) return counted;
    return Math.ceil(value.length / 4);
  };
  /** The engine layer that tracks this session, with the agent it last saw (or a stand-in carrying the session). */
  const layerFor = (session) => {
    const key = session?.id;
    if (typeof key !== "string" || !key) return null;
    for (const layer of services.layers?.() || []) {
      const state = layer?.engine?.sessionState?.get?.(key);
      if (state) return { layer, agent: state.liveAgent ?? { session } };
    }
    return null;
  };
  /**
   * The auto-fold lines in effect for this session, as fractions of its window
   * (same denominator as pressure().ratio). Synchronous, no I/O, never throws.
   * Without the session's engine state it uses the session's window; without
   * that, the settings values (clamped: false).
   */
  const lines = (session) => {
    let live;
    try {
      live = currentSettings();
      const found = layerFor(session);
      let result;
      if (found) {
        result = found.layer.foldLines(found.agent);
      } else {
        const window = readActivity(session?.id).usage?.window;
        if (!(window > 0)) return settingLines(live);
        result = foldLines(live, { window });
      }
      const { autoFoldPct, autoFoldForcePct, nudgeStage, clamped } = result;
      if (![autoFoldPct, autoFoldForcePct].every(Number.isFinite)) return settingLines(live);
      // The hard force line in effect: the token cap lowers it on large windows.
      const forcePct = Number.isFinite(result.forcePct) ? result.forcePct : live.forcePct;
      return { autoFoldPct, autoFoldForcePct, forcePct, nudgeStage: Boolean(nudgeStage), clamped: Boolean(clamped) };
    } catch {
      try {
        return settingLines(live ?? settings);
      } catch {
        return { autoFoldPct: 0.5, autoFoldForcePct: 0.6, forcePct: 0.75, nudgeStage: true, clamped: false };
      }
    }
  };
  // compat: the oldest reader version this service still serves in full. v2
  // only added lines(), so every v1 reader still works. Raise it only when a
  // later version breaks what older readers use (DSH family rule, 2026-12-12).
  return { version: 2, compat: 1, pressure, allowance, countTokens, lines };
}
