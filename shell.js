// Thin entry. This file must evaluate even when the engine cannot load.
// A throw here leaves stock disabled and /compact waiting.

import { conflictMessage, foreignCompactionOwner, installedConflicts, scopedCompactionKeys } from "./lib/conflicts.js";
import { setTakeover } from "./lib/takeover.js";

let Engine = null;
let Stock = null;
let CompactionEngine = null;
let ManualCompactionError = null;
let loadError = null;

if (process.env.STRATA_ENGINE_FAIL === "import") {
  loadError = new Error("strata: engine import refused");
} else {
  try {
    const engine = await import("./index.js");
    Engine = engine.default;
  } catch (error) {
    loadError = error instanceof Error ? error : new Error(String(error));
  }
}

try {
  const compaction = await import("@deepseek-ai/dsh-compaction");
  CompactionEngine = compaction.CompactionEngine;
  ManualCompactionError = compaction.ManualCompactionError;
} catch (error) {
  loadError ??= error instanceof Error ? error : new Error(String(error));
}

try {
  const stock = await import("@deepseek-ai/dsh-compaction-basic");
  Stock = stock.BasicCompactionEngine;
} catch (error) {
  if (!loadError) loadError = error instanceof Error ? error : new Error(String(error));
}

function reasonText(error) {
  return error instanceof Error ? error.message : String(error);
}

const UNKNOWN_CONFIG_KEY_RE = /BasicCompactionConfig:\s*unknown key "([^"]+)"/;
const MAX_UNKNOWN_KEY_RETRIES = 8;

/**
 * Construct an engine class while stripping unknown BasicCompactionConfig keys
 * (e.g. `compactionRetries` removed in DSH 0.4.0-rc.1) from a shallow copy of
 * `config`, up to 8 retries. Real config errors and unknown keys absent from
 * `config` still throw.
 */
export function constructWithConfigCompat(EngineClass, ctx, config) {
  const cfg = config && typeof config === "object" && !Array.isArray(config) ? { ...config } : config;
  for (let attempt = 0; attempt <= MAX_UNKNOWN_KEY_RETRIES; attempt += 1) {
    try {
      return new EngineClass(ctx, cfg);
    } catch (error) {
      const key = reasonText(error).match(UNKNOWN_CONFIG_KEY_RE)?.[1];
      if (!key || !cfg || typeof cfg !== "object" || !Object.hasOwn(cfg, key) || attempt === MAX_UNKNOWN_KEY_RETRIES) {
        throw error;
      }
      releaseCompaction(ctx);
      delete cfg[key];
      ctx?.logger?.info?.(`strata: ignoring unsupported BasicCompactionConfig key "${key}"`);
    }
  }
}

export function preflightConfig(config = {}) {
  if (!config || typeof config !== "object") return;
  const threshold = config.thresholdRatio;
  if (typeof threshold !== "number") return;
  if (config.retainTokens !== undefined) return;
  const ratio = config.retainRatio ?? 0.16;
  if (ratio >= threshold) {
    throw new Error(`BasicCompactionConfig: retainRatio (${ratio}) must be less than the resolved thresholdRatio (${threshold})`);
  }
}

function releaseCompaction(ctx) {
  const store = ctx?.reflect?.store;
  if (!store) return false;
  // Only this context's scope: other presets' engines live in the same store.
  for (const key of scopedCompactionKeys(ctx)) {
    if (store[key]?.name !== "compaction") continue;
    if (store[key]?.fiber && ctx.fiber && store[key].fiber !== ctx.fiber) continue;
    delete store[key];
    if (ctx.fiber?.store) delete ctx.fiber.store.compaction;
    return true;
  }
  return false;
}

function visibleTakeover(ctx, reason) {
  const line = `strata: ${MARK}。${reason}`;
  console.error(line);
  ctx?.logger?.warn?.(line);
}

const MARK = "本会话未接管";

const UnavailableCompaction = CompactionEngine
  ? class extends CompactionEngine {
    constructor(ctx, reason) {
      super(ctx);
      this.reason = reason;
      ctx.logger?.warn?.(`strata: ${MARK}。压缩没有装上，这一刀没有执行。${reason}`);
    }

    compactIfNeeded() {
      return Promise.reject(new Error(`strata: ${MARK}。压缩没有装上，这一刀没有执行。${this.reason}`));
    }

    compactNow() {
      const message = `strata: ${MARK}。压缩没有装上，这一刀没有执行。${this.reason}`;
      if (ManualCompactionError) return Promise.reject(new ManualCompactionError("summary", message));
      return Promise.reject(new Error(message));
    }
  }
  : null;

