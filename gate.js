import { createRequire } from "node:module";
import { configConflicts, conflictMessage, installedConflicts, strataLayers } from "./lib/conflicts.js";
import { registerGuiRoutes } from "./lib/gui-routes.js";
import { createBudget } from "./lib/budget.js";
import { pageConfig, setPageConfig, readSettings } from "./lib/settings.js";
import { checkSettingsReset, profileDirOf } from "./lib/reset.js";
import { profileName, stateDir } from "./lib/state.js";
import { openSessions } from "./lib/open-sessions.js";
import { archiveRootFor, archiveTotals, endedArchives, purgeSessions, recoverAside, sweepArchiveTemps } from "./lib/archive.js";
import { sweepTemps } from "./lib/atomic.js";
import { pidAlive } from "./lib/owner.js";
import { followDeletedSessions, onRootConfirmed } from "./lib/follow.js";
import { createDiagnosisService, DIAGNOSIS_SERVICE, noteConfigConflicts } from "./lib/diagnosis.js";
import { ARCHIVE_SERVICE, createArchiveService } from "./lib/archive-service.js";
import { setFamilySource, strataFamily } from "./lib/strata-family.js";

// The settings page's Config. Loaded apart so a schemastery failure leaves
// the gate (and every preset's engine) working with built-in defaults.
let PageConfig;
try {
  PageConfig = (await import("./lib/config.js")).Config;
} catch {}

const STOCK = "@deepseek-ai/dsh-compaction-basic";
const OURS = "@lightcheng/dsh-strata";
const AGENT_PRESET = "@deepseek-ai/dsh-agent-preset";
// Known preset ids: the four web presets and dsh-ops' OPS (PTC). Any other
// agent-preset row that carries the stock engine is recognized by its shape.
const PRESET_IDS = new Set([
  "standard", "ptc", "minimal", "cordis", "ops-ptc",
  "preset-standard", "preset-ptc", "preset-minimal", "preset-cordis", "preset-ops-ptc",
]);
// DSH 0.3's built-in chat preset: loader row `preset-chat`, preset id `chat`
// (dsh-web-app/presets/chat.patch.yml, also in dsh-sdk-preset). It carries the
// stock engine like the others, but stays on stock compaction unless the
// settings page's takeOverChatPreset is on (read when presets load, so a
// change applies after a DSH restart).
const CHAT_IDS = new Set(["chat", "preset-chat"]);
const WRAPPED = Symbol.for("strata.presetRegistryWrap");
const CORDIS_ORIGINAL = Symbol.for("cordis.original");
export const GATE_SERVICE = "strataPresetGate";
export const PRESET_ENGINE_CONFIG = {
  auto: true,
  thresholdRatio: 0.8,
  headroomTokens: 65536,
  retainTokens: 8192,
  compactionRetries: 0,
};

const require = createRequire(import.meta.url);

export function packageLoadable(load = (name) => require(name)) {
  try {
    load(OURS);
    return true;
  } catch (error) {
    // The shell uses top-level await so a failed engine does not fail this package.
    // require() refuses that shape even when import() can load it.
    if (error?.code !== "ERR_REQUIRE_ASYNC_MODULE" && error?.code !== "ERR_REQUIRE_ESM") return false;
    try {
      require.resolve(OURS);
      return true;
    } catch {
      return false;
    }
  }
}

/** Whether a plugin tree names the stock engine anywhere (plugins, group rows, nested configs). */
function carriesStock(node) {
  if (Array.isArray(node)) return node.some(carriesStock);
  if (!node || typeof node !== "object") return false;
  if (node.name === STOCK) return true;
  return carriesStock(node.plugins) || (typeof node.config === "object" && carriesStock(node.config));
}

function isChat(node) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return false;
  if (CHAT_IDS.has(node.id)) return true;
  const config = node.config && typeof node.config === "object" && !Array.isArray(node.config) ? node.config : null;
  return Boolean(config) && CHAT_IDS.has(config.id);
}

/** The chat preset while takeOverChatPreset is off: no rewrite, no in-place takeover, no report. */
function leftStock(node) {
  if (!isChat(node)) return false;
  try {
    return readSettings().takeOverChatPreset !== true;
  } catch {
    return true;
  }
}

