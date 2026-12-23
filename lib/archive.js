// L3 local archive helpers (design §5). One directory per session:
//   raw-<hash>.txt (+ .meta.json)  tool output captured when tool/result arrives
//   cut-*.txt                      the span an L1 card replaced
//   official-*.txt                 the span an official summary replaced
//   fold-f<N>.json                 an L2 fold: tier, range, summary, children + pointers
//   cards.json                     card id → the seqs / tool call ids it replaced
//   cards.json.bad                 the card index as it was found broken (at most one)
//   cards.json.lock                held while a process rewrites cards.json (lib/atomic.js withLock)
//   owner                          pid of the DSH process using the archive (lib/owner.js)
//   <name>.tmp-<pid>-<hex>         a write that was cut off (lib/atomic.js)
// Next to them, `.purge-<pid>-<ms>-<hex>.<folder>`: a session folder a cleanup
// has taken aside to delete (lib/aside.js).
// Files are 0600, directories 0700. Ids handed to the model are relative
// (file stem), never absolute paths.

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { contentsOf, deleteFolder, foldersOf, printOf, readableDir, recoverAside } from "./aside.js";
import { olderFolder, sessionDir } from "./folder.js";
import { renameRetry, sweepTemps, warnOnce, withLock, writeFileAtomic } from "./atomic.js";
import { CARD_INDEX, CARD_INDEX_BACKUP, FOLD_FILE, isLeftover, OWNER_MARK, RAW_FILE, RAW_STEM, SESSION_FILE, TEXT_FILE, TEXT_STEM } from "./names.js";
import { intoFolder, keptForOldOwner, newFileWriter, ownerState, pidAlive, sweepOwnerMarks } from "./owner.js";
import { stratumOf } from "./stratum.js";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { contentHash, PRUNE_MARKER, rawName } from "../raw.js";

/**
 * A path as text for the model or the user: always "/" separators, on every
 * platform. Reading and writing files keeps the native path.
 * @param {string} path
 * @param {string} [separator] - the native separator (tests pass "\\")
 */
export function slashPath(path, separator = sep) {
  const text = String(path ?? "");
  return separator === "/" ? text : text.split(separator).join("/");
}

const SESSION_HEADER = /^# strata-session \S*\n/;

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {}
}

export function foldFile(dir, id) {
  return join(dir, `fold-${id}.json`);
}

/** Highest fold number already archived for this session, a folder a cleanup has aside included. */
export function lastFoldNumber(dir) {
  let max = 0;
  const old = olderFolder(dir)?.dir;
  for (const folder of [...foldersOf(dir, { all: true }), ...(old ? [old] : [])]) {
    try {
      for (const name of readdirSync(folder)) max = Math.max(max, Number(FOLD_FILE.exec(name)?.[1] ?? 0));
    } catch {}
  }
  return max;
}

/**
 * Write a fold record. Refuses to overwrite an existing fold.
 * @returns {string} the file path.
 */
export function writeFold(dir, record) {
  const file = foldFile(dir, record.id);
  const writeNew = newFileWriter();
  intoFolder(dir, () => {
    ensureDir(dir);
    writeNew(file, JSON.stringify(record, null, 2));
    chmodSync(file, 0o600);
  });
  if (!existsSync(file)) throw new Error(`strata: fold ${record.id} was not archived`);
  return file;
}

export function readFold(dir, id) {
  const read = (from) => {
    try {
      return JSON.parse(readFileSync(foldFile(from, id), "utf8"));
    } catch {
      return null;
    }
  };
  const record = read(readableDir(dir));
  if (record) return record;
  const old = olderFolder(dir);
  return old?.serves(`fold-${id}.json`) ? read(old.dir) : null;
}

function stripHeader(text) {
  return String(text).replace(SESSION_HEADER, "");
}

/**
 * Resolve an archive id to stored text. Accepts cut-/official-/shadow- stems,
 * raw-<hash> stems and plain tool call ids.
 * @returns {{ ok: true, kind: string, id: string, text: string, label?: string } | { ok: false, reason: string }}
 */