/** What the entry needs even when no engine class loaded (the DSH 0.2 stock list). */
const BASE_INJECT = ["llm", "tokenMeter", "sessions"];

/** @param {any} inject @returns {[string, boolean][]} [name, required] pairs. */
function injectEntries(inject) {
  if (Array.isArray(inject)) return inject.map((name) => [String(name), true]);
  if (!inject || typeof inject !== "object") return [];
  if (Array.isArray(inject.required) || Array.isArray(inject.optional)) {
    return [
      ...(inject.required || []).map((name) => [String(name), true]),
      ...(inject.optional || []).map((name) => [String(name), false]),
    ];
  }
  return Object.entries(inject).map(([name, spec]) => [name, spec?.required !== false]);
}

/**
 * The entry's inject list: the baseline plus whatever the engine classes it
 * may construct declare. The entry, not the engine, is the plugin cordis
 * sees, so a service the stock engine reads in its constructor must be
 * declared here. DSH 0.3 added `sessionProjections`; a fixed copy of the 0.2
 * list made cordis refuse it at the root, the root engine fell back to
 * "unavailable", and the tools row registered nothing (issue #28).
 * @param {...any} classes - engine classes (null when they failed to load).
 */
export function entryInject(...classes) {
  const merged = new Map(BASE_INJECT.map((name) => [name, true]));
  for (const cls of classes) {
    for (const [name, required] of injectEntries(cls?.inject)) merged.set(name, (merged.get(name) ?? false) || required);
  }
  if ([...merged.values()].every(Boolean)) return [...merged.keys()];
  return Object.fromEntries([...merged].map(([name, required]) => [name, { required }]));
}

export default class StrataEntry {
  static inject = entryInject(Stock, Engine);
  static Config = Stock?.Config || Engine?.Config;

  constructor(ctx, config, deps = {}) {
    const ActiveEngine = deps.Engine === undefined ? Engine : deps.Engine;
    const ActiveStock = deps.Stock === undefined ? Stock : deps.Stock;
    // Another plugin already provides ctx.compaction: do not provide a second
    // one (cordis would throw) and do not release theirs. Yield quietly-but-loudly.
    const foreign = foreignCompactionOwner(ctx);
    if (foreign) {
      const reason = `另一个插件 <${foreign}> 已经提供压缩。 Another plugin <${foreign}> already provides compaction.`;
      visibleTakeover(ctx, reason);
      setTakeover("yielded", reason);
      return /** @type {any} */ ({ strataPassive: true, reason });
    }
    let cause = loadError;
    let skipStock = process.env.STRATA_ENGINE_FAIL === "construct";
    if (skipStock) cause = new Error("strata: constructor refused");
    const conflicts = installedConflicts();
    let conflicted = false;
    if (conflicts.length > 0 && !cause) {
      cause = new Error(conflictMessage(conflicts));
      conflicted = true;
    }
    if (!loadError && !skipStock && !conflicted) {
      try {
        preflightConfig(config);
      } catch (error) {
        cause = error instanceof Error ? error : new Error(String(error));
        skipStock = true;
      }
    }
    if (!loadError && !skipStock && !conflicted && ActiveEngine) {
      try {
        const engine = constructWithConfigCompat(ActiveEngine, ctx, config);
        setTakeover("active");
        return engine;
      } catch (error) {
        cause = error instanceof Error ? error : new Error(String(error));
        releaseCompaction(ctx);
        skipStock = true;
      }
    }
    cause ??= new Error("strata: engine missing");
    if (!skipStock && process.env.STRATA_STOCK_FAIL !== "1" && ActiveStock) {
      try {
        visibleTakeover(ctx, `这一轮用原版压缩。${reasonText(cause)}`);
        const stock = constructWithConfigCompat(ActiveStock, ctx, config);
        setTakeover("stock", reasonText(cause));
        return stock;
      } catch (error) {
        cause = error instanceof Error ? error : new Error(String(error));
        releaseCompaction(ctx);
      }
    }
    visibleTakeover(ctx, reasonText(cause));
    setTakeover("unavailable", reasonText(cause));
    if (!UnavailableCompaction) throw new Error(`strata: ${MARK}。压缩接口没有装上。${reasonText(cause)}`);
    return new UnavailableCompaction(ctx, reasonText(cause));
  }
}
