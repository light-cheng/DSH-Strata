// Stress run for the card index lock: N real processes write C cards each
// into one session's cards.json at once, for R rounds, and every entry must be
// there afterwards. Each writer exits right after its last card, so a card
// held after a busy lock must be written by the exit flush.
//   node scripts/stress-card-index.mjs [writers=8] [cards=250] [rounds=5]
// Run it with a temporary HOME and DSH_HOME; it writes only under TMPDIR.
import { fork } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [writers = 8, count = 250, rounds = 5] = process.argv.slice(2).map(Number);
const child = fileURLToPath(new URL("../test/fixtures/atomic/child.fixture.mjs", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "strata-stress-"));
let failed = 0;
try {
  for (let round = 0; round < rounds; round += 1) {
    const dir = join(root, `r${round}`);
    const procs = Array.from({ length: writers }, (_, k) => fork(child, ["cards-many", dir, `p${k}`, String(count)], { stdio: "ignore" }));
    await Promise.all(procs.map((p) => new Promise((resolve) => p.once("message", resolve))));
    const gone = procs.map((p) => new Promise((resolve) => p.once("exit", resolve)));
    for (const p of procs) p.send("start");
    await Promise.all(gone);
    const index = JSON.parse(readFileSync(join(dir, "cards.json"), "utf8"));
    const lost = [];
    for (let k = 0; k < writers; k += 1) for (let i = 0; i < count; i += 1) if (!index[`cut-p${k}-${i}`]) lost.push(`p${k}-${i}`);
    if (lost.length) failed += 1;
    console.log(`round ${round}: ${lost.length ? `LOST ${lost.length}: ${lost.slice(0, 10).join(" ")}` : "all there"}`);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
