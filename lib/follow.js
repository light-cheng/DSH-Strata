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
// - A missing session gets a timer (`missing.json`: first sighting, time
//   counted so far, last good look, mass flag), kept on disk so a restart
//   does not reset it. Only the time between two consecutive good looks
//   counts: a look that fails (root missing, unreadable or empty, any I/O
//   error) is recorded in `<archive root>/.follow-invalid`, and the span
//   across it is not counted. A clock going back adds nothing; a broken timer
//   starts over. Found again → the timer is removed; a later disappearance
//   starts from zero.
// - A few missing sessions are deleted after 24 h counted. When more than 3
//   go missing at once, or 2–3 that are over 20% of the followed archives,
//   every one of them is marked as a mass disappearance and waits 7 days
//   counted (user's decision). The mark stays until that session reappears,
//   even if the others come back and the count falls below the threshold
//   (master's decision), so a batch is never switched back to 24 h.
// - While mass-marked sessions wait, the log and `/strata detail`
//   (followNotice) give the count, the earliest delete date and how to clean
//   up early: deleting the listed folders in the archive folder comes first;
//   `/strata purge ended` is only the fallback, since it clears every ended
//   session's archive (archived ones excepted).
// - Archives open in this process or owned by another running DSH are left,
//   and every delete is preceded by a last look at the files, the source, the
//   ownership and the root.
// - Only Strata's own archive folder is deleted (lib/archive.js
//   purgeSessions); nothing under DSH's session root is ever written.

import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { listSessionArchives, purgeSessions } from "./archive.js";

export const SOURCE_FILE = "source.json";
export const MISSING_FILE = "missing.json";
/** Marks the last look that did not count, in the archive root. */
export const INVALID_FILE = ".follow-invalid";
/** Counted time before a missing session's archive is deleted. */
export const RECHECK_MS = 24 * 60 * 60 * 1000;
/** Counted time for a session in a mass disappearance. */
export const MASS_WAIT_MS = 7 * 24 * 60 * 60 * 1000;
/** Mass-disappearance threshold. */
export const MASS_MAX = 3;
export const MASS_SHARE = 0.2;

const LOG_FILE = /^session\.v\d+\.jsonl(?:\.zstd)?$/;

/** Roots where this process saw DSH locate a jsonl session file. Follow-delete runs only for these. */
const confirmedRoots = new Set();

/** For tests: forget what this process confirmed (as after a restart). */
export function resetFollowState() {
  confirmedRoots.clear();
}

/** Local calendar day, YYYY-MM-DD. */
export function formatDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** When a timer is due: projected from its last good look, or from now while looks are failing. */
function dueAt(timer, invalidAt, now) {
  const wait = timer.mass ? MASS_WAIT_MS : RECHECK_MS;
  const from = invalidAt > timer.lastSeen ? Math.max(now, timer.lastSeen) : timer.lastSeen;
  return from + Math.max(0, wait - timer.accrued);
}

/**
 * Sessions waiting out a mass disappearance, read from disk (survives a
 * restart), or null when there are none.
 * @returns {{ count: number, earliest: number, archiveRoot: string, entries: { folder: string, deleteAt: number }[] } | null}
 */
export function followNotice(archiveRoot, now = Date.now()) {
  if (!archiveRoot) return null;
  const invalidAt = readInvalid(archiveRoot);
  const entries = [];
  for (const row of listSessionArchives(archiveRoot)) {
    const timer = readTimer(row.dir);
    if (!timer?.mass) continue;
    entries.push({ folder: row.key, deleteAt: dueAt(timer, invalidAt, now) });
  }
  if (!entries.length) return null;
  entries.sort((a, b) => a.deleteAt - b.deleteAt || a.folder.localeCompare(b.folder));
  return { count: entries.length, earliest: entries[0].deleteAt, archiveRoot, entries };
}

