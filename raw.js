import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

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

export function captureToolResult({ dir, toolCallId, text, turn, name, pathLabel }) {
  if (!toolCallId) return { ok: false, reason: "missing-id", toolCallId: "" };
  const body = String(text ?? "");
  const file = join(dir, rawName(toolCallId));
  if (existsSync(file)) return readExisting(file, toolCallId);
  if (body.includes(PRUNE_MARKER)) return { ok: false, reason: "already-pruned", toolCallId };
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const bytes = Buffer.from(body, "utf8");
    const hash = contentHash(bytes);
    const metaPath = `${file}.meta.json`;
    writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
    try {
      writeFileSync(metaPath, JSON.stringify({
        toolCallId,
        bytes: bytes.length,
        sha256: hash,
        turn: turn ?? null,
        name: name || "",
        label: pathLabel || "",
      }), { mode: 0o600 });
    } catch (error) {
      try {
        unlinkSync(file);
      } catch {}
      throw error;
    }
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

/**
 * Write `body` to `file` through a temp file: fsync, then rename. A failed
 * rename removes the temp file, so nothing is left behind (Windows can refuse
 * a rename while another process holds the target).
 */
export function writeFileAtomic(file, body, mode = 0o600) {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 10)}`;
  try {
    const fd = openSync(tmp, "w", mode);
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw error;
  }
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
export function repairToolResult({ dir, toolCallId, text, turn, name, pathLabel }) {
  if (!toolCallId) return { ok: false, reason: "missing-id", toolCallId: "" };
  const body = String(text ?? "");
  if (body.includes(PRUNE_MARKER)) return { ok: false, reason: "already-pruned", toolCallId };
  const file = join(dir, rawName(toolCallId));
  const existing = existsSync(file) ? readExisting(file, toolCallId) : null;
  if (existing?.ok) return existing;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const bytes = Buffer.from(body, "utf8");
    const meta = { ...rawMeta(null, toolCallId, bytes), turn: turn ?? null, name: name || "", label: pathLabel || "" };
    writeFileAtomic(file, bytes);
    writeFileAtomic(`${file}.meta.json`, JSON.stringify(meta));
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
