// The conversation row DSH draws for Strata's surface replacements.
//
// DSH's chat list draws one "Context compacted" row per compactionId
// (dsh-client-ui-chat compactionDefinition / CompactionItem). The title and
// the "N history items (~X tokens)" line are DSH's own templates, filled from
// the compaction/summary's shadowedSeqs length and shadowedTokenCount; only
// the expanded body comes from `summary`. The model reads the checkpoint
// user/message, never `summary`.
//
// DSH's log check (dsh-session-format-v3-to-v4 `compact`/`span`) allows one
// compaction open at a time, exactly one compaction/summary per compaction,
// and every summary or prune must name an exact current surface span. Its
// token meter needs a shadow-price event (summary or prune) right before each
// replace (dsh-token-meter surface-projection).
//
// So one landing phase (a turn-end flush of several folds, one sweep of stale
// snapshots, one L1 cut) is one compaction: start, one summary written before
// the first replace from the phase's plan (one contiguous span with its count
// and tokens for DSH's row, the batch totals in a short line for people),
// then per range a compaction/prune with its exact price and the
// replace, then end. Model-facing text never goes into `summary`.

import { CompactionId } from "@deepseek-ai/dsh-compaction";
import { randomUUID } from "node:crypto";
import { commandLanguage, translator } from "./command.js";
import { kTokens } from "./economics.js";

const open = new WeakMap();

/** The turn a session currently has open (latest turn/start not followed by turn/end), or null; what DSH's log check expects on compaction events. */
export function openTurnOf(session) {
  const last = Number.isFinite(session.seq) ? session.seq - 1 : (session.snapshotEvents?.().at(-1)?.seq ?? 0);
  for (let seq = last; seq >= 0; seq -= 1) {
    const event = session.eventAt?.(seq);
    if (event?.type === "turn/start") return event.data?.turn ?? null;
    if (event?.type === "turn/end") return null;
  }
  return null;
}

const KIND_ORDER = ["fold", "card", "dropped"];
const MAX_TOPICS = 3;
// Automatic digests carry an English placeholder topic, not a subject.
const AUTO_TOPIC = /^automatic digest\b/i;

function turnsText(items, turnOf, t) {
  if (!turnOf) return "";
  const turns = items.flatMap((item) => (item.seqs || []).map((seq) => turnOf(seq))).filter(Number.isFinite);
  if (!turns.length) return "";
  const from = Math.min(...turns);
  const to = Math.max(...turns);
  return from === to ? t("marker.turn", { n: from }) : t("marker.turns", { from, to });
}

function topicsText(folds, t) {
  const topics = [...new Set(folds.filter((item) => !item.auto).map((item) => String(item.topic || "").trim()).filter((topic) => topic && !AUTO_TOPIC.test(topic)))];
  if (!topics.length) return "";
  const shown = topics.slice(0, MAX_TOPICS).join(t("marker.topicSep"));
  return t("marker.topics", { list: topics.length > MAX_TOPICS ? t("marker.topicsMore", { list: shown, n: topics.length, more: topics.length - MAX_TOPICS }) : shown });
}

const sumTokens = (items) => items.reduce((sum, item) => sum + (item.tokens || 0), 0);
const sumRecords = (items) => items.reduce((sum, item) => sum + (item.seqs?.length || 0), 0);

/**
 * The text people see when they expand the row, in the UI language. DSH draws
 * the row's title and "N history items" itself, the same for every kind; the
 * body starts with what kind of tidy-up it was, and names turns and the
 * model's topics rather than fold ids.
 * @param {{ kind: "fold"|"card"|"dropped", tokens: number, seqs?: number[], label?: string, topic?: string, auto?: boolean }[]} items
 * @param {{ turnOf?: (seq: number) => number | undefined, shown?: { records: number, tokens: number } }} [options]
 *   `shown`: what the row's own count covers, when that is less than the batch.
 */
export function describeItems(items, language, { turnOf, shown } = {}) {
  const t = translator(language ?? commandLanguage());
  const parts = [];
  for (const kind of KIND_ORDER) {
    const group = items.filter((item) => item.kind === kind);
    if (!group.length) continue;
    const values = { count: group.length, records: sumRecords(group), tokens: kTokens(sumTokens(group)), turns: turnsText(group, turnOf, t) };
    if (kind === "fold") {
      const autos = group.filter((item) => item.auto).length;
      const label = autos === group.length ? "marker.labelAuto" : autos === 0 ? "marker.labelModel" : "marker.labelFold";
      parts.push(t("marker.fold", { ...values, label: t(label), topics: topicsText(group, t) }));
    } else {
      parts.push(t(`marker.${kind}`, values));
    }
  }
  const records = sumRecords(items);
  const partial = shown && shown.records < records ? t("marker.partial", { records: shown.records, tokens: kTokens(shown.tokens) }) : "";
  return parts.join(t("marker.join")) + partial + t("marker.tail");
}

/**
 * The span the summary names, and the plan items it covers. DSH counts a row's
 * items from that span, and it must be one contiguous current-surface span:
 * the whole plan when its ranges sit back to back, else the largest run of
 * back-to-back ranges (the body then states the batch totals and says the
 * row counts one part). The row's tokens are that span's, so both numbers on
 * the row agree.
 */
