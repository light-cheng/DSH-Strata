// Writer processes for atomic-owner.test.mjs and atomic-index.test.mjs.
// argv: role, session folder, session key. Sends "go" once it is writing.
import "../../helpers/isolated-home.mjs";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const [role, dir, key] = process.argv.slice(2);
// Never outlive the test run.
setTimeout(() => process.exit(3), 60_000).unref();
process.on("disconnect", () => process.exit(0));

/** Loop in slices, so messages and the timers above still run. */
function loop(step) {
  let i = 0;
  const slice = () => {
    const end = Date.now() + 20;
    while (Date.now() < end) step(i++);
    setImmediate(slice);
  };
  step(i++);
  process.send("go");
  slice();
}

if (role === "owner-engine") {
  // The product's own write path.
  const { fakeContext } = await import("../../helpers/fake-dsh.mjs");
  const { default: Engine } = await import("../../../index.js");
  const engine = new Engine(fakeContext(), {});
  loop(() => engine.ensureArchiveDir(key));
} else if (role === "owner-055") {
  // What Strata up to 0.5.5 does on every write; it may still run next to a newer one.
  loop(() => {
    try {
      writeFileSync(join(dir, "owner"), String(process.pid), { mode: 0o600 });
    } catch {}
  });
} else if (role === "cards") {
  const { recordCard } = await import("../../../lib/archive.js");
  loop((i) => recordCard(dir, `cut-${1_700_000_000_000 + (i % 5)}-aaaaaaaa`, { seqs: [i], toolCallIds: [`call-${i}`] }));
}
