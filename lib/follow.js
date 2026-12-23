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
//   `{ kind: 'jsonl', path }`). A backend that answers another kind (SQLite)
//   turns the feature off for that process.
// - Follow-delete runs only for a root this process has confirmed: DSH
//   located a jsonl log under it, either when a session was saved or, at a
//   look, for a recorded session whose log is still on disk. Until then a
//   look does nothing at all (no break, no timer change), and the first
//   confirmation calls `onRootConfirmed` listeners (gate.js looks again).
// - A folder is claimed for a session id and the configured session root
//   the first time it is used (`claimSourceFolder`, synchronous, before any
//   DSH lookup): fold saves, raw tool-result captures and ensureArchiveDir
//   all go through index.js noteSessionSource, which also records the source.
//   `source.json` then records the original id, the session root, the
//   session's own folder and DSH_HOME, but only after DSH located the log
//   under that root and the file was seen on disk. A different id, or the
//   same id under another root or folder, marks the folder as a conflict and
//   it is never followed. A claim without a root (written before this
//   version) counts as unreadable. Archives without a source (0.5.5 and
//   earlier, until the session is used again) are never followed.
// - Only archives whose recorded root is the current root are looked at.
//
// A look (gate upkeep, every 6 h)
// - Each look takes a sequence number from `<archive root>/.follow-state.json`
//   (v2), which also holds per-root break markers, each profile's last root,
//   and per-folder mass marks and cancellations. Saving rereads the file and
//   keeps the larger numbers, so two processes do not undo each other.
// - A look that fails records its number and changes nothing else: for the
//   session root it looked at (root missing, unreadable or empty; a DSH
//   `stat` or loaded-session lookup that throws), or for the whole archive
//   folder (the archive root, an archive folder, a source or a timer that
//   cannot be read; the state file that cannot be saved).
// - A session service that is missing, throws, or gives no root, after a few
//   short retries (startup; the wait never keeps the process alive and ends
//   when the gate is unloaded), records a break for this profile's last known
//   root, keyed by DSH_HOME and profile name; with no profile name, for every
//   root recorded under this DSH_HOME. A service that explicitly is not JSONL is only off.
// - Archives in use are left and their timers cancelled: `ownerState` here
//   (any session this DSH run has written an archive for: the owner file holds
//   this pid and is not cleared when the session closes), elsewhere (another
//   running DSH) or uncertain (owner file empty, malformed, unreadable, or a
//   pid that cannot be probed; an empty or malformed one expires after 24 h
//   untouched, lib/owner.js).
// - A session confirmed present has its timer cancelled at once, whatever
//   happens to the rest of the look. Recording a source with the log on disk
//   cancels it too. If `missing.json` cannot be removed, the cancellation goes
//   into the state file; if that cannot be written either, the look is
//   invalid and this process never deletes that archive.
//
// Timers (`missing.json`, kept across restarts)
// - first sighting, counted time, last good look (time and sequence), start
//   sequence, mass flag. Time is added only between two consecutive good looks:
//   none across a failed look or a break (by sequence, so a clock going back
//   cannot hide it), none when the clock goes back (the last-seen time keeps
//   its high mark, so a span is never counted twice). A malformed timer starts
//   over on the 7-day clock; so does one from before the state file was lost
//   or damaged (another `epoch`), since a cancellation may be lost with it.
// - A few missing sessions are deleted after 24 h counted. More than 3 missing
//   at once, or 2–3 that are over 20% of the followed archives, marks every
//   one of them as a mass disappearance: 7 days counted (user's decision).
//   Only folders with archive files count toward the threshold; empty ones
//   are timed and cleaned like the rest. The mark is also written to the
//   state file before anything is deleted, so a missing.json that cannot be
//   written does not lose it. It stays until that session reappears. A timer
//   that just turned mass is not deleted in that look.
// - Time counted in a look is written only after that look's last checks
//   pass; a failed last check discards it.
//
// Deleting
// - Right before each delete, after the last `await`, that folder alone is
//   checked again synchronously: source, owner, session root, files on disk,
//   DSH's loaded sessions, and its timer and cancellation as this look read
//   them. A recovery or a taken archive cancels the timer; a timer another
//   process changed is left alone. An error stops the look; deletions so far
//   are counted.
// - The delete itself takes the folder aside and checks once more there
//   (lib/aside.js): written to, in use, back, or cancelled by another process
//   since the last check, it is put back and the timer cancelled.
// - Only Strata's own archive folder is deleted (lib/archive.js
//   purgeSessions). If any file cannot be removed, the source and timer stay
//   for a retry, nothing is counted as deleted and a warning is logged.
//   Nothing under DSH's session root is ever written.
//
// Records
// - `source.json`, `missing.json` and `.follow-state.json` are replaced whole
//   (lib/atomic.js), so a killed writer leaves the old or the new one. When the
//   replace is refused they are written in place, since the old version could
//   let an archive go that the new one keeps. Only the full source over a claim
//   is not: a claim is never followed. A claim is created only where there is
//   no source.json yet.
//
// Notice
// - While mass-marked sessions wait, the log and `/strata detail`
//   (followNotice) give the count, the earliest delete date (projected from the
//   time still to count, so it moves out while looks fail) and how to clean up
//   early: deleting the listed folders in the archive folder comes first;
//   `/strata purge ended` is only the fallback, since it clears every ended
//   session's archive (archived ones excepted). Only valid, unconflicted,
//   unused archives of the current root whose session files are still gone
//   (checked again when listing) are named; without a current root, or when
//   it cannot be read, there is no notice.
//
// Known limits: two session ids that sanitize to the same folder are caught
// by the claim, but not every interleaving of two processes writing such a
// pair at once.

