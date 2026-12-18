// Issue #28: on DSH 0.3 the stock engine Strata extends added
// `sessionProjections` to its inject list and reads it in its constructor.
// The entry's own inject list was a fixed 0.2 copy, so cordis 4.2 refused
// the access at the root, the root engine fell back to "unavailable", and the
// tools row (which reads ctx.compaction at the root) registered nothing.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "strata-inject-"));
process.env.STRATA_SHADOW_DIR = root;
process.env.DSH_HOME = join(root, "home");
const shell = await import("../shell.js");
const { BasicCompactionEngine } = await import("@deepseek-ai/dsh-compaction-basic");
after(() => rmSync(root, { recursive: true, force: true }));

function names(inject) {
  if (Array.isArray(inject)) return inject;
  if (Array.isArray(inject?.required) || Array.isArray(inject?.optional)) return [...(inject.required || []), ...(inject.optional || [])];
  return Object.keys(inject || {});
}

test("the entry injects every service the installed stock engine injects", () => {
  for (const name of names(BasicCompactionEngine.inject)) {
    assert.ok(names(shell.default.inject).includes(name), `missing ${name}`);
  }
});

test("DSH 0.3 stock inject list (sessionProjections) reaches the entry", () => {
  class Stock03 {
    static inject = ["llm", "tokenMeter", "sessions", "sessionProjections"];
  }
  const inject = shell.entryInject(Stock03);
  assert.ok(Array.isArray(inject));
  for (const name of ["llm", "tokenMeter", "sessions", "sessionProjections"]) assert.ok(inject.includes(name), name);
  assert.equal(new Set(inject).size, inject.length, "no duplicates");
});

test("DSH 0.2 stock inject list stays the same", () => {
  class Stock02 {
    static inject = ["llm", "tokenMeter", "sessions"];
  }
  assert.deepEqual(shell.entryInject(Stock02), ["llm", "tokenMeter", "sessions"]);
});

test("no stock class (engine failed to load): the 0.2 baseline", () => {
  assert.deepEqual(shell.entryInject(null, undefined), ["llm", "tokenMeter", "sessions"]);
});

test("object-form inject keeps optional services optional", () => {
  class StockObject {
    static inject = { llm: { required: true }, extra: { required: false } };
  }
  const inject = shell.entryInject(StockObject);
  assert.deepEqual(inject.llm, { required: true });
  assert.deepEqual(inject.extra, { required: false });
  assert.deepEqual(inject.sessions, { required: true });
  assert.deepEqual(inject.tokenMeter, { required: true });
});

test("required/optional-form inject is understood", () => {
  class StockLegacy {
    static inject = { required: ["llm", "sessionProjections"], optional: ["extra"] };
  }
  const inject = shell.entryInject(StockLegacy);
  assert.deepEqual(inject.sessionProjections, { required: true });
  assert.deepEqual(inject.extra, { required: false });
  assert.deepEqual(inject.tokenMeter, { required: true });
});
