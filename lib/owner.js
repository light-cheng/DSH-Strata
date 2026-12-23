// Who is using a session archive: the `owner` file holds the pid of the DSH
// process that last wrote there. Every cleanup that deletes the originals of
// "ended" sessions (size-cap rotation, keep-days, `/strata purge ended`,
// archives following deleted sessions) asks ownerOf, and nothing else reads
// the file.
//
// - a pid that runs: in use; a pid that has exited: not in use;
// - no file: not in use (archives from before `owner` existed);
// - empty, or not a pid: in use. Strata up to 0.5.5 truncates the file and then
//   writes it, so another process can see it empty while the session runs.
//   Only when both the file and the newest file in the folder have been
//   untouched for 24 hours is it a leftover, and not in use. A time in the
//   future is never old;
// - any other read error (EACCES, EBUSY …): in use, however old.

import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.js";
import { MISSING_FILE, OWNER_FILE, TEMP_FILE } from "./names.js";

/** An `owner` that names no process counts as in use until it is this old. */
export const LEFTOVER_MS = 24 * 60 * 60 * 1000;

const MAX_PID = 0x7fffffff;

/** The process runs (EPERM: it exists but belongs to someone else). */
export function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function parsePid(text) {
  const value = text.trim();
  const pid = /^\d+$/.test(value) ? Number(value) : 0;
  return pid > 0 && pid <= MAX_PID ? pid : 0;
}

/** The cleanup's own timer (lib/follow.js), rewritten at every look: says nothing about the session. */
const isTimer = (name) => (TEMP_FILE.exec(name)?.[1] ?? name) === MISSING_FILE;

/** Has every file in the folder, `owner` included, been untouched for LEFTOVER_MS? */
function untouched(dir, now) {
  try {
    return readdirSync(dir).every((name) => isTimer(name) || now - statSync(join(dir, name)).mtimeMs > LEFTOVER_MS);
  } catch {
    return false;
  }
}

/**
 * @param {string} dir a session's archive folder
 * @param {{ now?: number, alive?: (pid: number) => boolean }} [options]
 * @returns {{ inUse: boolean, pid: number }} pid 0: none, or not known
 */
export function ownerOf(dir, { now = Date.now(), alive = pidAlive } = {}) {
  let text;
  try {
    text = readFileSync(join(dir, OWNER_FILE), "utf8");
  } catch (error) {
    return { inUse: error?.code !== "ENOENT", pid: 0 };
  }
  const pid = parsePid(text);
  if (pid) return { inUse: alive(pid), pid };
  return { inUse: !untouched(dir, now), pid: 0 };
}

/**
 * Put this process's pid in `owner`. Left alone when it is there already, so
 * the file's own time may be old: only an unreadable pid is ever judged by
 * time. No fsync (after a power cut no pid in it runs). When the rename stays
 * refused it is written in place: a reader that sees it half-written takes the
 * session for in use.
 */
export function claimOwner(dir) {
  const file = join(dir, OWNER_FILE);
  const pid = String(process.pid);
  try {
    if (readFileSync(file, "utf8").trim() === pid) return;
  } catch {}
  try {
    writeFileAtomic(file, pid, 0o600, { fsync: false });
  } catch (error) {
    if (!error?.renameHeld) throw error;
    writeFileSync(file, pid, { mode: 0o600 });
  }
}
