// Archives follow sessions deleted from disk.
//
// DSH 0.3 has no API or event for deleting a session: users delete its folder
// by hand or ask a model to. So "the session's files are gone from disk" is
// the signal, and it is trusted only under these rules:
//
// - Where a session lives comes from DSH itself, never a default path: the
//   `sessionPersistence` service's `config.root` and `stat(id).location`
//   (`@deepseek-ai/dsh-session-persistence` 0.3.0-rc.4, src/index.ts
//   SessionPersistenceSnapshot.location; the JSONL backend answers
//   `{ kind: 'jsonl', path }`, src/index.ts `locate`). A backend that gives no
//   jsonl location (SQLite) turns the feature off.
// - `source.json` in a Strata archive folder records the original session id,
//   the session root, the session's own folder and DSH_HOME. It is written
//   only after DSH located the session's log file under that root and the file
//   was seen on disk. Archives without it (older ones, sanitize collisions) are
//   never followed.
// - Only archives whose recorded root is the current root are looked at, so
//   another DSH_HOME, a profile with its own root, or a shared archive folder
//   cannot make sessions look deleted.
// - The root must exist, be readable and hold at least one folder; any I/O
//   error keeps everything and that look does not count.
// - A first sighting only records a time (`missing-since`); the archive is
//   deleted on a later look at least 24 h after, if the file is still gone and
//   DSH still cannot stat it. Found again in between → the mark is withdrawn.
// - Archives open in this process or owned by another running DSH are left.
// - More than 3 missing at once, or 2–3 missing that are over 20% of the
//   followed archives, blocks the whole batch. The log warning and
//   `/strata detail` (followNotice) list the folders: deleting them in the
//   archive folder comes first; `/strata purge ended` is only the fallback,
//   since it clears every ended session's archive (archived ones excepted).
//   The notice stays until a good look no longer blocks.
// - Only Strata's own archive folder is deleted (lib/archive.js
//   purgeSessions); nothing under DSH's session root is ever written.

import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { listSessionArchives, purgeSessions } from "./archive.js";

export const SOURCE_FILE = "source.json";
export const MISSING_FILE = "missing-since";
/** Wait between the first sighting and the delete. */
export const RECHECK_MS = 24 * 60 * 60 * 1000;
/** Mass-disappearance guard (suggested values, see README). */
export const MASS_MAX = 3;
export const MASS_SHARE = 0.2;

const LOG_FILE = /^session\.v\d+\.jsonl(?:\.zstd)?$/;

/** Roots where this process saw DSH locate a jsonl session file. Follow-delete runs only for these. */
const confirmedRoots = new Set();

/** The last mass-disappearance block, shown in `/strata detail` until a good look no longer blocks. */
let blockNotice = null;

/** For tests. */
export function resetFollowState() {
  confirmedRoots.clear();
  blockNotice = null;
}

/**
 * The standing mass-disappearance notice, or null.
 * @returns {{ count: number, followed: number, folders: string[], archiveRoot: string, root: string, at: number } | null}
 */
export function followNotice() {
  return blockNotice ? { ...blockNotice, folders: [...blockNotice.folders] } : null;
}

function service(ctx, name) {
  if (!ctx) return undefined;
  let value;
  try {
    value = ctx.get?.(name);
  } catch {}
  return value ?? ctx[name];
}

/** The session root DSH is configured with, resolved, or "" when it cannot be read. */
export function configuredRoot(persistence) {
  const root = persistence?.config?.root;
  if (typeof root !== "string" || !root.trim()) return "";
  return resolve(root);
}

function dshHomeOf(env = process.env) {
  const home = String(env.DSH_HOME || "").trim();
  return home || join(homedir(), ".dsh");
}

function hasLog(dir) {
  // ENOENT → false; any other error throws to the caller.
  let names;
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
    throw error;
  }
  return names.some((name) => LOG_FILE.test(name));
}

/** `<root>/<project>/<session>/<log>`: exactly three levels under the root. */
function underRoot(root, path) {
  const rel = relative(root, path);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  return rel.split(sep).length === 3;
}

/**
 * Write source.json for a session archive once DSH has located the session's
 * jsonl log under its configured root and the file is on disk. Never throws.
 * @returns {Promise<{ written: boolean, reason: string }>}
 */
