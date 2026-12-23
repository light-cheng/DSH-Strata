// Who is using a session archive: the `owner` file holds the pid of the DSH
// process that last wrote there. Every cleanup that deletes the originals of
// "ended" sessions (size-cap rotation, keep-days, `/strata purge ended`,
// archives following deleted sessions) asks ownerState, and nothing else reads
// the file.
//
// - a pid that runs: in use; a pid that has exited: not in use;
// - no file: not in use (archives from before `owner` existed);
// - empty, or not a pid: in use. Strata up to 0.5.5 truncates the file and then
//   writes it, so another process can see it empty while the session runs.
//   Only when both the file and the newest archive file in the folder have
//   been untouched for 24 hours is it a leftover, and not in use. Strata's own
//   records (source.json, missing.json, temp files, an index backup) do not
//   count. A time in the future is never old;
// - any other read error (EACCES, EBUSY …), or a pid the system cannot check:
//   in use, however old.

import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.js";
import { isLeftover, MISSING_FILE, OWNER_FILE, SOURCE_FILE } from "./names.js";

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

/**
 * @param {string} dir a session's archive folder
 * @param {{ now?: number, alive?: (pid: number) => boolean | undefined }} [options]
 * @returns {"free" | "here" | "elsewhere" | "uncertain"} free: not in use;
 *   here: this process; elsewhere: another running one; uncertain: cannot be
 *   told, so in use. Anything but "free" keeps the archive.
 */
export function ownerState(dir, { now = Date.now(), alive = pidAlive } = {}) {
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
  return runs ? "elsewhere" : "free";
}

/**
 * Put this process's pid in `owner`. Left alone when it is there already, so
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
    if (readFileSync(file, "utf8") === text) return;
  } catch {}
  try {
    writeFileAtomic(file, text, 0o600, { fsync: false });
  } catch (error) {
    if (!error?.renameHeld) throw error;
    writeFileSync(file, text, { mode: 0o600 });
  }
}