function summarySpan(session, plan, first) {
  const nodes = session.surface?.nodes || [];
  const placed = plan
    .map((item) => ({ item, from: nodes.indexOf(item.start), to: nodes.indexOf(item.end) }))
    .filter((entry) => entry.from >= 0 && entry.to >= entry.from && nodes.slice(entry.from, entry.to + 1).join() === (entry.item.seqs || []).join())
    .sort((left, right) => left.from - right.from);
  const blocks = [];
  for (const entry of placed) {
    const block = blocks.at(-1);
    if (block && entry.from === block.to + 1) {
      block.items.push(entry.item);
      block.to = entry.to;
    } else blocks.push({ from: entry.from, to: entry.to, items: [entry.item] });
  }
  const size = (block) => block.to - block.from + 1;
  const holdsFirst = (block) => block.items.some((item) => item.start === first.start);
  // Largest block; on a tie, the one holding the first range replaced.
  const best = blocks.reduce((top, block) => (!top || size(block) > size(top) || (size(block) === size(top) && holdsFirst(block) && !holdsFirst(top)) ? block : top), null);
  if (!best) return { start: first.start, end: first.end, seqs: [...first.seqs], items: [first] };
  const seqs = nodes.slice(best.from, best.to + 1);
  return { start: seqs[0], end: seqs.at(-1), seqs, items: best.items };
}

/** One compaction (one conversation row) for a planned landing phase. */
export class MarkerBatch {
  /** @param {any} session @param {{ start: number, end: number, seqs: number[], tokens: number, kind: string, label?: string }[]} plan */
  constructor(session, plan, { language } = {}) {
    this.session = session;
    this.plan = plan;
    this.language = language;
    this.compactionId = CompactionId(randomUUID());
    this.lifecycle = null;
    this.replaced = 0;
    this.lastError = null;
  }

  /** compaction/start and the one summary, before the first replace. */
  begin(first) {
    if (this.lifecycle) return;
    const lifecycle = { compactionId: this.compactionId, turn: openTurnOf(this.session) };
    this.startEvent = this.session.append("compaction/start", lifecycle);
    this.lifecycle = lifecycle;
    const plan = this.plan.length ? this.plan : [first];
    const span = summarySpan(this.session, plan, first);
    const shown = { records: span.seqs.length, tokens: sumTokens(span.items) };
    const turnOf = (seq) => Number(this.session.eventAt?.(seq)?.data?.turn);
    this.summaryEvent = this.session.append("compaction/summary", {
      compactionId: this.compactionId,
      summary: [{ type: "text", text: describeItems(plan, this.language, { turnOf, shown }) }],
      shadowedRange: { start: span.start, end: span.end },
      shadowedSeqs: span.seqs,
      // Same span as shadowedSeqs: DSH shows both numbers on one row. It does
      // not price the replace (the compaction/prune right before it does).
      shadowedTokenCount: shown.tokens,
      provider: first.provider || "local",
      model: first.model || "strata",
      ...(first.rawOutput === undefined ? {} : { rawOutput: first.rawOutput }),
    });
  }

  /**
   * Exact shadow price (compaction/prune) and the surface replace for one range.
   * @param {{ start: number, end: number, seqs: number[], tokens: number, message: any, kind: string, label?: string, rawOutput?: any[], provider?: string, model?: string }} item
   */
  replace(item) {
    this.begin(item);
    this.session.append("compaction/prune", {
      shadowedRange: { start: item.start, end: item.end },
      shadowedSeqs: [...item.seqs],
      shadowedTokenCount: item.tokens,
    });
    this.session.append("user/message", item.message, {
      surfaceOp: { op: "replace", startSeq: item.start, endSeq: item.end },
      sourceEventSeqs: [this.startEvent.seq, this.summaryEvent.seq, ...item.seqs],
    });
    this.replaced += 1;
  }

  /** A planned range that will not land (stale or rejected): left out of the summary if it is not written yet. */
  drop(start) {
    if (!this.lifecycle) this.plan = this.plan.filter((item) => item.start !== start);
  }

  /** A replacement that failed before it landed; reported on the end event if nothing landed. */
  fail(error) {
    this.lastError = error instanceof Error ? error.message : String(error);
  }

  close() {
    if (!this.lifecycle) return;
    const lifecycle = this.lifecycle;
    this.lifecycle = null;
    try {
      this.session.append("compaction/end", this.replaced === 0 ? { ...lifecycle, error: this.lastError || "nothing landed" } : lifecycle);
    } catch {}
  }
}

/** The session's open phase, if any. */
export function currentBatch(session) {
  return open.get(session) || null;
}

/**
 * Run `fn(batch)` inside the session's open phase, or a new phase for `plan`
 * closed when `fn` returns. Replacements made inside share one compaction.
 */
export async function inBatch(session, plan, fn, options = {}) {
  const outer = open.get(session);
  if (outer) return fn(outer);
  const batch = new MarkerBatch(session, plan, options);
  open.set(session, batch);
  try {
    return await fn(batch);
  } finally {
    open.delete(session);
    batch.close();
    try {
      await options.flush?.();
    } catch {}
  }
}
