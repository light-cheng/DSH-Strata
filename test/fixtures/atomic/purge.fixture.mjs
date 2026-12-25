// Processes for archive-delete-race.test.mjs.
//   purge <root> <key> <gate> [stops]  one purgeSessions of that session; waits at each named stop
//   rotate <root> <key> <gate> [stops] one size-cap rotation that would delete that session's originals
//   write <root> <key> <count> [pause] [exit] [until]
//                                      a DSH engine that has the session open and writes to it: that
//                                      many times, and on until the file `until` is there
//   open-many <root> <key> <count>     opens session `<key>-<i>` as soon as `.go-<i>` is there
//   recover <root>                     puts back what a killed cleanup left
// A stop sends its name and waits, synchronously like the delete itself, for
// the file `<gate>-<stop>`.
import "../../helpers/isolated-home.mjs";
import fs, { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";

const [role, root, key, ...rest] = process.argv.slice(2);
// Longer than any test: a writer that ends early looks like a session that ended, and its archive may go.
setTimeout(() => process.exit(3), 600_000).unref();
process.on("disconnect", () => process.exit(0));
const say = (message) => new Promise((resolve) => process.send(message, resolve));

if (role === "purge" || role === "rotate") {
  const [gate, stops = ""] = rest;
  const wanted = new Set(stops.split(",").filter(Boolean));
  const stop = (name) => {
    if (!wanted.delete(name)) return;
    fs.writeFileSync(`${gate}-at-${name}`, "");
    const end = Date.now() + 30_000;
    while (!existsSync(`${gate}-${name}`)) {
      if (Date.now() > end) process.exit(4);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
  };
  const real = { renameSync: fs.renameSync, unlinkSync: fs.unlinkSync };
  const aside = (path) => basename(String(path)).startsWith(".purge-");
  fs.renameSync = (from, to) => {
    if (basename(String(from)) === key && aside(to)) stop("before-rename");
    if (aside(from) && basename(String(to)) === key) stop("before-back");
    real.renameSync(from, to);
    if (basename(String(from)) === key && aside(to)) stop("renamed");
  };
  const ours = (path) => aside(dirname(String(path))) || basename(dirname(String(path))) === key;
  fs.unlinkSync = (path) => {
    if (ours(path)) stop("deleting");
    real.unlinkSync(path);
    if (ours(path)) stop("deleted-one");
  };
  syncBuiltinESMExports();
  if (role === "rotate") {
    const { rotateShadow } = await import("../../../shadow.js");
    await say({ result: rotateShadow({ dir: root, incomingBytes: 10, protectPath: "", sessionKey: "sess-mine", cap: 100 }) });
    process.exit(0);
  }
  const A = await import("../../../lib/archive.js");
  const rows = A.endedArchives(root).filter((row) => row.key === key);
  await say({ result: rows.length ? A.purgeSessions(rows) : null });
  process.exit(0);
} else if (role === "write") {
  process.env.STRATA_SHADOW_DIR = root;
  const { fakeContext } = await import("../../helpers/fake-dsh.mjs");
  const { default: Engine } = await import("../../../index.js");
  const engine = new Engine(fakeContext(), {});
  const session = { id: key, snapshotEvents: () => [] };
  const landed = [];
  const count = Number(rest[0]);
  for (let i = 0; i < count || (rest[3] && !existsSync(rest[3])); i += 1) {
    const id = `call-${process.pid}-${i}`;
    const record = engine.captureOne(session, { type: "tool/result", data: { turn: 1, message: { toolCallId: id, content: [{ type: "text", text: `output ${id}` }] } } });
    if (record?.ok) landed.push(id);
    else await say({ failed: id, reason: record?.reason });
    if (rest[1]) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(rest[1]));
  }
  await say({ landed });
  if (rest[2] === "exit") process.exit(0);
} else if (role === "open-many") {
  process.env.STRATA_SHADOW_DIR = root;
  const { fakeContext } = await import("../../helpers/fake-dsh.mjs");
  const { default: Engine } = await import("../../../index.js");
  const engine = new Engine(fakeContext(), {});
  const landed = [];
  await say({ ready: true });
  for (let i = 0; i < Number(rest[0]); i += 1) {
    while (!existsSync(join(root, `.go-${i}`)));
    // Sweep the write across the whole delete.
    const until = performance.now() + (i % 60) / 30;
    while (performance.now() < until);
    const id = `call-${i}`;
    const record = engine.captureOne({ id: `${key}-${i}`, snapshotEvents: () => [] }, { type: "tool/result", data: { turn: 1, message: { toolCallId: id, content: [{ type: "text", text: `output ${id}` }] } } });
    if (record?.ok) landed.push(id);
    else await say({ failed: id, reason: record?.reason });
  }
  await say({ landed });
} else if (role === "recover") {
  const A = await import("../../../lib/archive.js");
  await say({ result: A.recoverAside(root) });
  process.exit(0);
}
