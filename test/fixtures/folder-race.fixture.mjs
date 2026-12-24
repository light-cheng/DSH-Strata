// One DSH process saving the first tool result of many sessions (session-folder.test.mjs).
// argv: archive root, sessions root, id prefix, rounds. Says { at: i } before each, waits for `.go-<i>`, then says { path }.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fakeContext } from "../helpers/fake-dsh.mjs";

const [archiveRoot, sessions, prefix, rounds] = process.argv.slice(2);
process.env.STRATA_SHADOW_DIR = archiveRoot;
const { default: Engine } = await import("../../index.js");
const engine = new Engine(fakeContext({ services: { sessionPersistence: { config: { root: sessions }, stat: async () => undefined } } }), {});
const say = (message) => new Promise((resolve) => process.send(message, resolve));
process.on("disconnect", () => process.exit());
for (let i = 0; i < Number(rounds); i += 1) {
  await say({ at: i });
  const end = Date.now() + 20_000;
  while (!existsSync(join(archiveRoot, `.go-${i}`))) if (Date.now() > end) process.exit(4);
  const id = `${prefix}${i}`;
  const path = engine.captureOne({ id }, { type: "tool/result", data: { message: { toolCallId: `call-${id}`, content: `output of ${id}` }, turn: 1 } })?.path ?? "";
  await say({ path });
}
process.exit();
