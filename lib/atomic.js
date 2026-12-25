// Whole-file writes of small records that are read back (cards.json, owner,
// settings-*.json …): a temp file in the same
// folder, then a rename over the target, so a reader or a killed writer sees
// the old or the new version, never a part.
//
// Windows can refuse the rename (EPERM, EACCES, EBUSY) while another process
// or a virus scanner holds the target. It is tried again for a moment
// (RENAME_WAITS_MS in all); after that the caller decides: records keep the
// old file (writeRecord), `owner` (lib/owner.js) and follow-delete's records
// (writeGuard) are written in place. The target is never deleted first.
//
// A writer killed before the rename leaves its temp file, named
// `<target>.tmp-<pid>-<hex>` (lib/names.js TEMP_FILE). sweepTemps removes
// those of exited processes; purge removes a session's own.
//
// withLock serializes read-modify-write of one file across processes (the
// card index: two DSH processes may write one session's cards.json at once).
// The lock is `<target>.lock`, created whole (createWhole) with the holder's
// pid and a token. A waiter polls for at most LOCK_WAITS_MS in all, since the
// wait blocks the process, then gives up (ELOCKED). A lock whose process has
// exited, or older than LOCK_STALE_MS (no write holds it that long; also
// covers a pid reused by another process), is broken: renamed aside, so only
// one waiter breaks it, and put back if it turns out to be a fresh lock.

import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { LOCK_FILE, TEMP_FILE } from "./names.js";

const HELD = new Set(["EPERM", "EACCES", "EBUSY"]);
/** Pauses between rename tries: 150 ms in all, since the wait blocks the process. */
const RENAME_WAITS_MS = [10, 20, 40, 80];
/** A temp file younger than this may still be in use. */
const TEMP_KEEP_MS = 60 * 60 * 1000;
/** Pauses between tries for a lock held by a live process: about 250 ms in all. */
const LOCK_WAITS_MS = [1, 2, 4, 8, 16, 24, 32, 48, 48, 64];
/** A lock older than this is abandoned, whatever its pid says. */
const LOCK_STALE_MS = 10_000;
/** A lock without a readable pid (being created in place) counts as abandoned after this. */
const LOCK_BLANK_MS = 2_000;
/** Tokens of this process's locks that were gone at the end, or would not go: it holds them no more. @type {Set<string>} */
const lost = new Set();
/** When such a lock is looked for again. */
const LOCK_RELEASE_MS = [20, 100, 500, 2_000];

export function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * renameSync, tried again while something holds the target. Throws the last
 * error, marked `renameHeld`. `confirm` is asked right before every try: false
 * throws ENOENT.
 */
export function renameRetry(from, to, confirm = () => true) {
  for (let attempt = 0; ; attempt += 1) {
    if (!confirm()) throw Object.assign(new Error("the folder was replaced"), { code: "ENOENT" });
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (!HELD.has(error?.code)) throw error;
      if (attempt >= RENAME_WAITS_MS.length) {
        error.renameHeld = true;
        throw error;
      }
      pause(RENAME_WAITS_MS[attempt]);
    }
  }
}

const tempName = (file) => `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;

function writeWhole(path, body, mode, fsync) {
  const fd = openSync(path, "w", mode);
  try {
    writeFileSync(fd, body);
    if (fsync) fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Write `body` to `file` through a temp file and a rename. On any failure the
 * temp file is removed, the old file is untouched and the error is thrown
 * (`error.renameHeld`: only the rename was refused).
 * @param {string} file
 * @param {string | Uint8Array} body
 * @param {number} [mode]
 * @param {{ fsync?: boolean, confirm?: () => boolean }} [options] fsync before the
 *   rename (default true); `confirm`: renameRetry
 */
export function writeFileAtomic(file, body, mode = 0o600, { fsync = true, confirm = () => true } = {}) {
  const tmp = tempName(file);
  try {
    writeWhole(tmp, body, mode, fsync);
    renameRetry(tmp, file, confirm);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw error;
  }
}

const warned = new Set();

/** Log a warning once per `key` in this process. */
export function warnOnce(logger, key, line) {
  if (!logger?.warn || warned.has(key)) return;
  warned.add(key);
  logger.warn(line);
}

/**
 * writeFileAtomic for a record that may stay old when it cannot be replaced:
 * never throws, warns once per file.
 * @returns {boolean} written
 */
export function writeRecord(file, body, logger = undefined) {
  try {
    writeFileAtomic(file, body);
    return true;
  } catch (error) {
    warnOnce(logger, `write:${file}`, `strata: ${basename(file)} 这次没写成（${error?.code || error?.message || error}），旧文件保留，下次再写。`);
    return false;
  }
}

/**
 * writeFileAtomic for a record whose old version must not stay, because it
 * would let an archive be deleted that the new one keeps (lib/follow.js): when
 * it cannot be replaced, for whatever reason, it is written in place. Throws
 * when that fails too.
 */
export function writeGuard(file, body) {
  try {
    writeFileAtomic(file, body);
  } catch {
    writeFileSync(file, body, { mode: 0o600 });
  }
}

/**
 * Create `file` whole, only if it does not exist (throws EEXIST, like the "wx"
 * flag): a finished temp file is hard-linked to the name. Where that cannot be
 * done (a file system without hard links) it is created in place with "wx".
 * @param {{ fsync?: boolean }} [options] fsync before linking (default true)
 */
export function createWhole(file, body, { fsync = true } = {}) {
  const tmp = tempName(file);
  try {
    writeWhole(tmp, body, 0o600, fsync);
    linkSync(tmp, file);
  } catch (error) {
    if (error?.code === "EEXIST") throw error;
    writeFileSync(file, body, { mode: 0o600, flag: "wx" });
  } finally {
    try {
      unlinkSync(tmp);
    } catch {}
  }
}

/** Make a folder, if need be, that only its owner can read. */
export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {}
}

/** Has `pid` exited? Only ESRCH says so. */
function exited(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

const lockPid = (text) => Number(/^(\d+) /.exec(text)?.[1]) || 0;

/** Break `lock` when it is abandoned. @returns {boolean} it was gone or broken (try again now) */
function breakStale(lock, now = Date.now()) {
  let text;
  let age;
  try {
    text = readFileSync(lock, "utf8");
    age = now - statSync(lock).mtimeMs;
  } catch (error) {
    return error?.code === "ENOENT";
  }
  const pid = lockPid(text);
  const abandoned = age > LOCK_STALE_MS || lost.has(text) || (pid ? pid !== process.pid && exited(pid) : age > LOCK_BLANK_MS);
  if (!abandoned) return false;
  const aside = `${lock}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    renameSync(lock, aside);
  } catch (error) {
    return error?.code === "ENOENT";
  }
  try {
    // Another waiter broke it first and a new holder took it in between: put that one back.
    if (readFileSync(aside, "utf8") !== text) linkSync(aside, lock);
  } catch {}
  try {
    unlinkSync(aside);
  } catch {}
  return true;
}

