// Which archives must be kept because the session is archived in DSH:
// `/strata purge ended` (plain form) and size-cap rotation keep them.
// Keep-days cleanup does not read this: once the user sets keep days,
// archived sessions expire like any other.
//
// Source (DSH 0.3.0-rc.4): `ctx.workspaceRegistry.archivedSessionIds`, the
// synchronous getter over the workspace storage domain's registry-global
// archive set (`@deepseek-ai/dsh-workspace` src/index.ts, `get
// archivedSessionIds()`; schema `archivedSessionIds` in src/spec.ts). The
// registry is mounted only in web / desktop profiles; elsewhere, before it
// starts, or when the getter throws, the state is unknown. Then a plain purge
// ended removes nothing, and a cap from the settings page deletes no ended
// session's full text; a cap from STRATA_SHADOW_MAX_BYTES / _MB keeps the old
// rotation, which cannot tell archived sessions apart.

import { sanitizeSessionKey } from "../shadow.js";

/** @typedef {{ known: boolean, ids: Set<string> }} ArchiveState */

/** @type {ArchiveState} */
export const UNKNOWN_ARCHIVE_STATE = Object.freeze({ known: false, ids: new Set() });

/**
 * Read DSH's archived-session set from a cordis context (or anything with
 * `get(name)` / a `workspaceRegistry` field). Never throws.
 * @param {any} ctx
 * @returns {ArchiveState} ids are sanitized like archive folder names.
 */
export function readArchiveState(ctx) {
  if (!ctx) return UNKNOWN_ARCHIVE_STATE;
  try {
    let registry;
    try {
      registry = ctx.get?.("workspaceRegistry");
    } catch {}
    registry ??= ctx.workspaceRegistry;
    if (!registry) return UNKNOWN_ARCHIVE_STATE;
    const ids = registry.archivedSessionIds;
    if (!Array.isArray(ids) && !(ids && typeof ids[Symbol.iterator] === "function")) return UNKNOWN_ARCHIVE_STATE;
    const set = new Set();
    for (const id of ids) {
      if (typeof id !== "string" || !id) return UNKNOWN_ARCHIVE_STATE;
      set.add(sanitizeSessionKey(id));
    }
    return { known: true, ids: set };
  } catch {
    return UNKNOWN_ARCHIVE_STATE;
  }
}

/**
 * Split archive rows (`key` = folder name) into the ones cleanup may remove
 * and the ones it keeps: archived in DSH, or every row when the state is unknown.
 * @template {{ key: string }} T
 * @param {T[]} rows
 * @param {ArchiveState} state
 * @returns {{ removable: T[], archived: T[], unknown: T[] }}
 */
export function splitByArchiveState(rows, state) {
  if (!state?.known) return { removable: [], archived: [], unknown: [...rows] };
  const removable = [];
  const archived = [];
  for (const row of rows) (state.ids.has(row.key) ? archived : removable).push(row);
  return { removable, archived, unknown: [] };
}