export function readArchiveText(dir, id) {
  const ref = String(id || "").trim().replace(/\.txt$/, "");
  if (!ref || ref.includes("/") || ref.includes("\\") || ref.includes("..")) return { ok: false, reason: "invalid archive id" };
  const found = textIn(readableDir(dir), ref);
  if (found.ok) return found;
  const old = olderFolder(dir);
  const stem = TEXT_STEM.test(ref) || RAW_STEM.test(ref) ? ref : rawName(ref).replace(/\.txt$/, "");
  const older = old?.serves(`${stem}.txt`) ? textIn(old.dir, ref) : found;
  return older.ok ? older : found;
}

function textIn(dir, ref) {
  const textMatch = TEXT_STEM.exec(ref);
  if (textMatch) {
    try {
      return { ok: true, kind: textMatch[1], id: ref, text: stripHeader(readFileSync(join(dir, `${ref}.txt`), "utf8")) };
    } catch {
      return { ok: false, reason: `archive entry ${ref} is missing (it may have been rotated out)` };
    }
  }
  const rawStem = RAW_STEM.test(ref) ? ref : rawName(ref).replace(/\.txt$/, "");
  const file = join(dir, `${rawStem}.txt`);
  if (!existsSync(file)) return { ok: false, reason: `no archived tool output for ${ref}` };
  let meta = null;
  try {
    meta = JSON.parse(readFileSync(`${file}.meta.json`, "utf8"));
  } catch {}
  if (!meta || typeof meta.sha256 !== "string" || !Number.isInteger(meta.bytes)) return { ok: false, reason: `archived tool output for ${ref} has no checksum record` };
  let stored;
  try {
    stored = readFileSync(file);
  } catch {
    return { ok: false, reason: `archived tool output for ${ref} is unreadable` };
  }
  // Same check as raw.js verifiedRaw: a backup that does not match its checksum is not the original.
  const text = stored.toString("utf8");
  if (stored.length !== meta.bytes || contentHash(stored) !== meta.sha256 || text.includes(PRUNE_MARKER)) {
    return { ok: false, reason: `archived tool output for ${ref} does not match its checksum` };
  }
  return { ok: true, kind: "raw", id: meta.toolCallId || ref, text, label: meta.label || meta.name || "" };
}

/**
 * The searchable files of a session archive, from directory entries and stat
 * alone (no file is read). `sig` changes when a file is rewritten.
 * @returns {{ name: string, path: string, sig: string, mtimeMs: number }[]}
 */
export function listDocumentFiles(dir) {
  const files = [];
  const seen = new Set();
  const add = (from, wanted = () => true) => {
    let names = [];
    try {
      names = readdirSync(from);
    } catch {}
    for (const name of names) {
      if (seen.has(name) || (!FOLD_FILE.test(name) && !TEXT_FILE.test(name) && !RAW_FILE.test(name)) || !wanted(name)) continue;
      const path = join(from, name);
      try {
        const info = statSync(path);
        if (!info.isFile()) continue;
        files.push({ name, path, sig: `${info.size}:${info.mtimeMs}:${info.ino}`, mtimeMs: info.mtimeMs });
        seen.add(name);
      } catch {}
    }
  };
  add(readableDir(dir));
  // Nobody asked for these by name: only what is this session's for sure.
  const old = olderFolder(dir);
  if (old) add(old.dir, old.shows);
  return files;
}

/**
 * Read one file that listDocumentFiles returned as a search document.
 * @returns {{ id: string, kind: string, tier?: number, text: string, label: string, mtimeMs: number } | null}
 */
