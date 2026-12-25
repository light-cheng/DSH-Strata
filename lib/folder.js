// Which folder in the archive root is a session's, and which files in it.
//
// The folder name is the id without the characters a file name may not have, as
// it has always been. DSH makes ids like `session-<uuid>`, but its callers may
// give any (session/create, the SDK's session/query), so two ids can come to
// the same name ("a.b" and "ab"; on a disk that ignores case, "Ab" and "ab").
// Then the second one gets `<name>-<8 hex of the id's hash>`, or more of the
// hash where even that name is another session's:
//
// - an id that loses nothing keeps the plain name, unless the folder there can
//   be shown to be another session's;
// - an id that loses characters gets the plain name only when the folder there
//   can be shown to be its own (from 0.5.5 and earlier), else a hashed one.
//
// Whose a folder is: the id in `source.json`; else the ids in its files. Whose
// a file is: the first line of a text, `session` in a fold record and in a raw
// backup's checksum record. Up to 0.5.5 raw backups did not say, and a text's
// line left out the id's spaces. For those the session's own log decides, when
// DSH has it loaded: the tool call, or the card, is in it or not.
//
// A file that names another session, or that nothing shows to be this one's in
// a folder that may be shared, is not read, listed or purged under this one
// (`filesOf`), and its archive is not followed (`allOwn`, `strayFiles`). A
// plain folder that is not this session's own is read, never written, under
// its hashed name too (`olderFolder`).
//
// Cleanups go by folder names. `FolderNames` answers for every name of an id
// and without case, so it can only keep more.

import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { foldersOf, readableDir } from "./aside.js";
import { ASIDE_DIR, CARD_INDEX, FOLD_FILE, HELD_FILE, RAW_FILE, SOURCE_FILE, TEXT_FILE } from "./names.js";
import { stratumOf } from "./stratum.js";
import { indexToolCalls } from "../plan.js";

const SESSION_MARK = /^# strata-session (\S+)(?: id:([0-9a-f]{16}))?/;
/** Ids DSH makes itself. No other id has the same letters unless someone builds it from this one. */
const MINTED = /^(?:session-|cua-mcp-)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const digest = (key) => createHash("sha256").update(String(key)).digest("hex");

export function sanitizeSessionKey(key) {
  const safe = String(key || "default").replace(/[^A-Za-z0-9_-]/g, "");
  return safe || "default";
}

/** Every folder name an id can have, in the order they are tried after the plain one. */
function namesFor(key) {
  const plain = sanitizeSessionKey(key);
  const hash = digest(key);
  return [plain, ...[8, 16, 64].map((length) => `${plain}-${hash.slice(0, length)}`)];
}

/** Is `name` a folder name this id can have? */
export function isFolderOf(name, key) {
  const lower = String(name).toLowerCase();
  return namesFor(key).some((one) => one.toLowerCase() === lower);
}

/** Folder names of sessions to keep: every name each id can have, whatever the case. */
export class FolderNames extends Set {
  /** @param {Iterable<string>} [ids] */
  constructor(ids = []) {
    super();
    for (const id of ids) this.addSession(id);
  }

  addSession(id) {
    for (const name of namesFor(id)) this.add(name.toLowerCase());
    return this;
  }

  has(name) {
    return super.has(String(name).toLowerCase());
  }
}

// ------------------------------------------------------------------ whose a file is

/** The first line of a text: the id without its spaces, and what tells ids apart that have the same letters. */
export function sessionMark(key) {
  const id = String(key || "default");
  return `# strata-session ${id.replace(/\s+/g, "")}${MINTED.test(id) ? "" : ` id:${digest(id).slice(0, 16)}`}\n`;
}

