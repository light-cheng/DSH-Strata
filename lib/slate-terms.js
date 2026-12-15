// Optional read-only lookup of DSH-Slate `slateContext.promptTerms` for
// model-written `compress` summaries. Always fail-open, contract-checked via
// lib/family.js (`checkContract`), bounded by `maxChars` (default 800), and only
// appended at conversation tails (never mutating the static system prompt, tool
// definitions, or model-free auto-digests).

import { checkContract } from "./family.js";

export const DEFAULT_TERMS_MAX_CHARS = 800;

export const SLATE_CONTEXT_CONTRACT = Object.freeze({
  service: "slateContext",
  versions: Object.freeze([1]),
  shapeOk: (svc) => typeof svc.promptTerms === "function",
  available: (svc) => (typeof svc.available === "function" ? svc.available() === true : true),
});

function readCwd(session) {
  let cwd = session?.header?.cwd || "";
  try {
    for (const event of session?.snapshotEvents?.() || []) {
      if (event?.type === "working-directory/change" && typeof event.data?.cwd === "string") cwd = event.data.cwd;
    }
  } catch {}
  return cwd || "";
}

function formatTermsPayload(payload) {
  if (!payload) return "";
  if (typeof payload === "string") return payload.trim();
  if (typeof payload !== "object") return "";
  if (typeof payload.text === "string" && payload.text.trim()) return payload.text.trim();
  const lines = [];
  if (Array.isArray(payload.terms) && payload.terms.length) {
    const terms = payload.terms.map((item) => String(item ?? "").trim()).filter(Boolean);
    if (terms.length) lines.push(`Terms: ${terms.join(", ")}`);
  }
  if (Array.isArray(payload.rules) && payload.rules.length) {
    const rules = payload.rules.map((item) => String(item ?? "").trim()).filter(Boolean);
    if (rules.length) lines.push(`Rules: ${rules.join("; ")}`);
  }
  return lines.join("\n").trim();
}

/**
 * Read Slate's compact project terms & active rules for `compress`.
 * Synchronous, never throws, returns `""` when Slate is absent or unavailable.
 */
export function readSlatePromptTerms(ctx, session, { maxChars = DEFAULT_TERMS_MAX_CHARS, cwd } = {}) {
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0
    ? Math.floor(Number(maxChars))
    : DEFAULT_TERMS_MAX_CHARS;
  try {
    const checked = checkContract(ctx, SLATE_CONTEXT_CONTRACT);
    if (!checked.ok || !checked.svc) return "";
    const slate = checked.svc;
    const target = {
      ...(typeof session?.id === "string" && session.id ? { sessionId: session.id } : {}),
      ...((cwd ?? readCwd(session)) ? { cwd: cwd ?? readCwd(session) } : {}),
      maxChars: limit,
    };
    const text = formatTermsPayload(slate.promptTerms(target));
    if (!text) return "";
    if (text.length <= limit) return text;
    return limit > 1 ? `${text.slice(0, limit - 1).trimEnd()}…` : text.slice(0, limit);
  } catch {
    return "";
  }
}
