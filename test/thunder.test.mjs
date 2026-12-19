// The next-round thunder path (STRATA_THUNDER=1): when to attach the cached
// prefix, and the reduced request it sends otherwise.
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSendLess, decideThunder, sharedPrefixLength } from "../thunder.js";

test("sharedPrefixLength counts equal leading characters, across the 64-character fast path", () => {
  assert.equal(sharedPrefixLength("", "abc"), 0);
  assert.equal(sharedPrefixLength("abc", undefined), 0);
  assert.equal(sharedPrefixLength("abcdef", "abcxyz"), 3);
  assert.equal(sharedPrefixLength("same", "same"), 4);
  const long = "x".repeat(200);
  assert.equal(sharedPrefixLength(long, `${long}tail`), 200);
  assert.equal(sharedPrefixLength(`${"y".repeat(130)}A`, `${"y".repeat(130)}B`), 130, "a mismatch after whole 64-character blocks");
  assert.equal(sharedPrefixLength(`${"z".repeat(70)}A${"z".repeat(70)}`, `${"z".repeat(70)}B${"z".repeat(70)}`), 70, "a mismatch inside a block");
});

test("decideThunder attaches only when at least 90% of the previous prompt is reused", () => {
  const previous = "p".repeat(1000);
  assert.equal(decideThunder({ previous, next: `${previous} more` }), "attach");
  assert.equal(decideThunder({ previous, next: `${"p".repeat(900)}${"q".repeat(100)}` }), "attach");
  assert.equal(decideThunder({ previous, next: `${"p".repeat(899)}${"q".repeat(101)}` }), "send-less");
  assert.equal(decideThunder({ previous: "", next: "anything" }), "send-less");
  assert.equal(decideThunder({ previous, next: "" }), "send-less");
});

test("decideThunder sends less for the 27b model above its attach budget, and only for it", () => {
  const previous = "p".repeat(1000);
  const next = `${previous}!`;
  assert.equal(decideThunder({ previous, next, modelKind: "27b", prefixTokens: 80_000 }), "attach");
  assert.equal(decideThunder({ previous, next, modelKind: "27b", prefixTokens: 80_001 }), "send-less");
  assert.equal(decideThunder({ previous, next, modelKind: "27b", prefixTokens: 5_000, attachMaxTokens: 4_000 }), "send-less");
  assert.equal(decideThunder({ previous, next, modelKind: "other", prefixTokens: 10_000_000 }), "attach");
});

test("buildSendLess lists the task, the copied facts and the uncovered prose", () => {
  const text = buildSendLess({ taskLine: "Fix the build.", uncovered: "We tried X.", facts: ["file a.js", "", null, "test b"] });
  assert.equal(text, ["Fix the build.", "Facts already copied locally:", "- file a.js", "- test b", "Uncovered prose to summarize:", "We tried X."].join("\n"));
  const empty = buildSendLess({});
  assert.equal(empty, ["Continue the current task.", "Facts already copied locally:", "- (none)", "Uncovered prose to summarize:", "(none)"].join("\n"));
});

test("buildSendLess trims prose to its token cap, counting CJK characters as heavier", () => {
  const latin = buildSendLess({ uncovered: "a".repeat(1000), proseTokens: 100 });
  assert.equal(latin.split("\n").at(-1), "a".repeat(400), "four Latin characters per token");
  const cjk = buildSendLess({ uncovered: "字".repeat(1000), proseTokens: 100 });
  assert.equal(cjk.split("\n").at(-1), "字".repeat(150), "one and a half CJK characters per token");
  const fits = buildSendLess({ uncovered: "short", proseTokens: 100 });
  assert.equal(fits.split("\n").at(-1), "short");
});