export function readDocumentFile(dir, file) {
  const { name, path, mtimeMs } = file;
  const fold = FOLD_FILE.exec(name);
  if (fold) {
    const record = readFold(dir, `f${fold[1]}`);
    if (!record) return null;
    return { id: record.id, kind: "fold", tier: record.tier || 1, text: `${record.topic || ""}\n${record.summary || ""}`, label: record.topic || "", mtimeMs };
  }
  const text = TEXT_FILE.exec(name);
  if (text) {
    try {
      return { id: text[1], kind: text[1].split("-")[0] === "cut" ? "card" : "full", text: stripHeader(readFileSync(path, "utf8")), label: "", mtimeMs };
    } catch {
      return null;
    }
  }
  const raw = RAW_FILE.exec(name);
  if (raw) {
    let meta = {};
    try {
      meta = JSON.parse(readFileSync(`${path}.meta.json`, "utf8"));
    } catch {}
    try {
      return { id: meta.toolCallId || raw[1], kind: "raw", text: readFileSync(path, "utf8"), label: meta.label || meta.name || "", mtimeMs };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Every searchable document in a session archive.
 * @returns {{ id: string, kind: string, text: string, label: string, mtimeMs: number }[]}
 */
export function listDocuments(dir) {
  return listDocumentFiles(dir).map((file) => readDocumentFile(dir, file)).filter(Boolean);
}

/** Bytes used by one session archive (temp files and an index backup left out). */
export function archiveBytes(dir) {
  let total = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (isLeftover(name)) continue;
      try {
        total += statSync(join(dir, name)).size;
      } catch {}
    }
  } catch {}
  return total;
}

const PURGEABLE = SESSION_FILE;

/** Delete a session's temp files and index backup, and forget entries held for its index. */
function dropLeftovers(dir) {
  forgetHeld(resolve(dir));
  try {
    for (const name of readdirSync(dir).filter(isLeftover)) {
      try {
        unlinkSync(join(dir, name));
      } catch {}
    }
  } catch {}
}

/**
 * Delete this plugin's archive files in one session directory (never other
 * files), its leftovers first. `failed` counts archive files that could not be
 * removed (or a folder that could not be read), so callers never report a
 * partial purge as done; a leftover that stays is not one of them.
 */
export function purgeArchive(dir) {
  dropLeftovers(dir);
  let files = 0;
  let bytes = 0;
  let failed = 0;
  let names = [];
  try {
    names = readdirSync(dir);
  } catch (error) {
    return { files, bytes, failed: error?.code === "ENOENT" ? 0 : 1 };
  }
  for (const name of names) {
    if (!PURGEABLE.test(name)) continue;
    const path = join(dir, name);
    try {
      const size = statSync(path).size;
      unlinkSync(path);
      files += 1;
      bytes += size;
    } catch (error) {
      if (error?.code !== "ENOENT") failed += 1;
    }
  }
  return { files, bytes, failed };
}

/** Archive pointer for a child: file name relative to the session dir + sha256 prefix. */
export function pointerOf(dir, name) {
  try {
    const old = existsSync(join(dir, name)) ? null : olderFolder(dir);
    const bytes = readFileSync(join(old?.serves(name) ? old.dir : dir, name));
    return { file: name, sha256: createHash("sha256").update(bytes).digest("hex").slice(0, 16), bytes: bytes.length };
  } catch {
    return { file: name, missing: true };
  }
}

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

/** Forget what is held for `key`, and its retry. */
function forgetHeld(key) {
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
    withLock(join(dir, CARD_INDEX), () => writeCardIndex(dir, held, { logger }));
  } catch (error) {
    return error?.code || "EIO";
  }
  if (heldCards.get(key) === held) forgetHeld(key);
  return true;
}
/** Failures that may clear by themselves within the exit budget: another writer holds the lock, or wrote over us. */
const BUSY = new Set(["ELOCKED", "ECHANGED"]);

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
      // A lock still busy is tried again until the budget runs out; any other failure is final.
      const end = Date.now() + EXIT_FLUSH_MS;
      let pending = [...heldCards.keys()];
      while (pending.length && Date.now() < end) {
        pending = pending.filter((held) => Date.now() < end && BUSY.has(flushHeld(held, logger)));
      }
    });
  }
}

