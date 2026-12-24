// follow-state.test.mjs: `count` looks in a row; reports how many could be begun.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { followDeletedSessions } from "../../lib/follow.js";

const [archiveRoot, root, count] = process.argv.slice(2);
const log = (id) => join(root, "proj", id, "session.v3.jsonl");
const ctx = { sessionPersistence: { config: { root }, stat: async (id) => (existsSync(log(id)) ? { location: { kind: "jsonl", path: log(id) } } : undefined) } };
let begun = 0;
for (let i = 0; i < Number(count); i += 1) {
  const report = await followDeletedSessions(ctx, archiveRoot, {});
  if (report.enabled && report.kept !== "state-unwritable") begun += 1;
}
process.send(begun, () => process.disconnect());
