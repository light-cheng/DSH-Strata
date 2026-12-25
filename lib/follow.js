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
//   under that root and the file was seen on disk. The same id under another
//   root or folder marks the folder as a conflict and it is never followed. A
//   different id is told so, changes nothing and uses a folder of its own
//   (lib/folder.js). Files from before the claim that cannot be shown to be
//   the session's make the record `unproven`: not followed until they can. A claim without a root (written before this
//   version) counts as unreadable. Archives without a source (0.5.5 and
//   earlier, until the session is used again) are never followed.
// - Only archives whose recorded root is the current root are looked at.
//
// A look (gate upkeep, every 6 h)
// - Each look takes a sequence number from `<archive root>/.follow-state.json`
//   (v2), which also holds per-root break markers, each profile's last root,
//   and per-folder mass marks and cancellations. Saving rereads the file and
//   keeps the larger numbers, all under `.follow-state.json.lock`, so two
//   processes neither undo each other nor take the same number.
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
//   invalid and a note is left: an empty folder `.follow-lost-…` in the
//   archive root, else in Strata's own state folder, named after the root's
//   real path. A look checks for such notes again right before each delete;
//   when they cannot be listed it is invalid. A failed look that has no
//   number yet leaves one too. What cannot be noted is tried again at the next
//   look, the next record and at exit. Only when nothing at all could be
//   written until the process ended does a restart not know.
// - A look writes down that it is open before it checks anything, and that it
//   is finished at its end. The next look that finds one left open by an
//   exited process, or for over an hour, or a note of a lost cancellation, starts a new `epoch`.
//
// Timers (`missing.json`, kept across restarts)
// - first sighting, counted time, last good look (time and sequence), start
//   sequence, mass flag. Time is added only between two consecutive good looks:
//   none across a failed look or a break (by sequence, so a clock going back
//   cannot hide it), none when the clock goes back (the last-seen time keeps
//   its high mark, so a span is never counted twice). A malformed timer starts
//   over on the 7-day clock; so does one from another `epoch` (before the
//   state file was lost or damaged, or a look was cut off), since a
//   cancellation may be lost with it.
// - A timer remembers the newest file time in the archive and which archive
//   files there were. A newer time or other files later mean the session was
//   used since (by 0.5.5, say, which cancels nothing): the timer starts over,
//   on 7 days if it was a mass one: that ends only when the session is seen
//   back or in use. If missing.json cannot be written then, the old timer is
//   cancelled in the state file instead, or by a note (above).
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

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isArchiveFile, listSessionArchives, purgeSessions, recoverAside } from "./archive.js";
import { contentsOf, printOf } from "./aside.js";
import { allOwn, idsInLog, isFolderOf, strayFiles } from "./folder.js";
import { createWhole, withLock, writeFileAtomic, writeGuard } from "./atomic.js";
import { isLeftover, MISSING_FILE, SOURCE_FILE, STATE_FILE } from "./names.js";
import { ownerState, pidAlive } from "./owner.js";
import { profileName, stateDir } from "./state.js";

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
  lost.clear();
  noted.clear();
  openLooks.clear();
}

/** Looks of this process that are not finished, by id (`open` in the state file). */
const openLooks = new Set();

// ------------------------------------------------------------------ what could not be recorded

/** What could not be written down anywhere yet, by archive root: "cancel" | "break". Tried again until it can be. */
const lost = new Map();
/** The last note this process left, by archive root and kind. @type {Map<string, string>} */
const noted = new Map();
let flushAtExit = false;

const LOST = ".follow-lost-";
/** One name for an archive root, whatever link or case it is reached by. */
function lostPrefix(archiveRoot) {
  let real = resolve(archiveRoot);
  try {
    real = realpathSync.native(real);
  } catch {}
  return `${LOST}${createHash("sha256").update(real).digest("hex").slice(0, 8)}-`;
}

