// A session's card index, cards.json: card id → the seqs / tool call ids it
// replaced. Processes writing one session's index take turns (lib/atomic.js
// withLock). A card that cannot get in (the lock stays busy, the file is held)
// goes at once into a file of its own, cards.json.held-<pid>-<hex>, which needs
// no lock: readers see it, the next writer that gets the lock takes it in, and
// it does not matter how the process that wrote it ended.
// Below lib/aside.js, which merges the index of a folder it puts back, and
// lib/archive.js, which reads it.

import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, linkSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createWhole, ensureDir, pause, renameRetry, warnOnce, withLock, writeFileAtomic } from "./atomic.js";
import { CARD_INDEX, CARD_INDEX_BACKUP, HELD_FILE } from "./names.js";
import { claimOwner, intoFolder, markGone } from "./owner.js";

/** Cards that could not be written at all (disk full, no permission), by session folder: they go with the next card. */
const unwritten = new Map();
/** What this process has written, waiting files included, by session folder (this very one: `ino`): Strata up to 0.5.5 can write over it from what it read before. */
const written = new Map();
const inoOf = (dir) => {
  try {
    return statSync(dir).ino;
  } catch {
    return 0;
  }
};
const writtenIn = (dir) => {
  const mine = written.get(resolve(dir));
  return mine && mine.ino === inoOf(dir) ? mine.cards : {};
};
const remember = (dir, cards) => written.set(resolve(dir), { ino: inoOf(dir), cards: { ...writtenIn(dir), ...cards } });
/** Sessions whose index was filled from the session log in this process. */
const filledFromLog = new Set();

/** The cards of a session folder that are only in memory. */
export const unwrittenCards = (dir) => unwritten.get(resolve(dir));

/** Forget them: the archive was purged. */
export function forgetCards(dir) {
  unwritten.delete(resolve(dir));
  written.delete(resolve(dir));
}

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);

/** The cards waiting in files of their own, and the files they were read from. One that cannot be read is left out, and stays. */
function waitingCards(dir) {
  const found = { cards: {}, files: [] };
  let names = [];
  try {
    names = readdirSync(dir).filter((name) => HELD_FILE.test(name));
  } catch {}
  for (const name of names) {
    try {
      const print = printOf(statSync(join(dir, name)));
      const cards = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (!isObject(cards) || !Object.values(cards).every(isObject)) continue;
      Object.assign(found.cards, cards);
      found.files.push({ name, print });
    } catch {}
  }
  return found;
}

/** Every card on disk for a session folder. The waiting ones are read first: one taken in meanwhile is in the index by then. */
export function readCards(dir) {
  const { cards } = waitingCards(dir);
  return { ...cards, ...lateIndex(dir)?.cards, ...settledIndex(dir, READ_WAITS_MS).index };
}

const printOf = ({ ino, size, mtimeMs }) => `${ino}:${size}:${mtimeMs}`;

function readFd(fd) {
  const print = printOf(fstatSync(fd));
  const bytes = Buffer.alloc(fstatSync(fd).size);
  return { print, ...parseIndex(bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0)).toString("utf8")) };
}

/**
 * Replace the index with `body`. Strata up to 0.5.5, writing in place, can have
 * opened the file just before: what it writes goes into the one replaced. That
 * one has a second name meanwhile, and keeps it, as a file of waiting cards,
 * when the writer has not finished soon. (Windows refuses the rename then.)
 * @returns {() => Record<string, any>} the cards of the file replaced, when it is not the one that was read. To be
 *   asked once, and not at once: a system may open the file for a writer a moment before it empties it.
 */
function replaceIndex(dir, body, print, confirm) {
  const file = join(dir, CARD_INDEX);
  const spare = join(dir, heldName());
  let fd;
  const end = (finished) => {
    if (fd !== undefined) closeSync(fd);
    if (!finished) return;
    try {
      unlinkSync(spare);
    } catch {} // none, or taken in by the next write, below what the index has
  };
  try {
    if (process.platform !== "win32") {
      fd = openSync(file, "r");
      try {
        linkSync(file, spare);
      } catch {} // no hard links here: what comes in time is all there is
    }
    writeFileAtomic(file, body, 0o600, { confirm });
  } catch (error) {
    end(true);
    throw error;
  }
  return () => {
    let finished = true;
    try {
      if (fd === undefined || printOf(fstatSync(fd)) === print) return {};
      const { state, index } = settled(() => readFd(fd));
      finished = state === "ok";
      return index;
    } finally {
      end(finished);
    }
  };
}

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
  return { print, ...parseIndex(text) };
}

/** @returns {{ state: "ok" | "broken", index: Record<string, any> }} */
function parseIndex(text) {
  try {
    const index = JSON.parse(text);
    if (isObject(index)) return { state: "ok", index };
  } catch {}
  return { state: "broken", index: {} };
}

