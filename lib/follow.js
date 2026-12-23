// Archives follow sessions deleted from disk.
//
// DSH 0.3 has no API or event for deleting a session: users delete its folder
// by hand or ask a model to. So "the session's files are gone from disk" is
// the signal. The rule throughout: when anything cannot be told for sure, the
// archive is kept and that look does not move any timer.
//
// Where a session lives
// - It comes from DSH itself, never a default path: the `sessionPersistence`
//   service's `config.root` and `stat(id).location`
//   (`@deepseek-ai/dsh-session-persistence` 0.3.0-rc.4, src/index.ts
//   SessionPersistenceSnapshot.location; the JSONL backend answers
//   `{ kind: 'jsonl', path }`). A backend that gives no jsonl location
//   (SQLite) turns the feature off; so does a process that never saw DSH
//   locate a jsonl file under the root.
// - A folder is claimed for a session id the first time it is used
//   (`claimSourceFolder`, synchronous, before any DSH lookup): fold saves, raw
//   tool-result captures and ensureArchiveDir all go through index.js
//   noteSessionSource, which also records the source. `source.json`
//   then records the original id, the session root, the session's own folder
//   and DSH_HOME, but only after DSH located the log under that root and the
//   file was seen on disk. A different id in the same folder (sanitize
//   collision), or the same id under another root or folder, marks it as a
//   conflict and it is never followed. Archives without a source (0.5.5 and
//   earlier, until the session is saved again) are never followed.
// - Only archives whose recorded root is the current root are looked at.
//
// A look (gate upkeep, every 6 h)
// - Each look takes a sequence number from `<archive root>/.follow-state.json`.
//   A look that fails (session root missing, unreadable or empty; the archive
//   root or any archive folder unreadable; any I/O error, including a DSH
//   `stat` or loaded-session lookup that throws; a timer that cannot be read)
//   records its number as `invalidSeq` and changes nothing else.
// - Archives in use are left and their timers cancelled: `ownerState` here
//   (any session this DSH run has written an archive for: the owner file holds
//   this pid and is not cleared when the session closes), elsewhere (another
//   running DSH) or uncertain (owner file empty, malformed or unreadable).
// - A session confirmed present has its timer cancelled at once, whatever
//   happens to the rest of the look. Recording a source with the log on disk
//   cancels it too. If `missing.json` cannot be removed, a cancel record
//   (`.follow-cancel-<folder>` in the archive root, or memory as a last resort)
//   makes the stale timer unusable.
//
// Timers (`missing.json`, kept across restarts)
// - first sighting, counted time, last good look (time and sequence), start
//   sequence, mass flag. Time is added only between two consecutive good looks:
//   none across a failed look (by sequence, so a clock going back cannot hide
//   it), none when the clock goes back (the last-seen time keeps its high
//   mark, so a span is never counted twice). A malformed timer starts over on
//   the 7-day clock.
// - A few missing sessions are deleted after 24 h counted. More than 3 missing
//   at once, or 2–3 that are over 20% of the followed archives, marks every
//   one of them as a mass disappearance: 7 days counted (user's decision). The
//   mark stays until that session reappears (master's decision). A timer that
//   just turned mass is not deleted in that look, so the warning lists it
//   first.
// - Time counted in a look is written only after that look's last checks
//   pass; a failed last check discards it.
//
// Deleting
// - Right before each delete, after the last `await`, that folder alone is
//   checked again synchronously: source, owner, session root, files on disk
//   and DSH's loaded sessions. Nothing awaits between that check and the
//   delete. An error stops the look; deletions so far are counted.
// - Only Strata's own archive folder is deleted (lib/archive.js
//   purgeSessions). If any file cannot be removed, the source and timer stay
//   for a retry, nothing is counted as deleted and a warning is logged.
//   Nothing under DSH's session root is ever written.
//
// Notice
// - While mass-marked sessions wait, the log and `/strata detail`
//   (followNotice) give the count, the earliest delete date (projected from the
//   time still to count, so it moves out while looks fail) and how to clean up
//   early: deleting the listed folders in the archive folder comes first;
//   `/strata purge ended` is only the fallback, since it clears every ended
//   session's archive (archived ones excepted). Only valid, unconflicted,
//   unused archives of the current root are listed; without a current root
//   there is no notice.

import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { listSessionArchives, ownerState, purgeSessions } from "./archive.js";

