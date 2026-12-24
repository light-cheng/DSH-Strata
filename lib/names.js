// The file names Strata writes in its archive. Rotation (shadow.js), search
// and restore (lib/archive.js) and the one-time scrub (lib/scrub.js) all
// build on these, so they agree on what is Strata's and never touch other
// files in the folder.

const TEXT = String.raw`(?:cut|official|shadow)-\d+-[0-9a-f]{8}`;
const RAW = String.raw`raw-[0-9a-f]{16}`;
const FOLD = String.raw`fold-f\d+\.json`;
const CARDS = String.raw`cards\.json(?:\.held-\d+-[0-9a-f]{8})?`;
/** Flat files from before per-session folders: `<ms>-<8 hex>-<8 hex>.txt` and `<ms>-<8..16 hex>.txt`. */
const LEGACY = String.raw`\d+-[0-9a-f]{8}-[0-9a-f]{8}|\d+-[0-9a-f]{8,16}`;

/** A span's text: an L1 card's cut, an official summary's span, or an older shadow copy. Group 1 is the stem (archive id), group 2 the kind. */
export const TEXT_FILE = new RegExp(String.raw`^((cut|official|shadow)-\d+-[0-9a-f]{8})\.txt$`);
/** An archive id for a span's text (TEXT_FILE without `.txt`). Group 1 is the kind. */
export const TEXT_STEM = new RegExp(String.raw`^(cut|official|shadow)-\d+-[0-9a-f]{8}$`);
/** Official summary spans only. */
export const OFFICIAL_FILE = /^official-\d+-[0-9a-f]{8}\.txt$/;
/** A tool result's raw backup. Group 1 is the stem. */
export const RAW_FILE = new RegExp(`^(${RAW})\\.txt$`);
/** A raw backup's id (RAW_FILE without `.txt`). */
export const RAW_STEM = new RegExp(`^${RAW}$`);
/** An L2 fold record. Group 1 is the fold number. */
export const FOLD_FILE = /^fold-f(\d+)\.json$/;
/** The card list: card id → the seqs and tool call ids it replaced. */
export const CARD_INDEX = "cards.json";
/**
 * Cards that could not get into the card list yet (lib/card-index.js), one
 * file per failed write, never rewritten. Real data, like the list itself.
 */
export const HELD_FILE = /^cards\.json\.held-\d+-[0-9a-f]{8}$/;
/** The card list as it was found broken; at most one per session. */
export const CARD_INDEX_BACKUP = "cards.json.bad";
/** The number of a fold record, 0 for any other file, or a number too large to count on from. */
export function foldNumber(name) {
  const number = Number(FOLD_FILE.exec(name)?.[1] ?? 0);
  return Number.isSafeInteger(number) ? number : 0;
}
/** New names given while a folder is put back into another (lib/aside.js mergeInto), kept in it until all of it is there. */
export const RENAMED_FILE = ".renamed.json";
/** The pid of the DSH process using the archive (lib/owner.js). */
export const OWNER_FILE = "owner";
/** The mark of one process using the archive, beside `owner` (lib/owner.js). Group 1 is its pid. */
export const OWNER_MARK = /^owner\.(\d+)$/;
/** What `owner` said before a newer writer took it, where that cannot be believed or ruled out (lib/owner.js). */
export const OWNER_OLD = /^owner\.old-[0-9a-f]{8}$/;
/** Where DSH keeps the session, and the timer once it is gone (lib/follow.js). */
export const SOURCE_FILE = "source.json";
export const MISSING_FILE = "missing.json";
/** Follow-delete's look numbers, breaks, mass marks and cancellations, in the archive root (lib/follow.js). */
export const STATE_FILE = ".follow-state.json";
/** Files whose text the scrub rewrites: span text, raw backups and fold records. */
export const SCRUB_FILE = new RegExp(`^(?:${TEXT}\\.txt|${RAW}\\.txt|${FOLD})$`);
/** Everything purge deletes in a session folder: span text, raw backups and their checksum records, folds and the card list (with the cards waiting for it). */
export const SESSION_FILE = new RegExp(`^(?:${TEXT}\\.txt|${RAW}\\.txt(?:\\.meta\\.json)?|${FOLD}|${CARDS})$`);
/** Everything rotation counts: SESSION_FILE without checksum records (deleted with their backup), plus legacy flat files. */
export const ROTATION_FILE = new RegExp(`^(?:(?:${TEXT}|${RAW}|${LEGACY})\\.txt|${FOLD}|${CARDS})$`);
/**
 * A temp file of lib/atomic.js, for the files Strata replaces whole: those in a
 * session folder, `.follow-state.json` in the archive root and
 * `.state/settings-*.json`. Group 1 is the target, group 2 the writer's pid.
 */
export const TEMP_FILE = new RegExp(String.raw`^(${RAW}\.txt(?:\.meta\.json)?|${TEXT}\.txt|${FOLD}|${CARDS}|(?:cards|\.follow-state)\.json\.lock|owner|source\.json|missing\.json|\.renamed\.json|\.follow-state\.json|settings-.+\.json)\.tmp-(\d+)-[0-9a-f]{1,8}$`);
/** A session folder a cleanup has taken aside to delete (lib/aside.js). Groups: the cleanup's pid, when (ms), the folder's own name (no session folder's starts with "."). */
export const ASIDE_DIR = /^\.purge-(\d+)-(\d+)-[0-9a-f]{8}\.([^.].*)$/;
/** The write lock of the card index, or in the archive root of `.follow-state.json` (lib/atomic.js withLock); `.stale-<pid>-<hex>` is one being broken. Group 1: the breaker's pid. */
export const CARD_LOCK = `${CARD_INDEX}.lock`;
export const LOCK_FILE = /^(?:cards|\.follow-state)\.json\.lock(?:\.stale-(\d+)-[0-9a-f]{1,16})?$/;
/** Not archive content: temp files, the card index lock and a broken index's backup. Left out of sizes and counts, deleted by purge. */
export const isLeftover = (name) => name === CARD_INDEX_BACKUP || name === RENAMED_FILE || TEMP_FILE.test(name) || LOCK_FILE.test(name);
