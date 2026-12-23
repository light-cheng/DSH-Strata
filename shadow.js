import { closeSync, openSync, readSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { deleteFiles } from "./lib/aside.js";
import { ROTATION_FILE } from "./lib/names.js";
import { ownerState, pidAlive } from "./lib/owner.js";

const PLUGIN_NAME = ROTATION_FILE;
const SESSION_MARK = /^# strata-session (\S+)/;
// Fold records and the card list are small and are what search_context,
// decompress and the fold tree read; rotation never deletes them.
const INDEX_NAME = /^(?:fold-f\d+\.json|cards\.json)$/;

export function isPluginShadowName(name) {
  return PLUGIN_NAME.test(name);
}

export function sanitizeSessionKey(key) {
  const safe = String(key || "default").replace(/[^A-Za-z0-9_-]/g, "");
  return safe || "default";
}

export function sessionDir(root, key) {
  return join(root, sanitizeSessionKey(key));
}

export function shadowFileBody(sessionKey, body) {
  const key = String(sessionKey || "default").replace(/\s+/g, "");
  return `# strata-session ${key}\n${body || ""}`;
}

/**
 * Archive size cap in bytes, or 0 for none (the default after 0.5.5: archives
 * are kept, and only the settings page's size warning speaks above 1 GB).
 * STRATA_SHADOW_MAX_BYTES, then STRATA_SHADOW_MAX_MB, win over the settings
 * page's optional cap (`pageMB`), so a user who set either keeps the old
 * rotation. An explicit `0` in either means no cap and still wins (BYTES=0
 * over MB, either over the page). Empty, blank, negative or non-numeric
 * values count as unset.
 */
export function shadowMaxBytes(env = process.env, pageMB = 0) {
  const bytes = envNumber(env.STRATA_SHADOW_MAX_BYTES);
  if (bytes !== undefined) return Math.floor(bytes);
  const mb = envNumber(env.STRATA_SHADOW_MAX_MB);
  if (mb !== undefined) return Math.floor(mb * 1024 * 1024);
  const page = Number(pageMB);
  if (Number.isFinite(page) && page > 0) return Math.floor(page * 1024 * 1024);
  return 0;
}

/** True when STRATA_SHADOW_MAX_BYTES or _MB is set to a usable number (0 included). */
export function envCapSet(env = process.env) {
  return envNumber(env.STRATA_SHADOW_MAX_BYTES) !== undefined || envNumber(env.STRATA_SHADOW_MAX_MB) !== undefined;
}

function envNumber(value) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  const number = Number(text);
  return Number.isFinite(number) && number >= 0 ? number : undefined;
}

function readSessionKey(file) {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(240);
    const count = readSync(fd, buf, 0, buf.length, 0);
    const line = buf.subarray(0, count).toString("utf8").split("\n")[0] || "";
    return SESSION_MARK.exec(line)?.[1] || "";
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

export function listPluginShadows(dir) {
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const files = [];
  for (const name of names) {
    if (!isPluginShadowName(name)) continue;
    const path = resolve(dir, name);
    try {
      const info = statSync(path);
      if (!info.isFile()) continue;
      files.push({
        name,
        path,
        size: info.size,
        mtimeMs: info.mtimeMs,
        sessionKey: readSessionKey(path),
      });
    } catch {}
  }
  return files;
}

function byAge(left, right) {
  return left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name);
}

export function listShadowEntries(dir, alive = pidAlive, now = Date.now()) {
  const entries = [];
  let names = [];
  try {
    names = readdirSync(dir, { withFileTypes: true });
  } catch {
    return entries;
  }
  for (const entry of names) {
    const path = resolve(dir, entry.name);
    if (entry.isFile() && isPluginShadowName(entry.name)) {
      try {
        const info = statSync(path);
        // Flat files from before per-session folders: the first line
        // (`# strata-session X`) is the only owner record; "" = unknown.
        entries.push({
          name: entry.name,
          path,
          size: info.size,
          mtimeMs: info.mtimeMs,
          sessionKey: readSessionKey(path),
          legacy: true,
          live: false,
        });
      } catch {}
      continue;
    }
    // "." names are no sessions: `.state`, and folders a cleanup has aside (lib/aside.js).
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const live = ownerState(path, { alive, now }) !== "free";
    for (const file of listPluginShadows(path)) {
      // The folder decides whose file it is; a text's first line never overrides it.
      entries.push({ ...file, legacy: false, live, sessionKey: entry.name });
    }
  }
  return entries;
}

