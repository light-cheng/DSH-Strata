// DSH 0.3's built-in `chat` preset (loader row `preset-chat`, preset id
// `chat`, dsh-web-app/presets/chat.patch.yml) stays on stock compaction unless
// the settings page's `takeOverChatPreset` is on. Every other preset is taken
// over as before (#27 / #31).
import "./helpers/isolated-home.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { after, afterEach, test } from "node:test";
import { fakeContext } from "./helpers/fake-dsh.mjs";

const root = mkdtempSync(join(tmpdir(), "strata-preset-chat-"));
process.env.STRATA_SHADOW_DIR = join(root, "archive");
delete process.env.STRATA_TAKE_OVER_CHAT_PRESET;
const { default: Gate, rewritePresetConfig } = await import("../gate.js");
const { PAGE_DEFAULTS, readSettings, setPageConfig } = await import("../lib/settings.js");
after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => setPageConfig(null));

const STOCK = "@deepseek-ai/dsh-compaction-basic";
const OURS = "@lightcheng/dsh-strata";
const AGENT_PRESET = "@deepseek-ai/dsh-agent-preset";

/** chat.patch.yml's preset definition (DSH 0.3.0-rc.4), trimmed to the rows that matter. */
function chatDefinition() {
  return {
    id: "chat",
    order: 2,
    plugins: [
      { id: "persona", name: "@deepseek-ai/dsh-persona" },
      { id: "latest-reminder", name: "@deepseek-ai/dsh-latest-reminder" },
      { id: "tool-web", name: "@deepseek-ai/dsh-tool-web", config: { fetch: true } },
      {
        id: "compaction",
        name: "cordis:group",
        group: true,
        isolate: { compaction: true },
        config: [
          { id: "compaction-basic", name: STOCK },
          { id: "command-compact", name: "@deepseek-ai/dsh-command-compact" },
        ],
      },
    ],
  };
}

const chatRow = () => ({ id: "preset-chat", name: AGENT_PRESET, config: chatDefinition() });

function definition(id) {
  const out = chatDefinition();
  out.id = id;
  return out;
}

const row = (id) => ({ id: `preset-${id}`, name: AGENT_PRESET, config: definition(id) });

function engine(def) {
  return def.plugins.find((item) => item.id === "compaction").config[0].name;
}

class RevisionRegistry {
  constructor() {
    this.definitions = new Map();
    this.calls = [];
  }

  async register(def) {
    this.calls.push(def);
    const record = { config: def, ready: Promise.resolve() };
    this.definitions.set(def.id, record);
    record.ready = this.activate(record);
    await record.ready;
    return async () => this.definitions.delete(def.id);
  }

  async activate(record) {
    record.generation = { engine: engine(record.config), retired: false };
  }