function markIn(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(1024);
    const count = readSync(fd, buf, 0, buf.length, 0);
    return SESSION_MARK.exec(buf.subarray(0, count).toString("utf8").split("\n")[0] || "");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The id in a text's first line (without its spaces), or "". */
export const readSessionMark = (file) => markIn(file)?.[1] || "";

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Whose is this file? "likely": a text of 0.5.5 or earlier with this id's
 * letters, which an id with spaces may have left too. "unknown": it does not say.
 * `ids`: what the session's log would know it by.
 * @returns {{ is: "mine" | "likely" | "other" | "unknown", id?: string }}
 */
function ownerOfFile(dir, name, key) {
  const text = TEXT_FILE.exec(name);
  if (text) {
    const id = text[1];
    const [, letters, hash] = markIn(join(dir, name)) || [];
    if (!letters) return { is: "unknown", id };
    if (hash) return { is: hash === digest(key).slice(0, 16) ? "mine" : "other", id };
    if (letters !== String(key).replace(/\s+/g, "")) return { is: "other", id };
    return { is: MINTED.test(key) ? "mine" : /\s/.test(key) ? "unknown" : "likely", id };
  }
  const raw = RAW_FILE.test(name) ? readJson(join(dir, `${name}.meta.json`)) : null;
  const session = raw ? raw.session : FOLD_FILE.test(name) ? readJson(join(dir, name))?.session : undefined;
  const id = typeof raw?.toolCallId === "string" ? raw.toolCallId : undefined;
  if (typeof session !== "string" || !session) return { is: "unknown", id };
  return { is: session === String(key) ? "mine" : "other", id };
}

const isOriginal = (name) => TEXT_FILE.test(name) || FOLD_FILE.test(name) || RAW_FILE.test(name);
const isCards = (name) => name === CARD_INDEX || HELD_FILE.test(name);

/** Sessions seen in use, for what is in their logs. @type {Map<string, WeakRef<any>>} */
const sessions = new Map();

/** Remember a session DSH has loaded: its log tells its files from another's. */
export function knowSession(key, session) {
  if (typeof session?.snapshotEvents !== "function" || sessions.get(key)?.deref() === session) return;
  sessions.delete(key);
  sessions.set(key, new WeakRef(session));
  if (sessions.size > KNOWN_MAX) sessions.delete(sessions.keys().next().value);
}

/**
 * The tool call ids and card ids in a session's log; undefined when there is no log to ask.
 * @returns {Set<string> | undefined}
 */
export function idsInLog(session) {
  if (typeof session?.snapshotEvents !== "function") return undefined;
  const events = session.snapshotEvents();
  const ids = new Set(indexToolCalls(events).keys());
  for (const event of events) {
    const { stratum, id } = stratumOf(event);
    if (stratum === "card" && id) ids.add(id);
  }
  return ids;
}

function logOf(key) {
  try {
    return idsInLog(sessions.get(key)?.deref());
  } catch {
    return undefined;
  }
}

/** A folder's files and whose they are, kept while no file is added or removed. @type {Map<string, { print: string, files: Map<string, ReturnType<typeof ownerOfFile>>, others: number }>} */
const looks = new Map();
/** A disk's clock may give two changes this close together the same time. */
const CLOCK_MS = 100;

function lookIn(dir, key) {
  const info = statSync(dir);
  const print = `${info.ino}:${info.mtimeMs}`;
  const slot = `${dir}\0${key}`;
  const before = looks.get(slot);
  if (before?.print === print) return before;
  const look = { print, files: new Map(), others: 0 };
  for (const name of readdirSync(dir)) {
    if (!isOriginal(name)) continue;
    const owner = ownerOfFile(dir, name, key);
    look.files.set(name, owner);
    if (owner.is === "other") look.others += 1;
  }
  looks.delete(slot);
  if (Math.abs(Date.now() - info.mtimeMs) > CLOCK_MS) looks.set(slot, look);
  if (looks.size > 50) looks.delete(looks.keys().next().value);
  return look;
}

// ------------------------------------------------------------------ whose a folder is

/** @returns {"mine" | "other" | "unknown" | "empty"} */
function ownerOf(dir, key) {
  const source = readJson(join(dir, SOURCE_FILE));
  if (typeof source?.sessionId === "string" && source.sessionId) return source.sessionId === String(key) ? "mine" : "other";
  try {
    const { files, others } = lookIn(dir, key);
    if (others) return "other";
    if ([...files.values()].some(({ is }) => is === "mine" || is === "likely")) return "mine";
    // On a disk that ignores case: made for "ab", asked for by "Ab".
    const name = basename(realpathSync.native(dir));
    const real = ASIDE_DIR.exec(name)?.[3] ?? name;
    if (!namesFor(key).includes(real) && isFolderOf(real, key)) return "other";
    // A raw backup being written has no checksum record yet.
    return [...files].some(([file, { id }]) => id !== undefined || !RAW_FILE.test(file)) ? "unknown" : "empty";
  } catch {}
  return "unknown";
}

/** What `choose` goes by, for one folder: with no source record its files, so also when one is added. "" is never the same again. */
function printOf(dir) {
  try {
    const info = statSync(dir);
    try {
      const source = statSync(join(dir, SOURCE_FILE));
      return `${info.ino}:${source.ino}:${source.size}:${source.mtimeMs}`;
    } catch {
      return Math.abs(Date.now() - info.mtimeMs) > CLOCK_MS ? `${info.ino}/${info.mtimeMs}` : "";
    }
  } catch {
    return "-";
  }
}

/** Per root and id: the answer, and what it was based on. @type {Map<string, { dir: string, print: string }>} */
const known = new Map();
/** Folders handed out, and whose they are. @type {Map<string, string>} */
const keys = new Map();
const KNOWN_MAX = 2000;

/** The archive folder of a session (it need not exist). */
export function sessionDir(root, key) {
  const id = String(key || "default");
  const dirs = namesFor(id).map((name) => join(root, name));
  const slot = `${root}\0${id}`;
  const prints = dirs.map(printOf);
  const print = prints.includes("") ? "" : prints.join("|");
  const before = known.get(slot);
  const dir = print && before?.print === print ? before.dir : choose(dirs, id);
  known.set(slot, { dir, print });
  keys.delete(resolve(dir));
  keys.set(resolve(dir), id);
  for (const map of [known, keys]) if (map.size > KNOWN_MAX) map.delete(map.keys().next().value);
  return dir;
}

function choose([plain, ...hashed], key) {
  // A cleanup may have it aside for the moment (lib/aside.js).
  const ownerAt = (dir) => {
    const there = foldersOf(dir)[0];
    return there ? ownerOf(there, key) : "free";
  };
  const free = [];
  for (const dir of hashed) {
    const owner = ownerAt(dir);
    if (owner === "mine" || owner === "empty") return dir;
    // Files that do not say: another id can have this name as its own.
    if (owner === "free") free.push(dir);
  }
  const owner = ownerAt(plain);
  const whole = basename(plain) === key;
  if (owner === "mine" || (whole && owner !== "other")) return plain;
  // None free: the claim says no (lib/follow.js claimSourceFolder), and nothing is written.
  return free[0] ?? hashed.at(-1);
}

/**
 * The files of a folder that are this session's.
 * `serves`: may a file asked for by name be given to it; `shows`: may it be
 * listed unasked.
 * @returns {{ dir: string, own: boolean, serves: (name: string) => boolean, shows: (name: string) => boolean, proves: (name: string) => boolean, others: number }}
 */
function view(dir, key, { own }) {
  const { files, others } = lookIn(dir, key);
  const source = readJson(join(dir, SOURCE_FILE));
  const taken = typeof source?.sessionId === "string" && source.sessionId !== key;
  const shared = others > 0 || taken;
  let log;
  const inLog = (id) => {
    if (id === undefined) return false;
    log ??= logOf(key) ?? new Set();
    return log.has(id);
  };
  const proves = (name) => {
    const file = files.get(name) ?? ownerOfFile(dir, name, key);
    return file.is === "mine" || (file.is !== "other" && inLog(file.id));
  };
  const serves = (name) => {
    const { is, id } = files.get(name) ?? ownerOfFile(dir, name, key);
    if (is === "mine" || is === "likely") return true;
    if (is === "other") return false;
    if (inLog(id)) return true;
    // An id DSH made, in the folder with its name: nobody else's.
    if (own && MINTED.test(key)) return true;
    if (shared) return false;
    return RAW_FILE.test(name) ? own && source?.sessionId === key && !source.unproven : true;
  };
  return { dir, own, serves, shows: own ? serves : (name) => files.get(name)?.is === "likely" || proves(name), proves, others };
}

const nothing = (dir) => ({ dir, own: true, serves: () => false, shows: () => false, proves: () => false, others: 0 });
const everything = (dir) => ({ dir, own: true, serves: () => true, shows: () => true, proves: () => true, others: 0 });

/**
 * The session's own folder, and any of it a cleanup has aside or could not put
 * back whole, with which files in it are the session's.
 * @returns {ReturnType<typeof view>[]} one at least
 */
export function filesOf(dir) {
  const known = keys.get(resolve(dir));
  const there = foldersOf(dir, { all: true });
  return (there.length ? there : [dir]).map((at) => {
    // Not remembered any more: the folder says whose it is.
    const key = known ?? readJson(join(at, SOURCE_FILE))?.sessionId;
    if (typeof key !== "string" || !key) return everything(at);
    try {
      return view(at, key, { own: true });
    } catch (error) {
      return error?.code === "ENOENT" ? everything(at) : nothing(at);
    }
  });
}

/**
 * The plain-named folder of a session that has a hashed one, when files of its
 * own may be in it: one from 0.5.5 or earlier that does not say whose it is, or
 * that two sessions wrote to. For reading only.
 * @param {string} dir a session's folder, from sessionDir
 * @returns {ReturnType<typeof view> & { plain: string } | null} plain: its path when it is not aside
 */
export function olderFolder(dir) {
  const key = keys.get(resolve(dir));
  if (key === undefined) return null;
  const plain = join(dirname(dir), sanitizeSessionKey(key));
  if (resolve(plain) === resolve(dir)) return null;
  const old = readableDir(plain);
  if (!existsSync(old)) return null;
  try {
    const found = view(old, key, { own: false });
    return [...lookIn(old, key).files.keys()].some(found.serves) ? { ...found, plain } : null;
  } catch {
    return null;
  }
}

/**
 * Is there a file of another session in the folder, or one that does not say
 * and came after `since` (ms), when every file was last shown to be the
 * session's? 0.5.5 writes by the plain name, whosever folder that is; only an
 * id DSH made has a name no other comes to.
 */
export function strayFiles(dir, key, since) {
  const { files, others } = lookIn(dir, key);
  if (others || MINTED.test(key)) return others > 0;
  return [...files].some(([name, { is }]) => is !== "mine" && !(statSync(join(dir, name)).mtimeMs <= since));
}

/**
 * Can every file in a session's folder be shown to be the session's: by the id
 * in it, or by the session's log? Nothing in it: nothing of anyone else's.
 * @param {string} dir
 * @param {string} key
 * @param {() => { has: (id: string) => boolean } | undefined} [ids] idsInLog of the session
 */
export function allOwn(dir, key, ids = () => undefined) {
  try {
    const { files, others } = lookIn(dir, key);
    if (others) return false;
    let log;
    const inLog = (id) => typeof id === "string" && (log ??= ids() ?? new Set()).has(id);
    if (![...files.values()].every(({ is, id }) => is === "mine" || inLog(id))) return false;
    // Cards whose text is gone: by the card, or by the calls it replaced.
    return readdirSync(dir).filter(isCards).every((name) => {
      const cards = readJson(join(dir, name));
      return !!cards && typeof cards === "object" && Object.entries(cards).every(([id, card]) => files.has(`${id}.txt`) || inLog(id)
        || (Array.isArray(card?.toolCallIds) && card.toolCallIds.length > 0 && card.toolCallIds.every(inLog)));
    });
  } catch {
    return false;
  }
}