function isPreset(node) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return false;
  if (leftStock(node)) return false;
  if (PRESET_IDS.has(node.id)) return true;
  const config = node.config && typeof node.config === "object" && !Array.isArray(node.config) ? node.config : null;
  if (config && PRESET_IDS.has(config.id)) return true;
  // Any other agent-preset row (third-party presets) that carries the stock engine.
  return node.name === AGENT_PRESET && Boolean(config) && carriesStock(config.plugins);
}

function withEngineConfig(entry) {
  const previous = entry.config && typeof entry.config === "object" && !Array.isArray(entry.config) ? entry.config : {};
  return { ...PRESET_ENGINE_CONFIG, ...previous };
}

function rewriteEntry(entry, loadable) {
  if (!entry || typeof entry !== "object") return entry;
  const next = { ...entry };
  if (entry.name === STOCK) {
    if (!loadable) return entry;
    next.name = OURS;
    next.config = withEngineConfig(entry);
    return next;
  }
  if (Array.isArray(entry.config)) next.config = entry.config.map((item) => rewriteEntry(item, loadable));
  else if (entry.config && typeof entry.config === "object") next.config = rewriteNode(entry.config, loadable);
  return next;
}

function rewriteNode(node, loadable) {
  if (Array.isArray(node)) return node.map((item) => rewriteEntry(item, loadable));
  if (!node || typeof node !== "object") return node;
  const next = { ...node };
  if (Array.isArray(node.plugins)) next.plugins = node.plugins.map((item) => rewriteEntry(item, loadable));
  if (Array.isArray(node.config)) next.config = node.config.map((item) => rewriteEntry(item, loadable));
  else if (node.config && typeof node.config === "object") next.config = rewriteNode(node.config, loadable);
  return next;
}

export function rewritePresetConfig(config, loadable = packageLoadable()) {
  if (!isPreset(config)) return config;
  return rewriteNode(config, loadable);
}

/**
 * Wrap `agentPresets.register` so presets registered at runtime (dsh-ops'
 * OPS (PTC) calls the registry directly; no loader row, so `internal/config`
 * never sees it) get the same rewrite. The wrapper is an own property on the
 * raw service, so a call through cordis's proxy still runs the original with
 * the caller's `this` (the registry owns the preset under the caller's context).
 * @param {object} service - `agentPresets`, possibly a cordis traceable proxy
 * @param {(definition: object) => object} rewrite
 * @returns {(() => void) | null} restore, or null when nothing was wrapped
 */
export function wrapPresetRegistry(service, rewrite) {
  const raw = rawService(service);
  if (!raw) return null;
  const original = raw.register;
  if (typeof original !== "function" || original[WRAPPED]) return null;
  const hadOwn = Object.hasOwn(raw, "register");
  const wrapper = function register(definition, ...rest) {
    let next = definition;
    try {
      next = rewrite(definition);
    } catch {}
    return original.call(this, next, ...rest);
  };
  wrapper[WRAPPED] = true;
  try {
    raw.register = wrapper;
  } catch {
    return null;
  }
  if (raw.register !== wrapper) return null;
  return () => {
    if (raw.register !== wrapper) return;
    if (hadOwn) raw.register = original;
    else delete raw.register;
  };
}

/** The service object behind cordis's traceable proxy. */
function rawService(service) {
  if (!service || typeof service !== "object") return null;
  try {
    return service[CORDIS_ORIGINAL] ?? service;
  } catch {
    return service;
  }
}

/** Records already in the registry that still run the stock engine (registered before the wrapper). */
function stockRecords(service) {
  const raw = rawService(service);
  const rows = [];
  try {
    if (!(raw?.definitions instanceof Map)) return rows;
    for (const [id, record] of raw.definitions) {
      if (leftStock({ id: String(id) }) || leftStock(record?.config)) continue;
      if (carriesStock(record?.config?.plugins)) rows.push({ id: String(id), record });
    }
  } catch {}
  return rows;
}