export async function recordSessionSource(ctx, sessionId, archiveDir, { env = process.env, now = Date.now() } = {}) {
  try {
    if (typeof sessionId !== "string" || !sessionId) return { written: false, reason: "no-session-id" };
    const persistence = service(ctx, "sessionPersistence");
    const root = configuredRoot(persistence);
    if (!root || typeof persistence?.stat !== "function") return { written: false, reason: "no-root" };
    const snapshot = await persistence.stat(sessionId);
    const location = snapshot?.location;
    if (location?.kind !== "jsonl" || typeof location.path !== "string") return { written: false, reason: "not-jsonl" };
    const path = resolve(location.path);
    if (!underRoot(root, path) || !LOG_FILE.test(basename(path))) return { written: false, reason: "outside-root" };
    if (!statSync(path).isFile()) return { written: false, reason: "no-file" };
    confirmedRoots.add(root);
    const file = join(archiveDir, SOURCE_FILE);
    const previous = readJson(file);
    if (previous && (previous.conflict || (previous.sessionId && previous.sessionId !== sessionId))) {
      // Two session ids share this sanitized folder: never follow it.
      if (!previous.conflict) writeFileSync(file, JSON.stringify({ v: 1, conflict: true }), { mode: 0o600 });
      return { written: false, reason: "conflict" };
    }
    const source = { v: 1, sessionId, backend: "jsonl", root, sessionDir: dirname(path), dshHome: dshHomeOf(env), recordedAt: new Date(now).toISOString() };
    if (previous && previous.root === source.root && previous.sessionDir === source.sessionDir && previous.dshHome === source.dshHome) {
      return { written: true, reason: "unchanged" };
    }
    if (!existsSync(archiveDir)) return { written: false, reason: "no-archive" };
    writeFileSync(file, `${JSON.stringify(source, null, 2)}\n`, { mode: 0o600 });
    return { written: true, reason: "recorded" };
  } catch (error) {
    return { written: false, reason: `error:${error?.code || error?.message || "unknown"}` };
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** A valid, followable source record, or null. */
export function readSource(archiveDir) {
  const source = readJson(join(archiveDir, SOURCE_FILE));
  if (!source || source.v !== 1 || source.conflict || source.backend !== "jsonl") return null;
  const { sessionId, root, sessionDir } = source;
  if (typeof sessionId !== "string" || !sessionId) return null;
  if (typeof root !== "string" || !isAbsolute(root) || typeof sessionDir !== "string" || !isAbsolute(sessionDir)) return null;
  const rel = relative(root, sessionDir);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).length !== 2) return null;
  // The folder must be the one this id sanitizes to.
  if (basename(archiveDir) !== String(sessionId).replace(/[^A-Za-z0-9_-]/g, "")) return null;
  return source;
}

/** "ok" | "absent" | "unreadable" | "empty" */
export function rootState(root) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    return error?.code === "ENOENT" || error?.code === "ENOTDIR" ? "absent" : "unreadable";
  }
  return entries.some((entry) => entry.isDirectory()) ? "ok" : "empty";
}

/**
 * Is the session still somewhere under the root? Looks in the recorded folder,
 * then the same session folder name under every project folder. Throws on any
 * I/O error other than "not there".
 */
