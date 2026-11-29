// Every host CSS variable Strata's styles refer to must exist on the host.
// scripts/host-css-vars.json lists the `--dsw-*` names DSH defines (copied from DSH-Slate;
// source and sha256 in scripts/host-css-vars.md). A name the host lacks resolves to
// nothing and, without a fallback, silently drops the colour (".strata-error" once
// used a name the host never had, so "save failed" was not red).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const listPath = join(root, "scripts", "host-css-vars.json");
const SKIP = new Set(["node_modules", ".git", ".claude", ".scratch"]);
const EXT = /\.(?:m?js|cjs|css|html?)$/;

function sources(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sources(path, out);
    else if (EXT.test(entry.name)) out.push(path);
  }
  return out;
}

test("host CSS variable list matches its recorded sha256", () => {
  const md = readFileSync(join(root, "scripts", "host-css-vars.md"), "utf8");
  const recorded = md.match(/sha256: `([0-9a-f]{64})`/)?.[1];
  const actual = createHash("sha256").update(readFileSync(listPath)).digest("hex");
  assert.equal(actual, recorded, "scripts/host-css-vars.json changed: update scripts/host-css-vars.md (source, commit, sha256)");
});

test("every var(--dsw-*) in Strata's source is a DSH host variable", () => {
  const hostVars = new Set(JSON.parse(readFileSync(listPath, "utf8")).names);
  assert.ok(hostVars.size > 100, "host variable list looks empty");
  const pattern = new RegExp("var\\(\\s*(" + "--" + "dsw-[a-z0-9-]+)", "gi");
  const missing = new Set();
  let seen = 0;
  for (const file of sources(root)) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(pattern)) {
      seen++;
      if (!hostVars.has(m[1])) missing.add(`${relative(root, file)}: ${m[1]}`);
    }
  }
  assert.ok(seen > 0, "found no var(--dsw-*) at all: the scan is broken");
  assert.deepEqual([...missing], [], `not DSH host variables:\n${[...missing].join("\n")}`);
});