export const SOURCE_FILE = "source.json";
export const MISSING_FILE = "missing.json";
/** Look sequence numbers, in the archive root. */
export const STATE_FILE = ".follow-state.json";
/** Cancel records for timers that could not be removed, in the archive root. */
export const CANCEL_PREFIX = ".follow-cancel-";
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
/** Archive roots with a failed look that could not be written down: the next good look adds no time. */
const unrecordedInvalid = new Set();
/** Archive folders whose timer could be neither removed nor cancelled on disk. */
const cancelledHere = new Set();

/** For tests: forget what this process knows (as after a restart). */
export function resetFollowState() {
  confirmedRoots.clear();
  unrecordedInvalid.clear();
  cancelledHere.clear();
}

/** Local calendar day, YYYY-MM-DD. */
export function formatDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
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

/** The current session root of a cordis context, or "". */
export function currentSessionRoot(ctx) {
  try {
    return configuredRoot(service(ctx, "sessionPersistence"));
  } catch {
    return "";
  }
}

function dshHomeOf(env = process.env) {
  const home = String(env.DSH_HOME || "").trim();
  return home || join(homedir(), ".dsh");
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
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

function writeConflict(file) {
  try {
    writeFileSync(file, JSON.stringify({ v: 1, conflict: true }), { mode: 0o600 });
  } catch {}
}

// ------------------------------------------------------------------ sequence state, timers, cancel records

function loadState(archiveRoot) {
  const state = readJson(join(archiveRoot, STATE_FILE));
  if (state && state.v === 1 && Number.isSafeInteger(state.seq) && state.seq >= 0 && Number.isSafeInteger(state.invalidSeq) && state.invalidSeq >= 0) return state;
  if (existsSync(join(archiveRoot, STATE_FILE))) unrecordedInvalid.add(archiveRoot);
  return { v: 1, seq: 0, invalidSeq: 0 };
}

function saveState(archiveRoot, state) {
  try {
    writeFileSync(join(archiveRoot, STATE_FILE), JSON.stringify(state), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function cancelFile(dir) {
  return join(dirname(dir), `${CANCEL_PREFIX}${basename(dir)}`);
}

function readCancel(dir) {
  try {
    const seq = Number(readFileSync(cancelFile(dir), "utf8").trim());
    return Number.isSafeInteger(seq) && seq >= 0 ? seq : Infinity;
  } catch (error) {
    return error?.code === "ENOENT" ? -1 : Infinity;
  }
}

/** Drop a timer: remove missing.json, else leave a cancel record that outlives it. */
function cancelTimer(dir, seq) {
  try {
    unlinkSync(join(dir, MISSING_FILE));
  } catch (error) {
    if (error?.code !== "ENOENT") {
      try {
        writeFileSync(cancelFile(dir), String(seq), { mode: 0o600 });
      } catch {
        cancelledHere.add(dir);
      }
      return;
    }
  }
  try {
    unlinkSync(cancelFile(dir));
  } catch {}
  cancelledHere.delete(dir);
}

/**
 * @returns {{ kind: "none" } | { kind: "error" } | { kind: "broken" } | { kind: "valid", timer: any }}
 * "none" also covers a cancelled timer.
 */
function readTimer(dir) {
  let text;
  try {
    text = readFileSync(join(dir, MISSING_FILE), "utf8");
  } catch (error) {
    return error?.code === "ENOENT" ? { kind: "none" } : { kind: "error" };
  }
  let t;
  try {
    t = JSON.parse(text);
  } catch {
    return { kind: "broken" };
  }
  const num = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  const seq = (v) => Number.isSafeInteger(v) && v >= 0;
  if (!t || t.v !== 2 || !num(t.since) || !num(t.accrued) || !num(t.lastSeen) || !seq(t.seenSeq) || !seq(t.startSeq) || typeof t.mass !== "boolean") return { kind: "broken" };
  if (t.lastSeen < t.since || t.accrued > t.lastSeen - t.since || t.startSeq > t.seenSeq) return { kind: "broken" };
  if (cancelledHere.has(dir) || readCancel(dir) >= t.startSeq) return { kind: "none" };
  return { kind: "valid", timer: { v: 2, since: t.since, accrued: t.accrued, lastSeen: t.lastSeen, seenSeq: t.seenSeq, startSeq: t.startSeq, mass: t.mass } };
}

function writeTimer(dir, timer) {
  try {
    writeFileSync(join(dir, MISSING_FILE), JSON.stringify(timer), { mode: 0o600 });
    try {
      unlinkSync(cancelFile(dir));
    } catch {}
    cancelledHere.delete(dir);
  } catch {}
}

function freshTimer(now, seq, mass) {
  return { v: 2, since: now, accrued: 0, lastSeen: now, seenSeq: seq, startSeq: seq, mass };
}

/** When a timer is due: projected from its last good look, or from now while looks are failing. */
function dueAt(timer, state, now) {
  const wait = timer.mass ? MASS_WAIT_MS : RECHECK_MS;
  const from = state.invalidSeq > timer.seenSeq ? Math.max(now, timer.lastSeen) : timer.lastSeen;
  return from + Math.max(0, wait - timer.accrued);
}

// ------------------------------------------------------------------ sources

/**
 * Claim an archive folder for a session id when it is first used,
 * synchronously and before any DSH lookup. Another id already there (sanitize
 * collision) turns the folder into a conflict. Never throws.
 * @returns {"ok" | "conflict"}
 */
export function claimSourceFolder(sessionId, archiveDir) {
  try {
    if (typeof sessionId !== "string" || !sessionId || !archiveDir) return "ok";
    const file = join(archiveDir, SOURCE_FILE);
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") return "conflict";
      if (existsSync(archiveDir)) writeFileSync(file, JSON.stringify({ v: 1, sessionId, pending: true }), { mode: 0o600 });
      return "ok";
    }
    let previous;
    try {
      previous = JSON.parse(text);
    } catch {
      writeConflict(file);
      return "conflict";
    }
    if (previous?.conflict) return "conflict";
    if (previous?.sessionId !== sessionId) {
      writeConflict(file);
      return "conflict";
    }
    return "ok";
  } catch {
    return "conflict";
  }
}

/**
 * Write source.json for a session archive once DSH has located the session's
 * jsonl log under its configured root and the file is on disk; that also
 * cancels any timer the folder has. Never throws.
 * @returns {Promise<{ written: boolean, reason: string }>}
 */
export async function recordSessionSource(ctx, sessionId, archiveDir, { env = process.env, now = Date.now() } = {}) {
  try {
    if (typeof sessionId !== "string" || !sessionId) return { written: false, reason: "no-session-id" };
    if (claimSourceFolder(sessionId, archiveDir) === "conflict") return { written: false, reason: "conflict" };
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
    let previous = readJson(file);
    if (!previous && !existsSync(file)) {
      // Removed since the claim (a purge): claim again.
      if (claimSourceFolder(sessionId, archiveDir) === "conflict") return { written: false, reason: "conflict" };
      previous = readJson(file);
      if (!previous) return { written: false, reason: "no-archive" };
    }
    if (!previous || previous.conflict || previous.sessionId !== sessionId) {
      // Gone, broken or taken by another id since the claim: never follow it.
      if (!previous?.conflict) writeConflict(file);
      return { written: false, reason: "conflict" };
    }
    const sessionDir = dirname(path);
    if (!previous.pending && (previous.root !== root || previous.sessionDir !== sessionDir)) {
      // The same id under another root or folder (profiles sharing the archive folder).
      writeConflict(file);
      return { written: false, reason: "conflict" };
    }
    // The log is on disk: any disappearance timer is over.
    cancelTimer(archiveDir, loadState(dirname(archiveDir)).seq);
    const source = { v: 1, sessionId, backend: "jsonl", root, sessionDir, dshHome: dshHomeOf(env), recordedAt: new Date(now).toISOString() };
    if (!previous.pending && previous.dshHome === source.dshHome) return { written: true, reason: "unchanged" };
    writeFileSync(file, `${JSON.stringify(source, null, 2)}\n`, { mode: 0o600 });
    return { written: true, reason: "recorded" };
  } catch (error) {
    return { written: false, reason: `error:${error?.code || error?.message || "unknown"}` };
  }
}

/** A valid, followable source record, or null. */
export function readSource(archiveDir) {
  const source = readJson(join(archiveDir, SOURCE_FILE));
  if (!source || source.v !== 1 || source.conflict || source.pending || source.backend !== "jsonl") return null;
  const { sessionId, root, sessionDir } = source;
  if (typeof sessionId !== "string" || !sessionId) return null;
  if (typeof root !== "string" || !isAbsolute(root) || typeof sessionDir !== "string" || !isAbsolute(sessionDir)) return null;
  const rel = relative(root, sessionDir);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).length !== 2) return null;
  // The folder must be the one this id sanitizes to.
  if (basename(archiveDir) !== String(sessionId).replace(/[^A-Za-z0-9_-]/g, "")) return null;
  return source;
}

// ------------------------------------------------------------------ presence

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

/** DSH's loaded sessions: "yes" | "no" | "error" (a registry that throws). */
function loaded(ctx, id) {
  const sessions = service(ctx, "sessions");
  if (!sessions || typeof sessions.get !== "function") return "no";
  try {
    return sessions.get(id) !== undefined ? "yes" : "no";
  } catch {
    return "error";
  }
}

/** "present" | "missing" | "error": files on disk, DSH's loaded sessions and DSH's stat must all agree it is gone. */
async function presence(ctx, persistence, source) {
  try {
    if (filesPresent(source)) return "present";
    const live = loaded(ctx, source.sessionId);
    if (live === "error") return "error";
    if (live === "yes") return "present";
    const snapshot = await persistence.stat(source.sessionId);
    return snapshot === undefined ? "missing" : "present";
  } catch {
    return "error";
  }
}

/**
 * The last check, synchronous, after the last await: this folder only.
 * @returns {"missing" | "present" | "busy" | "error"}
 */
function lastCheck(ctx, dir, key, sessionId, root, open) {
  try {
    if (rootState(root) !== "ok") return "error";
    const source = readSource(dir);
    if (!source || resolve(source.root) !== root || source.sessionId !== sessionId) return "busy";
    if (ownerState(dir) !== "free" || open.has(key)) return "busy";
    if (filesPresent(source)) return "present";
    const live = loaded(ctx, sessionId);
    if (live === "error") return "error";
    return live === "yes" ? "present" : "missing";
  } catch {
    return "error";
  }
}

/** Mass-disappearance threshold: one missing archive is never mass; 2–3 only when over 20%; more than 3 always. */
export function massBlocked(missing, followed) {
  if (missing <= 1) return false;
  if (missing > MASS_MAX) return true;
  return missing > followed * MASS_SHARE;
}

/** Every session folder under the archive root; throws if the root or any folder cannot be read. */
function listArchivesStrict(archiveRoot) {
  const rows = [];
  for (const entry of readdirSync(archiveRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = join(archiveRoot, entry.name);
    readdirSync(dir);
    rows.push({ key: entry.name, dir });
  }
  return rows;
}

// ------------------------------------------------------------------ notice

/**
 * Sessions waiting out a mass disappearance, read from disk (survives a
 * restart): only valid, unconflicted, unused archives of `root`. Null when
 * there are none or no current root is known.
 * @param {string} archiveRoot
 * @param {{ root?: string, now?: number }} [options]
 * @returns {{ count: number, earliest: number, archiveRoot: string, entries: { folder: string, deleteAt: number }[] } | null}
 */
export function followNotice(archiveRoot, { root = "", now = Date.now() } = {}) {
  if (!archiveRoot || !root) return null;
  const current = resolve(root);
  const state = loadState(archiveRoot);
  const entries = [];
  for (const row of listSessionArchives(archiveRoot)) {
    const source = readSource(row.dir);
    if (!source || resolve(source.root) !== current) continue;
    if (ownerState(row.dir) !== "free") continue;
    const read = readTimer(row.dir);
    if (read.kind !== "valid" || !read.timer.mass) continue;
    entries.push({ folder: row.key, deleteAt: dueAt(read.timer, state, now) });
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

// ------------------------------------------------------------------ the look

/**
 * One look over the archive root. Never throws.
 * @param {any} ctx a cordis context with `sessionPersistence` (and optionally `sessions`)
 * @param {string} archiveRoot Strata's archive root
 * @param {{ now?: number, open?: Set<string>, logger?: any }} [options]
 * @returns {Promise<{ enabled: boolean, reason?: string, kept?: string, followed: number, missing: number, deleted: number, blocked: boolean }>}
 */
export async function followDeletedSessions(ctx, archiveRoot, { now = Date.now(), open = new Set(), logger = ctx?.logger } = {}) {
  const report = { enabled: false, followed: 0, missing: 0, deleted: 0, blocked: false };
  let state;
  let seq = 0;
  const invalid = (kept) => {
    if (state) {
      state.invalidSeq = Math.max(state.invalidSeq, seq);
      if (!saveState(archiveRoot, state)) unrecordedInvalid.add(archiveRoot);
    } else {
      unrecordedInvalid.add(archiveRoot);
    }
    return { ...report, kept };
  };
  try {
    const persistence = service(ctx, "sessionPersistence");
    const root = configuredRoot(persistence);
    if (!root || typeof persistence?.stat !== "function") return { ...report, reason: "no-root" };
    if (!confirmedRoots.has(root)) return { ...report, reason: "backend-unconfirmed" };
    report.enabled = true;

    state = loadState(archiveRoot);
    seq = state.seq + 1;
    state.seq = seq;
    if (!saveState(archiveRoot, state)) {
      state = null;
      return invalid("state-unwritable");
    }
    const noTime = unrecordedInvalid.has(archiveRoot);

    const rootNow = rootState(root);
    if (rootNow !== "ok") return invalid(`root-${rootNow}`);
    let listed;
    try {
      listed = listArchivesStrict(archiveRoot);
    } catch {
      return invalid("archive-unreadable");
    }
    const rows = [];
    for (const row of listed) {
      const source = readSource(row.dir);
      if (!source || resolve(source.root) !== root) continue;
      rows.push({ row, source });
    }
    report.followed = rows.length;

    // 1. Who is gone. Confirmed recoveries and archives in use drop their timers at once.
    const missing = [];
    let failed = false;
    for (const item of rows) {
      const { row } = item;
      if (ownerState(row.dir) !== "free" || open.has(row.key)) {
        cancelTimer(row.dir, seq);
        continue;
      }
      const status = await presence(ctx, persistence, item.source);
      if (status === "present") cancelTimer(row.dir, seq);
      else if (status === "missing") missing.push(item);
      else failed = true;
    }
    if (failed) return invalid("io-error");
    if (rootState(root) !== "ok") return invalid("root-changed");
    report.missing = missing.length;

    // 2. Stage this look's time (written only after the last checks pass).
    for (const item of missing) {
      const read = readTimer(item.row.dir);
      if (read.kind === "error") return invalid("timer-unreadable");
      if (read.kind === "none") {
        item.timer = freshTimer(now, seq, false);
      } else if (read.kind === "broken") {
        // Unknown history: start over on the longest clock.
        item.timer = freshTimer(now, seq, true);
      } else {
        const t = read.timer;
        if (!noTime && state.invalidSeq < t.seenSeq && t.seenSeq < seq && now > t.lastSeen) t.accrued += now - t.lastSeen;
        t.lastSeen = Math.max(t.lastSeen, now);
        t.seenSeq = seq;
        item.timer = t;
      }
    }
    if (massBlocked(missing.length, rows.length)) {
      report.blocked = true;
      for (const item of missing) {
        if (item.timer.mass) continue;
        item.timer.mass = true;
        item.newlyMass = true;
      }
    }

    // 3. Last checks for the due ones: the awaited stat first, for all of them.
    const due = missing.filter((item) => !item.newlyMass && item.timer.accrued >= (item.timer.mass ? MASS_WAIT_MS : RECHECK_MS));
    for (const item of due) {
      const source = readSource(item.row.dir);
      if (!source || resolve(source.root) !== root || source.sessionId !== item.source.sessionId) {
        item.final = "busy";
        continue;
      }
      item.final = await presence(ctx, persistence, source);
      if (item.final === "error") return invalid("io-error");
    }
    // From here on nothing awaits. Each archive gets its synchronous last check
    // right before its own delete, so an earlier, slow delete cannot leave it stale.
    // An error stops the look: deletions so far are counted, the rest keep their
    // archives and this look's time is not written.
    for (const item of due) {
      if (item.final === "missing") {
        item.final = lastCheck(ctx, item.row.dir, item.row.key, item.source.sessionId, root, open);
        if (item.final === "error") return invalid("io-error");
      }
      if (item.final === "present") {
        cancelTimer(item.row.dir, seq);
        item.done = true;
      } else if (item.final === "missing") {
        const removed = purgeSessions([{ dir: item.row.dir, key: item.row.key }]);
        if (removed.incomplete) {
          logger?.warn?.(`strata: 会话 ${item.source.sessionId} 的存档没删干净（有文件删不掉），已保留来源和计时，下次检查再试。`);
          continue;
        }
        item.done = true;
        report.deleted += 1;
        const span = item.timer.mass ? "7 天" : "24 小时";
        logger?.info?.(`strata: 会话 ${item.source.sessionId} 的文件已从磁盘消失满 ${span}（只计有效检查之间的时间），已删除它的 Strata 存档（${(removed.bytes / 1048576).toFixed(1)} MB）。`);
      }
    }

    // 4. Commit this look's time.
    for (const item of missing) if (!item.done) writeTimer(item.row.dir, item.timer);
    unrecordedInvalid.delete(archiveRoot);

    const notice = followNotice(archiveRoot, { root, now });
    if (notice) {
      logger?.warn?.(
        `strata: ${notice.count} 个会话的文件同时从 ${root} 消失，为防误删，存档先保留：连续 7 天都不在才删，最早 ${formatDay(notice.earliest)} 删除（检查失败的时间不计，日期会顺延）。`
        + `想提前清理，首选在存档目录 ${archiveRoot} 里删掉这些文件夹：${noticeFolders(notice)}。`
        + `备选：/strata purge ended，它会清理全部已结束会话的存档（已归档的除外），不只是这几个。`,
      );
    }
    return report;
  } catch {
    return invalid(report.kept || "error");
  }
}