/**
 * Run `fn` holding `<file>.lock`. Throws ELOCKED when a live process holds it
 * past the short wait; any other error creating the lock is thrown as is.
 * `fn` gets a function that says whether the lock is still there and its own:
 * not when the folder has been moved away. A lock that went with its folder is
 * let go when the folder is back soon; else it is broken like any abandoned one.
 * @template T
 * @param {string} file
 * @param {(locked: () => boolean) => T} fn
 * @returns {T}
 */
export function withLock(file, fn) {
  const lock = `${file}.lock`;
  const token = `${process.pid} ${randomBytes(8).toString("hex")}\n`;
  for (let waits = 0, breaks = 0; ; ) {
    try {
      // Nothing to keep across a crash: a lock is only meaningful while its process runs.
      createWhole(lock, token, { fsync: false });
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    if (breaks < 8 && breakStale(lock)) {
      breaks += 1;
      continue;
    }
    if (waits >= LOCK_WAITS_MS.length) throw Object.assign(new Error(`${basename(file)} is being written by another process`), { code: "ELOCKED" });
    pause(LOCK_WAITS_MS[waits++] * (0.5 + Math.random()));
  }
  const locked = () => {
    try {
      return readFileSync(lock, "utf8") === token;
    } catch {
      return false;
    }
  };
  const release = () => {
    if (!locked()) return false;
    try {
      unlinkSync(lock);
    } catch (error) {
      if (error?.code !== "ENOENT") return false; // held for a moment (Windows)
    }
    lost.delete(token);
    return true;
  };
  try {
    return fn(locked);
  } finally {
    if (!release()) {
      lost.add(token);
      for (const ms of LOCK_RELEASE_MS) setTimeout(release, ms).unref();
      // One that turns up after that, in a folder put back late, is broken by its age.
      setTimeout(() => lost.delete(token), LOCK_STALE_MS).unref();
    }
  }
}

/** The pid in the name of a temp file or a lock being broken, or in a lock; 0 when it names none. */
function writerOf(path, name = basename(path)) {
  const temp = TEMP_FILE.exec(name);
  if (temp) return Number(temp[2]);
  const breaker = LOCK_FILE.exec(name)?.[1];
  return breaker ? Number(breaker) : lockPid(readFileSync(path, "utf8"));
}

/** Is another process at work with this temp file or lock? One without a pid yet is being made. */
export function isBeingWritten(path, alive) {
  const name = basename(path);
  if (!TEMP_FILE.test(name) && !LOCK_FILE.test(name)) return false;
  const pid = writerOf(path);
  if (!pid) return Date.now() - statSync(path).mtimeMs < LOCK_BLANK_MS;
  return pid !== process.pid && alive(pid) !== false;
}

/**
 * Remove temp files and card index locks in `dir` whose writer has exited and
 * that are over an hour old. Any other file, a broken index's backup included,
 * is left alone.
 * @param {string} dir
 * @param {{ alive: (pid: number) => boolean | undefined, now?: number }} options
 * @returns {number} files removed
 */
export function sweepTemps(dir, { alive, now = Date.now() }) {
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const path = join(dir, name);
    if (!TEMP_FILE.test(name) && !LOCK_FILE.test(name)) continue;
    try {
      const pid = writerOf(path, name);
      if (!(now - statSync(path).mtimeMs > TEMP_KEEP_MS) || alive(pid) !== false) continue;
      unlinkSync(path);
      removed += 1;
    } catch {}
  }
  return removed;
}