/**
 * Take over a preset registered before the wrapper existed (cordis may run
 * another plugin's registration before this gate's). Uses the registry's own
 * revision machinery, as a re-registration would: the record gets the
 * rewritten definition and a fresh mount; Agents already bound keep the old
 * revision until they rebind, then it is collected. The registering plugin's
 * disposer still works on the same record. If the new mount fails, the record
 * goes back to the stock revision it had.
 * Relies on AgentPresetRegistry internals (DSH 0.3: `definitions`, `activate`,
 * `collect`); returns false without touching anything when they are missing.
 * @param {object} service - `agentPresets`, possibly a cordis proxy
 * @param {string} id
 * @param {(definition: object) => object} rewrite
 * @returns {Promise<boolean>} whether the preset now runs the rewritten definition
 */
export async function retakePreset(service, id, rewrite) {
  const raw = rawService(service);
  const record = raw?.definitions instanceof Map ? raw.definitions.get(id) : undefined;
  if (!record || typeof record !== "object" || typeof raw.activate !== "function") return false;
  await record.ready;
  if (raw.definitions.get(id) !== record || !carriesStock(record.config?.plugins)) return false;
  const previous = { config: record.config, generation: record.generation, broken: record.broken };
  const next = rewrite(record.config);
  if (!next || next === record.config) return false;
  record.config = next;
  record.generation = undefined;
  delete record.broken;
  record.ready = Promise.resolve(raw.activate(record));
  await record.ready;
  if (record.generation === undefined) {
    // The rewritten preset did not mount: keep the stock revision that worked.
    record.config = previous.config;
    record.generation = previous.generation;
    if (previous.broken === undefined) delete record.broken;
    else record.broken = previous.broken;
    record.ready = Promise.resolve();
    return false;
  }
  const old = previous.generation;
  if (old && typeof old === "object") {
    old.retired = true;
    try {
      if (typeof raw.collect === "function") await raw.collect(old);
    } catch {}
  }
  return true;
}

function engineEntry(node) {
  if (!node || typeof node !== "object") return null;
  if (node.name === OURS) return node;
  const nested = [];
  if (Array.isArray(node.plugins)) nested.push(...node.plugins);
  if (Array.isArray(node.config)) nested.push(...node.config);
  else if (node.config && typeof node.config === "object") nested.push(node.config);
  for (const item of nested) {
    const found = engineEntry(item);
    if (found) return found;
  }
  return null;
}

const DAY = 24 * 60 * 60 * 1000;
/** Archive upkeep runs at most this often per process. */
const UPKEEP_MS = 6 * 60 * 60 * 1000;

/**
 * Archive upkeep: warn above the size warning line (never deletes for it), and
 * with archiveKeepDays > 0 (off by default) delete archives of ended sessions
 * untouched for that many days. Sessions archived in DSH expire like any other:
 * the user who sets keep-days asked for it (only `/strata purge ended` keeps
 * archived sessions). Also removes temp files of exited processes. `ctx`: where
 * DSH's open sessions are read (lib/open-sessions.js).
 */
export function archiveUpkeep(settings = readSettings(), logger = undefined, now = Date.now(), ctx = undefined) {
  const root = archiveRootFor(settings);
  const result = { root, removed: null, totals: null, overCap: false };
  recoverAside(root);
  if (settings.archiveKeepDays > 0) {
    // Keeps what DSH has open, and until this process exits what it has had open.
    // When DSH's list cannot be read, the next upkeep does it.
    const open = ctx ? openSessions(ctx) : { known: true, names: undefined };
    const rows = open.known ? endedArchives(root, { open: open.names, olderThanMs: settings.archiveKeepDays * DAY, now, keepOwnedHere: true }) : [];
    if (rows.length) {
      result.removed = purgeSessions(rows);
      logger?.info?.(`strata: 已删除 ${result.removed.sessions} 个超过 ${settings.archiveKeepDays} 天未使用的会话存档（${(result.removed.bytes / 1048576).toFixed(1)} MB）。`);
    }
  }
  sweepArchiveTemps(root);
  sweepTemps(stateDir(), { alive: pidAlive });
  result.totals = archiveTotals(root);
  if (settings.archiveMaxMB > 0 && result.totals.bytes > settings.archiveMaxMB * 1048576) {
    result.overCap = true;
    logger?.warn?.(`strata: 存档共 ${(result.totals.bytes / 1048576).toFixed(1)} MB，超过设置的 ${settings.archiveMaxMB} MB（不会自动删除；可用 /strata purge ended 清理已结束会话的存档）。`);
  }
  return result;
}

