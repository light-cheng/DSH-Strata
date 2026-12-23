// A session's card index, cards.json: card id → the seqs / tool call ids it
// replaced. Processes writing one session's index take turns (lib/atomic.js
// withLock); entries that could not be written are held in memory and tried
// again. Below lib/aside.js, which merges the index of a folder it puts back,
// and lib/archive.js, which reads it.

import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createWhole, ensureDir, pause, renameRetry, warnOnce, withLock, writeFileAtomic } from "./atomic.js";
import { ASIDE_DIR, CARD_INDEX, CARD_INDEX_BACKUP } from "./names.js";
import { claimOwner, intoFolder } from "./owner.js";

/** Entries whose write failed, by session folder: kept until one lands. */
const heldCards = new Map();
/** Session folder of each held key, for the retries. */
const heldDirs = new Map();
/** Pending retry per held key. */
const heldRetries = new Map();
/** Sessions whose index was filled from the session log in this process. */
const filledFromLog = new Set();
/** When held entries are tried again after a failed write (no new card needed). */
const HELD_RETRY_MS = [500, 2_000, 10_000, 60_000];
/**
 * Time all held entries together may take at exit: each is tried again while
 * its lock stays busy (one try waits ~250 ms), and a try begun just before the
 * end may run that much past it.
 */
const EXIT_FLUSH_MS = 1_000;
let exitHook = false;

/** What is held for a session folder. */
export const heldEntries = (dir) => heldCards.get(resolve(dir));

/** Forget what is held for a session folder, and its retry. */
export function forgetHeld(dir) {
  const key = resolve(dir);
  heldCards.delete(key);
  heldDirs.delete(key);
  clearTimeout(heldRetries.get(key));
  heldRetries.delete(key);
}

/**
 * Write what is held for `key` into its folder, which must still exist: a
 * folder that was purged meanwhile is never made again.
 * @returns {true | string} written, or why not (an error code; "ENOTDIR" when the folder is gone)
 */
function flushHeld(key, logger) {
  const held = heldCards.get(key);
  const dir = heldDirs.get(key);
  if (!held || !dir) return true;
  try {
    if (!statSync(dir).isDirectory()) return "ENOTDIR";
    withLock(join(dir, CARD_INDEX), (locked) => writeCardIndex(dir, held, { logger, locked }));
  } catch (error) {
    return error?.code || "EIO";
  }
  if (heldCards.get(key) === held) forgetHeld(key);
  return true;
}
/**
 * Failures that may clear by themselves within the exit budget: another writer
 * holds the lock, or wrote over us, or a cleanup moved the folder.
 */
const BUSY = new Set(["ELOCKED", "ECHANGED", "ENOENT"]);

/** Has a cleanup this session folder aside (lib/aside.js)? */
function isAside(dir) {
  try {
    return readdirSync(dirname(dir)).some((name) => ASIDE_DIR.exec(name)?.[3] === basename(dir));
  } catch {
    return false;
  }
}

/** Try held entries again a few times; on exit once more (process "exit" handler, synchronous and bounded). */
function retryHeld(key, logger, round = 0) {
  if (heldRetries.has(key) && round === 0) return;
  if (round >= HELD_RETRY_MS.length) {
    heldRetries.delete(key);
    return;
  }
  const timer = setTimeout(() => {
    heldRetries.delete(key);
    if (flushHeld(key, logger) !== true) retryHeld(key, logger, round + 1);
  }, HELD_RETRY_MS[round]);
  timer.unref?.();
  heldRetries.set(key, timer);
  if (!exitHook) {
    exitHook = true;
    process.on("exit", () => {
      // One still busy, or whose folder is aside for a moment, is tried again until the budget runs out; any other failure is final.
      const end = Date.now() + EXIT_FLUSH_MS;
      const again = (key) => BUSY.has(flushHeld(key, logger)) && (existsSync(heldDirs.get(key)) || isAside(heldDirs.get(key)));
      let pending = [...heldCards.keys()];
      while (pending.length && Date.now() < end) {
        pending = pending.filter((held) => Date.now() < end && again(held));
        if (pending.length) pause(10);
      }
    });
  }
}