/**
 * Keep all archives under `cap` by deleting the oldest full-text files of
 * sessions that are not running: legacy flat files first, then ended
 * sessions. Never deleted: the current session's files, files of sessions
 * another process uses (lib/owner.js; asked again right before the delete, with
 * the folder aside, and before each file whether it is open again:
 * lib/aside.js), `protectPath(s)`, and any session's fold
 * records and card list. When only those are left the write goes ahead over
 * the cap (`overCap`), because refusing it would drop the span's only copy.
 * `keepSession(key)` true also keeps a session's files (sessions archived in
 * DSH); for flat legacy files it reads the owner from their first line.
 * `keepUnowned` keeps flat legacy files with no owner line (a cap from the
 * settings page). `keepEnded` keeps every ended session's and legacy file
 * (archive state unknown and not safe to guess), so nothing is deleted and
 * an over-cap write is only flagged. A cap of 0 (no cap) returns at once
 * without scanning. `ok` is false only when a delete failed.
 */
export function rotateShadow({ dir, incomingBytes, protectPath, protectPaths = [], sessionKey, cap, unlink = unlinkSync, alive = pidAlive, keepSession = () => false, keepEnded = false, keepUnowned = false }) {
  if (!(cap > 0)) return { ok: true, deleted: 0, freed: 0, used: 0, cap: 0, oversize: false, overCap: false, failed: false };
  const files = listShadowEntries(dir, alive);
  const protect = new Set([protectPath, ...protectPaths].filter(Boolean).map((path) => resolve(path)));
  const current = sanitizeSessionKey(sessionKey);
  let used = files.reduce((sum, file) => sum + file.size, 0);
  const low = Math.floor(cap * 0.8);
  const oversize = incomingBytes > cap;
  if (!oversize && used + incomingBytes <= cap) {
    return { ok: true, deleted: 0, freed: 0, used, cap, oversize: false, overCap: false, failed: false };
  }
  const legacy = [];
  const dead = [];
  for (const file of files) {
    if (keepEnded) break;
    if (protect.has(file.path)) continue;
    if (INDEX_NAME.test(file.name)) continue;
    if (file.legacy) {
      if (!file.sessionKey) {
        if (!keepUnowned) legacy.push(file);
        continue;
      }
      const owner = sanitizeSessionKey(file.sessionKey);
      if (owner === current || keepSession(owner)) continue;
      legacy.push(file);
      continue;
    }
    if (file.live || file.sessionKey === current || sanitizeSessionKey(file.sessionKey) === current) continue;
    if (keepSession(sanitizeSessionKey(file.sessionKey))) continue;
    dead.push(file);
  }
  legacy.sort(byAge);
  dead.sort(byAge);
  let deleted = 0;
  let freed = 0;
  let failed = false;
  const enough = (bytes) => !oversize && bytes + incomingBytes <= low;
  const count = (file) => {
    used -= file.size;
    freed += file.size;
    deleted += 1;
  };
  for (const file of legacy) {
    if (enough(used)) break;
    try {
      unlink(file.path);
    } catch (error) {
      if (error?.code !== "ENOENT") {
        failed = true;
        break;
      }
    }
    count(file);
  }
  // Oldest first, folder by folder; a session that turns out to be in use (or
  // whose folder cannot be moved) is passed over and the next oldest go instead.
  const inUse = (folder) => ownerState(folder, { alive }) !== "free";
  let left = dead;
  while (!failed && left.length && !enough(used)) {
    const folders = new Map();
    let after = used;
    for (const file of left) {
      if (enough(after)) break;
      after -= file.size;
      const folder = dirname(file.path);
      folders.set(folder, [...(folders.get(folder) || []), file]);
    }
    for (const [folder, picked] of folders) {
      const { state, gone } = deleteFiles(folder, picked, { inUse, unlink });
      for (const file of picked) if (gone.has(file.name)) count(file);
      if (state === "failed") {
        failed = true;
        break;
      }
      left = left.filter((file) => (state === "deleted" ? !picked.includes(file) : dirname(file.path) !== folder));
    }
  }
  const fits = used + incomingBytes <= cap;
  return {
    ok: !failed,
    deleted,
    freed,
    used,
    cap,
    oversize,
    overCap: !fits,
    failed,
  };
}
