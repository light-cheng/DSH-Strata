// Writer processes for atomic-owner.test.mjs and atomic-index.test.mjs.
// argv: role, session folder, session key. Sends "go" once it is writing.
import "../../helpers/isolated-home.mjs";
import fs, { unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";

const [role, dir, key] = process.argv.slice(2);
// Never outlive the test run.
setTimeout(() => process.exit(3), 600_000).unref();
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
} else if (role === "cards-many") {
  // A whole run of distinct cards, then report and exit (card-index-concurrent.test.mjs).
  const { recordCard } = await import("../../../lib/archive.js");
  const count = Number(process.argv[5] || 300);
  process.send("go");
  await new Promise((resolve) => process.once("message", resolve));
  for (let i = 0; i < count; i += 1) recordCard(dir, `cut-${key}-${i}`, { seqs: [i], toolCallIds: [`call-${key}-${i}`] });
  process.send("done", () => process.exit(0));
} else if (role === "cards-steady") {
  // Distinct cards one after another until told to stop, then report how many and exit (card-index-aside.test.mjs).
  // The index is slow to read, as on a busy disk: the folder can go before the read and be back after it.
  const { recordCard } = await import("../../../lib/archive.js");
  const { pause } = await import("../../../lib/atomic.js");
  const open = fs.openSync;
  fs.openSync = (path, ...rest) => {
    if (path !== join(dir, "cards.json")) return open(path, ...rest);
    pause(2);
    try {
      return open(path, ...rest);
    } finally {
      pause(2);
    }
  };
  // Nobody pulls the plug here, and waiting for a shared disk takes most of the time.
  fs.fsyncSync = () => {};
  syncBuiltinESMExports();
  let stop = false;
  let i = 0;
  process.once("message", () => (stop = true));
  process.send("go");
  while (!stop) {
    recordCard(dir, `cut-${key}-${i}`, { seqs: [i], toolCallIds: [] });
    i += 1;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  process.send(i, () => process.exit(0));
} else if (role === "cards-last") {
  // One card while another process holds the lock, then exit normally when told (card-index-concurrent.test.mjs).
  const { recordCard } = await import("../../../lib/archive.js");
  recordCard(dir, `cut-${key}-last`, { seqs: [1], toolCallIds: [] });
  process.send("go");
  process.once("message", () => process.exit(0));
} else if (role === "cards-exit") {
  // One card held after a busy lock, then exit when told. What stands in the way
  // (the lock; or, with a path given, the folder being there) goes when the
  // product looks why its first write at exit failed (card-index-aside.test.mjs).
  const { recordCard } = await import("../../../lib/archive.js");
  const aside = process.argv[5];
  recordCard(dir, `cut-${key}-last`, { seqs: [1], toolCallIds: [] });
  process.send("go");
  process.once("message", () => {
    const [look, at, clear] = aside
      ? ["readdirSync", dirname(dir), () => fs.renameSync(aside, dir)]
      : ["existsSync", dir, () => fs.unlinkSync(join(dir, "cards.json.lock"))];
    const real = fs[look];
    fs[look] = (path, ...rest) => {
      const seen = real(path, ...rest);
      if (path === at) {
        fs[look] = real;
        syncBuiltinESMExports();
        clear();
      }
      return seen;
    };
    syncBuiltinESMExports();
    process.exit(0);
  });
} else if (role === "cards-lock-hold") {
  // Holds the card index lock as a live process would, until killed.
  writeFileSync(join(dir, "cards.json.lock"), `${process.pid} held-by-test\n`, { flag: "wx", mode: 0o600 });
  process.send("go");
  setInterval(() => {}, 1_000);
  // Told a number of ms: gives the lock up that much later, and stays alive.
  process.on("message", (ms) => setTimeout(() => {
    unlinkSync(join(dir, "cards.json.lock"));
    process.send("free");
  }, Number(ms)));
}