/** "a, b" when every date is the same day, else "a (date), b (date)". */
export function noticeFolders(notice) {
  const days = new Set(notice.entries.map((e) => formatDay(e.deleteAt)));
  return notice.entries.map((e) => (days.size > 1 ? `${e.folder} (${formatDay(e.deleteAt)})` : e.folder)).join(", ");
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

/** A valid timer, or null (absent or broken: start over). */
function readTimer(dir) {
  const t = readJson(join(dir, MISSING_FILE));
  if (!t || t.v !== 1) return null;
  for (const key of ["since", "accrued", "lastSeen"]) if (!Number.isFinite(t[key]) || t[key] < 0) return null;
  return { v: 1, since: t.since, accrued: t.accrued, lastSeen: t.lastSeen, mass: t.mass === true };
}

function writeTimer(dir, timer) {
  try {
    writeFileSync(join(dir, MISSING_FILE), JSON.stringify(timer), { mode: 0o600 });
  } catch {}
}

function clearMark(dir) {
  try {
    unlinkSync(join(dir, MISSING_FILE));
  } catch {}
}

function readInvalid(archiveRoot) {
  try {
    const at = Number(readFileSync(join(archiveRoot, INVALID_FILE), "utf8").trim());
    return Number.isFinite(at) && at > 0 ? at : 0;
  } catch {
    return 0;
  }
}

/** A look that does not count: the span across it is never added to a timer. */
function markInvalid(archiveRoot, now) {
  try {
    writeFileSync(join(archiveRoot, INVALID_FILE), String(Math.max(now, readInvalid(archiveRoot))), { mode: 0o600 });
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
    const invalid = (kept) => {
      markInvalid(archiveRoot, now);
      return { ...report, kept };
    };
    const state = rootState(root);
    if (state !== "ok") return invalid(`root-${state}`);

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
      if (status === "error") return invalid("io-error");
      looked.push({ ...item, status });
    }
    // The root could have vanished while we looked.
    if (rootState(root) !== "ok") return invalid("root-changed");

    const missing = [];
    for (const item of looked) {
      if (item.status === "missing") missing.push(item);
      else clearMark(item.row.dir);
    }
    report.missing = missing.length;
    const invalidAt = readInvalid(archiveRoot);
    for (const item of missing) {
      const timer = readTimer(item.row.dir);
      if (!timer) {
        item.timer = { v: 1, since: now, accrued: 0, lastSeen: now, mass: false };
        continue;
      }
      // Only the span between two good looks counts; none across a failed look or a clock going back.
      if (now > timer.lastSeen && !(invalidAt > timer.lastSeen)) timer.accrued += now - timer.lastSeen;
      timer.lastSeen = now;
      item.timer = timer;
    }
    if (massBlocked(missing.length, rows.length)) {
      report.blocked = true;
      for (const item of missing) item.timer.mass = true;
    }
    for (const item of missing) writeTimer(item.row.dir, item.timer);

    for (const item of missing) {
      if (item.timer.accrued < (item.timer.mass ? MASS_WAIT_MS : RECHECK_MS)) continue;
      // Last look right before deleting: source, ownership, root and presence again.
      const source = readSource(item.row.dir);
      if (!source || resolve(source.root) !== root || source.sessionId !== item.source.sessionId) continue;
      const fresh = listSessionArchives(archiveRoot).find((row) => row.dir === item.row.dir);
      if (!fresh || fresh.ownedHere || fresh.liveElsewhere || open.has(fresh.key)) continue;
      if (rootState(root) !== "ok") return invalid("root-changed");
      const again = await presence(ctx, persistence, source);
      if (again === "error") return invalid("io-error");
      if (again !== "missing") {
        clearMark(item.row.dir);
        continue;
      }
      const removed = purgeSessions([fresh]);
      report.deleted += 1;
      const span = item.timer.mass ? "7 天" : "24 小时";
      logger?.info?.(`strata: 会话 ${source.sessionId} 的文件已从磁盘消失满 ${span}（只计有效检查之间的时间），已删除它的 Strata 存档（${(removed.bytes / 1048576).toFixed(1)} MB）。`);
    }

    const notice = followNotice(archiveRoot, now);
    if (notice) {
      logger?.warn?.(
        `strata: ${notice.count} 个会话的文件同时从 ${root} 消失，为防误删，存档先保留：连续 7 天都不在才删，最早 ${formatDay(notice.earliest)} 删除（检查失败的时间不计，日期会顺延）。`
        + `想提前清理，首选在存档目录 ${archiveRoot} 里删掉这些文件夹：${noticeFolders(notice)}。`
        + `备选：/strata purge ended，它会清理全部已结束会话的存档（已归档的除外），不只是这几个。`,
      );
    }
    return report;
  } catch {
    return { ...report, kept: report.kept || "error" };
  }
}