const printOf = ({ ino, size, mtimeMs }) => `${ino}:${size}:${mtimeMs}`;

/**
 * `print` tells the very file that was read; "-": none.
 * @returns {{ state: "ok" | "missing" | "broken" | "unreadable", index: Record<string, any>, print: string, code?: string }}
 */
export function loadCardIndex(dir) {
  let text;
  let print = "-";
  let fd;
  try {
    fd = openSync(join(dir, CARD_INDEX), "r");
    print = printOf(fstatSync(fd));
    text = readFileSync(fd, "utf8");
  } catch (error) {
    return { state: error?.code === "ENOENT" ? "missing" : "unreadable", index: {}, print, code: error?.code };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  try {
    const index = JSON.parse(text);
    if (index && typeof index === "object" && !Array.isArray(index)) return { state: "ok", index, print };
  } catch {}
  return { state: "broken", index: {}, print };
}

/** Which file cards.json is right now; "-": none. */
function printOfIndex(dir) {
  try {
    return printOf(statSync(join(dir, CARD_INDEX)));
  } catch {
    return "-";
  }
}

/** Keep a broken index under CARD_INDEX_BACKUP (one per session; an empty file does not replace an earlier backup). */
function backUpCardIndex(dir) {
  const file = join(dir, CARD_INDEX);
  const backup = join(dir, CARD_INDEX_BACKUP);
  if (statSync(file).size === 0 && existsSync(backup)) return;
  renameRetry(file, backup);
}

/**
 * Remember which seqs / tool calls an L1 card replaced (for search paths).
 * Never throws. Only a missing file is an empty index: a broken one is backed
 * up and rebuilt (`rebuild`, as far as it can), and one that cannot be read is
 * not written. When nothing could be written the entry is held in memory and
 * goes with the next card, or with a retry a little later (0.5 s to 1 min), or
 * when the process exits; a process killed before that loses it, and the
 * session's next card in a later process brings it back from the session log
 * (`rebuild`, read once per session and process; ids in the index win).
 * Processes writing one session's index take turns
 * (cards.json.lock, a short wait at most); after the write the index is read
 * again and, if a writer that takes no lock (Strata 0.5.5 and earlier) wrote
 * over it, merged and written again.
 * @param {string} dir
 * @param {string} id
 * @param {{ seqs?: number[], toolCallIds?: string[] }} entry
 * @param {{ rebuild?: () => Record<string, any>, logger?: any }} [options]
 */
export function recordCard(dir, id, entry, { rebuild, logger } = {}) {
  if (!id) return;
  const key = resolve(dir);
  const held = { ...heldCards.get(key), [id]: { seqs: entry.seqs || [], toolCallIds: entry.toolCallIds || [] } };
  heldCards.set(key, held);
  heldDirs.set(key, dir);
  const file = join(dir, CARD_INDEX);
  // Read before the lock is taken: a long log must not keep other writers waiting.
  let logged = null;
  if (rebuild && !filledFromLog.has(key)) {
    try {
      logged = rebuild() || {};
    } catch {}
  }
  try {
    // The session has its folder claimed already; one made again here is claimed anew.
    let again = false;
    const claim = () => {
      if (again) claimOwner(dir);
      again = true;
    };
    lockedWrite(dir, (locked) => writeCardIndex(dir, held, { rebuild: logged ? () => logged : rebuild, logger, logged, locked }), claim);
    if (logged) filledFromLog.add(key);
    forgetHeld(key);
  } catch (error) {
    warnOnce(logger, `write:${file}`, `strata: 会话 ${basename(dir)} 的卡片索引 cards.json 这次没写成（${error?.code || error?.message || error}），旧文件保留，新条目先留在内存里，稍后再写。`);
    retryHeld(key, logger);
  }
}

/**
 * Run `write` holding the index lock, in a folder that exists. A purge may
 * move the folder away mid-write (ENOENT; the lock goes with it): the folder
 * is made again and the write done once more, under a new lock (lib/owner.js
 * intoFolder). What landed in the moved folder is the purge's to merge back.
 */
function lockedWrite(dir, write, claim) {
  return intoFolder(dir, () => {
    ensureDir(dir);
    return withLock(join(dir, CARD_INDEX), write);
  }, claim);
}

/**
 * Add `entries` (card id → { seqs, toolCallIds }) to a session's index,
 * holding its lock: ids already there are kept as they are. For putting a
 * moved archive back (lib/aside.js). A broken index is backed up first, like
 * recordCard does, and the entries go on from empty. Never throws.
 * @returns {boolean} every entry is in the index now
 */
export function mergeCards(dir, entries, { logger } = {}) {
  const ids = Object.keys(entries || {});
  if (!ids.length) return true;
  try {
    lockedWrite(dir, (locked) => writeCardIndex(dir, entries, { logger, keepExisting: true, locked }), () => {}); // for a cleanup, which does not use the session
    return true;
  } catch (error) {
    warnOnce(logger, `merge:${join(dir, CARD_INDEX)}`, `strata: 会话 ${basename(dir)} 的卡片索引 cards.json 没能合并（${error?.code || error?.message || error}）。`);
    return false;
  }
}

/** How many times a write is repeated when a writer without the lock wrote over it. */
const INDEX_REWRITES = 3;

/**
 * Read, merge `held` in and write the index; holding its lock. Throws when
 * `held` did not land. `keepExisting`: an id already in the index wins.
 * Under a cleanup (lib/aside.js) the folder can go aside and come back, lock
 * and all, or another one can be in its place, at any moment. So right before
 * the index is replaced it must still be the file that was read, and `locked`
 * must say yes; and where none was read, none is ever replaced.
 */
function writeCardIndex(dir, held, { rebuild, logger, logged = null, keepExisting = false, locked }) {
  const file = join(dir, CARD_INDEX);
  let { state, index, code, print } = loadCardIndex(dir);
  if (state === "unreadable") throw Object.assign(new Error("cards.json cannot be read"), { code });
  if (state === "broken") {
    backUpCardIndex(dir);
    print = printOfIndex(dir); // an empty one may stay
  }
  // Missing with a backup beside it: stopped after the backup, before the new index.
  if (state === "broken" || (state === "missing" && existsSync(join(dir, CARD_INDEX_BACKUP)))) {
    try {
      index = rebuild?.() || {};
    } catch {
      index = {};
    }
    const count = Object.keys(index).length;
    warnOnce(logger, `broken:${file}`, `strata: 会话 ${basename(dir)} 的卡片索引 cards.json 已损坏，坏文件保留为 ${CARD_INDEX_BACKUP}；${count ? `已从会话日志重建 ${count} 条。` : "没能从会话日志重建，从空索引继续。卡片和原文不受影响。"}`);
  } else if (logged) {
    // Entries the log has and the index lacks: written by no one (a process killed while holding them).
    index = { ...logged, ...index };
  }
  for (let round = 0; ; round += 1) {
    const body = JSON.stringify(keepExisting ? { ...held, ...index } : { ...index, ...held });
    if (print === "-") {
      try {
        createWhole(file, body);
      } catch (error) {
        if (error?.code === "EEXIST") throw Object.assign(new Error("cards.json is there by now"), { code: "ENOENT" });
        throw error;
      }
    } else writeFileAtomic(file, body, 0o600, { confirm: () => print === printOfIndex(dir) && locked() });
    const after = loadCardIndex(dir);
    // Broken or unreadable now: someone else is at it; the next write deals with it.
    if (after.state !== "ok") throw Object.assign(new Error("cards.json changed while it was written"), { code: after.code || "ECHANGED" });
    if (Object.keys(held).every((id) => after.index[id])) return;
    if (round + 1 >= INDEX_REWRITES) throw Object.assign(new Error("cards.json was written over by another process"), { code: "ECHANGED" });
    ({ index, print } = after);
  }
}