/**
 * Strata up to 0.5.5 empties the index and then writes it, so it can be seen
 * half-written: a broken one is read again for a while.
 */
const SETTLE_WAITS_MS = [2, 5, 10, 20, 40, 80];
/** For readers, which may look at many sessions; the next look finds the rest. */
const READ_WAITS_MS = [2, 5, 10];
function settled(load, waits = SETTLE_WAITS_MS) {
  let read = load();
  for (const ms of waits) {
    if (read.state !== "broken") break;
    pause(ms);
    read = load();
  }
  return read;
}
export const settledIndex = (dir, waits = SETTLE_WAITS_MS) => settled(() => loadCardIndex(dir), waits);

/** The cards of a backup that is whole after all: its writer finished it later. */
export function lateIndex(dir) {
  try {
    const print = printOf(statSync(join(dir, CARD_INDEX_BACKUP)));
    const cards = JSON.parse(readFileSync(join(dir, CARD_INDEX_BACKUP), "utf8"));
    return isObject(cards) && Object.values(cards).every(isObject) ? { cards, print } : null;
  } catch {
    return null;
  }
}

/** Which file cards.json is right now; "-": none. */
function printOfIndex(dir) {
  try {
    return printOf(statSync(join(dir, CARD_INDEX)));
  } catch {
    return "-";
  }
}

/**
 * Keep a broken index under CARD_INDEX_BACKUP (one per session; an empty file
 * does not replace an earlier backup). An earlier one that is whole after all
 * waits as cards from now on.
 * @returns {boolean} the index is not in its place any more
 */
function backUpCardIndex(dir, confirm) {
  const file = join(dir, CARD_INDEX);
  const backup = join(dir, CARD_INDEX_BACKUP);
  if (statSync(file).size === 0 && existsSync(backup)) return false;
  if (lateIndex(dir)) renameSync(backup, join(dir, heldName()));
  renameRetry(file, backup, confirm);
  return true;
}

/**
 * Remember which seqs / tool calls an L1 card replaced (for search paths).
 * Never throws. Only a missing file is an empty index: a broken one is backed
 * up and rebuilt (`rebuild`, as far as it can), and one that cannot be read is
 * not written. A card that did not get in waits in a file of its own (above);
 * if not even that can be written it stays in memory and goes with the next
 * card. One lost there with its process comes back from the session log with
 * the session's next card in a later process (`rebuild`, read once per session
 * and process; ids in the index win).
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
  const cards = { ...unwritten.get(key), [id]: { seqs: entry.seqs || [], toolCallIds: entry.toolCallIds || [] } };
  const file = join(dir, CARD_INDEX);
  // Read before the lock is taken: a long log must not keep other writers waiting.
  let logged = null;
  if (rebuild && !filledFromLog.has(key)) {
    try {
      logged = rebuild() || {};
    } catch {}
  }
  const rescued = {};
  try {
    const taken = lockedWrite(dir, (locked) => writeCardIndex(dir, cards, { rebuild: logged ? () => logged : rebuild, logger, logged: { ...logged, ...writtenIn(dir) }, locked, rescued }), claimAgain(dir));
    remember(dir, { ...taken, ...cards });
    if (logged) filledFromLog.add(key);
    unwritten.delete(key);
  } catch (error) {
    let kept = "单独存成一个小文件";
    try {
      hold(dir, { ...rescued, ...cards });
      // Taken in by any process, it can be written over like the rest.
      remember(dir, { ...rescued, ...cards });
      unwritten.delete(key);
    } catch {
      unwritten.set(key, { ...rescued, ...cards });
      kept = "先留在内存里";
    }
    warnOnce(logger, `write:${file}`, `strata: 会话 ${basename(dir)} 的卡片索引 cards.json 这次没写成（${error?.code || error?.message || error}），旧文件保留，新条目${kept}，下次写卡片时并入。`);
  }
}

const heldName = () => `${CARD_INDEX}.held-${process.pid}-${randomBytes(4).toString("hex")}`;

/** Cards into a file of their own. */
const hold = (dir, cards) => intoFolder(dir, () => createWhole(join(dir, heldName()), JSON.stringify(cards)), claimAgain(dir));

/** For intoFolder: the session has its folder claimed already; one made anew since, here or by another process, is claimed too. */
function claimAgain(dir) {
  let again = !existsSync(dir);
  return () => {
    if (again || markGone(dir)) claimOwner(dir);
    again = true;
  };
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
  const rescued = {};
  try {
    lockedWrite(dir, (locked) => writeCardIndex(dir, entries, { logger, keepExisting: true, locked, rescued }), () => {}); // for a cleanup, which does not use the session
    return true;
  } catch (error) {
    warnOnce(logger, `merge:${join(dir, CARD_INDEX)}`, `strata: 会话 ${basename(dir)} 的卡片索引 cards.json 没能合并（${error?.code || error?.message || error}）。`);
    try {
      if (Object.keys(rescued).length) hold(dir, rescued);
    } catch {}
    return false;
  }
}