/** @returns {{ state: "ok" | "missing" | "broken" | "unreadable", index: Record<string, any>, code?: string }} */
function loadCardIndex(dir) {
  let text;
  try {
    text = readFileSync(join(dir, CARD_INDEX), "utf8");
  } catch (error) {
    return { state: error?.code === "ENOENT" ? "missing" : "unreadable", index: {}, code: error?.code };
  }
  try {
    const index = JSON.parse(text);
    if (index && typeof index === "object" && !Array.isArray(index)) return { state: "ok", index };
  } catch {}
  return { state: "broken", index: {} };
}

/** Card id → the seqs / tool call ids it replaced; what can be read now, for lookups only (never write it back). */
export function readCardIndex(dir) {
  const old = olderFolder(dir);
  const older = old ? Object.entries(loadCardIndex(old.dir).index).filter(([id]) => old.shows(`${id}.txt`)) : [];
  return { ...Object.fromEntries(older), ...loadCardIndex(readableDir(dir)).index, ...heldCards.get(resolve(dir)) };
}

/** Keep a broken index under CARD_INDEX_BACKUP (one per session; an empty file does not replace an earlier backup). */
function backUpCardIndex(dir) {
  const file = join(dir, CARD_INDEX);
  const backup = join(dir, CARD_INDEX_BACKUP);
  if (statSync(file).size === 0 && existsSync(backup)) return;
  renameRetry(file, backup);
}

/**
 * The card index as the session's own log has it: each card's checkpoint
 * directly follows the price event (compaction/prune, or compaction/summary in
 * older logs) that lists the seqs it replaced.
 * @param {any} session
 * @returns {Record<string, { seqs: number[], toolCallIds: string[] }>}
 */
export function cardIndexFromLog(session) {
  const index = {};
  let previous = null;
  for (const event of session?.snapshotEvents?.() || []) {
    const { stratum, id } = stratumOf(event);
    const seqs = previous?.type === "compaction/prune" || previous?.type === "compaction/summary" ? previous.data?.shadowedSeqs : null;
    if (stratum === "card" && id && Array.isArray(seqs)) {
      index[id] = { seqs: [...seqs], toolCallIds: seqs.map((seq) => session.eventAt?.(seq)?.data?.message?.toolCallId).filter(Boolean) };
    }
    previous = event;
  }
  return index;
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
    lockedWrite(dir, () => writeCardIndex(dir, held, { rebuild: logged ? () => logged : rebuild, logger, logged }));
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
    lockedWrite(dir, () => writeCardIndex(dir, entries, { logger, keepExisting: true }), () => {}); // for a cleanup, which does not use the session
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
 */
function writeCardIndex(dir, held, { rebuild, logger, logged = null, keepExisting = false }) {
  const file = join(dir, CARD_INDEX);
  let { state, index, code } = loadCardIndex(dir);
  if (state === "unreadable") throw Object.assign(new Error("cards.json cannot be read"), { code });
  if (state === "broken") backUpCardIndex(dir);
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
    writeFileAtomic(file, JSON.stringify(keepExisting ? { ...held, ...index } : { ...index, ...held }));
    const after = loadCardIndex(dir);
    // Broken or unreadable now: someone else is at it; the next write deals with it.
    if (after.state !== "ok") throw Object.assign(new Error("cards.json changed while it was written"), { code: after.code || "ECHANGED" });
    if (Object.keys(held).every((id) => after.index[id])) return;
    if (round + 1 >= INDEX_REWRITES) throw Object.assign(new Error("cards.json was written over by another process"), { code: "ECHANGED" });
    index = after.index;
  }
}

/** Every fold record in a session directory. */
export function listFolds(dir) {
  return listDocumentFiles(dir).flatMap(({ name }) => {
    const match = FOLD_FILE.exec(name);
    const record = match ? readFold(dir, `f${match[1]}`) : null;
    return record ? [record] : [];
  });
}

// ------------------------------------------------------------------ all sessions

/**
 * Archive root for these settings: settings.archiveDir (STRATA_SHADOW_DIR or
 * the settings page, "~" expanded), else <DSH_HOME>/strata.
 * @param {{ archiveDir?: string }} settings
 */