import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isArchiveFile, listSessionArchives, purgeSessions, recoverAside } from "./archive.js";
import { createWhole, writeFileAtomic, writeGuard } from "./atomic.js";
import { MISSING_FILE, SOURCE_FILE, STATE_FILE } from "./names.js";
import { ownerState } from "./owner.js";
import { profileName } from "./state.js";

export { MISSING_FILE, SOURCE_FILE, STATE_FILE };
/** Counted time before a missing session's archive is deleted. */
export const RECHECK_MS = 24 * 60 * 60 * 1000;
/** Counted time for a session in a mass disappearance. */
export const MASS_WAIT_MS = 7 * 24 * 60 * 60 * 1000;
/** Mass-disappearance threshold. */
export const MASS_MAX = 3;
export const MASS_SHARE = 0.2;
/** Startup: how often, and how far apart, a missing session service is asked again. */
export const SERVICE_RETRIES = 3;
export const SERVICE_RETRY_MS = 10_000;

const LOG_FILE = /^session\.v\d+\.jsonl(?:\.zstd)?$/;
const STATE_V = 2;

/** Roots where this process saw DSH locate a jsonl session file. Follow-delete runs only for these. */
const confirmedRoots = new Set();
/** One-shot listeners for the first confirmation of a root. */
const confirmListeners = new Set();
/** Archive roots with a failed look that could not be written down: the next good look adds no time. */
const unrecordedInvalid = new Set();
/** Archive folders whose cancellation could not be stored anywhere: never deleted by this process. */
const blockedHere = new Set();

/** For tests: forget what this process knows (as after a restart). */
export function resetFollowState() {
  confirmedRoots.clear();
  confirmListeners.clear();
  unrecordedInvalid.clear();
  blockedHere.clear();
}

/** Call `listener(root)` once, the next time this process confirms a session root. Returns an unsubscribe. */
export function onRootConfirmed(listener) {
  confirmListeners.add(listener);
  return () => confirmListeners.delete(listener);
}

function confirmRoot(root) {
  if (confirmedRoots.has(root)) return;
  confirmedRoots.add(root);
  for (const listener of [...confirmListeners]) {
    confirmListeners.delete(listener);
    try {
      listener(root);
    } catch {}
  }
}

/** Local calendar day, YYYY-MM-DD. */
export function formatDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * A cordis service. Throws when the lookup itself throws; undefined only when
 * the context clearly has no such service.
 */
function service(ctx, name) {
  if (!ctx) return undefined;
  const value = typeof ctx.get === "function" ? ctx.get(name) : undefined;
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
    writeGuard(file, JSON.stringify({ v: 1, conflict: true }));
  } catch {}
}

/**
 * A wait that ends early when `signal` (an AbortSignal) aborts. Waits of a
 * second or more never keep the process alive (their timer is unref'd).
 */
