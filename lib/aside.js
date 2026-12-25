// Deleting a session's archive while other DSH processes may write to it
// (lib/archive.js purgeSessions, shadow.js rotateShadow).
//
// Between a check and a delete another process can open the session. So the
// folder is first taken aside: renamed, in the archive root, to
// `.purge-<pid>-<ms>-<hex>.<folder>`. That is one step, after which nobody
// finds the folder by its own name. There it is checked again, and deleted
// only if every file is as it was, nobody has claimed it (`owner`) and no new
// folder has appeared at its place, asked again before each file. Otherwise it
// goes back. Size-cap rotation deletes single originals the same way.
//
// - A write that opened its file before the rename still lands in the folder
//   that was taken aside. Every writer puts its pid in `owner` before it opens
//   a file (lib/owner.js intoFolder), so the check there finds a running
//   process and the folder goes back, whether or not the write is finished.
// - A write by name after the rename finds no folder, makes a new one, claims
//   it and writes there (intoFolder). If the old one goes back it is merged
//   into the new one file by file, never over an existing name.
// - Killed in between: the folder stays under the `.purge-` name. It is no
//   session to any listing, total or cleanup (names starting with "."), its
//   files can still be read under the session's name (foldersOf), and it is
//   put back, never deleted, by the next cleanup or when a session starts
//   (recoverAside). The next cleanup decides afresh.
// - Refused rename (Windows, while a file in the folder is open): kept.

import { randomBytes } from "node:crypto";
import { constants, copyFileSync, existsSync, linkSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, utimesSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createWhole, renameRetry, writeGuard } from "./atomic.js";
import { lateIndex, mergeCards, settledIndex } from "./card-index.js";
import { ASIDE_DIR, CARD_INDEX, CARD_INDEX_BACKUP, FOLD_FILE, foldNumber, HELD_FILE, isLeftover, LOCK_FILE, MISSING_FILE, OWNER_FILE, OWNER_MARK, OWNER_OLD, RAW_FILE, RENAMED_FILE, SESSION_FILE, SOURCE_FILE, TEMP_FILE, TEXT_FILE } from "./names.js";
import { sessionDir } from "./folder.js";
import { keepOldOwner, lastWriterState, ownerState, pidAlive, settleOldOwner } from "./owner.js";
import { contentHash } from "../raw.js";

/** A running process's delete takes moments: past this, its pid is taken for another program's. */
const ASIDE_KEEP_MS = 10 * 60 * 1000;

const hex = () => randomBytes(4).toString("hex");
const asideName = (dir) => join(dirname(dir), `.purge-${process.pid}-${Date.now()}-${hex()}.${basename(dir)}`);

/**
 * What is in a folder, from stat alone. Throws when it cannot be read.
 * @param {string} dir
 * @returns {{ name: string, size: number, mtimeMs: number, file: boolean, sig: string }[]}
 */
export function contentsOf(dir) {
  return readdirSync(dir).sort().map((name) => {
    try {
      const info = statSync(join(dir, name));
      return { name, size: info.size, mtimeMs: info.mtimeMs, file: info.isFile(), sig: `${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.ino}` };
    } catch (error) {
      return { name, size: 0, mtimeMs: 0, file: false, sig: String(error?.code) };
    }
  });
}

/** One string that changes when any file in the folder does. */
export const printOf = (contents) => contents.map((entry) => `${entry.name}\0${entry.sig}`).join("\n");

const usedElsewhere = (dir, byHand) => ["elsewhere", "uncertain"].includes(ownerState(dir, { byHand }));

/** Folders taken aside under the archive root, oldest first. */
function asidesIn(root) {
  try {
    return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
      const match = entry.isDirectory() && ASIDE_DIR.exec(entry.name); // no link either
      return match ? [{ path: join(root, entry.name), pid: Number(match[1]), at: Number(match[2]), key: match[3] }] : [];
    }).sort((a, b) => a.at - b.at);
  } catch {
    return [];
  }
}

