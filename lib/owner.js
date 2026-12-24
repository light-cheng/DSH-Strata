// Who is using a session archive. Each DSH process that has the session open
// leaves an empty file `owner.<pid>` in the folder: in use as long as one of
// them runs, whoever wrote last. The `owner` file holds the pid of the process
// that last wrote there: for Strata up to 0.5.5, which knows only that file and
// leaves no mark. A process that writes over the pid of a running one leaves a
// mark for it too. Every cleanup that deletes the originals of
// "ended" sessions (size-cap rotation, keep-days, `/strata purge ended`,
// archives following deleted sessions) asks ownerState, and nothing else reads
// the files. A process removes its marks when it exits; those of a
// killed one say nothing, and the upkeep removes them (sweepOwnerMarks). When no mark keeps the archive, `owner` decides:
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
//   in use, however old.

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.js";
import { isLeftover, MISSING_FILE, OWNER_FILE, OWNER_MARK, SOURCE_FILE } from "./names.js";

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

/** Remove the marks of processes that have exited. Never throws. */
export function sweepOwnerMarks(dir, alive = pidAlive) {
  try {
    for (const pid of markedPids(dir)) if (pid !== process.pid && alive(pid) === false) unlinkSync(join(dir, `${OWNER_FILE}.${pid}`));
  } catch {}
}

/** Strata's own records about the folder, not the session at work: missing.json alone is rewritten every 6 hours. */
const isRecord = (name) => name === SOURCE_FILE || name === MISSING_FILE || isLeftover(name);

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

/** Is the text an exited pid as 0.5.5 and earlier write it, which cannot be believed at once? */
function oldAndExited(text, alive) {
  const pid = parsePid(text);
  return !!pid && !text.endsWith("\n") && pid !== process.pid && alive(pid) === false;
}

/**
 * Did 0.5.5 or earlier write `owner` last, in a process that has exited? For
 * telling the user why such an archive is kept ("uncertain"), or that another
 * old process may still have the session open ("free" by the 24-hour rule).
 */
export function leftByOldVersion(dir, alive = pidAlive) {
  try {
    return oldAndExited(readFileSync(join(dir, OWNER_FILE), "utf8"), alive);
  } catch {
    return false;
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

/** What `owner` alone says (as ownerState). */
export function lastWriterState(dir, { now = Date.now(), alive = pidAlive, byHand = false } = {}) {
  let text;
  try {
    text = readFileSync(join(dir, OWNER_FILE), "utf8");
  } catch (error) {
    return error?.code === "ENOENT" ? "free" : "uncertain";
  }
  const pid = parsePid(text);
  if (!pid) return untouched(dir, now) ? "free" : "uncertain";
  if (pid === process.pid) return "here";
  const runs = alive(pid);
  if (runs === undefined) return "uncertain";
  if (runs) return "elsewhere";
  if (!oldAndExited(text, alive)) return "free";
  if (!untouched(dir, now)) return "uncertain";
  return (byHand ? !startsWithRunning(text.trim(), alive) : beforeStart(join(dir, OWNER_FILE))) ? "free" : "uncertain";
}

/** Leave the mark of process `pid` in the folder. */
function markFor(dir, pid) {
  const path = join(dir, `${OWNER_FILE}.${pid}`);
  if (!existsSync(path)) writeFileSync(path, "", { mode: 0o600 });
  if (pid !== process.pid) return;
  if (!marks.size) process.once("exit", dropMarks);
  marks.add(path);
}

/** Before `owner` in `from` goes: if the process it names may be running, leave a mark for it in `dir` (0.5.5 leaves none itself). */
export function keepLastWriter(from, dir = from) {
  let pid = 0;
  try {
    pid = parsePid(readFileSync(join(from, OWNER_FILE), "utf8"));
  } catch {}
  if (pid && pid !== process.pid && pidAlive(pid) !== false) markFor(dir, pid);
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
  keepLastWriter(dir);
  try {
    writeFileAtomic(file, text, 0o600, { fsync: false });
  } catch (error) {
    if (!error?.renameHeld) throw error;
    writeFileSync(file, text, { mode: 0o600 });
  }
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
 */
export function newFileWriter() {
  let wrote = false;
  return (file, body) => {
    try {
      writeFileSync(file, body, { mode: 0o600, flag: "wx" });
    } catch (error) {
      if (!wrote || error?.code !== "EEXIST" || !readFileSync(file).equals(Buffer.from(body))) throw error;
    }
    wrote = true;
  };
}
