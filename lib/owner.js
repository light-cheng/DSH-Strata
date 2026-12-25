// Who is using a session archive. Each DSH process that has the session open
// leaves an empty file `owner.<pid>` in the folder: in use as long as one of
// them runs, whoever wrote last. The `owner` file holds the pid of the process
// that last wrote there: for Strata up to 0.5.5, which knows only that file and
// leaves no mark. A process that writes over it keeps what it said as
// `owner.old-<hex>`, judged like `owner` itself, unless that is a pid with a
// line end: then a mark for it is enough, and none when it has exited. Every cleanup that deletes the originals of
// "ended" sessions (size-cap rotation, keep-days, `/strata purge ended`,
// archives following deleted sessions) asks ownerState, and nothing else reads
// the files. A process removes its marks when it exits; those of a
// killed one say nothing, and the upkeep removes them (sweepOwnerMarks). When no
// mark keeps the archive, `owner` and what is kept of older ones decide:
//
// - a pid that runs: in use; a pid with a line end that has exited: not in use;
// - a pid without a line end (Strata up to 0.5.5) that has exited: in use. Two
//   such processes writing at once can mix their pids into one that exited
//   ("972" over "8236" reads "9726"), or the other of the two exited last to
//   write. Not in use once it is a leftover by the 24-hour rule below, and
//   more: a session open but quiet writes nothing for days. For a cleanup that
//   runs by itself the computer must have been started after it was written,
//   so that whoever wrote it is gone. For one the user confirms (`byHand`), no
//   process may run whose pid the text begins with: in a mix, that is the last
//   writer. What is left there: the last writer has exited, and the other
//   process is open but has been quiet for 24 hours;
// - no file: not in use (archives from before `owner` existed);
// - empty, or not a pid: in use. Strata up to 0.5.5 truncates the file and then
//   writes it, so another process can see it empty while the session runs.
//   Only when both the file and the newest archive file in the folder have
//   been untouched for 24 hours is it a leftover, and not in use. Strata's own
//   records (source.json, missing.json, temp files, an index backup) do not
//   count. A time in the future is never old;
// - any other read error (EACCES, EBUSY …), or a pid the system cannot check:
//   in use, however old;
// - this process's pid without a line end: an older process that had the same
//   pid, so one that has exited, as above.
//
// Where the rename onto `owner` stays refused it is written in place, and an
// `owner.old-<hex>` with this process's pid and a tab says so: 0.5.5 can write
// its shorter pid over that one, keeping the line end ("972" over "8236\n" is
// "9726\n"). As long as it is there, no pid in `owner` is believed to have
// exited; the next process that gets its rename through keeps the pid without
// the line end instead.

import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { dirname, join } from "node:path";
import { createWhole, writeFileAtomic } from "./atomic.js";
import { isLeftover, MISSING_FILE, OWNER_FILE, OWNER_MARK, OWNER_OLD, SOURCE_FILE } from "./names.js";

/** An `owner` that names no process counts as in use until it is this old. */
export const LEFTOVER_MS = 24 * 60 * 60 * 1000;

const MAX_PID = 0x7fffffff;

/**
 * Does the process run? True also when it belongs to someone else (EPERM);
 * false only when the system says there is none (ESRCH); undefined when it
 * cannot be told.
 */
export function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    return error?.code === "EPERM" ? true : undefined;
  }
}

function parsePid(text) {
  const value = text.trim();
  const pid = /^\d+$/.test(value) ? Number(value) : 0;
  return pid > 0 && pid <= MAX_PID ? pid : 0;
}

/** This process's marks, removed when it exits: its pid may be another program's one day. @type {Set<string>} */
const marks = new Set();
function dropMarks() {
  for (const path of marks) {
    try {
      unlinkSync(path);
    } catch {} // gone with its folder, or aside: swept later
  }
}

/** Has this process claimed a folder of this name whose mark is not in the one there now? */
export function markGone(dir) {
  const path = join(dir, `${OWNER_FILE}.${process.pid}`);
  return marks.has(path) && !existsSync(path);
}

/** Pids of the processes that have left a mark in the folder. */
function markedPids(dir) {
  return readdirSync(dir).flatMap((name) => parsePid(OWNER_MARK.exec(name)?.[1] ?? "") || []);
}

/** Who is using the folder, by the marks alone (as ownerState). */
function markState(dir, alive) {
  let pids;
  try {
    pids = markedPids(dir);
  } catch (error) {
    return error?.code === "ENOENT" ? "free" : "uncertain";
  }
  const runs = pids.filter((pid) => pid !== process.pid).map((pid) => alive(pid));
  if (runs.includes(true)) return "elsewhere";
  if (runs.includes(undefined)) return "uncertain";
  return pids.includes(process.pid) ? "here" : "free";
}