  async collect() {}
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

// ------------------------------------------------------------ setting

test("takeOverChatPreset: off by default, follows the page, STRATA_TAKE_OVER_CHAT_PRESET wins", () => {
  assert.equal(PAGE_DEFAULTS.takeOverChatPreset, false);
  assert.equal(readSettings({}, null).takeOverChatPreset, false);
  assert.equal(readSettings({}, { takeOverChatPreset: true }).takeOverChatPreset, true);
  assert.equal(readSettings({ STRATA_TAKE_OVER_CHAT_PRESET: "off" }, { takeOverChatPreset: true }).takeOverChatPreset, false);
  assert.equal(readSettings({ STRATA_TAKE_OVER_CHAT_PRESET: "1" }, null).takeOverChatPreset, true);
});

// ------------------------------------------------------------ loader rows

test("default: the preset-chat row keeps the stock engine and is not reported", () => {
  const ctx = fakeContext();
  new Gate(ctx);
  const [hook] = ctx.handlers.get("internal/config");
  const input = chatRow();
  const out = hook(null, () => input);
  assert.equal(engine(out.config), STOCK);
  assert.equal(out, input, "the row passes through untouched");
  assert.equal(rewritePresetConfig(chatDefinition(), true).plugins[3].config[0].name, STOCK, "the bare definition too");
  assert.equal(ctx.logs.filter((line) => /预设 (preset-)?chat/.test(line)).length, 0, ctx.logs.join("\n"));
});

test("default: every other preset is still taken over", () => {
  const ctx = fakeContext();
  new Gate(ctx);
  const [hook] = ctx.handlers.get("internal/config");
  for (const id of ["standard", "ptc", "minimal", "cordis", "ops-ptc", "team-review"]) {
    assert.equal(engine(hook(null, () => row(id)).config), OURS, id);
  }
});

test("on: the preset-chat row is taken over", () => {
  const ctx = fakeContext();
  new Gate(ctx, { takeOverChatPreset: true });
  const [hook] = ctx.handlers.get("internal/config");
  assert.equal(engine(hook(null, () => chatRow()).config), OURS);
  assert.ok(ctx.logs.some((line) => /预设 preset-chat 已换包 @lightcheng\/dsh-strata/.test(line)), ctx.logs.join("\n"));
});

// ------------------------------------------------------------ runtime registration

test("default: chat registered at runtime keeps the stock engine; ops-ptc is still taken over", async () => {
  const registry = new RevisionRegistry();
  const ctx = fakeContext({ services: { agentPresets: registry } });
  new Gate(ctx);
  const chat = chatDefinition();
  await registry.register(chat);
  assert.equal(registry.calls[0], chat, "handed over as is");
  await registry.register(definition("ops-ptc"));
  assert.equal(engine(registry.calls[1]), OURS);
});

test("on: chat registered at runtime is taken over", async () => {
  const registry = new RevisionRegistry();
  const ctx = fakeContext({ services: { agentPresets: registry } });
  new Gate(ctx, { takeOverChatPreset: true });
  await registry.register(chatDefinition());
  assert.equal(engine(registry.calls[0]), OURS);
});

test("default: chat registered before the gate is not taken over in place and not warned about", async () => {
  const registry = new RevisionRegistry();
  await registry.register(chatDefinition());
  await registry.register(definition("ops-ptc"));
  const ctx = fakeContext({ services: { agentPresets: registry } });
  new Gate(ctx);
  await settle();
  assert.equal(engine(registry.definitions.get("chat").config), STOCK);
  assert.equal(registry.definitions.get("chat").generation.engine, STOCK);
  assert.equal(engine(registry.definitions.get("ops-ptc").config), OURS, "ops-ptc still is");
  assert.equal(ctx.logs.filter((line) => /chat/.test(line)).length, 0, ctx.logs.join("\n"));
});

test("on: chat registered before the gate is taken over in place", async () => {
  const registry = new RevisionRegistry();
  await registry.register(chatDefinition());
  const ctx = fakeContext({ services: { agentPresets: registry } });
  new Gate(ctx, { takeOverChatPreset: true });
  await settle();
  assert.equal(registry.definitions.get("chat").generation.engine, OURS);
});

// ------------------------------------------------------------ settings page

function loadClient() {
  let mod;
  const createElement = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() });
  const react = { createElement, useEffect() {}, useLayoutEffect() {}, useRef() {}, useState() {} };
  const window = { __ModuleLoader__: { load: ({ factory }) => { mod = factory(() => react); } } };
  runInNewContext(readFileSync(new URL("../client.js", import.meta.url), "utf8"), { window });
  return mod.__test;
}

test("settings page: the chat switch, off by default, zh / en, says it needs a restart", () => {
  const { DEFAULTS, settingsEn, settingsZh } = loadClient();
  assert.equal(DEFAULTS.takeOverChatPreset, false);
  assert.equal(settingsZh.takeOverChatPreset, "接管 chat 预设");
  assert.equal(settingsEn.takeOverChatPreset, "Take over the chat preset");
  assert.match(settingsZh.takeOverChatPresetHint, /重启 DSH 后生效/);
  assert.match(settingsEn.takeOverChatPresetHint, /Restart DSH to apply\./);
  assert.match(settingsZh.takeOverChatPresetHint, /官方压缩/);
  assert.match(settingsEn.takeOverChatPresetHint, /stock compaction/);
});