function filesPresent(source) {
  if (hasLog(source.sessionDir)) return true;
  const name = basename(source.sessionDir);
  for (const entry of readdirSync(source.root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (hasLog(join(source.root, entry.name, name))) return true;
  }
  return false;
}

/** "present" | "missing" | "error" — files on disk, DSH's loaded sessions and DSH's stat must all agree it is gone. */
async function presence(ctx, persistence, source) {
  try {
    if (filesPresent(source)) return "present";
    try {
      if (service(ctx, "sessions")?.get?.(source.sessionId) !== undefined) return "present";
    } catch {}
    const snapshot = await persistence.stat(source.sessionId);
    return snapshot === undefined ? "missing" : "present";
  } catch {
    return "error";
  }
}

/** Mass-disappearance guard: one missing archive is never blocked; 2–3 only when over 20%; more than 3 always. */
export function massBlocked(missing, followed) {
  if (missing <= 1) return false;
  if (missing > MASS_MAX) return true;
  return missing > followed * MASS_SHARE;
}

function readMark(dir) {
  try {
    const at = Number(readFileSync(join(dir, MISSING_FILE), "utf8").trim());
    return Number.isFinite(at) && at > 0 ? at : 0;
  } catch {
    return 0;
  }
}

function clearMark(dir) {
  try {
    unlinkSync(join(dir, MISSING_FILE));
  } catch {}
}

/**
 * One look over the archive root. Never throws.
 * @param {any} ctx a cordis context with `sessionPersistence` (and optionally `sessions`)
 * @param {string} archiveRoot Strata's archive root
 * @param {{ now?: number, open?: Set<string>, logger?: any }} [options]
 * @returns {Promise<{ enabled: boolean, reason?: string, kept?: string, followed: number, missing: number, deleted: number, blocked: boolean }>}
 */
export async function followDeletedSessions(ctx, archiveRoot, { now = Date.now(), open = new Set(), logger = ctx?.logger } = {}) {
  const report = { enabled: false, followed: 0, missing: 0, deleted: 0, blocked: false };
  try {
    const persistence = service(ctx, "sessionPersistence");
    const root = configuredRoot(persistence);
    if (!root || typeof persistence?.stat !== "function") return { ...report, reason: "no-root" };
    if (!confirmedRoots.has(root)) return { ...report, reason: "backend-unconfirmed" };
    report.enabled = true;
    const state = rootState(root);
    if (state !== "ok") return { ...report, kept: `root-${state}` };

    const rows = [];
    for (const row of listSessionArchives(archiveRoot)) {
      const source = readSource(row.dir);
      if (!source || resolve(source.root) !== root) continue;
      rows.push({ row, source });
    }
    report.followed = rows.length;
    const looked = [];
    for (const item of rows) {
      const { row } = item;
      if (row.ownedHere || row.liveElsewhere || open.has(row.key)) {
        looked.push({ ...item, status: "open" });
        continue;
      }
      const status = await presence(ctx, persistence, item.source);
      if (status === "error") return { ...report, kept: "io-error" };
      looked.push({ ...item, status });
    }
    // The root could have vanished while we looked.
    if (rootState(root) !== "ok") return { ...report, kept: "root-changed" };

    const missing = [];
    for (const item of looked) {
      if (item.status === "missing") missing.push(item);
      else clearMark(item.row.dir);
    }
    report.missing = missing.length;
    for (const item of missing) {
      item.mark = readMark(item.row.dir);
      if (!item.mark) {
        item.mark = now;
        try {
          writeFileSync(join(item.row.dir, MISSING_FILE), String(now), { mode: 0o600 });
        } catch {}
      }
    }
    if (massBlocked(missing.length, rows.length)) {
      report.blocked = true;
      const folders = missing.map((m) => m.row.key);
      blockNotice = { count: missing.length, followed: rows.length, folders, archiveRoot, root, at: now };
      logger?.warn?.(
        `strata: ${missing.length} 个会话的文件同时从 ${root} 消失（共跟随 ${rows.length} 个），这次一个存档都不删。`
        + `首选：在存档目录 ${archiveRoot} 里删掉这些文件夹：${folders.join(", ")}。`
        + `备选：/strata purge ended，它会清理全部已结束会话的存档（已归档的除外），不只是这几个。`,
      );
      return report;
    }
    // A good look that does not block ends the notice.
    blockNotice = null;
    for (const item of missing) {
      if (now - item.mark < RECHECK_MS) continue;
      // Last look right before deleting: source, ownership, root and presence again.
      const source = readSource(item.row.dir);
      if (!source || resolve(source.root) !== root || source.sessionId !== item.source.sessionId) continue;
      const fresh = listSessionArchives(archiveRoot).find((row) => row.dir === item.row.dir);
      if (!fresh || fresh.ownedHere || fresh.liveElsewhere || open.has(fresh.key)) continue;
      if (rootState(root) !== "ok") return { ...report, kept: "root-changed" };
      const again = await presence(ctx, persistence, source);
      if (again === "error") return { ...report, kept: "io-error" };
      if (again !== "missing") {
        clearMark(item.row.dir);
        continue;
      }
      const removed = purgeSessions([fresh]);
      report.deleted += 1;
      logger?.info?.(`strata: 会话 ${source.sessionId} 的文件已从磁盘删除超过 24 小时，已删除它的 Strata 存档（${(removed.bytes / 1048576).toFixed(1)} MB）。`);
    }
    return report;
  } catch {
    return { ...report, kept: report.kept || "error" };
  }
}
