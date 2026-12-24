// Read-only, redacted L3 archive lookup service (`strataArchive` v1, compat: 1).
// Looks up a session's pinned archive root first (via strataLayers(ctx) /
// Engine.pinnedArchiveDir) before falling back to the current settings root,
// so changing archiveDir mid-process never breaks older sessions.

import { foldersOf } from "./aside.js";
import { existsArchiveEntry, hasFolder, isValidArchiveId, isValidSessionId, readArchiveEntry, resolveSafeSessionDir } from "./archive.js";

export const ARCHIVE_SERVICE = "strataArchive";

/**
 * Where to look for a session's archive, in this order: any live engine's
 * pinned root, then `fallbackRoot()`; folders of the session's own before those
 * that only have an older one it may share (lib/folder.js olderFolder).
 * @returns {string[]}
 */
function archiveDirs(sessionId, { layers, fallbackRoot }) {
  if (!isValidSessionId(sessionId)) return [];
  const dirs = new Set();
  if (typeof layers === "function") {
    try {
      for (const layer of layers() || []) {
        const candidate = layer?.engine?.pinnedArchiveDir?.(sessionId);
        if (typeof candidate === "string" && candidate) dirs.add(candidate);
      }
    } catch {}
  }
  if (typeof fallbackRoot === "function") {
    try {
      const candidate = resolveSafeSessionDir(fallbackRoot(), sessionId);
      if (candidate) dirs.add(candidate);
    } catch {}
  }
  const rank = (dir) => (foldersOf(dir).length ? 0 : hasFolder(dir) ? 1 : 2);
  return [...dirs].map((dir) => ({ dir, at: rank(dir) })).sort((a, b) => a.at - b.at).map(({ dir }) => dir);
}

/** The first place to look for a session's archive, or null. */
export const resolveArchiveDir = (sessionId, options = {}) => archiveDirs(sessionId, options)[0] ?? null;

/** The first answer that has the item, else the first that knows it was rotated out, else the first. */
function firstWith(dirs, ask) {
  let best;
  for (const dir of dirs.length ? dirs : [null]) {
    const answer = ask(dir);
    if (answer.ok) return answer;
    if (!best || (best.status !== "rotated" && answer.status === "rotated")) best = answer;
  }
  return best;
}

/**
 * Create the `strataArchive` Cordis service (`version: 1, compat: 1`).
 * Never throws; never returns local filesystem paths or command exit codes.
 */
export function createArchiveService({ layers, fallbackRoot } = {}) {
  const exists = (sessionId, archiveId) => {
    try {
      if (!isValidSessionId(sessionId) || !isValidArchiveId(archiveId)) {
        return { ok: false, status: "missing" };
      }
      return firstWith(archiveDirs(sessionId, { layers, fallbackRoot }), (dir) => existsArchiveEntry(dir, archiveId));
    } catch {
      return { ok: false, status: "missing" };
    }
  };

  const get = async (sessionId, archiveId, opts = {}) => {
    try {
      if (!isValidSessionId(sessionId) || !isValidArchiveId(archiveId)) {
        return { ok: false, status: "missing", id: String(archiveId || ""), sessionId: String(sessionId || ""), reason: "存档已被清理或不在本机" };
      }
      return firstWith(archiveDirs(sessionId, { layers, fallbackRoot }), (dir) => readArchiveEntry(dir, sessionId, archiveId, opts));
    } catch {
      return { ok: false, status: "missing", id: String(archiveId || ""), sessionId: String(sessionId || ""), reason: "unavailable" };
    }
  };

  return { version: 1, compat: 1, exists, get };
}