export default class StrataGate {
  static Config = PageConfig;

  constructor(ctx, config) {
    // Settings page values reach every Strata engine through the shared store
    // (lib/settings.js); the engines of rewritten preset rows never see this row.
    const publish = () => {
      try {
        setPageConfig(config ?? {});
      } catch {}
    };
    publish();
    // Settings reset by DSH's startup-failure dialog (lib/reset.js): fingerprint
    // and hint only. The profile folder comes from DSH's profileContext; without
    // one, detection is skipped.
    const resetCheck = () => {
      try {
        let context;
        try {
          context = ctx.get?.("profileContext");
        } catch {}
        checkSettingsReset({ page: pageConfig(), profileDir: profileDirOf(context), profile: profileName(process.env, process.argv, context), logger: ctx.logger });
      } catch {}
    };
    resetCheck();
    // Archives of sessions deleted from disk (lib/follow.js). A look that ran
    // before this process confirmed the session backend did nothing; it looks
    // again as soon as the backend is first confirmed.
    let followRunning = false;
    let unwatchConfirm = null;
    // Set when the gate is unloaded: a look waiting for the session service stops.
    const followStop = new AbortController();
    const follow = () => {
      if (followRunning || followStop.signal.aborted) return;
      followRunning = true;
      let root;
      try {
        root = archiveRootFor(readSettings());
      } catch {
        followRunning = false;
        return;
      }
      followDeletedSessions(ctx, root, { signal: followStop.signal }).then((result) => {
        if (result?.reason === "backend-unconfirmed" && !unwatchConfirm && !followStop.signal.aborted) {
          unwatchConfirm = onRootConfirmed(() => {
            unwatchConfirm = null;
            follow();
          });
        }
      }, () => {}).finally(() => {
        followRunning = false;
      });
    };
    let lastUpkeep = 0;
    const upkeep = () => {
      // A minute's slack: the 6-hour interval runs 30 s behind the first upkeep.
      if (Date.now() - lastUpkeep < UPKEEP_MS - 60_000) return;
      lastUpkeep = Date.now();
      try {
        archiveUpkeep(readSettings(), ctx.logger, Date.now(), ctx);
      } catch {}
      follow();
    };
    const timer = setTimeout(upkeep, 30_000);
    timer.unref?.();
    const interval = setInterval(upkeep, UPKEEP_MS);
    interval.unref?.();
    ctx.on?.("loader/volatile-update", () => {
      publish();
      resetCheck();
      lastUpkeep = 0;
      upkeep();
    });
    ctx.effect?.(() => () => {
      clearTimeout(timer);
      clearInterval(interval);
      followStop.abort();
      unwatchConfirm?.();
      setPageConfig(null);
    }, "strata: settings page values");
    const seen = new Set();
    let warned = false;
    /** §6: with dsh-live-compact or billion-context present, leave presets alone. */
    const conflicted = (preset) => {
      const found = configConflicts(preset);
      noteConfigConflicts(found);
      const conflicts = [...installedConflicts().map((item) => item.name), ...found];
      if (conflicts.length === 0) return false;
      if (!warned) {
        warned = true;
        ctx.logger?.warn?.(`strata: ${conflictMessage([...new Set(conflicts)])}`);
      }
      return true;
    };
    const report = (id, rewritten, loadable) => {
      if (!id || seen.has(String(id))) return;
      seen.add(String(id));
      const engine = engineEntry(rewritten);
      if (engine) {
        const config = engine.config || {};
        ctx.logger?.info?.(`strata: 预设 ${id} 已换包 ${engine.name} thresholdRatio=${config.thresholdRatio} headroomTokens=${config.headroomTokens} retainTokens=${config.retainTokens} compactionRetries=${config.compactionRetries}`);
      } else if (!loadable) {
        ctx.logger?.warn?.(`strata: 本会话未接管预设 ${id}，仍用原版压缩。`);
      }
    };
    ctx.on("internal/config", function (_raw, next) {
      const resolved = next();
      try {
        if (isPreset(resolved) && conflicted(resolved)) return resolved;
        const loadable = packageLoadable();
        const rewritten = rewritePresetConfig(resolved, loadable);
        if (isPreset(resolved)) report(rewritten?.id || rewritten?.config?.id, rewritten, loadable);
        return rewritten;
      } catch {
        return resolved;
      }
    }, { global: true });
    // Presets registered at runtime (dsh-ops' OPS (PTC)) never pass through
    // internal/config: rewrite them where every preset ends up,
    // agentPresets.register. Loader rows arrive already rewritten above and
    // carry no stock engine, so they pass through unchanged.
    const rewriteDefinition = (definition) => {
      if (!definition || typeof definition !== "object" || !carriesStock(definition.plugins)) return definition;
      if (leftStock(definition)) return definition;
      if (conflicted(definition)) return definition;
      const loadable = packageLoadable();
      const rewritten = rewriteNode(definition, loadable);
      report(definition.id, rewritten, loadable);
      return rewritten;
    };
    const retaken = new WeakSet();
    const late = (id, record) => {
      // Conflicts were already reported; Strata not loadable is reported by report().
      if (!carriesStock(record?.config?.plugins) || installedConflicts().length > 0 || !packageLoadable()) return;
      ctx.logger?.warn?.(`strata: 预设 ${id} 在 Strata 之前注册且无法就地接管，本次仍用原版压缩；重新启用提供该预设的插件后由 Strata 接管。`);
    };
    const adopt = (registry, owner) => {
      if (!registry) return;
      const restore = wrapPresetRegistry(registry, rewriteDefinition);
      if (restore) owner.effect?.(() => restore, "strata: agentPresets.register");
      // Registered before the wrapper: take it over in place, or say it stays stock.
      for (const { id, record } of stockRecords(registry)) {
        if (retaken.has(record)) continue;
        retaken.add(record);
        retakePreset(registry, id, rewriteDefinition).then(
          (ok) => ok || late(id, record),
          () => late(id, record),
        );
      }
    };
    const lookup = (from) => {
      try {
        return from?.get?.("agentPresets") ?? from?.agentPresets;
      } catch {
        return undefined;
      }
    };
    // Now, if the registry is up: an inject callback runs only after the
    // plugins applied in the same batch, which may register presets first.
    adopt(lookup(ctx), ctx);
    // And again whenever the registry (re)appears.
    if (typeof ctx.inject === "function") ctx.inject(["agentPresets"], (child) => adopt(lookup(child), child));
    ctx.provide(GATE_SERVICE, {});
    let version = "";
    try {
      version = require("./package.json").version;
    } catch {}
    // Read-only diagnosis status for another plugin's diagnosis session
    // (lib/diagnosis.js): statusBlock({ lang, sessionId }) returns the block or null, never throws.
    try {
      ctx.provide(DIAGNOSIS_SERVICE, createDiagnosisService({ version }));
    } catch {}
    // Read-only, redacted L3 archive lookup for DSH-Slate (`strataArchive` v1, compat: 1).
    try {
      ctx.provide(ARCHIVE_SERVICE, createArchiveService({
        layers: () => strataLayers(ctx),
        fallbackRoot: () => archiveRootFor(readSettings()),
      }));
    } catch {}
    // The settings page's "Works with" card and the two x.family_* diagnosis
    // facts: read from this context's loader and strataBudget on each call.
    const family = () => strataFamily(ctx);
    setFamilySource(family);
    ctx.effect?.(() => () => setFamilySource(null));
    // Composer dock status (Web / Desktop only; a no-op without a web server).
    registerGuiRoutes(ctx, version, { family });
    // Shared token budget for context-injecting plugins (interop §2).
    if (typeof ctx.inject === "function") {
      ctx.inject(["tokenMeter"], (child) => {
        if (typeof child?.provide !== "function") return;
        // v2 lines(session) finds the session's engine through the cordis store (lib/conflicts.js strataLayers).
        child.provide("strataBudget", createBudget({ tokenMeter: child.get?.("tokenMeter") ?? child.tokenMeter, layers: () => strataLayers(ctx) }));
      });
    }
  }
}