function pause(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    let timer;
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", done);
      resolve();
    };
    timer = setTimeout(done, ms);
    if (ms >= 1000) timer.unref?.();
    signal?.addEventListener?.("abort", done, { once: true });
  });
}

/** Key of this profile's last root in the state file: DSH_HOME plus the profile name ("" when unknown). */
function profileKey(home, profile) {
  return `${home}\0${profile}`;
}

/** The DSH profile name of this process, or "" when it cannot be told. */
function profileOf(ctx, env, argv) {
  let context;
  try {
    context = service(ctx, "profileContext");
  } catch {}
  try {
    return profileName(env, argv, context, "");
  } catch {
    return "";
  }
}

// ------------------------------------------------------------------ state file

function emptyState() {
  return { v: STATE_V, seq: 0, invalidSeq: 0, roots: {}, profiles: {}, folders: {} };
}

const isSeq = (v) => Number.isSafeInteger(v) && v >= 0;
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/** @returns {{ kind: "none" | "ok" | "bad", state: any }} */
function readStateFile(archiveRoot) {
  let text;
  try {
    text = readFileSync(join(archiveRoot, STATE_FILE), "utf8");
  } catch (error) {
    return error?.code === "ENOENT" ? { kind: "none", state: emptyState() } : { kind: "bad", state: emptyState() };
  }
  let s;
  try {
    s = JSON.parse(text);
  } catch {
    return { kind: "bad", state: emptyState() };
  }
  if (!s || s.v !== STATE_V || !isSeq(s.seq) || !isSeq(s.invalidSeq) || !isObj(s.roots) || !isObj(s.profiles) || !isObj(s.folders)) return { kind: "bad", state: emptyState() };
  const state = emptyState();
  if (typeof s.epoch === "string" && s.epoch) state.epoch = s.epoch;
  state.seq = s.seq;
  state.invalidSeq = s.invalidSeq;
  for (const [root, r] of Object.entries(s.roots)) if (isObj(r) && isSeq(r.invalidSeq)) state.roots[root] = { invalidSeq: r.invalidSeq };
  for (const [home, root] of Object.entries(s.profiles)) if (typeof root === "string" && root) state.profiles[home] = root;
  for (const [name, f] of Object.entries(s.folders)) {
    if (!isObj(f)) continue;
    const entry = {};
    if (isSeq(f.mass)) entry.mass = f.mass;
    if (isSeq(f.cancel)) entry.cancel = f.cancel;
    state.folders[name] = entry;
  }
  return { kind: "ok", state };
}

/**
 * The state to work with. One that is not there, cannot be read or has an older
 * format starts over under a new epoch, so timers from before it, whose
 * cancellations and mass marks went with it, count as malformed; one that
 * exists but is bad also makes the next look add no time.
 */
function loadState(archiveRoot) {
  const read = readStateFile(archiveRoot);
  if (read.kind === "bad") unrecordedInvalid.add(archiveRoot);
  if (read.kind !== "ok") read.state.epoch = randomBytes(8).toString("hex");
  return read.state;
}

const maxOf = (a, b) => (a === undefined ? b : b === undefined ? a : Math.max(a, b));

function mergeInto(state, disk) {
  if (disk.epoch) state.epoch = disk.epoch;
  state.seq = Math.max(state.seq, disk.seq);
  state.invalidSeq = Math.max(state.invalidSeq, disk.invalidSeq);
  for (const [root, r] of Object.entries(disk.roots)) state.roots[root] = { invalidSeq: Math.max(state.roots[root]?.invalidSeq || 0, r.invalidSeq) };
  for (const [home, root] of Object.entries(disk.profiles)) if (!(home in state.profiles)) state.profiles[home] = root;
  for (const [name, f] of Object.entries(disk.folders)) {
    const mine = state.folders[name] || {};
    const merged = {};
    const mass = maxOf(mine.mass, f.mass);
    const cancel = maxOf(mine.cancel, f.cancel);
    if (mass !== undefined) merged.mass = mass;
    if (cancel !== undefined) merged.cancel = cancel;
    state.folders[name] = merged;
  }
}

