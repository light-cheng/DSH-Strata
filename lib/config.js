// The settings page's Config (strata-gate row). Kept apart from settings.js so
// the engine never depends on schemastery loading. Labels and descriptions for
// the page live in client.js (zh / en); these descriptions document the keys.

import z from "@deepseek-ai/schemastery";
import { PAGE_DEFAULTS } from "./settings.js";

const percent = (fallback) => z.number().min(1).max(95).step(1).default(fallback);

/** Percentages are whole numbers of the context window. */
export const Config = z.object({
  mode: z.union([z.const("cost"), z.const("quality"), z.const("custom")]).default(PAGE_DEFAULTS.mode).description("cost | quality | custom"),
  autoFold: z.boolean().default(PAGE_DEFAULTS.autoFold).description("Automatic digests when nudges go unanswered"),
  nudge: z.boolean().default(PAGE_DEFAULTS.nudge).description("Remind the model to fold"),
  autoFoldPct: percent(PAGE_DEFAULTS.autoFoldPct).description("custom: auto-fold line, % of window"),
  autoFoldForcePct: percent(PAGE_DEFAULTS.autoFoldForcePct).description("custom: force line, % of window"),
  autoFoldTargetPct: percent(PAGE_DEFAULTS.autoFoldTargetPct).description("custom: fold target, % of the room after fixed overhead"),
  protectedTailPct: z.number().min(0).max(50).step(1).default(PAGE_DEFAULTS.protectedTailPct).description("custom: protected tail cap, % of window (0 = no cap)"),
  midTurnFold: z.boolean().default(PAGE_DEFAULTS.midTurnFold).description("custom: digests of earlier turns before a step"),
  midTurnCurrent: z.boolean().default(PAGE_DEFAULTS.midTurnCurrent).description("custom: also the current turn's finished rounds"),
  autoFoldMaxTokens: z.number().min(0).step(1).default(PAGE_DEFAULTS.autoFoldMaxTokens).description("Token cap (0 = off): folding starts at this many tokens (reminders first, automatic fold after 2 unanswered ones, no waiting at the force line); force 1.2×, hard force 1.3×, target ~0.6× follow; under 64000 reads as 64000"),
  archiveDir: z.string().default(PAGE_DEFAULTS.archiveDir).description("Archive folder; empty = <DSH home>/strata"),
  archiveMaxMB: z.number().min(0).step(1).default(PAGE_DEFAULTS.archiveMaxMB).description("Warn above this archive size (MB); 0 = no warning; nothing is deleted"),
  archiveCapMB: z.number().min(0).step(1).default(PAGE_DEFAULTS.archiveCapMB).description("Optional archive size cap (MB); 0 = no cap (default); STRATA_SHADOW_MAX_MB wins"),
  archiveKeepDays: z.number().min(0).step(1).default(PAGE_DEFAULTS.archiveKeepDays).description("Delete archives of ended sessions after N days; 0 = never; archived sessions expire too"),
  dockDetails: z.boolean().default(PAGE_DEFAULTS.dockDetails).description("Status bar: always show the full sentence (display only)"),
  takeOverChatPreset: z.boolean().default(PAGE_DEFAULTS.takeOverChatPreset).description("Also take over DSH's built-in chat preset (restart to apply)"),
}).i18n({
  zh: {
    mode: "模式：成本优先（默认）/ 质量优先 / 自定义。立即生效（下一次轮末或下一步）。",
    autoFold: "自动折叠：提醒没有回应时，Strata 自己把最早的内容折成摘要。立即生效。",
    nudge: "提醒模型折叠。关掉后只靠自动折叠；compress 工具仍可用。立即生效。",
    autoFoldPct: "仅自定义模式：自动折叠线（占窗口的百分比）。立即生效。",
    autoFoldForcePct: "仅自定义模式：强制折叠线。立即生效。",
    autoFoldTargetPct: "仅自定义模式：折叠目标（固定开销之外剩余空间的百分比）。立即生效。",
    protectedTailPct: "仅自定义模式：受保护末尾上限（占窗口的百分比，0 = 不设上限）。立即生效。",
    midTurnFold: "仅自定义模式：轮中摘要（每一步之前折叠更早的轮次）。立即生效。",
    midTurnCurrent: "仅自定义模式：轮中摘要也折叠当前轮已完成的工具轮次。立即生效。",
    autoFoldMaxTokens: "折叠上限（token 数，0 = 关闭，默认关闭）：上下文到这个数就开始折叠：先提醒模型，连续 2 次没回应就自动折叠，涨到强制折叠线则不再等提醒；强制折叠线 1.2 倍、硬强制线 1.3 倍、折叠目标约 0.6 倍随之推算。低于 64000 按 64000。所有模式都生效。立即生效。",
    archiveDir: "存档位置；留空 = <DSH 主目录>/strata。对新会话生效。",
    archiveMaxMB: "存档总大小超过这个值（MB）时提醒，默认 1024；0 = 不提醒。这个提醒不删文件。立即生效。",
    archiveCapMB: "存档总量上限（MB）；0 = 不设上限（默认），存档一直保留。大于 0 时，超过上限会删已结束会话里最旧的原文文件；当前会话、DSH 里已归档的会话和折叠记录不删。环境变量 STRATA_SHADOW_MAX_MB 优先。立即生效。",
    archiveKeepDays: "自动删除超过 N 天未使用的已结束会话的存档；0 = 从不删除（默认）。DSH 里已归档的会话到期也会清理。立即生效。",
    dockDetails: "底部栏显示详情：打开后底部栏一直显示完整详情；关闭时只显示简短状态，新提示会先停留 8 秒，再收进悬停时的浮窗。只影响显示。立即生效。",
    takeOverChatPreset: "接管 chat 预设：关闭（默认）时 DSH 内置的 chat 预设继续用官方压缩；打开后也由 Strata 管理。重启 DSH 后生效。",
  },
  en: {
    mode: "Mode: cost first (default) / quality first / custom. Applies immediately (next turn end or step).",
    autoFold: "Automatic folds: when nudges go unanswered, Strata digests the oldest work itself. Applies immediately.",
    nudge: "Remind the model to fold. Off leaves folding to automatic digests; compress stays available. Applies immediately.",
    autoFoldPct: "Custom mode only: auto-fold line (% of the window). Applies immediately.",
    autoFoldForcePct: "Custom mode only: force line. Applies immediately.",
    autoFoldTargetPct: "Custom mode only: fold target (% of the room left after fixed overhead). Applies immediately.",
    protectedTailPct: "Custom mode only: protected tail cap (% of the window, 0 = no cap). Applies immediately.",
    midTurnFold: "Custom mode only: mid-turn digests (earlier turns, before a step). Applies immediately.",
    midTurnCurrent: "Custom mode only: mid-turn digests also cover the current turn's finished tool rounds. Applies immediately.",
    autoFoldMaxTokens: "Token cap (0 = off, the default): folding starts once the context reaches this many tokens, even when the percentage line is higher: Strata reminds the model first, folds by itself after 2 unanswered reminders, and stops waiting at the force line. The force line (1.2×), hard force line (1.3×) and target (about 0.6×) follow. Under 64000 reads as 64000. Every mode. Applies immediately.",
    archiveDir: "Archive folder; empty = <DSH home>/strata. Applies to new sessions.",
    archiveMaxMB: "Warn when all archives together exceed this size (MB), default 1024; 0 = never. The warning deletes nothing. Applies immediately.",
    archiveCapMB: "Archive size cap (MB); 0 = no cap (default), archives are kept. Above 0, the oldest full-text files of ended sessions are deleted past the cap; the current session, sessions archived in DSH and fold records are never removed. STRATA_SHADOW_MAX_MB wins. Applies immediately.",
    archiveKeepDays: "Delete archives of ended sessions unused for N days; 0 = never (default). Sessions archived in DSH are cleaned up too once they expire. Applies immediately.",
    dockDetails: "Show details in the status bar: on, the status bar always shows the full details; off, it shows a short status, and new notices stay for 8 seconds before moving into the hover card. Display only. Applies immediately.",
    takeOverChatPreset: "Take over the chat preset: off (default), DSH's built-in chat preset keeps stock compaction; on, Strata manages it too. Restart DSH to apply.",
  },
}).volatile();

