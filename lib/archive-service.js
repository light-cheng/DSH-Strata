// Read-only, redacted L3 archive lookup service (`strataArchive` v1, compat: 1).
// Looks up a session's pinned archive root first (via strataLayers(ctx) /
// Engine.pinnedArchiveDir) before falling back to the current settings root,
// so changing archiveDir mid-process never breaks older sessions.

import { foldersOf } from "./aside.js";
import { existsArchiveEntry, isValidArchiveId, isValidSessionId, readArchiveEntry, resolveSafeSessionDir } from "./archive.js";

export const ARCHIVE_SERVICE = "strataArchive";

/**
 * Resolve the archive directory for `sessionId`: prefer any live engine's
 * pinned root when present on disk, otherwise fall back to `fallbackRoot()`.
 */
export function resolveArchiveDir(sessionId, { layers, fallbackRoot } = {}) {
  if (!isValidSessionId(sessionId)) return null;
  let pinned = null;
  if (typeof layers === "function") {
    try {
      for (const layer of layers() || []) {
        const candidate = layer?.engine?.pinnedArchiveDir?.(sessionId);
        if (typeof candidate === "string" && candidate) {
          if (foldersOf(candidate).length) return candidate;
          pinned ??= candidate;
        }
      }
    } catch {}
  }
  let fallbackDir = null;
  if (typeof fallbackRoot === "function") {
    try {
      fallbackDir = resolveSafeSessionDir(fallbackRoot(), sessionId);
      if (fallbackDir && foldersOf(fallbackDir).length) return fallbackDir;
    } catch {}
  }
  return pinned || fallbackDir || null;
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
      const dir = resolveArchiveDir(sessionId, { layers, fallbackRoot });
      return existsArchiveEntry(dir, archiveId);
    } catch {
      return { ok: false, status: "missing" };
    }
  };

  const get = async (sessionId, archiveId, opts = {}) => {
    try {
      if (!isValidSessionId(sessionId) || !isValidArchiveId(archiveId)) {
        return { ok: false, status: "missing", id: String(archiveId || ""), sessionId: String(sessionId || ""), reason: "存档已被清理或不在本机" };
      }
      const dir = resolveArchiveDir(sessionId, { layers, fallbackRoot });
      return readArchiveEntry(dir, sessionId, archiveId, opts);
    } catch {
      return { ok: false, status: "missing", id: String(archiveId || ""), sessionId: String(sessionId || ""), reason: "unavailable" };
    }
  };

  return { version: 1, compat: 1, exists, get };
}
