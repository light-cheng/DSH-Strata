// Which folder in the archive root is a session's.
//
// The folder name is the id without the characters a file name may not have, as
// it has always been. Two ids can come to the same name ("a.b" and "ab"; on a
// disk that ignores case, "Ab" and "ab"). Then the second one gets
// `<name>-<8 hex of the id's hash>`:
//
// - an id that loses nothing (a UUID, `session-<uuid>`) keeps the plain name,
//   unless the folder there can be shown to be another session's;
// - an id that loses characters gets the plain name only when the folder there
//   can be shown to be its own (from 0.5.5 and earlier), else the hashed one.
//
// Whose a folder is: the id in `source.json`; else the ids Strata writes into
// its files, the first line of a text and `session` in a fold record. Raw
// backups carry none. A folder that shows nothing, or more than one id, is read
// (never written, never deleted) under a hashed name too: `olderFolder`.
//
// Cleanups go by folder names. `FolderNames` answers for both names of an id
// and without case, so it can only keep more.

import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { foldersOf, readableDir } from "./aside.js";
import { FOLD_FILE, RAW_FILE, SOURCE_FILE, TEXT_FILE } from "./names.js";

const SESSION_MARK = /^# strata-session (\S+)/;

export function sanitizeSessionKey(key) {
  const safe = String(key || "default").replace(/[^A-Za-z0-9_-]/g, "");
  return safe || "default";
}

const hashedName = (key) => `${sanitizeSessionKey(key)}-${createHash("sha256").update(String(key)).digest("hex").slice(0, 8)}`;

/** Is `name` a folder name this id can have? */
export function isFolderOf(name, key) {
  const lower = String(name).toLowerCase();
  return lower === sanitizeSessionKey(key).toLowerCase() || lower === hashedName(key).toLowerCase();
}

/** Folder names of sessions to keep: every name each id can have, whatever the case. */
export class FolderNames extends Set {
  /** @param {Iterable<string>} [ids] */
  constructor(ids = []) {
    super();
    for (const id of ids) this.addSession(id);
  }

  addSession(id) {
    this.add(sanitizeSessionKey(id).toLowerCase());
    this.add(hashedName(id).toLowerCase());
    return this;
  }

  has(name) {
    return super.has(String(name).toLowerCase());
  }
}

