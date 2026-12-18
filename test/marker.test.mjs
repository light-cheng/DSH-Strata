// One conversation row per Strata landing phase (lib/marker.js). FakeSession
// enforces DSH's compaction log rules (one summary per compaction, exact spans).
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeSession, userMessage } from "./helpers/fake-dsh.mjs";
import { compactCheckpointSource } from "@deepseek-ai/dsh-compaction";
import { createUserMessage } from "@deepseek-ai/dsh-llm";

const { describeItems, inBatch, currentBatch } = await import("../lib/marker.js");

function sessionWith(count) {
  const session = new FakeSession();
  for (let i = 0; i < count; i += 1) session.append("user/message", userMessage(`message ${i} `.repeat(40)));
  return session;
}

/** What DSH's chat list draws: one row per compactionId, from the summary under it. */
function chatRows(session) {
  const rows = new Map();
  for (const event of session.events) {
    const id = event.data?.compactionId ?? (event.type === "user/message" ? event.data?.source?.compactionId : undefined);
    if (!id) continue;
    const row = rows.get(id) || { checkpoints: 0 };
    if (event.type === "compaction/summary") {
      row.items = event.data.shadowedSeqs.length;
      row.tokens = event.data.shadowedTokenCount;
      row.text = event.data.summary.map((block) => block.text).join("");
    }
    if (event.type === "user/message") row.checkpoints += 1;
    rows.set(id, row);
  }
  return [...rows.values()].filter((row) => row.checkpoints > 0);
}

/** DSH's token meter: the event right before each replace prices exactly its range. */
function assertShadowPrices(session) {
  session.events.forEach((event, index) => {
    if (event.type !== "user/message" || event.data?.source?.kind !== "compact-checkpoint") return;
    const claim = session.events[index - 1];
    assert.equal(claim.type, "compaction/prune");
    const replaced = event.replacedRange;
    assert.deepEqual(claim.data.shadowedRange, replaced);
  });
}

function plan(seqs, kind = "dropped") {
  return seqs.map((seq) => ({ start: seq, end: seq, seqs: [seq], tokens: 100 + seq, kind, label: kind === "fold" ? `f${seq}` : undefined }));
}

function land(session, batch, item) {
  const message = createUserMessage({ content: [{ type: "text", text: "model-facing text" }], source: compactCheckpointSource(batch.compactionId) });
  batch.replace({ ...item, message, rawOutput: [{ type: "text", text: "model-facing text" }] });
  session.events.at(-1).replacedRange = { start: item.start, end: item.end };
}

test("a phase with scattered replacements is one row: one summary up front, an exact prune before each replace", async () => {
  const session = sessionWith(6);
  const items = plan([6, 4, 2]);
  await inBatch(session, items, async (batch) => {
    assert.equal(currentBatch(session), batch);
    for (const item of items) land(session, batch, item);
  }, { language: "zh" });
  assert.equal(currentBatch(session), null);
  assertShadowPrices(session);
  assert.equal(session.events.filter((event) => event.type === "compaction/summary").length, 1);
  assert.equal(session.events.at(-1).type, "compaction/end");
  assert.equal(session.events.at(-1).data.error, undefined);
  const rows = chatRows(session);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].items, 1, "scattered ranges: DSH can count one contiguous span only");
  assert.equal(rows[0].tokens, 106, "the row's tokens count the same span as its items");
  assert.match(rows[0].text, /^清理过期信息：去掉了 3 份已被新版本取代的运行环境信息，共 3 条记录，约 312 tokens。/);
  assert.match(rows[0].text, /上面一行只统计了其中连续的一段（1 条，约 106 tokens）/);
  assert.doesNotMatch(rows[0].text, /archive|<strata|不是新指令|model-facing/);
});

test("back-to-back ranges: the summary names the whole hull, so DSH shows the true count", async () => {
  const session = sessionWith(6);
  const items = [
    { start: 4, end: 6, seqs: [4, 5, 6], tokens: 3000, kind: "fold", label: "f2" },
    { start: 1, end: 3, seqs: [1, 2, 3], tokens: 2000, kind: "fold", label: "f1" },
  ];
  await inBatch(session, items, async (batch) => {
    for (const item of items) land(session, batch, item);
  }, { language: "en" });
  const rows = chatRows(session);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].items, 6);
  assert.equal(rows[0].tokens, 5000);
  assert.match(rows[0].text, /^Model fold: turned 2 earlier stretch\(es\) into summaries; 6 records, about 5\.0K tokens\. The conversation shown here/);
  assert.doesNotMatch(rows[0].text, /f1|f2|counts only one/, "whole batch counted: no ids, no partial note");
});

test("nested calls share the open phase; a single replacement is still one valid compaction", async () => {
  const session = sessionWith(4);
  const items = plan([3, 1], "fold");
  await inBatch(session, items, async () => {
    for (const item of items) await inBatch(session, [item], async (inner) => land(session, inner, item));
  });
  assert.equal(chatRows(session).length, 1);
  const single = sessionWith(2);
  const [item] = plan([2], "card");
  await inBatch(single, [item], async (batch) => land(single, batch, item));
  assert.equal(chatRows(single)[0].items, 1);
  assert.equal(chatRows(single)[0].tokens, 102);
});