/** Save, after rereading the file and keeping the larger numbers. */
function saveState(archiveRoot, state) {
  const disk = readStateFile(archiveRoot);
  if (disk.kind === "ok") mergeInto(state, disk.state);
  try {
    writeGuard(join(archiveRoot, STATE_FILE), JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

function folderMark(state, dir) {
  const name = basename(dir);
  state.folders[name] ??= {};
  return state.folders[name];
}

function lastBreak(state, root) {
  return Math.max(state.invalidSeq, state.roots[root]?.invalidSeq || 0);
}

// ------------------------------------------------------------------ timers

/**
 * @returns {{ kind: "none" } | { kind: "error" } | { kind: "broken" } | { kind: "valid", timer: any }}
 * "none" also covers a cancelled timer. A mass mark in the state file makes it mass.
 */
function readTimer(dir, state) {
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
  if (!t || t.v !== 2 || !num(t.since) || !num(t.accrued) || !num(t.lastSeen) || !isSeq(t.seenSeq) || !isSeq(t.startSeq) || typeof t.mass !== "boolean") return { kind: "broken" };
  if (t.lastSeen < t.since || t.accrued > t.lastSeen - t.since || t.startSeq > t.seenSeq) return { kind: "broken" };
  // From before the state file was lost: a cancellation may have been lost with it.
  if (t.epoch !== state.epoch) return { kind: "broken" };
  const mark = state.folders[basename(dir)] || {};
  if (mark.cancel !== undefined && mark.cancel >= t.startSeq) return { kind: "none" };
  const mass = t.mass || (mark.mass !== undefined && mark.mass >= t.startSeq);
  return { kind: "valid", timer: { v: 2, since: t.since, accrued: t.accrued, lastSeen: t.lastSeen, seenSeq: t.seenSeq, startSeq: t.startSeq, mass, epoch: t.epoch } };
}

function sameTimer(a, b) {
  return !!a && !!b && a.since === b.since && a.accrued === b.accrued && a.lastSeen === b.lastSeen && a.seenSeq === b.seenSeq && a.startSeq === b.startSeq && a.mass === b.mass && a.epoch === b.epoch;
}

function writeTimer(dir, timer) {
  try {
    writeGuard(join(dir, MISSING_FILE), JSON.stringify(timer));
    return true;
  } catch {
    return false;
  }
}

function freshTimer(now, seq, mass, epoch) {
  return { v: 2, since: now, accrued: 0, lastSeen: now, seenSeq: seq, startSeq: seq, mass, epoch };
}

/**
 * Drop a timer: remove missing.json, else record the cancellation in the
 * state file. False when neither worked (the archive is then never deleted
 * by this process).
 */
function cancelTimer(dir, archiveRoot, state) {
  try {
    unlinkSync(join(dir, MISSING_FILE));
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return true;
  }
  folderMark(state, dir).cancel = state.seq;
  if (saveState(archiveRoot, state)) return true;
  blockedHere.add(dir);
  return false;
}

/** When a timer is due: projected from its last good look, or from now while looks are failing. */
function dueAt(timer, state, root, now) {
  const wait = timer.mass ? MASS_WAIT_MS : RECHECK_MS;
  const from = lastBreak(state, root) > timer.seenSeq ? Math.max(now, timer.lastSeen) : timer.lastSeen;
  return from + Math.max(0, wait - timer.accrued);
}

// ------------------------------------------------------------------ sources

/**
 * Claim an archive folder for a session id under a session root when it is
 * first used, synchronously and before any DSH lookup. Another id, or the
 * same id under another root, turns the folder into a conflict. With no root
 * known, an existing claim is only checked. Never throws.
 * @returns {"ok" | "conflict"}
 */
export function claimSourceFolder(sessionId, archiveDir, root = "", retry = true) {
  try {
    if (typeof sessionId !== "string" || !sessionId || !archiveDir) return "ok";
    const current = root ? resolve(root) : "";
    const file = join(archiveDir, SOURCE_FILE);
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") return "conflict";
      if (!current || !existsSync(archiveDir)) return "ok";
      try {
        createWhole(file, JSON.stringify({ v: 1, sessionId, root: current, pending: true }));
      } catch (writeError) {
        // Someone else created it meanwhile: look at what they wrote.
        if (writeError?.code === "EEXIST" && retry) return claimSourceFolder(sessionId, archiveDir, root, false);
      }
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
    if (previous?.sessionId !== sessionId || typeof previous.root !== "string" || !previous.root) {
      // Another id, or a claim with no root (unreadable): never follow it.
      writeConflict(file);
      return "conflict";
    }
    if (current && resolve(previous.root) !== current) {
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
    const persistence = service(ctx, "sessionPersistence");
    const root = configuredRoot(persistence);
    if (claimSourceFolder(sessionId, archiveDir, root) === "conflict") return { written: false, reason: "conflict" };
    if (!root || typeof persistence?.stat !== "function") return { written: false, reason: "no-root" };
    const snapshot = await persistence.stat(sessionId);
    const location = snapshot?.location;
    if (location?.kind !== "jsonl" || typeof location.path !== "string") return { written: false, reason: "not-jsonl" };
    const path = resolve(location.path);
    if (!underRoot(root, path) || !LOG_FILE.test(basename(path))) return { written: false, reason: "outside-root" };
    if (!statSync(path).isFile()) return { written: false, reason: "no-file" };
    confirmRoot(root);
    const file = join(archiveDir, SOURCE_FILE);
    let previous = readJson(file);
    if (!previous && !existsSync(file)) {
      // Removed since the claim (a purge): claim again.
      if (claimSourceFolder(sessionId, archiveDir, root) === "conflict") return { written: false, reason: "conflict" };
      previous = readJson(file);
      if (!previous) return { written: false, reason: "no-archive" };
    }
    if (!previous || previous.conflict || previous.sessionId !== sessionId || typeof previous.root !== "string" || resolve(previous.root) !== root) {
      if (!previous?.conflict) writeConflict(file);
      return { written: false, reason: "conflict" };
    }
    const sessionDir = dirname(path);
    if (!previous.pending && previous.sessionDir !== sessionDir) {
      // The same id in another folder under this root.
      writeConflict(file);
      return { written: false, reason: "conflict" };
    }
    // The log is on disk: any disappearance timer is over.
    const archiveRoot = dirname(archiveDir);
    cancelTimer(archiveDir, archiveRoot, loadState(archiveRoot));
    const source = { v: 1, sessionId, backend: "jsonl", root, sessionDir, dshHome: dshHomeOf(env), recordedAt: new Date(now).toISOString() };
    if (!previous.pending && previous.dshHome === source.dshHome) return { written: true, reason: "unchanged" };
    // Not in place: a claim or an older record that stays is safe, and a later save tries again.
    writeFileAtomic(file, `${JSON.stringify(source, null, 2)}\n`);
    return { written: true, reason: "recorded" };
  } catch (error) {
    return { written: false, reason: `error:${error?.code || error?.message || "unknown"}` };
  }
}

function validSource(source, archiveDir) {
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

/**
 * The folder's source record.
 * @returns {{ kind: "none" } | { kind: "error" } | { kind: "invalid" } | { kind: "ok", source: any }}
 */
function sourceState(archiveDir) {
  let text;
  try {
    text = readFileSync(join(archiveDir, SOURCE_FILE), "utf8");
  } catch (error) {
    return error?.code === "ENOENT" ? { kind: "none" } : { kind: "error" };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "invalid" };
  }
  const source = validSource(parsed, archiveDir);
  return source ? { kind: "ok", source } : { kind: "invalid" };
}

/** A valid, followable source record, or null. */
export function readSource(archiveDir) {
  const state = sourceState(archiveDir);
  return state.kind === "ok" ? state.source : null;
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

/** The state file as it is on disk; undefined when it cannot be read. */
function stateText(archiveRoot) {
  try {
    return readFileSync(join(archiveRoot, STATE_FILE), "utf8");
  } catch {
    return undefined;
  }
}

/** DSH's loaded sessions: "yes" | "no" | "error" (a lookup or registry that throws). */
function loaded(ctx, id) {
  let sessions;
  try {
    sessions = service(ctx, "sessions");
  } catch {
    return "error";
  }
  if (sessions === undefined || sessions === null) return "no";
  if (typeof sessions.get !== "function") return "error";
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
 * @returns {"missing" | "present" | "busy" | "changed" | "error"}
 */
function lastCheck(ctx, item, root, open, archiveRoot) {
  try {
    const { dir, key } = item.row;
    if (blockedHere.has(dir)) return "changed";
    if (rootState(root) !== "ok") return "error";
    const src = sourceState(dir);
    if (src.kind === "error") return "error";
    if (src.kind !== "ok" || resolve(src.source.root) !== root || src.source.sessionId !== item.source.sessionId) return "busy";
    if (ownerState(dir) !== "free" || open.has(key)) return "busy";
    const disk = readStateFile(archiveRoot);
    if (disk.kind === "bad") return "error";
    const now = readTimer(dir, disk.state);
    if (now.kind === "error") return "error";
    if (now.kind !== "valid" || !sameTimer(now.timer, item.base)) return "changed";
    if (filesPresent(src.source)) return "present";
    const live = loaded(ctx, item.source.sessionId);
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

/** Every session folder under the archive root, by name; throws if the root or any folder cannot be read. */
function listArchivesStrict(archiveRoot) {
  const rows = [];
  for (const entry of readdirSync(archiveRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = join(archiveRoot, entry.name);
    const payload = readdirSync(dir).some((name) => isArchiveFile(name));
    rows.push({ key: entry.name, dir, payload });
  }
  return rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * Before the first look of a run: confirm the root from a recorded session
 * whose log is still on disk. "confirmed" | "not-jsonl" | "unknown".
 */
async function confirmFromSources(persistence, root, archiveRoot) {
  let rows;
  try {
    rows = listSessionArchives(archiveRoot);
  } catch {
    return "unknown";
  }
  let tried = 0;
  for (const row of rows) {
    if (tried >= 5) break;
    const source = readSource(row.dir);
    if (!source || resolve(source.root) !== root) continue;
    try {
      if (!hasLog(source.sessionDir)) continue;
      tried += 1;
      const location = (await persistence.stat(source.sessionId))?.location;
      if (location?.kind === "jsonl" && typeof location.path === "string") {
        const path = resolve(location.path);
        if (underRoot(root, path) && LOG_FILE.test(basename(path))) {
          confirmRoot(root);
          return "confirmed";
        }
      } else if (typeof location?.kind === "string" && location.kind !== "jsonl") {
        return "not-jsonl";
      }
    } catch {}
  }
  return "unknown";
}

// ------------------------------------------------------------------ notice

/**
 * Sessions waiting out a mass disappearance: only valid, unconflicted, unused
 * archives of `root` whose session files are still gone (checked now). Null
 * when there are none, no current root is known, or it cannot be read.
 * @param {string} archiveRoot
 * @param {{ root?: string, now?: number }} [options]
 * @returns {{ count: number, earliest: number, archiveRoot: string, entries: { folder: string, deleteAt: number }[] } | null}
 */
export function followNotice(archiveRoot, { root = "", now = Date.now() } = {}) {
  try {
    if (!archiveRoot || !root) return null;
    const current = resolve(root);
    if (rootState(current) !== "ok") return null;
    const state = readStateFile(archiveRoot).state;
    const entries = [];
    for (const row of listSessionArchives(archiveRoot)) {
      const source = readSource(row.dir);
      if (!source || resolve(source.root) !== current) continue;
      if (ownerState(row.dir) !== "free") continue;
      const read = readTimer(row.dir, state);
      if (read.kind !== "valid" || !read.timer.mass) continue;
      if (filesPresent(source)) continue;
      entries.push({ folder: row.key, deleteAt: dueAt(read.timer, state, current, now) });
    }
    if (!entries.length) return null;
    entries.sort((a, b) => a.deleteAt - b.deleteAt || a.folder.localeCompare(b.folder));
    return { count: entries.length, earliest: entries[0].deleteAt, archiveRoot, entries };
  } catch {
    return null;
  }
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
 * @param {{ now?: number, open?: Set<string>, logger?: any, env?: any, serviceRetries?: number, serviceRetryMs?: number }} [options]
 * @returns {Promise<{ enabled: boolean, reason?: string, kept?: string, followed: number, missing: number, deleted: number, blocked: boolean }>}
 */
export async function followDeletedSessions(ctx, archiveRoot, { now = Date.now(), open = new Set(), logger, env = process.env, argv = process.argv, profile, signal, serviceRetries = SERVICE_RETRIES, serviceRetryMs = SERVICE_RETRY_MS } = {}) {
  const report = { enabled: false, followed: 0, missing: 0, deleted: 0, blocked: false };
  try {
    logger ??= ctx?.logger;
  } catch {}
  const home = dshHomeOf(env);
  const name = typeof profile === "string" ? profile : profileOf(ctx, env, argv);
  let state = null;
  let seq = 0;
  let root = "";
  /** A look that does not count: for the session root, or ("all") for the whole archive folder. */
  const invalid = (kept, scope = "all") => {
    if (state && seq) {
      if (scope === "root" && root) state.roots[root] = { invalidSeq: Math.max(state.roots[root]?.invalidSeq || 0, seq) };
      else state.invalidSeq = Math.max(state.invalidSeq, seq);
      if (!saveState(archiveRoot, state)) unrecordedInvalid.add(archiveRoot);
    } else {
      unrecordedInvalid.add(archiveRoot);
    }
    return { ...report, kept };
  };
  recoverAside(archiveRoot);
  try {
    // 0. The session service, with short retries for a slow start.
    let persistence;
    for (let attempt = 0; ; attempt++) {
      try {
        persistence = service(ctx, "sessionPersistence");
        root = configuredRoot(persistence);
      } catch {
        persistence = undefined;
        root = "";
      }
      if (root && typeof persistence?.stat === "function") break;
      if (signal?.aborted) return { ...report, reason: "stopped" };
      if (attempt >= serviceRetries) {
        // A break for this profile's last root (every root this DSH_HOME recorded
        // when the profile cannot be told): the next good look there adds no time.
        root = "";
        state = loadState(archiveRoot);
        const prefix = profileKey(home, "");
        const lasts = new Set(Object.entries(state.profiles)
          .filter(([key]) => (name ? key === profileKey(home, name) : key.startsWith(prefix)))
          .map(([, last]) => last));
        if (lasts.size) {
          state.seq += 1;
          for (const last of lasts) state.roots[last] = { invalidSeq: Math.max(state.roots[last]?.invalidSeq || 0, state.seq) };
          if (!saveState(archiveRoot, state)) unrecordedInvalid.add(archiveRoot);
        }
        return { ...report, reason: "service-unavailable" };
      }
      await pause(serviceRetryMs, signal);
      if (signal?.aborted) return { ...report, reason: "stopped" };
    }

    // 1. A root this process has confirmed (or can confirm now from a recorded session).
    if (!confirmedRoots.has(root)) {
      const confirmed = await confirmFromSources(persistence, root, archiveRoot);
      if (confirmed === "not-jsonl") return { ...report, reason: "not-jsonl" };
      if (confirmed !== "confirmed") return { ...report, reason: "backend-unconfirmed" };
    }
    report.enabled = true;

    state = loadState(archiveRoot);
    state.seq += 1;
    state.profiles[profileKey(home, name)] = root;
    if (!saveState(archiveRoot, state)) {
      state = null;
      return invalid("state-unwritable");
    }
    seq = state.seq;
    const noTime = unrecordedInvalid.has(archiveRoot);

    const rootNow = rootState(root);
    if (rootNow !== "ok") return invalid(`root-${rootNow}`, "root");
    let listed;
    try {
      listed = listArchivesStrict(archiveRoot);
    } catch {
      return invalid("archive-unreadable");
    }
    const rows = [];
    for (const row of listed) {
      const src = sourceState(row.dir);
      if (src.kind === "error") return invalid("source-unreadable");
      if (src.kind !== "ok" || resolve(src.source.root) !== root) continue;
      rows.push({ row, source: src.source });
    }
    report.followed = rows.filter((item) => item.row.payload).length;

    // 2. Who is gone. Confirmed recoveries and archives in use drop their timers at once.
    const missing = [];
    let failed = false;
    for (const item of rows) {
      const { row } = item;
      if (ownerState(row.dir) !== "free" || open.has(row.key)) {
        if (!cancelTimer(row.dir, archiveRoot, state)) return invalid("cancel-unwritable");
        continue;
      }
      const status = await presence(ctx, persistence, item.source);
      if (status === "present") {
        if (!cancelTimer(row.dir, archiveRoot, state)) return invalid("cancel-unwritable");
      } else if (status === "missing") missing.push(item);
      else failed = true;
    }
    if (failed) return invalid("io-error", "root");
    if (rootState(root) !== "ok") return invalid("root-changed", "root");
    report.missing = missing.length;

    // 3. Stage this look's time (written only after the last checks pass).
    const broke = lastBreak(state, root);
    for (const item of missing) {
      const read = readTimer(item.row.dir, state);
      if (read.kind === "error") return invalid("timer-unreadable");
      if (read.kind === "none") {
        item.timer = freshTimer(now, seq, false, state.epoch);
      } else if (read.kind === "broken") {
        // Unknown history: start over on the longest clock.
        item.timer = freshTimer(now, seq, true, state.epoch);
      } else {
        item.base = { ...read.timer };
        const t = read.timer;
        if (!noTime && broke < t.seenSeq && t.seenSeq < seq && now > t.lastSeen) t.accrued += now - t.lastSeen;
        t.lastSeen = Math.max(t.lastSeen, now);
        t.seenSeq = seq;
        item.timer = t;
      }
    }
    if (massBlocked(missing.filter((item) => item.row.payload).length, report.followed)) {
      report.blocked = true;
      let marked = false;
      for (const item of missing) {
        if (item.timer.mass) continue;
        item.timer.mass = true;
        item.newlyMass = true;
        folderMark(state, item.row.dir).mass = seq;
        marked = true;
      }
      // The 7-day mark must survive a missing.json that cannot be written.
      if (marked && !saveState(archiveRoot, state)) return invalid("state-unwritable");
    }

    // 4. Last checks for the due ones: the awaited stat first, for each in turn.
    const due = missing.filter((item) => item.base && !item.newlyMass && !blockedHere.has(item.row.dir) && item.timer.accrued >= (item.timer.mass ? MASS_WAIT_MS : RECHECK_MS));
    const settle = (item) => {
      item.done = true;
      return cancelTimer(item.row.dir, archiveRoot, state);
    };
    for (const item of due) {
      const src = sourceState(item.row.dir);
      if (src.kind === "error") return invalid("source-unreadable");
      if (src.kind !== "ok" || resolve(src.source.root) !== root || src.source.sessionId !== item.source.sessionId) {
        if (!settle(item)) return invalid("cancel-unwritable");
        continue;
      }
      const status = await presence(ctx, persistence, src.source);
      if (status === "present") {
        if (!settle(item)) return invalid("cancel-unwritable");
        continue;
      }
      if (status === "error") return invalid("io-error", "root");
      item.final = "missing";
    }
    // From here on nothing awaits. Each archive gets its synchronous last check
    // right before its own delete. An error stops the look: deletions so far
    // are counted, the rest keep their archives and this look's time is not written.
    for (const item of due) {
      if (item.done || item.final !== "missing") continue;
      const marks = stateText(archiveRoot);
      const check = lastCheck(ctx, item, root, open, archiveRoot);
      if (check === "error") return invalid("io-error");
      if (check === "present" || check === "busy") {
        if (!settle(item)) return invalid("cancel-unwritable");
        continue;
      }
      if (check === "changed") {
        // Another process moved this timer: leave what it wrote.
        item.done = true;
        continue;
      }
      // Asked once more with the folder aside: the session is still gone, and no
      // other process has written the state (a cancellation) since the last check.
      const confirm = () => !filesPresent(item.source) && rootState(root) === "ok" && loaded(ctx, item.source.sessionId) === "no" && stateText(archiveRoot) === marks;
      const removed = purgeSessions([{ dir: item.row.dir, key: item.row.key }], { confirm });
      if (removed.kept) {
        // In use again, or written to just now: the wait starts over.
        if (!settle(item)) return invalid("cancel-unwritable");
        continue;
      }
      if (removed.incomplete) {
        logger?.warn?.(`strata: 会话 ${item.source.sessionId} 的存档没删干净（有文件删不掉），已保留来源和计时，下次检查再试。`);
        continue;
      }
      item.done = true;
      report.deleted += 1;
      const span = item.timer.mass ? "7 天" : "24 小时";
      logger?.info?.(`strata: 会话 ${item.source.sessionId} 的文件已从磁盘消失满 ${span}（只计有效检查之间的时间），已删除它的 Strata 存档（${(removed.bytes / 1048576).toFixed(1)} MB）。`);
    }

    // 5. Commit this look's time.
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
