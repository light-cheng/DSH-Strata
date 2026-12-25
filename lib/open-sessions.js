// Which sessions this DSH process has open. Only DSH can say: `ctx.sessions`
// (dsh-session SessionStore) lists every live session, whichever plugin has
// seen it. Strata's own `engine.sessionState` keeps the last 64 it worked on,
// closed ones among them, and a mark in a folder (lib/owner.js) stays until the
// process exits; neither tells an open session from a closed one.

import { FolderNames } from "./folder.js";

/**
 * @param {any} ctx a cordis context
 * @param {{ sessionState?: Map<string, { warming?: boolean, localOnly?: boolean }> }} [engine] its sessions with work under way count as open
 * @returns {{ known: boolean, names: FolderNames }} names: the folder names the
 *   open sessions can have. Not `known`: DSH's list cannot be read, so any
 *   session may be open, and a cleanup keeps them all. Never throws.
 */
export function openSessions(ctx, engine) {
  const names = new FolderNames();
  try {
    for (const [key, state] of engine?.sessionState ?? []) if (state?.warming || state?.localOnly) names.addSession(key);
    const sessions = ctx?.get?.("sessions") ?? ctx?.sessions;
    const list = sessions.list();
    if (!Array.isArray(list)) return { known: false, names };
    for (const session of list) {
      if (typeof session?.id !== "string" || !session.id) return { known: false, names };
      names.addSession(session.id);
    }
    return { known: true, names };
  } catch {
    return { known: false, names };
  }
}
