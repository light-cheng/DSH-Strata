import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { createWhole, writeFileAtomic } from "./lib/atomic.js";
import { intoFolder, newFileWriter } from "./lib/owner.js";

export const PRUNE_MARKER = "[... tool result middle pruned ...]";

export function contentHash(text) {
  const hash = createHash("sha256");
  hash.update(typeof text === "string" ? Buffer.from(text, "utf8") : text);
  return hash.digest("hex");
}

export function rawName(toolCallId) {
  return `raw-${createHash("sha256").update(String(toolCallId)).digest("hex").slice(0, 16)}.txt`;
}

function readExisting(file, toolCallId) {
  let meta;
  try {
    meta = JSON.parse(readFileSync(`${file}.meta.json`, "utf8"));
  } catch {
    return { ok: false, reason: "missing-meta", toolCallId };
  }
  if (meta?.toolCallId !== toolCallId || typeof meta.sha256 !== "string" || !Number.isInteger(meta.bytes)) {
    return { ok: false, reason: "bad-meta", toolCallId };
  }
  let stored;
  try {
    stored = readFileSync(file);
  } catch {
    return { ok: false, reason: "missing-file", toolCallId };
  }
  if (stored.length !== meta.bytes || contentHash(stored) !== meta.sha256 || stored.includes(PRUNE_MARKER)) {
    return { ok: false, reason: "hash-mismatch", toolCallId };
  }
  return {
    ok: true,
    existed: true,
    path: file,
    bytes: stored.length,
    sha256: meta.sha256,
    toolCallId,
    label: meta.label || "",
  };
}

export function verifiedRaw(record, readFile = readFileSync) {
  const id = record?.toolCallId || "";
  if (!record?.ok || !record.path || !record.sha256 || !id) return { ok: false, toolCallId: id };
  let stored;
  try {
    stored = readFile(record.path);
  } catch {
    return { ok: false, toolCallId: id };
  }
  const bytes = typeof stored === "string" ? Buffer.from(stored, "utf8") : stored;
  const text = typeof stored === "string" ? stored : stored.toString("utf8");
  if (contentHash(bytes) !== record.sha256 || bytes.length !== record.bytes || text.includes(PRUNE_MARKER)) {
    return { ok: false, toolCallId: id };
  }
  return {
    ok: true,
    text,
    toolCallId: id,
    path: record.path,
    sha256: record.sha256,
    bytes: bytes.length,
    label: record.label || "",
  };
}

export function rawExcerptText(surface, record) {
  const checked = record?.ok ? verifiedRaw(record) : null;
  if (checked?.ok) return { text: checked.text, raw: checked };
  const surfaceText = String(surface ?? "");
  const id = record?.toolCallId || "";
  if (record && surfaceText.includes(PRUNE_MARKER)) return { text: "", raw: id ? { ok: false, toolCallId: id } : undefined };
  if (record) return { text: surfaceText, raw: { ok: false, toolCallId: id } };
  return { text: surfaceText, raw: undefined };
}

const inodeOf = (file) => {
  try {
    return statSync(file).ino;
  } catch {
    return 0;
  }
};

/**
 * The checksum record of a backup just written. One that is there already stays
 * when it belongs to the text there (another writer made both, in a folder put
 * in place of ours), and is replaced when it is left from a text long gone.
 * @param {number} written the text's file (newFileWriter)
 */
function writeMeta(file, toolCallId, body, written) {
  const metaPath = `${file}.meta.json`;
  try {
    createWhole(metaPath, body, { fsync: false });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    if (readExisting(file, toolCallId).ok) return;
    if (written && inodeOf(file) !== written) throw error;
    writeFileAtomic(metaPath, body, 0o600, { fsync: false });
  }
  if (written ? inodeOf(file) === written : readExisting(file, toolCallId).ok) return;
  // The folder was swapped in between. Without a text there, it is written again.
  if (!existsSync(file)) throw Object.assign(new Error("the folder was replaced"), { code: "ENOENT" });
  // This record is not of the text there.
  unlinkSync(metaPath);
  throw Object.assign(new Error("another writer's backup is there"), { code: "EEXIST" });
}

