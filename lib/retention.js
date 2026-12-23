// Which archives must be kept because the session is archived in DSH:
// `/strata purge ended` (plain form) and size-cap rotation keep them.
// Keep-days cleanup does not read this: once the user sets keep days,
// archived sessions expire like any other.
//
// Source (DSH 0.3.0-rc.4): `ctx.workspaceRegistry.archivedSessionIds`, the
// synchronous getter over the workspace storage domain's registry-global
// archive set (`@deepseek-ai/dsh-workspace` src/index.ts, `get
// archivedSessionIds()`; schema `archivedSessionIds` in src/spec.ts). The
// registry is mounted only in web / desktop profiles.
//
// When the state is unknown:
// - plain purge ended removes nothing;
// - a cap from the settings page deletes no ended session's full text;
// - a cap from STRATA_SHADOW_MAX_BYTES / _MB: with no registry at all (TUI,
//   headless) the old rotation applies and cannot tell archived sessions
//   apart, so a TUI sharing the archive folder with the desktop app may delete
//   their full text; with a registry that throws or answers something that is
//   not a list of ids, every ended full text is kept and the write warns.

import { FolderNames } from "./folder.js";

/** @typedef {{ known: boolean, ids: Set<string>, reason?: "no-registry" | "unreadable" }} ArchiveState */

/** No workspaceRegistry at all (TUI, headless, before it starts). */
export const NO_REGISTRY = Object.freeze({ known: false, ids: new Set(), reason: "no-registry" });
/** A registry exists but reading it threw or gave something that is not a list of ids. */
export const UNREADABLE_REGISTRY = Object.freeze({ known: false, ids: new Set(), reason: "unreadable" });
/** @deprecated alias of NO_REGISTRY */
export const UNKNOWN_ARCHIVE_STATE = NO_REGISTRY;

/**
 * Read DSH's archived-session set from a cordis context (or anything with
 * `get(name)` / a `workspaceRegistry` field). Never throws.
 * @param {any} ctx
 * @returns {ArchiveState} ids holds the folder names the archived sessions can have.
 */
export function readArchiveState(ctx) {
  if (!ctx) return NO_REGISTRY;
  let registry;
  try {
    registry = ctx.get?.("workspaceRegistry");
  } catch {}
  try {
    registry ??= ctx.workspaceRegistry;
  } catch {}
  if (!registry) return NO_REGISTRY;
  try {
    const ids = registry.archivedSessionIds;
    // A string is iterable too: only a real list of ids counts.
    if (typeof ids === "string" || (!Array.isArray(ids) && !(ids && typeof ids[Symbol.iterator] === "function"))) return UNREADABLE_REGISTRY;
    const set = new FolderNames();
    for (const id of ids) {
      if (typeof id !== "string" || !id) return UNREADABLE_REGISTRY;
      set.addSession(id);
    }
    return { known: true, ids: set };
  } catch {
    return UNREADABLE_REGISTRY;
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