/** Is the folder (`.purge-…`) also found in capitals? */
const ignoresCase = (path) => existsSync(join(dirname(path), basename(path).toUpperCase()));

/**
 * Where a session's files can be read now: its folder, and any of its folders
 * a cleanup has aside (only looked for when the first is not there, or `all`).
 * @returns {string[]}
 */
export function foldersOf(dir, { all = false } = {}) {
  const here = existsSync(dir);
  if (here && !all) return [dir];
  const key = basename(dir);
  const mine = (entry) => entry.key === key || (entry.key.toLowerCase() === key.toLowerCase() && ignoresCase(entry.path));
  return [...(here ? [dir] : []), ...asidesIn(dirname(dir)).filter(mine).map((entry) => entry.path)];
}

/** The one folder to read a session from (its own name when there is none). */
export const readableDir = (dir) => foldersOf(dir)[0] ?? dir;

/**
 * Take a session folder aside, check it again there, and let `remove` delete in
 * it: `remove(name)` is false when a file would not go, and throws REOPENED once
 * the session has a folder again, so nothing more is deleted. What is left goes
 * back.
 * @param {string} dir
 * @param {{ inUse: (dir: string) => boolean, same?: (contents: ReturnType<typeof contentsOf>) => boolean, confirm?: () => boolean, unlink?: (path: string) => void, emptied?: boolean }} checks
 *   `same`: the folder is still as the caller listed it; `emptied`: an empty folder goes too
 * @param {(contents: ReturnType<typeof contentsOf>, remove: (name: string) => boolean) => boolean} act false: something would not go
 * @returns {"deleted" | "kept" | "refused" | "failed"} kept: in use, changed or
 *   opened again; refused: the folder cannot be read or renamed
 */
function withAside(dir, { inUse, same = () => true, confirm = () => true, unlink = unlinkSync, emptied = false }, act) {
  let before;
  try {
    before = contentsOf(dir);
  } catch (error) {
    return error?.code === "ENOENT" ? "deleted" : "refused";
  }
  if (!same(before) || inUse(dir)) return "kept";
  const aside = asideName(dir);
  try {
    renameRetry(dir, aside);
  } catch (error) {
    return error?.code === "ENOENT" ? "kept" : "refused";
  }
  let state = /** @type {"deleted" | "kept" | "failed"} */ ("kept");
  try {
    if (printOf(contentsOf(aside)) === printOf(before) && !inUse(aside) && confirm()) {
      const remove = (name) => {
        // Opened again, or put back by someone else while this process slept.
        if (existsSync(dir) || !existsSync(aside)) throw REOPENED;
        try {
          unlink(join(aside, name));
          return true;
        } catch (error) {
          return error?.code === "ENOENT";
        }
      };
      state = act(before, remove) ? "deleted" : "failed";
    }
  } catch {}
  if (emptied && state === "deleted") {
    try {
      rmdirSync(aside);
      return state;
    } catch {} // not only Strata's files in it
  }
  putBack(aside, dir);
  return state;
}
const REOPENED = new Error("the session is open again");

/**
 * Delete one session's archive files, then its folder if nothing else is in it.
 * "kept": it is in use, or it changed since `print` (or since the call), or
 * `confirm` (asked once more with the folder aside) says no. "incomplete":
 * the rename was refused or a file would not go; what is left keeps its owner,
 * source and timer.
 * @param {string} dir
 * @param {{ print?: string, confirm?: () => boolean, byHand?: boolean }} [options] byHand: lib/owner.js
 * @returns {{ state: "deleted" | "kept" | "incomplete", files: number, bytes: number }}
 */
export function deleteFolder(dir, { print, confirm, byHand = false } = {}) {
  let files = 0;
  let bytes = 0;
  const same = (contents) => print === undefined || print === printOf(contents);
  const state = withAside(dir, { inUse: (path) => usedElsewhere(path, byHand), same, confirm, emptied: true }, (contents, remove) => {
    for (const { name } of contents) if (isLeftover(name)) remove(name);
    let whole = true;
    for (const { name, size } of contents) {
      if (!SESSION_FILE.test(name)) continue;
      if (remove(name)) {
        files += 1;
        bytes += size;
      } else whole = false;
    }
    if (whole) for (const name of [MISSING_FILE, SOURCE_FILE, ...contents.map((entry) => entry.name).filter((entry) => OWNER_MARK.test(entry) || OWNER_OLD.test(entry)), OWNER_FILE]) remove(name);
    return whole;
  });
  return { state: state === "refused" || state === "failed" ? "incomplete" : state, files, bytes };
}