test("nothing landed: no row (end carries the error); an empty phase writes nothing", async () => {
  const session = sessionWith(2);
  const items = plan([2]);
  await assert.rejects(inBatch(session, items, async (batch) => {
    batch.begin(items[0]);
    batch.fail(new Error("too big"));
    throw new Error("too big");
  }));
  assert.equal(session.events.at(-1).type, "compaction/end");
  assert.equal(session.events.at(-1).data.error, "too big");
  assert.equal(chatRows(session).length, 0);
  const quiet = sessionWith(1);
  await inBatch(quiet, [], async () => {});
  assert.equal(quiet.events.length, 1);
});

test("scattered ranges: the row names the largest contiguous block, items and tokens from that block", async () => {
  const session = sessionWith(8);
  // 1 alone, then 4–6 back to back as two folds, then 8 alone.
  const items = [
    { start: 8, end: 8, seqs: [8], tokens: 800, kind: "fold", label: "f4" },
    { start: 5, end: 6, seqs: [5, 6], tokens: 1100, kind: "fold", label: "f3" },
    { start: 4, end: 4, seqs: [4], tokens: 400, kind: "fold", label: "f2" },
    { start: 1, end: 1, seqs: [1], tokens: 100, kind: "fold", label: "f1" },
  ];
  await inBatch(session, items, async (batch) => {
    for (const item of items) land(session, batch, item);
  }, { language: "zh" });
  assertShadowPrices(session);
  const [row] = chatRows(session);
  assert.equal(row.items, 3);
  assert.equal(row.tokens, 1500);
  assert.match(row.text, /^模型折叠：把 4 段较早内容折成了摘要，共 5 条记录，约 2\.4K tokens。/);
  assert.match(row.text, /上面一行只统计了其中连续的一段（3 条，约 1\.5K tokens）：DSH 每行只能标一段连续的记录。/);
});

test("the people line: a label per kind, turns and topics instead of fold ids", () => {
  const turns = new Map([[1, 1], [2, 2], [3, 4], [4, 4]]);
  const turnOf = (seq) => turns.get(seq);
  const folds = [
    { kind: "fold", tokens: 9000, label: "f3", topic: "build fix", seqs: [1, 2] },
    { kind: "fold", tokens: 4268, label: "f4", topic: "dependency bump", seqs: [3] },
  ];
  assert.equal(describeItems(folds, "zh", { turnOf }), "模型折叠：把第 1–4 轮的 2 段较早内容折成了摘要（主题：build fix、dependency bump），共 3 条记录，约 13.3K tokens。这里显示的对话没有变；原文在本地存档，需要时模型可以取回。");
  assert.equal(describeItems(folds, "en", { turnOf }), "Model fold: turned 2 earlier stretch(es) from turns 1–4 into summaries (topics: build fix, dependency bump); 3 records, about 13.3K tokens. The conversation shown here is unchanged; the originals are in the local archive, and the model can restore them when needed.");
  // 81 automatic folds: no ids, no English digest topics, one line.
  const many = Array.from({ length: 81 }, (_, index) => ({ kind: "fold", auto: true, tokens: 3000, label: `f${81 - index}`, topic: "automatic digest (6 messages)", seqs: [index * 2 + 1, index * 2 + 2] }));
  const autoLine = describeItems(many, "zh", { turnOf: (seq) => Math.ceil(seq / 14) });
  assert.equal(autoLine, "自动折叠：把第 1–12 轮的 81 段较早内容折成了摘要，共 162 条记录，约 243.0K tokens。这里显示的对话没有变；原文在本地存档，需要时模型可以取回。");
  assert.doesNotMatch(autoLine, /f\d|automatic digest/);
  // More than three topics: three and a count.
  const five = ["a", "b", "c", "d", "e"].map((topic, index) => ({ kind: "fold", tokens: 100, topic, seqs: [index + 1] }));
  assert.match(describeItems(five, "zh"), /（主题：a、b、c 等 5 个）/);
  assert.match(describeItems(five, "en"), /\(topics: a, b, c and 2 more\)/);
  // Mixed automatic and model folds: plain "Fold".
  assert.match(describeItems([{ ...folds[0], auto: true }, folds[1]], "en"), /^Fold: /);
  // The three kinds read differently from the first words.
  const card = describeItems([{ kind: "card", tokens: 3171, seqs: [1, 2, 3, 4] }], "zh", { turnOf: () => 2 });
  const dropped = describeItems([1, 2, 3, 4, 5, 6].map((seq) => ({ kind: "dropped", tokens: 1196, seqs: [seq] })), "zh");
  assert.equal(card, "工具输出压成卡片：把第 2 轮的 1 段旧工具输出换成了简短卡片，共 4 条记录，约 3.2K tokens。这里显示的对话没有变；原文在本地存档，需要时模型可以取回。");
  assert.equal(dropped, "清理过期信息：去掉了 6 份已被新版本取代的运行环境信息，共 6 条记录，约 7.2K tokens。这里显示的对话没有变；原文在本地存档，需要时模型可以取回。");
  assert.match(describeItems([{ kind: "card", tokens: 3171, seqs: [1] }], "en"), /^Tool output to card: replaced 1 older tool output\(s\) with a short card; 1 records, about 3\.2K tokens\./);
  assert.match(describeItems([{ kind: "dropped", tokens: 10, seqs: [1] }], "en"), /^Stale info cleared: removed 1 runtime-context snapshot\(s\) that newer ones replaced; 1 records/);
});