/** The id in a text's first line (without its spaces: shadow.js shadowFileBody), or "". */
export function readSessionMark(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(240);
    const count = readSync(fd, buf, 0, buf.length, 0);
    return SESSION_MARK.exec(buf.subarray(0, count).toString("utf8").split("\n")[0] || "")?.[1] || "";
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Whose is this file of a session folder? undefined: it does not say. */
function fileIsOf(dir, name, key) {
  if (TEXT_FILE.test(name)) {
    const mark = readSessionMark(join(dir, name));
    if (!mark) return undefined;
    if (mark !== String(key).replace(/\s+/g, "")) return false;
    return /\s/.test(key) ? undefined : true; // "a b" and "ab" leave the same mark
  }
  if (FOLD_FILE.test(name)) {
    const session = readJson(join(dir, name))?.session;
    return typeof session === "string" && session ? session === String(key) : undefined;
  }
  return undefined;
}

/**
 * What the files in a folder say about `key`.
 * @returns {{ mine: number, others: number, silent: string[] }} silent: files that do not say
 */
function fileOwners(dir, key) {
  const found = { mine: 0, others: 0, silent: [] };
  for (const name of readdirSync(dir)) {
    if (!TEXT_FILE.test(name) && !FOLD_FILE.test(name) && !RAW_FILE.test(name)) continue;
    const is = fileIsOf(dir, name, key);
    if (is === undefined) found.silent.push(name);
    else found[is ? "mine" : "others"] += 1;
  }
  return found;
}

/** @returns {"mine" | "other" | "unknown"} */
function ownerOf(dir, key) {
  const source = readJson(join(dir, SOURCE_FILE));
  if (typeof source?.sessionId === "string" && source.sessionId) return source.sessionId === String(key) ? "mine" : "other";
  try {
    const { mine, others } = fileOwners(dir, key);
    if (others) return "other";
    if (mine) return "mine";
    // On a disk that ignores case: made for "ab", asked for by "Ab".
    const real = basename(realpathSync.native(dir));
    const plain = sanitizeSessionKey(key);
    if (real !== plain && real.toLowerCase() === plain.toLowerCase()) return "other";
  } catch {}
  return "unknown";
}

function printOf(...paths) {
  return paths.map((path) => {
    try {
      const info = statSync(path);
      return info.isDirectory() ? info.ino : `${info.ino}:${info.size}:${info.mtimeMs}`;
    } catch {
      return "-";
    }
  }).join("|");
}

/** Per root and id: the answer, and what it was based on. @type {Map<string, { dir: string, print: string }>} */
const known = new Map();
/** Hashed folders handed out, and whose they are. @type {Map<string, string>} */
const hashedFolders = new Map();
const KNOWN_MAX = 2000;

/** The archive folder of a session (it need not exist). */
export function sessionDir(root, key) {
  const plain = join(root, sanitizeSessionKey(key));
  const hashed = join(root, hashedName(key));
  const slot = `${root}\0${key}`;
  const print = printOf(plain, join(plain, SOURCE_FILE), hashed);
  const before = known.get(slot);
  if (before?.print === print) return before.dir;
  const dir = choose(plain, hashed, key);
  known.set(slot, { dir, print });
  if (dir === hashed) hashedFolders.set(resolve(hashed), String(key));
  for (const map of [known, hashedFolders]) if (map.size > KNOWN_MAX) map.delete(map.keys().next().value);
  return dir;
}

function choose(plain, hashed, key) {
  if (existsSync(hashed)) return hashed;
  const whole = basename(plain) === String(key || "default");
  // A cleanup may have it aside for the moment (lib/aside.js).
  const there = foldersOf(plain)[0];
  if (!there) return whole && !foldersOf(hashed).length ? plain : hashed;
  const owner = ownerOf(there, key);
  return owner === "mine" || (owner === "unknown" && whole) ? plain : hashed;
}

/**
 * The plain-named folder of a session that has a hashed one, when files of its
 * own may be in it: one from 0.5.5 or earlier that does not say whose it is, or
 * that two sessions wrote to. For reading only.
 * @param {string} dir a session's folder, from sessionDir
 * @returns {{ dir: string, serves: (name: string) => boolean, shows: (name: string) => boolean } | null}
 *   serves: may a file asked for by name be this session's; shows: is it for sure
 */
export function olderFolder(dir) {
  const key = hashedFolders.get(resolve(dir));
  if (key === undefined) return null;
  const old = readableDir(join(dirname(dir), sanitizeSessionKey(key)));
  if (resolve(old) === resolve(dir) || !existsSync(old)) return null;
  try {
    const { mine, others, silent } = fileOwners(old, key);
    const source = readJson(join(old, SOURCE_FILE));
    const claimed = typeof source?.sessionId === "string" && source.sessionId !== key;
    // Nothing of its own, nor anything that may be.
    if (!mine && (!silent.length || (claimed && !source.unproven))) return null;
    return {
      dir: old,
      // A raw backup is asked for by its call id, which no two sessions share.
      serves: (name) => fileIsOf(old, name, key) ?? (RAW_FILE.test(name) || (!others && !claimed)),
      shows: (name) => fileIsOf(old, name, key) === true,
    };
  } catch {
    return null;
  }
}

/** Does a file in the folder name another session? 0.5.5 writes by the plain name, whosever folder that is. */
export function hasOthers(dir, key) {
  return fileOwners(dir, key).others > 0;
}

/**
 * Can every file in a session's folder be shown to be the session's? Texts and
 * folds by the id in them, raw backups by a tool call in the session's log.
 * Nothing in it: nothing of anyone else's.
 * @param {string} dir
 * @param {string} key
 * @param {() => { has: (id: string) => boolean } | undefined} [calls] the tool call ids of the session's log
 */
export function allOwn(dir, key, calls = () => undefined) {
  try {
    const { others, silent } = fileOwners(dir, key);
    if (others) return false;
    if (!silent.length) return true;
    if (!silent.every((name) => RAW_FILE.test(name))) return false;
    const log = calls();
    return !!log && silent.every((name) => {
      const id = readJson(join(dir, `${name}.meta.json`))?.toolCallId;
      return typeof id === "string" && log.has(id);
    });
  } catch {
    return false;
  }
}