/**
 * Leave a note that a cancellation ("cancel") or a failed look ("break") could
 * not go into the state file: an empty folder whose name says it all, so it
 * replaces no file another program may hold. In the archive root, else in
 * Strata's own state folder, which may be on another disk. One of the same kind
 * that is there already gets a new name instead, so that they do not pile up:
 * a look that has just read the old one then removes nothing.
 */
function noteLost(archiveRoot, ...kinds) {
  const left = new Set([...(lost.get(archiveRoot) || []), ...kinds]);
  for (const kind of left) {
    const name = `${lostPrefix(archiveRoot)}${kind}-${randomBytes(4).toString("hex")}`;
    const slot = `${archiveRoot}\0${kind}`;
    const renamed = notesOf(archiveRoot, kind).map((path) => [path, join(dirname(path), name)]).find(([from, to]) => {
      try {
        renameSync(from, to);
        return true;
      } catch {
        return false;
      }
    });
    if (renamed) {
      noted.set(slot, renamed[1]);
      left.delete(kind);
      continue;
    }
    for (const dir of [archiveRoot, stateDir()]) {
      try {
        mkdirSync(join(dir, name), { recursive: dir !== archiveRoot, mode: 0o700 });
        noted.set(slot, join(dir, name));
        left.delete(kind);
        break;
      } catch {}
    }
  }
  if (!left.size) {
    lost.delete(archiveRoot);
    return;
  }
  lost.set(archiveRoot, left);
  if (flushAtExit) return;
  flushAtExit = true;
  process.once("exit", () => {
    for (const root of lost.keys()) noteLost(root);
  });
}