export function archiveRootFor(settings, env = process.env) {
  const configured = String(settings?.archiveDir || "").trim();
  if (configured) {
    const expanded = configured === "~" ? homedir() : configured.startsWith("~/") || configured.startsWith("~\\") ? join(homedir(), configured.slice(2)) : configured;
    return isAbsolute(expanded) ? expanded : resolve(expanded);
  }
  return join(env.DSH_HOME || join(homedir(), ".dsh"), "strata");
}

/**
 * One row per session directory under the archive root. `liveElsewhere`: in use
 * by another process, or by one that cannot be told (lib/owner.js). `print`
 * changes with any file in the folder (purgeSessions). `oldOwner`: kept only
 * because of what 0.5.5 or earlier left in `owner`. `byHand`: lib/owner.js.
 * @returns {{ key: string, dir: string, bytes: number, files: number, newest: number, liveElsewhere: boolean, ownedHere: boolean, oldOwner: boolean, print: string }[]}
 */
export function listSessionArchives(root, { now = Date.now(), byHand = false } = {}) {
  let entries = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const rows = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = join(root, entry.name);
    let bytes = 0;
    let files = 0;
    let newest = 0;
    let contents;
    try {
      contents = contentsOf(dir);
    } catch {
      continue;
    }
    for (const { name, size, mtimeMs, file } of contents) {
      if (!file) continue;
      newest = Math.max(newest, mtimeMs);
      if (isLeftover(name) || OWNER_MARK.test(name)) continue;
      bytes += size;
      files += 1;
    }
    const state = ownerState(dir, { now, byHand });
    // This process: open or not is for the caller to say (`open`, `keepOwnedHere`).
    rows.push({ key: entry.name, dir, bytes, files, newest, liveElsewhere: state === "elsewhere" || state === "uncertain", ownedHere: state === "here", oldOwner: state === "uncertain" && keptForOldOwner(dir, { now, byHand }), print: printOf(contents) });
  }
  return rows;
}

/** Bytes and session count of every archive under the root. */
export function archiveTotals(root) {
  const rows = listSessionArchives(root);
  return { sessions: rows.length, bytes: rows.reduce((sum, row) => sum + row.bytes, 0) };
}

/**
 * Archives of ended sessions: not open in this process (`open`, sanitized
 * session keys), not used by another DSH process, and (with
 * `olderThanMs`) untouched for that long. A caller that cannot list this
 * process's open sessions passes `keepOwnedHere`, so a session that has only
 * been idle in this process is never taken for ended.
 */
export function endedArchives(root, { open = new Set(), olderThanMs = 0, now = Date.now(), keepOwnedHere = false, byHand = false } = {}) {
  return listSessionArchives(root, { now, byHand }).filter((row) => !open.has(row.key) && !row.liveElsewhere && !(keepOwnedHere && row.ownedHere) && (olderThanMs <= 0 || now - row.newest >= olderThanMs));
}

/**
 * Delete the plugin's files in each listed session directory, then the
 * directory if it is empty (lib/aside.js deleteFolder). An archive another
 * process uses, or that changed since it was listed (`print`), is left as it
 * is and counts in `kept`; so does one `confirm` says no to. A folder whose
 * archive files could not all be removed keeps its owner, source.json and
 * missing.json (lib/follow.js) so it can be retried, and counts in
 * `incomplete`, not `sessions`.
 * @param {{ dir: string, print?: string }[]} rows
 * @param {{ confirm?: () => boolean, byHand?: boolean }} [options]
 */
export function purgeSessions(rows, { confirm, byHand } = {}) {
  const total = { sessions: 0, files: 0, bytes: 0, incomplete: 0, kept: 0 };
  for (const row of rows) {
    const { state, files, bytes } = deleteFolder(row.dir, { print: row.print, confirm, byHand });
    total.files += files;
    total.bytes += bytes;
    if (state === "incomplete") total.incomplete += 1;
    else if (state === "kept") total.kept += 1;
    else {
      forgetHeld(resolve(row.dir));
      if (files > 0) total.sessions += 1;
    }
  }
  return total;
}