/**
 * Delete some files of an ended session (size-cap rotation) and keep the rest.
 * Stops at the first file that would not go ("failed"), and as soon as the
 * session is open again ("kept"): `gone` has what was deleted until then.
 * @param {string} dir
 * @param {{ name: string, size: number, mtimeMs: number }[]} files as they were listed
 * @param {{ inUse: (dir: string) => boolean, unlink?: (path: string) => void }} options
 */
export function deleteFiles(dir, files, { inUse, unlink }) {
  /** @type {Set<string>} */
  const gone = new Set();
  const same = (contents) => {
    const now = new Map(contents.map((entry) => [entry.name, entry]));
    return files.every(({ name, size, mtimeMs }) => !now.has(name) || (now.get(name).size === size && now.get(name).mtimeMs === mtimeMs));
  };
  const state = withAside(dir, { inUse, same, unlink }, (contents, remove) => {
    for (const { name } of files) {
      if (!remove(name)) return false;
      gone.add(name);
      if (RAW_FILE.test(name)) remove(`${name}.meta.json`);
    }
    return true;
  });
  return { state, gone };
}

/**
 * Put a folder back under the session's name, merged into the one that is
 * there by now. False: (part of) it is still aside, for recoverAside.
 */
function putBack(aside, dir) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      if (!existsSync(aside)) return true;
      if (!existsSync(dir)) {
        // Part of it went into a folder that is aside itself now: what it calls those files is in the journal, and goes with it.
        if (existsSync(join(aside, RENAMED_FILE)) && foldersOf(dir).some((path) => path !== aside)) return false;
        renameRetry(aside, dir);
        drop(join(dir, RENAMED_FILE));
      }
      else if (anothers(aside, dir)) {
        // Its name is taken: it goes where its session is looked for now (lib/folder.js).
        const own = sessionDir(dirname(dir), readSource(join(aside, SOURCE_FILE)).sessionId);
        return resolve(own) !== resolve(dir) && putBack(aside, own);
      }
      else {
        mergeInto(aside, dir);
        rmdirSync(aside);
      }
      return true;
    } catch (error) {
      // Made or taken away by another process just now: look again.
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error?.code) && !(error?.renameHeld && existsSync(dir))) return false;
    }
  }
  return false;
}

/** Do both folders say whose they are, and not the same session? */
function anothers(aside, dir) {
  const [a, b] = [aside, dir].map((path) => readSource(join(path, SOURCE_FILE)).sessionId);
  return !!a && !!b && a !== b;
}

/**
 * Put back every folder a stopped cleanup left aside. One that a running
 * process has aside is its own to finish, for ten minutes. Never throws.
 * @param {string} root archive root
 * @returns {number} folders put back
 */
export function recoverAside(root, { now = Date.now(), alive = pidAlive } = {}) {
  let count = 0;
  const started = (entry) => Number(existsSync(join(entry.path, RENAMED_FILE)));
  // Those put back in part last: they go on into the folder the rest went to.
  for (const entry of asidesIn(root).sort((a, b) => started(a) - started(b))) {
    // Deleting never pauses, so one with this process's pid is a leftover too.
    if (entry.pid !== process.pid && Math.abs(now - entry.at) < ASIDE_KEEP_MS && alive(entry.pid) !== false) continue;
    const dir = join(root, entry.key);
    const mine = asideName(dir);
    try {
      // Under a new name first: a cleanup that wakes up finds nothing to delete.
      renameRetry(entry.path, mine);
    } catch {
      continue;
    }
    if (putBack(mine, dir)) count += 1;
  }
  return count;
}