function notesIn(dir, prefix) {
  const kindOf = (name) => name.slice(LOST.length).split("-")[1];
  try {
    return readdirSync(dir).filter((name) => name.startsWith(prefix)).map((name) => ({ path: join(dir, name), kind: kindOf(name) }));
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

/** Where notes for an archive root are: every one in it, and those in the state folder with its name. */
const notePlaces = (archiveRoot) => [[archiveRoot, LOST], [stateDir(), lostPrefix(archiveRoot)]];

/**
 * The notes left for an archive root. Throws when a folder that is there cannot be listed.
 * @returns {{ path: string, kind: string }[]}
 */
const lostNotes = (archiveRoot) => notePlaces(archiveRoot).flatMap(([dir, prefix]) => notesIn(dir, prefix));

/** The notes of one kind that can be found, this process's own first. */
function notesOf(archiveRoot, kind) {
  const own = noted.get(`${archiveRoot}\0${kind}`);
  return [...(own ? [own] : []), ...notePlaces(archiveRoot).flatMap(([dir, prefix]) => {
    try {
      return notesIn(dir, prefix).filter((note) => note.kind === kind).map((note) => note.path);
    } catch {
      return [];
    }
  })];
}

/** Has a cancellation been lost that no look has taken into account yet? */
const cancelPending = (archiveRoot) => !!lost.get(archiveRoot)?.has("cancel") || lostNotes(archiveRoot).some((note) => note.kind === "cancel");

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
  return { v: STATE_V, seq: 0, invalidSeq: 0, roots: {}, profiles: {}, folders: {}, open: {} };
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
  if (isObj(s.open)) for (const [id, look] of Object.entries(s.open)) state.open[id] = isObj(look) ? { pid: look.pid, at: look.at } : {};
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

/**
 * `begin`: the save that begins a look, the only one that drops looks that were
 * cut off, and with them the epoch. Every other save leaves them in the file.
 * `close`: the look this save finishes.
 */
function mergeInto(state, { kind, state: disk }, { begin = false, close = "" } = {}) {
  if (disk.epoch && !renewed.has(state)) state.epoch = disk.epoch;
  // Without a file to go by, what was there when it was read last.
  const there = kind === "ok" ? disk.open : state.open;
  const all = Object.entries({ ...there, ...state.open }).filter(([id]) => id !== close && (id in there || openLooks.has(id)));
  // Each judged once: a process may exit between two questions.
  const open = begin ? all.filter((look) => !isCutOff(look)) : all;
  if (open.length < all.length) renewEpoch(state);
  state.open = Object.fromEntries(open);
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

/** States whose epoch is newer than the one on disk. */
const renewed = new WeakSet();

function renewEpoch(state) {
  state.epoch = randomBytes(8).toString("hex");
  renewed.add(state);
}

/** A look takes seconds. One open for longer has been cut off, whatever its pid says: that may be another program's by now. */
const LOOK_MS = 60 * 60 * 1000;

/** A look whose process ended, or gave up, before it was finished; or with no start time that can be. */
function isCutOff([id, { pid, at }]) {
  if (openLooks.has(id)) return false;
  const age = Date.now() - at;
  return !(age >= 0 && age <= LOOK_MS) || !isSeq(pid) || pid === process.pid || pidAlive(pid) === false;
}

/**
 * Begin a look: take the next number and write down that it is open, before
 * anything is checked. A look found open that nobody works on any more, or a
 * note that a cancellation was lost, starts a new epoch: a cancellation from
 * then may be missing, so older timers count as malformed.
 * @returns {string | null} the look's id; null when it could not be written
 */
function openLook(archiveRoot, state) {
  const notes = lostNotes(archiveRoot);
  const id = randomBytes(6).toString("hex");
  openLooks.add(id);
  const begun = saveState(archiveRoot, state, { begin: true }, () => {
    if (notes.some((note) => note.kind === "cancel")) renewEpoch(state);
    if (notes.length) state.invalidSeq = Math.max(state.invalidSeq, state.seq);
    state.seq += 1;
    state.open[id] = { pid: process.pid, at: Date.now() };
  });
  if (!begun) {
    openLooks.delete(id);
    return null;
  }
  for (const note of notes) {
    try {
      rmdirSync(note.path);
    } catch {}
  }
  // A new epoch stands for every cancellation this process could not store.
  if (renewed.has(state)) for (const dir of blockedHere) if (dirname(dir) === archiveRoot && !lost.has(archiveRoot)) blockedHere.delete(dir);
  renewed.delete(state);
  return id;
}

/**
 * Reread the file, keep the larger numbers (options: mergeInto), then `change`
 * the state and write it, all under the file's lock: no save of another process
 * is overwritten unseen, and no two looks get the same number. Without the lock
 * nothing is written, also where a folder takes no new files but the state file
 * could be changed in place.
 * @returns {boolean} false: not written
 */
function saveState(archiveRoot, state, options, change = () => {}) {
  const file = join(archiveRoot, STATE_FILE);
  try {
    withLock(file, () => {
      mergeInto(state, readStateFile(archiveRoot), options);
      change();
      writeGuard(file, JSON.stringify(state));
    });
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
 * @returns {{ kind: "none", mass?: boolean } | { kind: "error" } | { kind: "broken" } | { kind: "valid", timer: any }}
 * "none" also covers a cancelled timer (`mass`: the next one is a mass wait). A mass mark in the state file makes it mass.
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
  if (!t || t.v !== 2 || !num(t.since) || !num(t.accrued) || !num(t.lastSeen) || !isSeq(t.seenSeq) || !isSeq(t.startSeq) || !num(t.newest) || (t.files !== undefined && typeof t.files !== "string") || typeof t.mass !== "boolean") return { kind: "broken" };
  if (t.lastSeen < t.since || t.accrued > t.lastSeen - t.since || t.startSeq > t.seenSeq) return { kind: "broken" };
  // From before the state file was lost: a cancellation may have been lost with it.
  if (t.epoch !== state.epoch) return { kind: "broken" };
  const mark = state.folders[basename(dir)] || {};
  // Cancelled, or (with a mass mark as new) started over: writeOver.
  if (mark.cancel !== undefined && mark.cancel >= t.startSeq) return { kind: "none", mass: mark.mass !== undefined && mark.mass >= mark.cancel };
  const mass = t.mass || (mark.mass !== undefined && mark.mass >= t.startSeq);
  return { kind: "valid", timer: { v: 2, since: t.since, accrued: t.accrued, lastSeen: t.lastSeen, seenSeq: t.seenSeq, startSeq: t.startSeq, mass, epoch: t.epoch, newest: t.newest, files: t.files } };
}

function sameTimer(a, b) {
  return !!a && !!b && a.since === b.since && a.accrued === b.accrued && a.lastSeen === b.lastSeen && a.seenSeq === b.seenSeq && a.startSeq === b.startSeq && a.mass === b.mass && a.epoch === b.epoch && sameUse(a, b);
}

function writeTimer(dir, timer) {
  try {
    writeGuard(join(dir, MISSING_FILE), JSON.stringify(timer));
    return true;
  } catch {
    return false;
  }
}

/** missing.json as it is on disk; "" when there is none. Throws when it cannot be read. */
function timerText(dir) {
  try {
    return readFileSync(join(dir, MISSING_FILE), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
}

/**
 * Write a timer staged earlier in the look, unless missing.json is not the one
 * it was staged from (`text`) any more: another process cancelled it, or has
 * moved it on.
 * @returns {"written" | "changed" | "failed"}
 */
function commitTimer(dir, timer, text) {
  const file = join(dir, MISSING_FILE);
  const body = JSON.stringify(timer);
  const same = () => {
    try {
      return timerText(dir) === text;
    } catch {
      return false;
    }
  };
  if (!same()) return "changed";
  try {
    writeFileAtomic(file, body, 0o600, { confirm: same });
    return "written";
  } catch {}
  if (!same()) return "changed";
  try {
    // As writeGuard does: the old one must not stay.
    writeFileSync(file, body, { mode: 0o600 });
    return "written";
  } catch {
    return "failed";
  }
}

function freshTimer(now, seq, mass, epoch, use) {
  return { v: 2, since: now, accrued: 0, lastSeen: now, seenSeq: seq, startSeq: seq, mass, epoch, ...use };
}

/**
 * Start a timer over, `timer` being the new one. Where missing.json cannot be
 * written, the old one is cancelled in the state (kept by the next save), a
 * mass wait staying one.
 */
function writeOver(dir, state, timer) {
  if (writeTimer(dir, timer)) return true;
  startedOver(dir, state, timer);
  return false;
}

/** The old timer in missing.json is cancelled, `timer` counting instead. */
function startedOver(dir, state, timer) {
  const mark = folderMark(state, dir);
  mark.cancel = timer.startSeq;
  if (timer.mass) mark.mass = timer.startSeq;
}

/**
 * What shows that the session was used since, by any version: the latest change
 * to any file but the timer and leftovers, and which archive files there are
 * (a clock that was wrong gives a new one an older time).
 */
function useOf(dir) {
  const found = contentsOf(dir).filter(({ name }) => name !== MISSING_FILE && !isLeftover(name));
  const files = found.filter(({ name }) => isArchiveFile(name)).map(({ name, size, mtimeMs }) => `${name}\0${size}\0${mtimeMs}`);
  return { newest: found.reduce((max, { mtimeMs }) => Math.max(max, mtimeMs), 0), files: createHash("sha256").update(files.join("\n")).digest("hex").slice(0, 16) };
}

const sameUse = (a, b) => a.newest === b.newest && a.files === b.files;
/** Used since the timer was written: a mark that went (lib/owner.js) is no use. A timer with no `files` (before 0.5.6 was out) cannot say: it starts over once. */
const usedSince = (use, timer) => use.newest > timer.newest || use.files !== timer.files;

/**
 * Drop a timer: remove missing.json, else record the cancellation in the
 * state file. False when neither worked: a note is left (noteLost), and the
 * archive is not deleted by this process until the note has taken effect.
 */
function cancelTimer(dir, archiveRoot, state) {
  try {
    unlinkSync(join(dir, MISSING_FILE));
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return true;
  }
  // Counted from the last look anyone has begun.
  if (saveState(archiveRoot, state, {}, () => { folderMark(state, dir).cancel = state.seq; })) return true;
  blockedHere.add(dir);
  noteLost(archiveRoot, "cancel");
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
 * first used, synchronously and before any DSH lookup. "other": it is another
 * session's, and is left as it is (lib/folder.js finds this one its own). The
 * same id under another root turns the folder into a conflict. With no root
 * known, an existing claim is only checked. Files already there that cannot be
 * shown to be this session's make the claim `unproven`: used, never followed.
 * `calls`: the tool call and card ids of the session's log. Never throws.
 * @returns {"ok" | "conflict" | "other"}
 */
export function claimSourceFolder(sessionId, archiveDir, root = "", { calls = () => undefined, retry = true } = {}) {
  const at = Date.now();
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
        createWhole(file, JSON.stringify({ v: 1, sessionId, root: current, pending: true, recordedAt: new Date(at).toISOString(), ...(allOwn(archiveDir, sessionId, calls) ? {} : { unproven: true }) }));
      } catch (writeError) {
        // Someone else created it meanwhile: look at what they wrote.
        if (writeError?.code === "EEXIST" && retry) return claimSourceFolder(sessionId, archiveDir, root, { calls, retry: false });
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
    if (typeof previous?.sessionId === "string" && previous.sessionId && previous.sessionId !== sessionId) return "other";
    if (previous?.sessionId !== sessionId || typeof previous.root !== "string" || !previous.root) {
      // A claim with no id or no root (unreadable): never follow it.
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
export async function recordSessionSource(ctx, sessionId, archiveDir, { env = process.env, now = Date.now(), calls = () => callsOf(ctx, sessionId) } = {}) {
  try {
    if (typeof sessionId !== "string" || !sessionId) return { written: false, reason: "no-session-id" };
    const persistence = service(ctx, "sessionPersistence");
    const root = configuredRoot(persistence);
    const claim = claimSourceFolder(sessionId, archiveDir, root, { calls });
    if (claim !== "ok") return { written: false, reason: claim };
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
      const again = claimSourceFolder(sessionId, archiveDir, root, { calls });
      if (again !== "ok") return { written: false, reason: again };
      previous = readJson(file);
      if (!previous) return { written: false, reason: "no-archive" };
    }
    if (typeof previous?.sessionId === "string" && previous.sessionId && previous.sessionId !== sessionId) return { written: false, reason: "other" };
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
    // What 0.5.5 has put there since, too.
    const doubted = previous.unproven === true || strayFiles(archiveDir, sessionId, Date.parse(previous.recordedAt));
    const unproven = doubted && !allOwn(archiveDir, sessionId, calls);
    const source = { v: 1, sessionId, ...(unproven ? { unproven } : {}), backend: "jsonl", root, sessionDir, dshHome: dshHomeOf(env), recordedAt: new Date(now).toISOString() };
    if (!previous.pending && previous.dshHome === source.dshHome && doubted === unproven && !!previous.unproven === unproven) return { written: true, reason: unproven ? "unproven" : "unchanged" };
    // Not in place: a claim or an older record that stays is safe, and a later save tries again.
    writeFileAtomic(file, `${JSON.stringify(source, null, 2)}\n`);
    return { written: true, reason: unproven ? "unproven" : "recorded" };
  } catch (error) {
    return { written: false, reason: `error:${error?.code || error?.message || "unknown"}` };
  }
}

/** The tool call and card ids in the log of a session DSH has loaded; undefined when it has not. */
export function callsOf(ctx, sessionId) {
  try {
    return idsInLog(service(ctx, "sessions")?.get?.(sessionId));
  } catch {
    return undefined;
  }
}

function validSource(source, archiveDir) {
  if (!source || source.v !== 1 || source.conflict || source.pending || source.unproven || source.backend !== "jsonl") return null;
  const { sessionId, root, sessionDir } = source;
  if (typeof sessionId !== "string" || !sessionId) return null;
  if (typeof root !== "string" || !isAbsolute(root) || typeof sessionDir !== "string" || !isAbsolute(sessionDir)) return null;
  const rel = relative(root, sessionDir);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).length !== 2) return null;
  // The folder must be one this id can have.
  if (!isFolderOf(basename(archiveDir), sessionId)) return null;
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

/** What is in the folder now; "" (which matches nothing) when it cannot be read. */
function folderPrint(dir) {
  try {
    return printOf(contentsOf(dir));
  } catch {
    return "";
  }
}

/**
 * The last check, synchronous, after the last await: this folder only.
 * "busy": in use; "touched": the archive changed, or its use cannot be told;
 * "changed": the records did, by another process.
 * @returns {"missing" | "present" | "busy" | "touched" | "changed" | "error"}
 */
function lastCheck(ctx, item, root, open, archiveRoot) {
  try {
    const { dir, key } = item.row;
    if (blockedHere.has(dir)) return "changed";
    if (rootState(root) !== "ok") return "error";
    const src = sourceState(dir);
    if (src.kind === "error") return "error";
    if (src.kind !== "ok" || resolve(src.source.root) !== root || src.source.sessionId !== item.source.sessionId) return "touched";
    const use = open.has(key) ? "here" : ownerState(dir);
    if (use !== "free") return use === "uncertain" ? "touched" : "busy";
    const disk = readStateFile(archiveRoot);
    if (disk.kind === "bad") return "error";
    // A look cut off since this one began may have seen a session back.
    if (Object.entries(disk.state.open).some(isCutOff) || cancelPending(archiveRoot)) return "changed";
    const now = readTimer(dir, disk.state);
    if (now.kind === "error") return "error";
    if (now.kind !== "valid" || !sameTimer(now.timer, item.base)) return "changed";
    if (usedSince(useOf(dir), item.base) || strayFiles(dir, item.source.sessionId, Date.parse(item.source.recordedAt))) return "touched";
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

/** A look that cannot be begun adds no time to any timer; those of sessions that are back or in use are cancelled all the same. */
function cancelReturned(archiveRoot, root, state) {
  try {
    for (const { dir } of listArchivesStrict(archiveRoot)) {
      const source = readSource(dir);
      if (!source || resolve(source.root) !== root || !existsSync(join(dir, MISSING_FILE))) continue;
      if (["here", "elsewhere"].includes(ownerState(dir)) || filesPresent(source)) cancelTimer(dir, archiveRoot, state);
    }
  } catch {} // the look does not count either way
}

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
  let look = null;
  /** A timer to start over could not be written: the state save must go through (writeOver). */
  let reset = false;
  if (lost.has(archiveRoot)) noteLost(archiveRoot);
  /** A look that does not count: for the session root, or ("all") for the whole archive folder. */
  const invalid = (kept, scope = "all") => {
    if (state && seq) {
      if (scope === "root" && root) state.roots[root] = { invalidSeq: Math.max(state.roots[root]?.invalidSeq || 0, seq) };
      else state.invalidSeq = Math.max(state.invalidSeq, seq);
      openLooks.delete(look);
      // Not saved: the look stays open in the file, which says as much after a restart.
      if (!saveState(archiveRoot, state, { close: look })) {
        unrecordedInvalid.add(archiveRoot);
        if (reset) noteLost(archiveRoot, "cancel");
      }
    } else {
      unrecordedInvalid.add(archiveRoot);
      noteLost(archiveRoot, "break");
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
          const saved = saveState(archiveRoot, state, {}, () => {
            state.seq += 1;
            for (const last of lasts) state.roots[last] = { invalidSeq: state.seq };
          });
          if (!saved) {
            unrecordedInvalid.add(archiveRoot);
            noteLost(archiveRoot, "break");
          }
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
    state.profiles[profileKey(home, name)] = root;
    look = openLook(archiveRoot, state);
    if (!look) {
      cancelReturned(archiveRoot, root, state);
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
      const use = open.has(row.key) ? "here" : ownerState(row.dir);
      if (use === "uncertain") {
        // Not known to be back: a mass wait starts over, but stays one.
        const read = readTimer(row.dir, state);
        if (read.kind === "broken" || (read.kind === "valid" ? read.timer.mass : read.kind === "none" && read.mass)) {
          if (!writeOver(row.dir, state, freshTimer(now, seq, true, state.epoch, useOf(row.dir)))) {
            reset = true;
            return invalid("timer-unwritable");
          }
          continue;
        }
      }
      if (use !== "free") {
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
      // Before the timer is read: written back only in place of this very one (commitTimer).
      try {
        item.text = timerText(item.row.dir);
      } catch {
        return invalid("timer-unreadable");
      }
      const read = readTimer(item.row.dir, state);
      if (read.kind === "error") return invalid("timer-unreadable");
      const use = useOf(item.row.dir);
      if (read.kind === "none" || (read.kind === "valid" && usedSince(use, read.timer))) {
        // Newly gone; or written to since, by a process that did not cancel the
        // timer. That does not show the session is back, so a mass wait stays one.
        item.timer = freshTimer(now, seq, read.kind === "valid" ? read.timer.mass : read.mass === true, state.epoch, use);
        item.over = read.kind === "valid";
      } else if (read.kind === "broken") {
        // Unknown history: start over on the longest clock.
        item.timer = freshTimer(now, seq, true, state.epoch, use);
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
    // The wait starts over (written in step 5). Only a session that is back, or in use, leaves a mass wait.
    const startOver = (item) => {
      item.final = "";
      item.timer = freshTimer(now, seq, item.timer.mass, state.epoch, useOf(item.row.dir));
      item.over = true;
    };
    const settle = (item) => {
      item.done = true;
      return cancelTimer(item.row.dir, archiveRoot, state);
    };
    for (const item of due) {
      const src = sourceState(item.row.dir);
      if (src.kind === "error") return invalid("source-unreadable");
      if (src.kind !== "ok" || resolve(src.source.root) !== root || src.source.sessionId !== item.source.sessionId) {
        startOver(item);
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
      // Before the check: what changes from here on keeps the archive.
      const print = folderPrint(item.row.dir);
      const check = lastCheck(ctx, item, root, open, archiveRoot);
      if (check === "error") return invalid("io-error");
      if (check === "present" || check === "busy") {
        if (!settle(item)) return invalid("cancel-unwritable");
        continue;
      }
      if (check === "touched") {
        startOver(item);
        continue;
      }
      if (check === "changed") {
        // Another process moved this timer: leave what it wrote.
        item.done = true;
        continue;
      }
      // Asked once more with the folder aside: the session is still gone, and no
      // other process has written the state (a cancellation) since the last check.
      let unsure = false;
      const confirm = () => {
        try {
          const live = loaded(ctx, item.source.sessionId);
          const text = stateText(archiveRoot);
          const there = rootState(root);
          unsure = live === "error" || text === undefined || there !== "ok";
          return !unsure && !filesPresent(item.source) && live === "no" && text === marks && !cancelPending(archiveRoot);
        } catch {
          unsure = true;
          return false;
        }
      };
      const removed = purgeSessions([{ dir: item.row.dir, print }], { confirm });
      if (unsure) return invalid("io-error");
      if (removed.kept) {
        // Back or in use, or only written to just now.
        const again = lastCheck(ctx, item, root, open, archiveRoot);
        if (again === "error") return invalid("io-error");
        if (again === "changed") item.done = true;
        else if (again !== "present" && again !== "busy") startOver(item);
        else if (!settle(item)) return invalid("cancel-unwritable");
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
    for (const item of missing) {
      if (item.done) continue;
      if (commitTimer(item.row.dir, item.timer, item.text) !== "failed" || !item.over) continue;
      startedOver(item.row.dir, state, item.timer);
      reset = true;
    }
    unrecordedInvalid.delete(archiveRoot);
    openLooks.delete(look);
    if (!saveState(archiveRoot, state, { close: look }) && reset) noteLost(archiveRoot, "cancel");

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
  } finally {
    openLooks.delete(look);
  }
}