/** Is this one of the plugin's archive files (what purgeArchive removes)? */
export function isArchiveFile(name) {
  return PURGEABLE.test(name);
}

/** Remove temp files (lib/atomic.js) and marks (lib/owner.js) of exited processes from the archive root and every session folder. */
export function sweepArchiveTemps(root, now = Date.now()) {
  const options = { alive: pidAlive, now };
  sweepTemps(root, options);
  for (const row of listSessionArchives(root)) {
    sweepTemps(row.dir, options);
    sweepOwnerMarks(row.dir);
  }
}

export { ownerState, recoverAside };

// ------------------------------------------------------------------ read-only archive service helpers

export const ARCHIVE_SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
export const FOLD_STEM = /^f\d{1,9}$/;
export const TOOL_CALL_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const ARCHIVE_REF_PREFIX = "strata://archive/";
const DEFAULT_READ_MAX_CHARS = 12000;
const MIN_READ_MAX_CHARS = 200;
const MAX_READ_MAX_CHARS = 48000;

/** Validate a DSH session id before resolving an archive directory. */
export function isValidSessionId(sessionId) {
  return typeof sessionId === "string" && ARCHIVE_SESSION_ID.test(sessionId) && !sessionId.includes("..");
}

/** Validate a Strata archive id (fold fN, cut/official/shadow stem, raw stem, or safe toolCallId). */
export function isValidArchiveId(archiveId) {
  if (typeof archiveId !== "string" || !archiveId || archiveId.includes("..") || archiveId.includes("/") || archiveId.includes("\\") || archiveId.includes("%")) {
    return false;
  }
  return FOLD_STEM.test(archiveId) || TEXT_STEM.test(archiveId) || RAW_STEM.test(archiveId) || TOOL_CALL_ID.test(archiveId);
}

/** Build a logical archive link with per-segment URI encoding. */
export function formatArchiveRef(sessionId, archiveId) {
  if (!isValidSessionId(sessionId) || !isValidArchiveId(archiveId)) return "";
  return `${ARCHIVE_REF_PREFIX}${encodeURIComponent(sessionId)}/${encodeURIComponent(archiveId)}`;
}

/** Parse and decode a `strata://archive/<encSession>/<encArchive>` ref, returning null when invalid. */
export function parseArchiveRef(ref) {
  if (typeof ref !== "string" || !ref.startsWith(ARCHIVE_REF_PREFIX)) return null;
  const rest = ref.slice(ARCHIVE_REF_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || rest.indexOf("/", slash + 1) >= 0) return null;
  let sessionId;
  let archiveId;
  try {
    sessionId = decodeURIComponent(rest.slice(0, slash));
    archiveId = decodeURIComponent(rest.slice(slash + 1));
  } catch {
    return null;
  }
  if (!isValidSessionId(sessionId) || !isValidArchiveId(archiveId)) return null;
  return { sessionId, archiveId };
}

/** Resolve a session's archive directory safely inside `root`, or return null if invalid. */
export function resolveSafeSessionDir(root, sessionId) {
  if (typeof root !== "string" || !root || !isValidSessionId(sessionId)) return null;
  const base = resolve(root);
  const candidate = resolve(sessionDir(base, sessionId));
  return dirname(candidate) === base ? candidate : null;
}