/** `session` is the id the backup is kept for (lib/folder.js). `claim` puts this process's pid in the folder, before the write and again whenever the folder had to be made anew (lib/owner.js intoFolder). */
export function captureToolResult({ dir, toolCallId, text, turn, name, pathLabel, session, claim = () => {} }) {
  if (!toolCallId) return { ok: false, reason: "missing-id", toolCallId: "" };
  const body = String(text ?? "");
  const file = join(dir, rawName(toolCallId));
  if (existsSync(file)) return readExisting(file, toolCallId);
  if (body.includes(PRUNE_MARKER)) return { ok: false, reason: "already-pruned", toolCallId };
  try {
    const bytes = Buffer.from(body, "utf8");
    const hash = contentHash(bytes);
    const writeNew = newFileWriter();
    intoFolder(dir, () => {
      const written = writeNew(file, bytes);
      try {
        writeMeta(file, toolCallId, JSON.stringify({
          toolCallId,
          bytes: bytes.length,
          sha256: hash,
          turn: turn ?? null,
          name: name || "",
          label: pathLabel || "",
          session,
        }), written);
      } catch (error) {
        // The folder went (ENOENT): the backup is in the one that was moved, and what is here by now is another writer's.
        try {
          if (error?.code !== "ENOENT" && written && inodeOf(file) === written) unlinkSync(file);
        } catch {}
        throw error;
      }
    }, claim);
    return { ok: true, existed: false, path: file, bytes: bytes.length, sha256: hash, toolCallId, label: pathLabel || "" };
  } catch (error) {
    if (error?.code === "EEXIST" && existsSync(file)) return readExisting(file, toolCallId);
    return { ok: false, reason: "unwritable", toolCallId };
  }
}

export function pointerFor(record, readFile = readFileSync) {
  const id = record?.toolCallId || "";
  if (!id) return "";
  const checked = record?.ok ? verifiedRaw(record, readFile) : null;
  if (!checked?.ok) return `无完整备份 [${id}]`;
  const label = checked.label ? `${checked.label} ` : "";
  return `${label}原文 archive:${basename(checked.path)} sha256:${checked.sha256.slice(0, 12)} ${checked.bytes}字节 [${id}]`;
}

export function restoreToolText(message, record) {
  const id = message?.toolCallId || message?.message?.toolCallId || "";
  if (!id) return message;
  const checked = verifiedRaw(record?.toolCallId ? record : { ...record, toolCallId: id });
  if (!checked.ok) return message;
  return {
    ...message,
    role: message?.role || message?.message?.role || "tool",
    content: checked.text,
    toolCallId: id,
  };
}

export function verifiedIds(records) {
  const ids = new Set();
  for (const record of records || []) {
    if (record?.toolCallId && verifiedRaw(record).ok) ids.add(record.toolCallId);
  }
  return ids;
}

/** The meta record that goes next to a raw backup holding `bytes`. */
export function rawMeta(previous, toolCallId, bytes) {
  return {
    ...(previous && typeof previous === "object" ? previous : {}),
    toolCallId,
    bytes: bytes.length,
    sha256: contentHash(bytes),
  };
}

/**
 * Replace a raw backup that no longer verifies (file missing, meta stale or
 * broken) with `text`, the tool result as it still stands in context. Text
 * that was already pruned is not an original and is refused.
 */
export function repairToolResult({ dir, toolCallId, text, turn, name, pathLabel, session, claim = () => {} }) {
  if (!toolCallId) return { ok: false, reason: "missing-id", toolCallId: "" };
  const body = String(text ?? "");
  if (body.includes(PRUNE_MARKER)) return { ok: false, reason: "already-pruned", toolCallId };
  const file = join(dir, rawName(toolCallId));
  const existing = existsSync(file) ? readExisting(file, toolCallId) : null;
  if (existing?.ok) return existing;
  try {
    const bytes = Buffer.from(body, "utf8");
    const meta = { ...rawMeta(null, toolCallId, bytes), turn: turn ?? null, name: name || "", label: pathLabel || "", session };
    const back = intoFolder(dir, () => {
      // The folder went and is back, with the original: it stays.
      const there = existsSync(file) ? readExisting(file, toolCallId) : null;
      if (there?.ok) return there;
      writeFileAtomic(file, bytes);
      writeFileAtomic(`${file}.meta.json`, JSON.stringify(meta));
      return null;
    }, claim);
    if (back) return back;
    return { ok: true, existed: false, repaired: true, path: file, bytes: bytes.length, sha256: meta.sha256, toolCallId, label: meta.label };
  } catch {
    return { ok: false, reason: "unwritable", toolCallId };
  }
}

/**
 * Guard in front of the host's tool-result pruner. Every tool result in
 * context should have a verified raw backup before its middle is pruned.
 * A missing one is re-made from the context when the text there is still
 * whole (`repair`); one that cannot be re-made is reported (`onMissing`) and
 * the prune runs anyway. Throwing here would stop the host's pressure
 * compaction and overflow recovery, which prune before they summarize, on
 * every step: the session would be stuck while the original is lost anyway.
 * Returns what `prune` returns.
 */
export function runPruneAfterCapture(ids, captured, prune, { repair, onMissing } = {}) {
  const missing = [];
  for (const id of ids || []) {
    if (captured?.has?.(id)) continue;
    let fixed = false;
    try {
      fixed = Boolean(repair?.(id));
    } catch {}
    if (!fixed) missing.push(id);
  }
  if (missing.length > 0) {
    try {
      onMissing?.(missing);
    } catch {}
  }
  return prune();
}