/**
 * Remove the marks of processes that have exited, and what is kept of older
 * owners from before the computer was last started. Never throws.
 */
export function sweepOwnerMarks(dir, alive = pidAlive) {
  try {
    for (const pid of markedPids(dir)) if (pid !== process.pid && alive(pid) === false) unlinkSync(join(dir, `${OWNER_FILE}.${pid}`));
    for (const file of oldOwners(dir)) if (Date.now() - statSync(file).mtimeMs > LEFTOVER_MS && beforeStart(file)) unlinkSync(file);
  } catch {}
}

/** What is kept of older owners in the folder. */
const oldOwners = (dir) => readdirSync(dir).filter((name) => OWNER_OLD.test(name)).map((name) => join(dir, name));

/** Strata's own records about the folder, not the session at work: missing.json alone is rewritten every 6 hours. */
const isRecord = (name) => name === SOURCE_FILE || name === MISSING_FILE || isLeftover(name);

/** After the pid in an older owner: `owner` was written in place by that process, and may be mixed since. */
const IN_PLACE = "\t";

/** Has an owner been written in place that no rename has replaced since? Throws when it cannot be told. */
const inPlace = (olds) => olds.some((file) => readOwner(file)?.endsWith(IN_PLACE));

/** Have `owner` and every archive file in the folder been untouched for LEFTOVER_MS? */
function untouched(dir, now) {
  try {
    return readdirSync(dir).every((name) => isRecord(name) || now - statSync(join(dir, name)).mtimeMs > LEFTOVER_MS);
  } catch {
    return false;
  }
}

/** Written before the computer was last started? With a minute's margin; no when it cannot be told. */
function beforeStart(file) {
  try {
    return statSync(file).mtimeMs < Date.now() - uptime() * 1000 - 60_000;
  } catch {
    return false;
  }
}

/**
 * Could the last writer of a mixed pid be running: a process whose pid is the
 * start of `text`? One of another user is not a DSH that writes here (pid 1
 * runs on every Mac and Linux, and half of all pids begin with it).
 */
function startsWithRunning(text, alive) {
  for (let end = 1; end < text.length; end += 1) {
    const pid = Number(text.slice(0, end));
    if (!pid) continue;
    if (alive !== pidAlive) {
      if (alive(pid) !== false) return true;
      continue;
    }
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error?.code !== "ESRCH" && error?.code !== "EPERM") return true;
    }
  }
  return false;
}

/** Did this process write it? Without a line end it was an older version, in a process that had this pid. */
const isOurs = (text) => parsePid(text) === process.pid && /[\n\t]$/.test(text);

/** Has the process of this pid exited? undefined: it cannot be told. */
function hasExited(text, alive) {
  const pid = parsePid(text);
  if (pid === process.pid) return !isOurs(text);
  const runs = alive(pid);
  return runs === undefined ? undefined : !runs;
}

/**
 * Did 0.5.5 or earlier write `owner`, or one that is kept, in a process that
 * has exited or that it does not name? For telling the user why such an archive
 * is kept ("uncertain"), or that another old process may still have the session
 * open ("free" by the 24-hour rule).
 * @returns {boolean | undefined} undefined: it cannot be told
 */
export function leftByOldVersion(dir, alive = pidAlive) {
  try {
    const olds = oldOwners(dir);
    const texts = [join(dir, OWNER_FILE), ...olds].map(readOwner).filter((text) => text !== null);
    return texts.some((text) => text.endsWith(IN_PLACE) || !parsePid(text) || (!text.endsWith("\n") && hasExited(text, alive) === true));
  } catch {
    return undefined;
  }
}

