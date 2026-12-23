// A DSH process with one session open (owner-many.test.mjs). argv: archive root, session id.
// "save": one tool result into its archive; "old": claim it the way 0.5.5 does; "exit".
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeContext } from "../helpers/fake-dsh.mjs";

const [archiveRoot, id] = process.argv.slice(2);
process.env.STRATA_SHADOW_DIR = archiveRoot;
const { default: Engine } = await import("../../index.js");
const engine = new Engine(fakeContext(), {});
let n = 0;
process.on("message", (message) => {
  if (message === "exit") process.exit();
  if (message === "old") {
    mkdirSync(join(archiveRoot, id), { recursive: true });
    writeFileSync(join(archiveRoot, id, "owner"), String(process.pid));
  } else engine.captureOne({ id }, { type: "tool/result", data: { message: { toolCallId: `call-${process.pid}-${++n}`, content: "x".repeat(500) }, turn: 1 } });
  process.send("done");
});
process.send("done");
