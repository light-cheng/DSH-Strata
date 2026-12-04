// Strata's side of the DSH family "Works with" card (family spec §1.3 ③④).
//
// Both rows are provider-side: Strata provides `strataBudget`, and Slate
// (board, hand-over reminder) and Mem0 (recall allowance) read it. Strata
// cannot see whether they read it, so a sibling that is installed and on in
// the loader counts as linked, as long as Strata provides the service itself.
// The detail is Strata's own contract version (v2 since lines()).
//
// The shared decision logic is lib/family.js, copied whole from DSH-Slate
// (source commit and sha256 in scripts/family-js.md). Nothing here does I/O
// or calls a sibling's methods.

import { familyState } from "./family.js";

export const BUDGET_SERVICE = "strataBudget";

/** Family order (Slate → Strata → Mem0), without Strata itself. */
export const FAMILY_ROWS = Object.freeze([
  { key: "slate", pkg: "dsh-slate" },
  { key: "mem0", pkg: "dsh-mem0" },
]);

const DETAIL = /^(?:v[1-9][0-9]?|old|new|off|error)$/;

function ownBudget(ctx) {
  const budget = ctx?.get?.(BUDGET_SERVICE);
  return budget && typeof budget === "object" ? budget : null;
}

function providerContract(pkg) {
  return {
    kind: "provider-side",
    pkg,
    selfProvides: (ctx) => typeof ownBudget(ctx)?.allowance === "function",
    selfVersion: (ctx) => ownBudget(ctx)?.version,
  };
}

/**
 * `{ slate: { state, detail? }, mem0: { state, detail? } }` from the Host
 * loader and Strata's own strataBudget; null when anything fails.
 * @param {any} ctx - a context that can `get('loader')` and `get('strataBudget')`
 */
export function strataFamily(ctx) {
  try {
    const out = {};
    for (const { key, pkg } of FAMILY_ROWS) out[key] = cleanRow(familyState(ctx, { pkg, contracts: [providerContract(pkg)] }));
    return out;
  } catch {
    return null;
  }
}

/** Only the fixed words go out (route and diagnosis). */
export function cleanRow(row) {
  const state = row?.state;
  if (state === "absent") return { state };
  if ((state === "linked" || state === "installed") && DETAIL.test(String(row.detail || ""))) return { state, detail: row.detail };
  if (state === "installed") return { state, detail: "old" };
  return { state: "absent" };
}

/** Diagnosis value (family spec §4.2): linked.v2, installed.old, absent, … */
export function familyWord(row) {
  const clean = cleanRow(row);
  return clean.state === "absent" ? "absent" : `${clean.state}.${clean.detail}`;
}

// gate.js registers how to read the family from its context; /strata detail
// and the diagnosis service (other contexts) read it through here.
const SOURCE = Symbol.for("@lightcheng/dsh-strata/family-source");

/** @param {(() => any) | null} read */
export function setFamilySource(read) {
  globalThis[SOURCE] = typeof read === "function" ? read : null;
}

/** The family now, or null when no gate registered a source or it fails. */
export function currentFamily() {
  try {
    const read = globalThis[SOURCE];
    return typeof read === "function" ? read() ?? null : null;
  } catch {
    return null;
  }
}