/** null: there is none. */
function readOwner(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * @param {string} dir a session's archive folder
 * @param {{ now?: number, alive?: (pid: number) => boolean | undefined, byHand?: boolean }} [options]
 *   byHand: for a cleanup the user has just asked for and confirmed
 * @returns {"free" | "here" | "elsewhere" | "uncertain"} free: not in use;
 *   here: this process only; elsewhere: another running one, this one or not;
 *   uncertain: cannot be told, so in use. Anything but "free" keeps the archive.
 */
export function ownerState(dir, options = {}) {
  const marked = markState(dir, options.alive ?? pidAlive);
  if (marked === "elsewhere" || marked === "uncertain") return marked;
  const last = lastWriterState(dir, options);
  return last === "free" ? marked : last;
}

/** What `owner` and the older ones kept say (as ownerState): the first that keeps the archive. */
export function lastWriterState(dir, { now = Date.now(), alive = pidAlive, byHand = false } = {}) {
  let olds;
  let mixed;
  try {
    olds = oldOwners(dir);
    mixed = inPlace(olds);
  } catch (error) {
    return error?.code === "ENOENT" ? "free" : "uncertain";
  }
  // One look at the folder for all of them.
  let quiet;
  const isQuiet = () => (quiet ??= untouched(dir, now));
  const stateOf = (file) => {
    let text;
    try {
      text = readOwner(file);
    } catch {
      return "uncertain";
    }
    if (text === null) return "free";
    if (!parsePid(text)) return isQuiet() ? "free" : "uncertain";
    if (isOurs(text)) return "here";
    const exited = hasExited(text, alive);
    if (!exited) return exited === undefined ? "uncertain" : "elsewhere";
    if (text.endsWith("\n") && !mixed) return "free";
    if (!isQuiet()) return "uncertain";
    return (byHand ? !startsWithRunning(text.trim(), alive) : beforeStart(file)) ? "free" : "uncertain";
  };
  const states = [join(dir, OWNER_FILE), ...olds].map(stateOf);
  return ["elsewhere", "uncertain", "here"].find((state) => states.includes(state)) ?? "free";
}

/** Leave the mark of process `pid` in the folder. */
function markFor(dir, pid) {
  const path = join(dir, `${OWNER_FILE}.${pid}`);
  if (!existsSync(path)) writeFileSync(path, "", { mode: 0o600 });
  if (pid !== process.pid) return;
  if (!marks.size) process.once("exit", dropMarks);
  marks.add(path);
}

/**
 * Before the `owner` file `from` goes: keep it in `dir` as an older one. A hard
 * link, so what 0.5.5 is writing into it at this moment is kept too; a copy
 * where there are none.
 * @returns {string} its path; "" when there is no owner
 */
export function keepOldOwner(from, dir, { copy = false } = {}) {
  const kept = join(dir, `${OWNER_FILE}.old-${randomBytes(4).toString("hex")}`);
  if (!copy) {
    try {
      linkSync(from, kept);
      return kept;
    } catch {}
  }
  let text = "";
  try {
    text = readFileSync(from, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
  }
  writeFileSync(kept, text, { mode: 0o600 }); // empty when it cannot be read: not to be believed
  return kept;
}

/** An empty one this young may be one 0.5.5 is writing into. */
const BLANK_MS = 60_000;

/**
 * Of the older owners that say the same as `kept`, remove those before it: the
 * latest keeps the archive the longest. By time, then name, so that two
 * processes doing this at once never remove each other's last one.
 */
function keepLatest(kept) {
  const text = readFileSync(kept, "utf8");
  const { mtimeMs } = statSync(kept);
  for (const file of oldOwners(dirname(kept))) {
    try {
      const at = statSync(file).mtimeMs;
      if (at > mtimeMs || (at === mtimeMs && file >= kept) || (!text.trim() && Date.now() - at < BLANK_MS)) continue;
      if (readFileSync(file, "utf8") === text) unlinkSync(file);
    } catch {} // gone, or it stays
  }
}

/**
 * Once its place is taken: an older owner is needed no more when it is a pid
 * with a line end that has exited, or whose mark says as much.
 */
export function settleOldOwner(kept) {
  if (!kept) return;
  try {
    const text = readFileSync(kept, "utf8");
    const pid = parsePid(text);
    if (!pid || !text.endsWith("\n")) return keepLatest(kept);
    if (pid !== process.pid && pidAlive(pid) !== false) markFor(dirname(kept), pid);
    unlinkSync(kept);
  } catch {} // it stays, and counts
}

/**
 * Leave this process's mark, then put its pid in `owner`. Left alone when it is there already, so
 * the file's own time may be old: only an unreadable pid is ever judged by
 * time. No fsync (after a power cut no pid in it runs). When the rename stays
 * refused it is written in place: a reader that sees it half-written takes the
 * session for in use. The line end matters there: two processes writing in
 * place at once can leave "972" over "8236" as "9726", an exited pid; with line
 * ends it reads "972" or as no pid at all, and either keeps the archive.
 */
export function claimOwner(dir) {
  const file = join(dir, OWNER_FILE);
  const text = `${process.pid}\n`;
  try {
    markFor(dir, process.pid);
  } catch (error) {
    if (error?.code === "ENOENT") throw error;
    // `owner` can still say it.
  }
  try {
    if (readFileSync(file, "utf8") === text) return;
  } catch {}
  for (let attempt = 0; ; attempt += 1) {
    if (replaceOwner(dir, file, text)) return;
    // Another one is there by now, not kept yet.
    if (attempt >= 5) throw new Error("owner is written to all the time");
  }
}

/** Does the folder say that this process uses it? A claim can fail without a word (intoFolder). */
export function isClaimed(dir) {
  if (existsSync(join(dir, `${OWNER_FILE}.${process.pid}`))) return true;
  try {
    return readFileSync(join(dir, OWNER_FILE), "utf8") === `${process.pid}\n`;
  } catch {
    return false;
  }
}

const inodeOf = (file) => {
  try {
    return statSync(file).ino;
  } catch {
    return 0;
  }
};

/** Put `text` in `owner`, what it says now being kept first. @returns {boolean} false: another file took its place meanwhile */
function replaceOwner(dir, file, text) {
  const old = inodeOf(file);
  let kept = keepOldOwner(file, dir);
  try {
    if (kept) writeFileAtomic(file, text, 0o600, { fsync: false, confirm: () => inodeOf(file) === old });
    else createWhole(file, text, { fsync: false });
    settleInPlace(dir, kept);
  } catch (error) {
    if (error?.code === "EEXIST" || (error?.code === "ENOENT" && existsSync(dir))) return false;
    if (!error?.renameHeld) throw error;
    // Written in place, a link would say the same.
    const link = kept;
    kept = keepOldOwner(file, dir, { copy: true });
    try {
      if (link) unlinkSync(link);
    } catch {} // then it names this process
    writeFileSync(file, text, { mode: 0o600 });
    // 0.5.5 can write its shorter pid over this one ("972" over "8236\n" is
    // "9726\n", which looks like an exited pid): once this process has exited,
    // the folder is judged like one 0.5.5 wrote to last.
    const own = join(dir, `${OWNER_FILE}.old-${randomBytes(4).toString("hex")}`);
    writeFileSync(own, `${process.pid}${IN_PLACE}`, { mode: 0o600 });
    keepLatest(own);
  } finally {
    settleOldOwner(kept);
  }
  return true;
}

/**
 * `owner` is a file of its own again: `kept`, which an older version may have
 * written into, is judged like one of its own from now on, and the notes that
 * it was written in place are only the pids they name.
 */
function settleInPlace(dir, kept) {
  try {
    const olds = oldOwners(dir);
    const notes = olds.filter((file) => readOwner(file)?.endsWith(IN_PLACE));
    if (!notes.length) return;
    for (const file of kept ? [kept, ...notes] : notes) {
      const text = readOwner(file)?.trim();
      if (!parsePid(text ?? "")) continue;
      const plain = join(dir, `${OWNER_FILE}.old-${randomBytes(4).toString("hex")}`);
      writeFileSync(plain, text, { mode: 0o600 });
      keepLatest(plain);
      if (file !== kept) unlinkSync(file);
    }
  } catch {} // the notes stay, and count
}

/**
 * Run `write` in a session folder that exists and carries this process's pid.
 * The pid comes first: a cleanup that takes the folder away in the middle of
 * the write sees it and puts the folder back (lib/aside.js). When the folder
 * is gone by the time of the claim or the write (ENOENT), it is made again.
 * Any other failure to claim does not stop the write.
 * @template T
 * @param {string} dir
 * @param {() => T} write
 * @param {() => void} [claim]
 * @returns {T}
 */
export function intoFolder(dir, write, claim = () => claimOwner(dir)) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // Can fail with ENOENT itself, when the folder goes while it looks.
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        claim();
      } catch (error) {
        if (error?.code === "ENOENT") throw error;
      }
      return write();
    } catch (error) {
      if (error?.code !== "ENOENT" || attempt >= 5) throw error;
    }
  }
}

/**
 * A "wx" write for intoFolder: refuses a file that exists, except the one it
 * wrote itself on an earlier try, in a folder that was taken away and put back.
 * @returns {(file: string, body: string | Uint8Array) => number} the file it made (inode); 0: one with the same
 *   content was there, which may be another writer's by now
 */
export function newFileWriter() {
  let wrote = false;
  return (file, body) => {
    let fd;
    try {
      fd = openSync(file, "wx", 0o600);
    } catch (error) {
      if (!wrote || error?.code !== "EEXIST" || !readFileSync(file).equals(Buffer.from(body))) throw error;
      return 0;
    }
    try {
      wrote = true;
      writeFileSync(fd, body);
      // By the path it may be another folder's already.
      return fstatSync(fd).ino;
    } finally {
      closeSync(fd);
    }
  };
}
