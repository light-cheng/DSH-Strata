// One-time scrub of runtime-context text left in archives by 0.3.0 (joint
// test J1, docs/interop-dsh-mem0.md §1). 0.3.0 archived runtime-context
// snapshots like any other message, so card shadows (cut-*.txt), official
// summary spans (official-*.txt) and fold records (fold-f*.json) next to
// dsh-mem0 can hold <mem0-relevant-memories> blocks. On the first engine start
// per archive root this walks every session directory once and replaces each
// snapshot / recall block with the dropped stub, each <mem0-user-profile>
// block with a profile stub, and (official-*.txt only) each system-prompt
// section with "[system prompt omitted]". Everything else stays
// byte-identical; files that need no change are not rewritten.
//
// A raw backup (raw-*.txt) is checked against the sha256 and byte count in
// its .meta.json, so a scrubbed raw file gets a new meta record in the same
// pass. v3 also re-stamps raw files that v2 scrubbed without doing so.

import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DROPPED_CONTEXT_TEXT } from "./l2.js";
import { contentHash, rawMeta, writeFileAtomic } from "../raw.js";

/** Present in the archive root once the scrub has walked it. */
// v2 adds dsh-mem0 profile blocks and system-prompt sections; v3 keeps raw
// backups' meta records in step. Installs that ran an older pass get the new
// one because the marker name changed.
export const SCRUB_MARKER = ".scrub-runtime-context-v3";

const SNAPSHOT_HEAD = "Current runtime context. This snapshot supersedes earlier runtime-context snapshots.";
// The next message section in a shadow body (plan.js shadowSections).
const NEXT_SECTION = /\n\n\[(?:user|assistant|tool|system|other)(?::reasoning)?\]\n/g;
// A recall block as Mem0 builds it: the tag on its own line. Mem0's system
// prompt guidance names the tag inline ("a <mem0-relevant-memories> block;")
// and must not match.
const RECALL_BLOCK = /<mem0-relevant-memories>\n[\s\S]*?<\/mem0-relevant-memories>/g;
const PROFILE_BLOCK = /<mem0-user-profile>\n[\s\S]*?<\/mem0-user-profile>/g;
const PROFILE_STUB = "[strata:dropped kind=user-profile]";
const SYSTEM_OMITTED = "[system prompt omitted]";
const SYSTEM_SECTION = /(^|\n)\[system\]\n/g;
const OFFICIAL_FILE = /^official-\d+-[0-9a-f]{8}\.txt$/;
const ARCHIVE_FILE = /^(?:(?:cut|official|shadow)-\d+-[0-9a-f]{8}\.txt|raw-[0-9a-f]{16}\.txt|fold-f\d+\.json)$/;
const RAW_FILE = /^raw-[0-9a-f]{16}\.txt$/;

/**
 * @param {string} input
 * @returns {{ text: string, count: number }}
 */
export function scrubText(input, { official = false } = {}) {
  let text = String(input);
  let count = 0;
  if (official) {
    // Official-summary spans began with the system prompt; drop every
    // [system] section up to the next message section.
    for (;;) {
      SYSTEM_SECTION.lastIndex = 0;
      const head = SYSTEM_SECTION.exec(text);
      if (!head) break;
      const start = head.index + head[1].length;
      NEXT_SECTION.lastIndex = start + "[system]\n".length - 2;
      const next = NEXT_SECTION.exec(text);
      const end = next ? next.index : text.length;
      text = text.slice(0, start) + SYSTEM_OMITTED + text.slice(end);
      count += 1;
    }
  }
  let from = 0;
  for (;;) {
    const start = text.indexOf(SNAPSHOT_HEAD, from);
    if (start < 0) break;
    NEXT_SECTION.lastIndex = start;
    const next = NEXT_SECTION.exec(text);
    const end = next ? next.index : text.length;
    text = text.slice(0, start) + DROPPED_CONTEXT_TEXT + text.slice(end);
    from = start + DROPPED_CONTEXT_TEXT.length;
    count += 1;
  }
  text = text.replace(RECALL_BLOCK, () => {
    count += 1;
    return DROPPED_CONTEXT_TEXT;
  });
  text = text.replace(PROFILE_BLOCK, () => {
    count += 1;
    return PROFILE_STUB;
  });
  return { text, count };
}