// ------------------------------------------------------------------ merging

const same = (a, b) => statSync(a).size === statSync(b).size && readFileSync(a).equals(readFileSync(b));

function drop(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

/** Move without ever replacing: throws EEXIST. Killed halfway, both names have the file. */
function moveNew(from, to) {
  if (statSync(from).isDirectory()) {
    if (existsSync(to)) throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
    renameSync(from, to);
    return;
  }
  try {
    linkSync(from, to);
  } catch (error) {
    if (error?.code === "EEXIST" || error?.code === "ENOENT") throw error;
    // No hard links here.
    const info = statSync(from);
    copyFileSync(from, to, constants.COPYFILE_EXCL);
    utimesSync(to, info.atime, info.mtime);
  }
  drop(from);
}

/** moveNew; true when the name is taken by a different file. */
function clashes(from, to) {
  try {
    moveNew(from, to);
    return false;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  if (statSync(from).isDirectory() || statSync(to).isDirectory() || !same(from, to)) return true;
  drop(from);
  return false;
}

/**
 * New names of files of `aside` that `dir` already had, texts and folds, by
 * their old id. Written down in `aside` before the first use of one: stopped in
 * the middle, the next try gives the same file the same name, and what refers
 * to it is still told.
 */
function renamesIn(aside) {
  const file = join(aside, RENAMED_FILE);
  let names = {};
  try {
    names = JSON.parse(readFileSync(file, "utf8")) ?? {};
  } catch (error) {
    if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  return {
    get: (id) => (Object.hasOwn(names, id) ? names[id] : undefined),
    set(id, name) {
      if (names[id] === name) return;
      names[id] = name;
      writeGuard(file, JSON.stringify(names));
    },
  };
}

/**
 * Move every file of `aside` into `dir`, which another process may be writing
 * to. The file in `dir` keeps its name; a different one from `aside` gets a new
 * name that listings, search and purge know. Throws when a file cannot be
 * moved; it stays in `aside`.
 */
function mergeInto(aside, dir) {
  // Who uses it and whose it is first, before there is anything to delete. Texts before their checksum records
  // and before the cards and folds that name them; folds by number, children before parents.
  const use = (name) => Number(OWNER_MARK.test(name) || OWNER_OLD.test(name)) * 5 + Number(name === OWNER_FILE) * 4 + Number(name === SOURCE_FILE) * 3 + Number(RAW_FILE.test(name)) * 2 + Number(TEXT_FILE.test(name));
  const names = readdirSync(aside).filter((name) => name !== RENAMED_FILE).sort((a, b) => use(b) - use(a) || Number(FOLD_FILE.test(a)) - Number(FOLD_FILE.test(b)) || foldNumber(a) - foldNumber(b));
  const renames = renamesIn(aside);
  let failure;
  /** A text or a fold did not get there: what may name it waits, or it would name another one. */
  let blocked = false;
  // Without a record that they are the session's, the files make its new folder unproven: said before they get there.
  const source = readSource(join(aside, SOURCE_FILE));
  const doubted = names.some((name) => !isLeftover(name)) && (source.missing || source.unproven);
  if (doubted) markUnproven(join(dir, SOURCE_FILE));
  for (const name of childrenFirst(aside, names)) {
    const from = join(aside, name);
    const to = join(dir, name);
    if (blocked && (name === CARD_INDEX || name === CARD_INDEX_BACKUP || HELD_FILE.test(name) || FOLD_FILE.test(name))) continue;
    try {
      if (name === MISSING_FILE) drop(from); // written to again: no timer
      else if (name === OWNER_FILE) mergeOwner(aside, dir);
      else if (name === SOURCE_FILE) mergeSource(from, to);
      else if (name === CARD_INDEX) mergeIndex(from, dir, renames);
      else if (HELD_FILE.test(name) || (name === CARD_INDEX_BACKUP && lateIndex(aside))) mergeHeld(from, dir, renames);
      // Their writers lost the folder and start over; there they would only be in the way.
      else if (LOCK_FILE.test(name) || TEMP_FILE.test(name)) drop(from);
      else if (FOLD_FILE.test(name)) mergeFold(from, dir, name, renames);
      else if (TEXT_FILE.test(name)) mergeText(from, dir, name, renames);
      else if (existsSync(from) && clashes(from, to)) {
        if (RAW_FILE.test(name)) {
          // Another text for the same tool call: under a name of its own, with its checksum record.
          const other = join(dir, `raw-${contentHash(`${name}\n${contentHash(readFileSync(from))}`).slice(0, 16)}.txt`);
          if (existsSync(`${from}.meta.json`)) clashes(`${from}.meta.json`, `${other}.meta.json`);
          clashes(from, other);
        }
        // The text is the same: its record there is as good. At most one index backup is kept, the newer.
        else if (SESSION_FILE.test(name) || isLeftover(name)) drop(from);
        else moveNew(from, join(dir, `${name}.restored-${hex()}`));
      }
    } catch (error) {
      failure ??= error;
      if (TEXT_FILE.test(name) || FOLD_FILE.test(name)) blocked = true;
    }
  }
  // A claim made in the middle of it.
  if (doubted) markUnproven(join(dir, SOURCE_FILE));
  if (failure) throw failure;
  drop(join(aside, RENAMED_FILE));
}

/** The folds last, each after the ones it is made of: by number that is not so any more once one got a new number. */
function* childrenFirst(aside, names) {
  yield* names.filter((name) => !FOLD_FILE.test(name));
  const left = new Set(names.filter((name) => FOLD_FILE.test(name)));
  function* visit(name) {
    if (!left.delete(name)) return;
    let children;
    try {
      children = JSON.parse(readFileSync(join(aside, name), "utf8"))?.children;
    } catch {} // broken; or not to be read, and then it is not merged either
    for (const child of Array.isArray(children) ? children : []) yield* visit(`fold-${child?.id}.json`);
    yield name;
  }
  for (const name of [...left]) yield* visit(name);
}

/** A text whose name is taken gets one made from its content: the same on another try. */
function mergeText(from, dir, name, renames) {
  const stem = TEXT_FILE.exec(name)[1];
  const known = renames.get(stem);
  if (!known && !clashes(from, join(dir, name))) return;
  const start = stem.slice(0, -8);
  let next = known ?? start + contentHash(readFileSync(from)).slice(0, 8);
  for (;;) {
    renames.set(stem, next);
    if (!clashes(from, join(dir, `${next}.txt`))) return;
    next = start + hex();
  }
}

/** Cards by the names their texts have now. */
const renamed = (cards, renames) => Object.fromEntries(Object.entries(cards).filter(([, card]) => card).map(([id, card]) => [renames.get(id) ?? id, card]));

/** Cards waiting for the index, under their own name there or one made from what is in it: the same on another try. */
function mergeHeld(from, dir, renames) {
  const name = basename(from);
  let body = readFileSync(from);
  let cards;
  try {
    cards = JSON.parse(body.toString("utf8"));
  } catch {}
  if (cards && Object.keys(cards).some((id) => renames.get(id))) body = Buffer.from(JSON.stringify(renamed(cards, renames)));
  else if (HELD_FILE.test(name) && !clashes(from, join(dir, name))) return;
  const to = join(dir, `${CARD_INDEX}.held-0-${contentHash(`${name}\n${contentHash(body)}`).slice(0, 8)}`);
  try {
    createWhole(to, body);
  } catch (error) {
    if (error?.code !== "EEXIST" || !readFileSync(to).equals(body)) throw error;
  }
  drop(from);
}

function readSource(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8")) ?? {};
  } catch (error) {
    return { missing: error?.code === "ENOENT" };
  }
}

/** Not followed until every file is shown to be the session's (lib/follow.js recordSessionSource). */
function markUnproven(file) {
  const source = readSource(file);
  if (source.sessionId && !source.conflict && !source.unproven) writeGuard(file, JSON.stringify({ ...source, unproven: true }));
}

/** The pid of a process still running wins over one that is not; the other is kept beside it unless it has exited for sure. */
function mergeOwner(aside, dir) {
  const from = join(aside, OWNER_FILE);
  if (!clashes(from, join(dir, OWNER_FILE))) return;
  if (lastWriterState(dir) === "free" && lastWriterState(aside) !== "free") {
    // An older version may be writing into it right now.
    const kept = keepOldOwner(join(dir, OWNER_FILE), dir);
    renameRetry(from, join(dir, OWNER_FILE));
    return settleOldOwner(kept);
  }
  settleOldOwner(keepOldOwner(from, dir));
  drop(from);
}

/**
 * The same session in the same place: the record there stays, as old as the
 * older one, so that a file neither has seen still counts as new
 * (lib/folder.js strayFiles). Else never followed (lib/follow.js).
 */
function mergeSource(from, to) {
  if (!clashes(from, to)) return;
  const [old, now] = [readSource(from), readSource(to)];
  const elsewhere = old.root !== now.root || (!old.pending && !now.pending && old.sessionDir !== now.sessionDir);
  if (!old.sessionId || old.conflict || old.sessionId !== now.sessionId || elsewhere) writeGuard(to, JSON.stringify({ v: 1, conflict: true }));
  else if (!(Date.parse(old.recordedAt) >= Date.parse(now.recordedAt))) writeGuard(to, JSON.stringify({ ...now, recordedAt: old.recordedAt }));
  drop(from);
}

/** The entries of both; the ones there win. Throws when they did not get there: the index stays aside. */
function mergeIndex(from, dir, renames) {
  const { state, index, code } = settledIndex(dirname(from));
  if (state === "missing") return;
  if (state === "unreadable") throw Object.assign(new Error("cards.json cannot be read"), { code });
  if (state === "broken") {
    // Before it was taken aside.
    if (clashes(from, join(dir, CARD_INDEX_BACKUP))) drop(from);
    return;
  }
  // Always under the lock: an index moved there could go under one just being written.
  if (!mergeCards(dir, renamed(index, renames))) throw new Error("cards.json was not merged");
  drop(from);
}

/** The highest fold number in some folders. */
export function highestFold(folders) {
  let max = 0;
  for (const folder of folders) {
    try {
      for (const name of readdirSync(folder)) max = Math.max(max, foldNumber(name));
    } catch {}
  }
  return max;
}

/** What a fold says of a text or fold that has another name, or other bytes, by now. @returns {boolean} changed */
function retell(record, dir, renames) {
  let changed = false;
  for (const list of [record?.children, record?.cards, record?.nodes]) {
    for (const item of Array.isArray(list) ? list : []) {
      const id = renames.get(item?.id);
      if (!id) continue;
      item.id = id;
      changed = true;
      if (!item.pointer) continue;
      const file = /^f\d+$/.test(id) ? `fold-${id}.json` : `${id}.txt`;
      const bytes = readFileSync(join(dir, file));
      item.pointer = { file, sha256: contentHash(bytes).slice(0, 16), bytes: bytes.length };
    }
  }
  return changed;
}

/** A fold whose number is taken gets the next free one, and its parents are told; also of one that was only rewritten. */
function mergeFold(from, dir, name, renames) {
  let record;
  try {
    record = JSON.parse(readFileSync(from, "utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const old = `f${FOLD_FILE.exec(name)[1]}`;
  const known = renames.get(old);
  const changed = retell(record, dir, renames);
  if (!known && !changed && !clashes(from, join(dir, name))) return;
  for (let id = known ?? old; ; id = `f${highestFold(foldersOf(dir, { all: true })) + 1}`) {
    const to = join(dir, `fold-${id}.json`);
    const body = record ? JSON.stringify({ ...record, id }, null, 2) : readFileSync(from);
    if (existsSync(to) && !readFileSync(to).equals(Buffer.from(body))) continue;
    renames.set(old, id);
    try {
      createWhole(to, body);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (!readFileSync(to).equals(Buffer.from(body))) continue;
    }
    return drop(from);
  }
}
