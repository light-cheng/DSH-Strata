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

import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { TEMP_FILE } from "./names.js";

const HELD = new Set(["EPERM", "EACCES", "EBUSY"]);
/** Pauses between rename tries: 150 ms in all, since the wait blocks the process. */
const RENAME_WAITS_MS = [10, 20, 40, 80];
/** A temp file younger than this may still be in use. */
const TEMP_KEEP_MS = 60 * 60 * 1000;

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** renameSync, tried again while something holds the target. Throws the last error, marked `renameHeld`. */
export function renameRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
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
 * @param {{ fsync?: boolean }} [options] fsync before the rename (default true)
 */
export function writeFileAtomic(file, body, mode = 0o600, { fsync = true } = {}) {
  const tmp = tempName(file);
  try {
    writeWhole(tmp, body, mode, fsync);
    renameRetry(tmp, file);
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
 */
export function createWhole(file, body) {
  const tmp = tempName(file);
  try {
    writeWhole(tmp, body, 0o600, true);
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

/**
 * Remove temp files in `dir` whose writer has exited and that are over an hour
 * old. Any other file, a broken index's backup included, is left alone.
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
    const match = TEMP_FILE.exec(name);
    if (!match) continue;
    const path = join(dir, name);
    try {
      if (!(now - statSync(path).mtimeMs > TEMP_KEEP_MS) || alive(Number(match[2])) !== false) continue;
      unlinkSync(path);
      removed += 1;
    } catch {}
  }
  return removed;
}