/** Redact local home/temp paths and common secret shapes from archive text before returning it to siblings. */
export function redactArchiveText(input) {
  let text = String(input ?? "");
  if (!text) return "";
  const home = homedir();
  if (home && home.length > 1) {
    text = text.split(home).join("<home>");
    const slashHome = slashPath(home);
    if (slashHome !== home) text = text.split(slashHome).join("<home>");
  }
  text = text
    .replace(/[A-Za-z]:[\\/]Users[\\/][A-Za-z0-9._-]+(?=[\\/]|\\b)/g, "<home>")
    .replace(/\/Users\/[A-Za-z0-9._-]+(?=\/|\b)/g, "<home>")
    .replace(/\/home\/[A-Za-z0-9._-]+(?=\/|\b)/g, "<home>")
    .replace(/(?:\/private)?\/var\/folders\/[^\s"'`)\]]+/g, "<tmp>")
    .replace(/(?:\/private)?\/tmp\/[A-Za-z0-9._/-]+/g, "<tmp>")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi, "$1[redacted]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{12,}|npm_[A-Za-z0-9]{8,}|hf_[A-Za-z0-9]{8,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|(?:sk|pk|glpat|xox[baprs])-[A-Za-z0-9_-]{8,})\b/g, "[redacted]")
    .replace(/\b([A-Za-z0-9_]*?(?:token|api[_-]?key|secret|password|passwd))\s*([=:])\s*(["']?)([^\s"';,]{6,})\3/gi, "$1$2$3[redacted]$3");
  return text;
}

function clampMaxChars(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_READ_MAX_CHARS;
  return Math.max(MIN_READ_MAX_CHARS, Math.min(MAX_READ_MAX_CHARS, Math.floor(n)));
}

function clipArchiveText(text, maxChars) {
  const clean = redactArchiveText(text);
  const limit = clampMaxChars(maxChars);
  if (clean.length <= limit) return { text: clean, truncated: false, totalChars: clean.length };
  return { text: `${clean.slice(0, limit)}\n… [truncated]`, truncated: true, totalChars: clean.length };
}

function inferArchiveKind(id) {
  if (FOLD_STEM.test(id)) return "fold";
  const match = TEXT_STEM.exec(id);
  if (match) return match[1] === "cut" ? "card" : match[1];
  return "raw";
}

function foldMatchesArchiveId(fold, id) {
  if (!fold || typeof fold !== "object") return false;
  if ((fold.cards || []).some((card) => card?.id === id)) return true;
  if ((fold.tools || []).some((tool) => tool?.toolCallId === id || rawName(tool?.toolCallId || "").replace(/\.txt$/, "") === id)) return true;
  if ((fold.children || []).some((child) => child?.id === id || (child?.pointer?.file && child.pointer.file.replace(/\.txt$/, "") === id))) return true;
  if ((fold.nodes || []).some((node) => node?.id === id || node?.toolCallId === id || (node?.toolCallId && rawName(node.toolCallId).replace(/\.txt$/, "") === id))) return true;
  return false;
}

function findMatchingFold(dir, id) {
  const folds = listFolds(dir).sort((a, b) => (a.tier || 1) - (b.tier || 1));
  return folds.find((fold) => foldMatchesArchiveId(fold, id)) || null;
}

function cardIndexMentions(dir, id) {
  const index = readCardIndex(dir);
  if (Object.prototype.hasOwnProperty.call(index, id)) return true;
  return Object.values(index).some((entry) => (entry?.toolCallIds || []).some((tid) => tid === id || rawName(tid).replace(/\.txt$/, "") === id));
}

function foldHasRotatedChildren(dir, fold, seen = new Set()) {
  if (!fold || seen.has(fold.id)) return false;
  seen.add(fold.id);
  for (const child of fold.children || []) {
    if (child.kind === "fold" && child.id) {
      const sub = readFold(dir, child.id);
      if (!sub || foldHasRotatedChildren(dir, sub, seen)) return true;
    } else if (child.kind === "card" && child.id) {
      if (!readArchiveText(dir, child.id).ok) return true;
    } else if ((child.role === "tool" || child.kind === "raw") && child.id && !/^s\d+$/.test(child.id)) {
      if (!readArchiveText(dir, child.id).ok) return true;
    }
  }
  for (const tool of fold.tools || []) {
    if (tool?.toolCallId && !readArchiveText(dir, tool.toolCallId).ok) return true;
  }
  return false;
}

function formatFoldText(fold, partial) {
  const parts = [];
  if (fold.topic) parts.push(`Topic: ${fold.topic}`);
  if (fold.summary) parts.push(fold.summary);
  if (partial) parts.push("[Note: 部分下级原文已超出上限被轮换清理，以上为折叠摘要与保留内容]");
  const nodeLines = (fold.nodes || []).map((node) => {
    const head = `[${node.ref || node.role || "node"}${node.id ? ` ${node.id}` : ""}]`;
    return `${head} ${node.text || ""}`.trim();
  }).filter(Boolean);
  if (nodeLines.length) parts.push(nodeLines.join("\n\n"));
  return parts.join("\n\n");
}

function findRotatedRecord(dir, archiveId) {
  const fold = findMatchingFold(dir, archiveId);
  if (fold) return { rotated: true, fold };
  if (cardIndexMentions(dir, archiveId) || (TEXT_STEM.test(archiveId) && archiveId.startsWith("official-") && listFolds(dir).length > 0)) {
    return { rotated: true, fold: null };
  }
  return { rotated: false, fold: null };
}

/** Is there anything on disk to read for this session folder? */
export const hasFolder = (dir) => foldersOf(dir).length > 0 || !!olderFolder(dir);

/** Check whether an archive item exists in a resolved session directory. */
export function existsArchiveEntry(dir, archiveId) {
  if (!dir || !isValidArchiveId(archiveId) || !hasFolder(dir)) return { ok: false, status: "missing" };
  if (FOLD_STEM.test(archiveId)) {
    return readFold(dir, archiveId) ? { ok: true, status: "available" } : { ok: false, status: "missing" };
  }
  if (readArchiveText(dir, archiveId).ok) return { ok: true, status: "available" };
  return findRotatedRecord(dir, archiveId).rotated ? { ok: false, status: "rotated" } : { ok: false, status: "missing" };
}

/** Read and redact an archive item from a resolved session directory (never returns disk paths or exit codes). */
export function readArchiveEntry(dir, sessionId, archiveId, { maxChars = DEFAULT_READ_MAX_CHARS } = {}) {
  if (!isValidSessionId(sessionId) || !isValidArchiveId(archiveId) || !dir || !hasFolder(dir)) {
    return { ok: false, status: "missing", id: String(archiveId || ""), sessionId: String(sessionId || ""), reason: "存档已被清理或不在本机" };
  }
  if (FOLD_STEM.test(archiveId)) {
    const fold = readFold(dir, archiveId);
    if (!fold) {
      return { ok: false, status: "missing", id: archiveId, sessionId, reason: "存档已被清理或不在本机" };
    }
    const partial = foldHasRotatedChildren(dir, fold);
    const clipped = clipArchiveText(formatFoldText(fold, partial), maxChars);
    return {
      ok: true,
      status: "available",
      kind: "fold",
      id: fold.id,
      sessionId,
      tier: fold.tier || 1,
      label: redactArchiveText(fold.topic || fold.id),
      topic: redactArchiveText(fold.topic || ""),
      summary: redactArchiveText(fold.summary || ""),
      range: fold.range || "",
      createdAt: fold.createdAt || null,
      auto: fold.auto === true,
      partial,
      text: clipped.text,
      truncated: clipped.truncated,
      totalChars: clipped.totalChars,
    };
  }
  const found = readArchiveText(dir, archiveId);
  if (found.ok) {
    const clipped = clipArchiveText(found.text, maxChars);
    return {
      ok: true,
      status: "available",
      kind: found.kind === "cut" ? "card" : found.kind,
      id: found.id,
      sessionId,
      label: redactArchiveText(found.label || ""),
      text: clipped.text,
      truncated: clipped.truncated,
      totalChars: clipped.totalChars,
    };
  }
  const rotated = findRotatedRecord(dir, archiveId);
  if (rotated.rotated) {
    return {
      ok: false,
      status: "rotated",
      kind: inferArchiveKind(archiveId),
      id: archiveId,
      sessionId,
      foldId: rotated.fold?.id || null,
      topic: redactArchiveText(rotated.fold?.topic || ""),
      summary: redactArchiveText(rotated.fold?.summary || ""),
      reason: "原文已超出容量上限被轮换清理，折叠摘要仍在",
    };
  }
  return { ok: false, status: "missing", id: archiveId, sessionId, reason: "存档已被清理或不在本机" };
}
