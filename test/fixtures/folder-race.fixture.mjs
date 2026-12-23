// One DSH process saving the first tool result of many sessions (session-folder.test.mjs).
// argv: archive root, sessions root, id prefix, rounds. Waits for `.go-<i>` before each.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fakeContext } from "../helpers/fake-dsh.mjs";

const [archiveRoot, sessions, prefix, rounds] = process.argv.slice(2);
process.env.STRATA_SHADOW_DIR = archiveRoot;
const { default: Engine } = await import("../../index.js");
const engine = new Engine(fakeContext({ services: { sessionPersistence: { config: { root: sessions }, stat: async () => undefined } } }), {});
process.send("ready");
const paths = [];
for (let i = 0; i < Number(rounds); i += 1) {
  while (!existsSync(join(archiveRoot, `.go-${i}`)));
  const id = `${prefix}${i}`;
  paths.push(engine.captureOne({ id }, { type: "tool/result", data: { message: { toolCallId: `call-${id}`, content: `output of ${id}` }, turn: 1 } })?.path ?? "");
}
process.send(paths, () => process.exit());