/** How many times a write is repeated when a writer without the lock wrote over it. */
const INDEX_REWRITES = 3;

/**
 * Read, merge `cards` in and write the index; holding its lock. Throws when
 * they did not land. `keepExisting`: an id already in the index wins.
 * Cards waiting in files of their own go in too, below what the index has; the
 * files are deleted once the index is seen to have them. One that stays (the
 * process was killed in between) is taken in again, to the same result.
 * Under a cleanup (lib/aside.js) the folder can go aside and come back, lock
 * and all, or another one can be in its place, at any moment. So right before
 * the index is replaced it must still be the file that was read, and `locked`
 * must say yes; and where none was read, none is ever replaced.
 * `rescued` collects the cards a writer without the lock has lost by writing at
 * the same time; when this throws they are nowhere else.
 * @returns {Record<string, any>} the cards the index did not have before, and those taken in or rescued, as it has them now
 */
function writeCardIndex(dir, cards, { rebuild, logger, logged = null, keepExisting = false, locked, rescued }) {
  const file = join(dir, CARD_INDEX);
  let { state, index, code, print } = settledIndex(dir);
  if (state === "unreadable") throw Object.assign(new Error("cards.json cannot be read"), { code });
  if (state === "broken") {
    // Only the file that was read: another folder may be in place of this one by now.
    // One that is there after it was put away is new, and not read yet: never replaced.
    if (backUpCardIndex(dir, () => print === printOfIndex(dir) && locked())) print = "-";
  }
  const before = state === "ok" ? index : {};
  const waiting = waitingCards(dir);
  const late = lateIndex(dir);
  // Missing with a backup beside it: stopped after the backup, before the new index.
  if (state === "broken" || (state === "missing" && existsSync(join(dir, CARD_INDEX_BACKUP)))) {
    try {
      index = rebuild?.() || {};
    } catch {
      index = {};
    }
    const count = Object.keys(index).length;
    if (!late) warnOnce(logger, `broken:${file}`, `strata: 会话 ${basename(dir)} 的卡片索引 cards.json 已损坏，坏文件保留为 ${CARD_INDEX_BACKUP}；${count ? `已从会话日志重建 ${count} 条。` : "没能从会话日志重建，从空索引继续。卡片和原文不受影响。"}`);
  }
  // `logged`: entries the log has and the index lacks were written by no one (a process killed before it could).
  const below = { ...logged, ...late?.cards, ...rescued, ...waiting.cards, ...(keepExisting ? cards : {}) };
  const above = keepExisting ? {} : cards;
  let landed;
  for (let round = 0; ; round += 1) {
    const all = { ...below, ...index, ...above };
    const body = JSON.stringify(all);
    let replaced = () => ({});
    if (print === "-") {
      try {
        createWhole(file, body);
      } catch (error) {
        if (error?.code === "EEXIST") throw Object.assign(new Error("cards.json is there by now"), { code: "ENOENT" });
        throw error;
      }
    } else {
      replaced = replaceIndex(dir, body, print, () => print === printOfIndex(dir) && locked());
    }
    const after = settledIndex(dir);
    for (const [id, entry] of Object.entries(replaced())) if (!all[id]) all[id] = rescued[id] = entry;
    for (const id of Object.keys(all)) if (after.state === "broken" || (after.state === "ok" && !after.index[id])) rescued[id] = all[id];
    // Broken or unreadable now: someone else is at it; the next write deals with it.
    if (after.state !== "ok") throw Object.assign(new Error("cards.json changed while it was written"), { code: after.code || "ECHANGED" });
    landed = after.index;
    if (Object.keys(all).every((id) => landed[id])) break;
    if (round + 1 >= INDEX_REWRITES) throw Object.assign(new Error("cards.json was written over by another process"), { code: "ECHANGED" });
    // Written over by one that takes no lock, from what it read earlier: what this one read stays.
    index = { ...all, ...after.index };
    print = after.print;
  }
  for (const taken of late ? [...waiting.files, { name: CARD_INDEX_BACKUP, print: late.print }] : waiting.files) dropTaken(dir, taken);
  // Of an id the index had, too, the file it was also in is gone now.
  const taken = { ...late?.cards, ...waiting.cards, ...rescued };
  return Object.fromEntries(Object.entries(landed).filter(([id]) => !before[id] || taken[id]));
}

/**
 * Delete a file whose cards are in the index now. Another folder can be in
 * place of the one it was read in, with a file of that name but other cards: so
 * it first gets a name nobody else uses, and is deleted there if it is the same.
 */
function dropTaken(dir, { name, print }) {
  const own = join(dir, heldName());
  try {
    if (printOf(statSync(join(dir, name))) !== print) return;
    renameSync(join(dir, name), own);
    if (printOf(statSync(own)) === print) unlinkSync(own);
  } catch {}
}
