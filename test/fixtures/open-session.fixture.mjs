// A DSH process with one session open (owner-many.test.mjs). argv: archive root, session id.
// "save": one tool result into its archive; "old": claim it the way 0.5.5 does; "exit"; { clean } or { state }: a
// cleanup, or ownerState, as this process sees it.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeContext } from "../helpers/fake-dsh.mjs";

const [archiveRoot, id] = process.argv.slice(2);
process.env.STRATA_SHADOW_DIR = archiveRoot;
const { default: Engine } = await import("../../index.js");
const { archiveUpkeep } = await import("../../gate.js");
const { followDeletedSessions } = await import("../../lib/follow.js");
const { ownerState } = await import("../../lib/owner.js");
const { rotateShadow } = await import("../../shadow.js");
const HOUR = 3_600_000;
const clean = {
  "keep days": () => archiveUpkeep({ archiveDir: archiveRoot, archiveKeepDays: 1, archiveMaxMB: 0 }, undefined, Date.now() + 48 * HOUR, { sessions: { list: () => [] } }),
  "size cap": () => rotateShadow({ dir: archiveRoot, incomingBytes: 10, protectPath: "", sessionKey: "mine", cap: 100 }),
  async follow(root) {
    const ctx = { sessionPersistence: { config: { root }, stat: async (name) => {
      const path = join(root, "proj", name, "session.v3.jsonl");
      return existsSync(path) ? { location: { kind: "jsonl", path } } : undefined;
    } } };
    for (const at of [0, 12, 25, 26]) await followDeletedSessions(ctx, archiveRoot, { now: Date.now() + at * HOUR });
  },
};
const engine = new Engine(fakeContext(), {});
let n = 0;
process.on("message", async (message) => {
  if (message === "exit") process.exit();
  if (message.state) return process.send(ownerState(join(archiveRoot, id)));
  if (message.clean) await clean[message.clean](message.root);
  else if (message === "old") {
    mkdirSync(join(archiveRoot, id), { recursive: true });
    writeFileSync(join(archiveRoot, id, "owner"), String(process.pid));
  } else engine.captureOne({ id }, { type: "tool/result", data: { message: { toolCallId: `call-${process.pid}-${++n}`, content: "x".repeat(500) }, turn: 1 } });
  process.send("done");
});
process.send("done");