function scrubJson(value) {
  let count = 0;
  const walk = (node) => {
    if (typeof node === "string") {
      const result = scrubText(node);
      count += result.count;
      return result.text;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") return Object.fromEntries(Object.entries(node).map(([key, item]) => [key, walk(item)]));
    return node;
  };
  return { value: walk(value), count };
}

function rewrite(file, body) {
  writeFileAtomic(file, body, 0o600);
  chmodSync(file, 0o600);
}

function readMeta(file) {
  try {
    const meta = JSON.parse(readFileSync(`${file}.meta.json`, "utf8"));
    return meta && typeof meta === "object" && typeof meta.toolCallId === "string" && meta.toolCallId ? meta : null;
  } catch {
    return null;
  }
}

function metaMatches(meta, bytes) {
  return meta?.bytes === bytes.length && meta.sha256 === contentHash(bytes);
}

/**
 * Scrub one raw backup and keep its meta record true. The meta is re-stamped
 * when it matched the text before this scrub, or when the text carries a
 * scrub stub (v2 rewrote it and left the meta stale). Any other mismatch is
 * left alone, so a backup that was damaged some other way never verifies.
 */
function scrubRaw(file) {
  const before = readFileSync(file);
  const text = before.toString("utf8");
  const { text: after, count } = scrubText(text);
  const changed = count > 0 && after !== text;
  const meta = readMeta(file);
  const next = changed ? Buffer.from(after, "utf8") : before;
  if (!meta || metaMatches(meta, next)) {
    if (changed) rewrite(file, next);
    return changed ? count : 0;
  }
  const scrubbedBefore = text.includes(DROPPED_CONTEXT_TEXT) || text.includes(PROFILE_STUB);
  if (!metaMatches(meta, before) && !scrubbedBefore) return changed ? count : 0;
  if (changed) rewrite(file, next);
  rewrite(`${file}.meta.json`, JSON.stringify(rawMeta(meta, meta.toolCallId, next)));
  return changed ? count : 0;
}

function scrubFile(file) {
  if (RAW_FILE.test(basename(file))) return scrubRaw(file);
  const before = readFileSync(file, "utf8");
  const official = OFFICIAL_FILE.test(basename(file));
  if (!before.includes(SNAPSHOT_HEAD) && !before.includes("<mem0-relevant-memories>") && !before.includes("<mem0-user-profile>") && !(official && /(^|\n)\[system\]\n/.test(before))) return 0;
  if (file.endsWith(".json")) {
    let parsed;
    try {
      parsed = JSON.parse(before);
    } catch {
      return 0;
    }
    const { value, count } = scrubJson(parsed);
    if (count > 0) rewrite(file, JSON.stringify(value, null, 2));
    return count;
  }
  const { text, count } = scrubText(before, { official });
  if (count > 0 && text !== before) rewrite(file, text);
  return count;
}

/**
 * Walk the archive root once. A missing root is left alone (nothing to scrub,
 * nothing created); the marker is written only after a walk in which every
 * file was handled, so a file that failed is tried again at the next start.
 * @param {string} root
 * @returns {{ files: number, blocks: number, skipped: boolean, failed?: number }}
 */
export function scrubArchive(root) {
  const result = { files: 0, blocks: 0, skipped: false };
  let failed = 0;
  if (!existsSync(root)) return result;
  const marker = join(root, SCRUB_MARKER);
  if (existsSync(marker)) return { ...result, skipped: true };
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    let entries = [];
    try {
      if (!statSync(dir).isDirectory()) continue;
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!ARCHIVE_FILE.test(entry)) continue;
      try {
        const count = scrubFile(join(dir, entry));
        if (count > 0) {
          result.files += 1;
          result.blocks += count;
        }
      } catch {
        failed += 1;
      }
    }
  }
  if (failed > 0) return { ...result, failed };
  writeFileSync(marker, `${new Date().toISOString()} files=${result.files} blocks=${result.blocks}\n`, { mode: 0o600 });
  chmodSync(marker, 0o600);
  return result;
}

const started = new Set();

/**
 * Run the scrub once per archive root per process, off the constructor's
 * stack. Never throws.
 * @param {string} root
 * @param {{ info?: (line: string) => void, warn?: (line: string) => void } | undefined} logger
 */
export function scheduleScrub(root, logger) {
  if (started.has(root)) return;
  started.add(root);
  const timer = setImmediate(() => {
    try {
      const result = scrubArchive(root);
      if (!result.skipped && result.blocks > 0) {
        logger?.info?.(`strata: scrubbed ${result.blocks} runtime-context block(s) in ${result.files} archive file(s)`);
      }
      if (result.failed) logger?.warn?.(`strata: archive scrub could not finish ${result.failed} file(s); it runs again at the next start`);
    } catch (error) {
      logger?.warn?.(`strata: archive scrub failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  timer.unref?.();
}
