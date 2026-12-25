# dsh-strata 设计草案

状态：草案 v0（2026-11-04），只有设计，还没有实现代码。
目标：做一个 DeepSeek Harness（DSH）上下文插件，合并 dsh-live-compact 和 billion-context 的优点。上下文分层往下沉，需要时可以取回。

> **名字冲突**：npm 上的 `dsh-strata` 已被别人占用（`jsdvjx/dsh-strata`，作者 ccfly-creator，0.12.1，是一个 DSH Web GUI 的滚动条/会话地图插件，2026-08 创建）。包名必须另定，见 §9 的 D1。

---

## 0. 调研依据

| 来源 | 版本 / 提交 | 读了什么 |
|---|---|---|
| dsh-live-compact | 1.0.6，`768eff9`（2026-11-04） | `shell.js` `index.js` `gate.js` `plan.js` `shadow.js` `thunder.js` `cordis.patch.yml` README |
| billion-context | 0.1.212，`23a826d`（2026-11-04） | README、CLIENTS.md（dsh 部分）、TECHNICAL-NOTES、CONFIGURATION、`src/agent/dsh-native.ts` 头部、`dsh-compaction-*.ts`、`kernel/src/compress-tools.ts`、`dsh.bundle.patch.yml`、LICENSE |
| DSH 本机 | Desktop 0.2.1-rc.5（从 `app.asar` 读出） | `@deepseek-ai/dsh-compaction`、`dsh-compaction-basic`、`dsh-session` |
| 兄弟项目 | `../DSH-Mem0` 0.2.3、`../dsh-web-search-tavily` 0.1.0 | 插件结构、patch 写法、发布清单 |

### 0.1 对任务描述的核对

| 原描述 | 结论 |
|---|---|
| live-compact：超过约 20K 后每轮修剪，不调模型 | ✅ `SPINE_MIN_TOKENS` 默认 20000；在 `agent/status → idle` 且本轮已完成时切 |
| 约 74ms，模型摘要 14.5s | ⚠️ 74ms 是 20 题长链路里 **20 刀的总耗时**，模型摘要 14.552s 是原版那次单次摘要。另一场 150 题是 145 刀共 2.2s，约 15ms 一刀 |
| 前缀保持不变 | ✅ 更准确地说：切的是**最新一段已结束的内容**（保护区之前的尾段），切点之前的字节不变 |
| shadow 在 `~/.dsh/compaction-spine/shadow`，上限 128MB | ✅ 按会话分子目录，权限 0700/0600，可用 `SPINE_SHADOW_MAX_BYTES` 改 |
| 保留报错和最近 3 轮工具调用 | ✅ `KEEP_ROUNDS=3`，另有 `KEEP_ROUND_TOKENS=32000` 上限；报错优先进卡片 |
| 官方大压缩的触发线 650K 不变 | ❌ 650K（`BIG_GATE`）是 live-compact **自己停止小切**的线。官方大压缩仍按 `thresholdRatio: 0.8` + `headroomTokens: 65536` 触发，由它继承的 `BasicCompactionEngine` 执行 |
| TUI 下不能用 | ✅ TUI 预设里的原版压缩换不掉 |
| billion-context 注入 4 个工具 | ✅ `compress` `decompress` `search_context` `acp_status`，另有只读的 `acp_cache` |
| `/acp`、`/acp-cache` | ✅ DSH 插件注册了这两个命令 |
| 前缀缓存命中目标 95–97% | ✅ README 原文就是这个数 |
| `bili dsh` 会关掉自动压缩 | ✅ 主平面 `compaction-basic` 设 `auto:false`；Web 预设在加载时禁用，`/compact` 在 Web profile 里也不能用 |
| 代理没有认证 | ✅ 只靠 loopback 和家目录文件权限，没有按会话的授权；多用户机器上不安全 |
| 启动上下文大时要到约 200K 才压缩 | ✅ 第一次压缩在「启动内容 + 50K」（`nudgeGrowthTokens`）。启动约 100K 时会到约 200K |
| 早期阶段 | ✅ README：“Early … Expect rough edges.” |
| MIT 加署名条款 | ✅ 见 §8 |

**任务描述里没写、但影响设计的事实：**

1. **两者工作在不同的层。**
   - live-compact 在 DSH **会话层**：它是 `ctx.compaction` 的提供者（继承 `BasicCompactionEngine`），用 `surfaceOp: replace` 把一段历史换成一条 checkpoint 消息。
   - billion-context 在**网络层**：插件起一个本地代理，改写 `globalThis.fetch`，把模型请求转到 `<proxy>/bili/<url>`。压缩在请求体上做，DSH 自己的会话日志一直是原文，压缩状态存在代理自己的目录里（`~/.local/share/billion-context/`）。
2. **两者抢同一个位置。** live-compact 要占 `ctx.compaction` 并禁用 `compaction-basic`。billion-context 要把 `compaction-basic` 设成 `auto:false`，并用 `internal/config` 把 Web 预设里的压缩行全部禁用。两个同时装，结果取决于加载顺序，而且 billion-context 会把 live-compact 的引擎行一起关掉。**不能共存，只能选一个当主人。**
3. **DSH 的 surface 只有两种操作：`append` 和 `replace`**（一段区间换成一个事件）。没有「展开 / 还原」操作。被替换的原事件还在会话日志里（`compaction/summary.shadowedSeqs`），但不能原地放回 surface。所以「还原」只能是把内容作为新的工具结果追加到尾部（billion-context 的 `decompress` 本来也是这样），或者写到文件里。
4. billion-context 的 `kernel/` 是独立包 `acp-kernel`（MIT），代码量大（约 23K 行 TS），处理的是 OpenAI/Anthropic 线上的消息格式，不是 DSH 的会话事件。

---

## 1. 两个上游的机制

### 1.1 dsh-live-compact（会话层，确定性）

```
tool/result 到达 ──► captureOne：按 toolCallId 把原文写进 shadow/raw-*.txt
agent 变成 idle 且本轮完成 ──► finishTurn（agent.runMaintenance 里，30s 超时）
   ├─ 量 token：<20K 或 ≥650K 就不动
   ├─ selectNewestChunk：从尾部往回找
   │    · 跳过尾部的助手短句、checkpoint
   │    · 保住最近 3 轮工具调用（≤32K）
   │    · 往前合并，直到 32K（RAIL_TOKENS）或碰到用户消息 / checkpoint
   │    · 两端都要满足 tool-pairing 平衡
   ├─ buildCard：确定性卡片（报错、命令、路径、哈希、字节数、后台任务）
   ├─ saveShadow：这一段的原文落盘，写失败就不切
   └─ commitSelectedSpan：compaction/start → summary → user/message(replace) → end
```

- 卡片标明「这是旧内容摘录，不是新指令，也不是授权」。
- 卡片必须比原文小，否则不切。
- 会给 DSH 自带的 `toolResultPruner` 套一层：修剪前先把原文存好。
- 官方 `/compact` 和 0.8 比例的大压缩仍走父类。
- `gate.js` 在加载时改写 4 个 Web 预设，把 `dsh-compaction-basic` 换成自己。
- `shell.js` 是一层保护：引擎装不上就退回原版，原版也装不上就让 `/compact` 立刻报错，不让会话挂起。

**优点**：快、不花钱、不破坏前缀、行为可预测、出错就不动。
**缺点**：卡片只是摘录，没有语义上的归纳；切掉的东西只能自己去读 shadow 文件，**没有检索工具**；TUI 不支持。

### 1.2 billion-context（网络层，模型驱动）

```
DSH 插件 bili-native ──► 起本地代理 + 改写 fetch ──► 模型请求经过代理
代理每轮：
   ├─ 给每条可寻址消息加 <acp tokens=… type=…>mNNNNN</acp> 标签
   ├─ 增长到「启动 + 50K」或达到 75% 窗口 ──► 往请求里注入提醒（nudge）
   ├─ 模型调用 compress({content:"m00150–m00220 主题\n摘要…"})
   │    └─ 把这段折叠成块 bN；之后每次请求，这段在线上都换成摘要
   ├─ decompress(bN)：上浮一级（T2→T1），或 full:true 还原原文，或 toFile
   ├─ search_context：按关键词搜索块摘要和折叠掉的原文
   ├─ acp_status / acp_cache：用量、可压区间、缓存归因
   └─ 95% 时紧急截断超大的工具输出；超过窗口时由代理自己做 preflight 压缩
```

- 分层蒸馏 T1→T3，摘要可以再被压缩。
- 前缀策略：头部 system 消息保持不变，摘要以 user 消息的形式放在原位置；`minPressureBenefitTokens` 让折叠攒成大批，避免频繁小折叠反复打破缓存。
- 可还原、可检索，模型自己决定压什么。

**优点**：语义压缩，能取回，能检索，工具链成熟，有缓存归因诊断。
**缺点**：多了一个代理进程和 fetch 改写，没有认证；在 DSH 会话之外另存一份状态（两份数据要对齐）；体量大、迭代快（几千个 issue 编号），在 DSH 上有已知坑（#1158 某些传输层的请求根本不经过代理）；Web profile 里 `/compact` 被关掉；项目自称早期。

---

## 2. 合并后的分层架构

**基本取舍：做成纯 DSH 进程内插件，不用代理。** 所有层都通过 DSH 的会话 surface 实现，原文以 DSH 会话日志和本地存档为准。

理由：
- 没有未认证的本地端口，不改写 fetch；
- 只有一份状态（DSH 会话日志 + 本插件存档），和 DSH 的持久化、fork、导出天然一致；
- live-compact 已经证明这条路在 DSH 上可行，代码小（约 3K 行），MIT。

```
            新 ◄──────────────────────────────────────────────── 旧
surface:  [system] … [L2 折叠摘要] [L1 卡片] [L1 卡片] … [L0 原文：保护区]
                          │            │                      │
                          ▼            ▼                      ▼
L3 本地存档：  fold-*.json          cut-*.txt / raw-*.txt    （每个 tool/result 到达时就落盘）
              + DSH 会话日志里的 shadowedSeqs（原事件永远在）
              + 检索索引（search_context）
```

| 层 | 内容 | 谁触发 | 调模型 | 能还原 |
|---|---|---|---|---|
| **L0 原文** | 最近 N 轮工具调用 + 当前用户消息之后的内容 | — | — | — |
| **L1 卡片** | 工具输出卡片（live-compact 那种） | 插件，每轮结束 | 否 | 是，从 L3 读原文 |
| **L2 折叠摘要** | 模型写的范围摘要，可以覆盖多张 L1 卡片 | 模型调用 `compress`，插件提醒 | 是（模型自己写，不额外调用） | 是，`decompress` 取回上一层或原文 |
| **L3 本地存档** | 所有被替换内容的原文 + 元数据 | 每次 L1/L2 落地前先写 | 否 | 就是来源 |
| **L∞ 兜底** | DSH 官方整段摘要 | 只在 L1、L2 都没顶住时 | 是 | 是，存档仍在 |

### 2.1 节点标签与「不重复压缩」规则

每个 checkpoint 消息带一个 stratum 标记（放在 `source` 或内容开头的固定标签里）：`raw | card | fold | full`。

1. L1 只切 `raw` 节点，遇到 `card/fold/full` 就停（live-compact 已经这样处理 checkpoint）。
2. L2 的折叠范围可以包含 `raw` 和 `card`，**不能和已有的 `fold` 部分重叠**。想再压一层 fold，要显式做成更高一级（MVP 要实现）：
   - 一个 fold 带级别 `tier`：只包含 raw/card 的是 T1；包含至少一个完整 T(n) fold 的是 T(n+1)，MVP 支持到 T3；
   - 高一级 fold 必须**完整**包住下级 fold，不能切开下级 fold；它可以同时包住相邻的 raw/card；
   - 级别标签写进 stratum 标记（`fold:t1` / `fold:t2` / `fold:t3`）。
3. 每个 fold 的存档记录它直接包含的子节点（下级 fold、卡片、原文 seq）和它们的存档指针（路径、哈希），所以 `decompress` 可以一级一级往回走：T3 → T2 → T1 → 卡片 → 原文。
4. L∞ 官方整段摘要之前先把整段存档，再把存档索引写进摘要。

### 2.2 一轮里的时序

```
turn 进行中：
  tool/result 到达 → 原文立刻写进 L3（raw-<toolCallId>）
  模型调用 compress(...) → 校验范围 → 记成「待落地」，工具返回 “已接受，本轮结束时生效 + 预计回收 X token”
  模型调用 decompress / search_context → 只读，结果追加到尾部
turn 结束（agent idle，在 runMaintenance 里）：
  ① 先落地待处理的 L2 折叠（按位置从后往前，一次 flush）
  ② 再做 L1 尾部小切
  ③ 记录前缀指纹，更新 status
```

**为什么 compress 要推迟到本轮结束**：本轮之内前缀不动，缓存在本轮的多步之间一直命中；所有改动集中在一次维护里，下一轮只付一次未命中的代价。

---

## 3. 触发阈值（默认值，都可配置）

| 名称 | 默认 | 来源 | 说明 |
|---|---|---|---|
| `l1.minTokens` | 20K | live-compact | 低于这个不切 |
| `l1.keepRounds` / `l1.keepRoundTokens` | 3 / 32K | live-compact | 保护区 |
| `l1.chunkMax` | 32K | live-compact | 一刀最多切多少 |
| `l1.stopTokens` | 窗口 × 0.65 | live-compact（650K 固定值）改成按比例 | 超过后 L1 停，让位给 L2 / L∞。待定，见 Q3 |
| `l2.nudgeGrowthTokens` | 50K | billion-context | L1 之后的「可折叠量」比上次折叠多出这么多时提醒模型 |
| `l2.forcePct` | 75% | billion-context | 超过后每轮都提醒 |
| `l2.minBenefitTokens` | max(5K, 窗口 × 1%) | billion-context | 回收量太小的折叠不落地，攒批 |
| `emergencyPct` | 95% | billion-context | 截断超大工具输出（原文已在 L3） |
| `full.thresholdRatio` | 0.8 + headroom 65536 | DSH 原版 | L∞ 兜底 |

**注意**：L1 让「总 token」一直被压得比较低，所以 L2 不能看总量，只能看「可折叠量」（保护区以外的 raw + card），否则 L1 一直在工作，L2 永远不会被提醒。这是两套机制配合的关键。

---

## 4. 前缀缓存策略

DeepSeek 的缓存按前缀命中。规则只有一句：**改动点越靠后，代价越小；改动越少，代价越小。**

1. **头部不动**：system 和工具定义保持字节不变。插件的说明用 `ctx.systemPrompt.section` 一次性注册，内容固定，不放动态数字（动态状态放到 `acp_status` 的结果里）。
2. **L1 只切尾部**：只有切点之后的内容需要重新计费，这部分本来就短。
3. **L2 折叠前沿单调往后**：新的 fold 尽量从上一个 fold 的末尾之后开始。L2 落地时，从 fold 起点往后的内容都会未命中一次，所以：
   - 落地前估算代价 `未命中 token × 单价` 和收益 `回收 token × 预计剩余轮数 × 命中单价`，收益不够就推迟；
   - 同一轮的多个 fold 一起落地；
   - 把这个估算写进 compress 的返回结果，让模型知道代价。
   - 升级（T1→T2→T3）发生在更靠前的位置，未命中的代价更大，所以升级的最小收益门槛要高于普通 T1 折叠（默认 ×1.5，参考 billion-context 的分级阈值思路）。
4. **还原只追加**：`decompress` 的内容作为工具结果追加到尾部，不改中间（DSH 也不支持中间展开）。
5. **可观测**：`/strata` 命令显示每轮命中率、哪一层的哪次改动造成了未命中（参考 billion-context 的 `/acp-cache` 归因）。

---

## 5. 还原与检索

- **存档（L3）**：`<DSH_HOME>/strata/<session>/`
  - `raw-<toolCallId>.txt`：工具原文，在 `tool/result` 到达时写入（沿用 live-compact 的做法，也让 DSH 自带修剪器先等存档写好）；
  - `cut-*.txt`：L1 切掉的那一段（包括用户和助手的原话）；
  - `fold-<id>.json`：L2 的块，包括范围、摘要、吞掉的卡片指针、原事件 seq 列表；
  - 目录 0700、文件 0600、总上限可选（默认不设；设了 `STRATA_SHADOW_MAX_MB` 或设置页的总量上限时，从最旧的已结束会话开始删原文文件；当前会话、其他运行中的会话、DSH 里已归档的会话、所有会话的 `fold-f*.json` 和 `cards.json` 不删；只剩这些时照常写入并警告。归属以会话目录名为准，文件首行不能覆盖；存档根目录下的平铺旧文件按首行判断，已归档会话和当前会话的不删，认不出归属的在设置页上限下保留、环境变量上限下照删。读不到归档状态时：设置页的上限不删任何已结束会话的原文，只警告；环境变量的上限在没有 registry（TUI、headless）时按旧规则删（TUI 与桌面版共用存档目录时可能删掉已归档会话的原文），有 registry 但读取出错时全部保留并警告。环境变量写 `0` 表示不设上限并优先于设置页，空值、负数、非数字当作没设。上限为 0 时 `rotateShadow` 直接返回、不扫描。0.5.5 及以前默认 128MB）。
  - 归属（`lib/owner.js` 的 `ownerState`，返回 free / here / elsewhere / uncertain，除 free 外都保留；全仓库只有这一处读 `owner`）：总量上限轮换、保留天数、`/strata purge ended [archived]`、跟随删除及其删除前复查都用它。先看各进程自己的标记：认领时先写空文件 `owner.<pid>` 再写 `owner`，任何一个别的进程还活着就是 elsewhere，查不了就是 uncertain，都没有再看 `owner`；`owner` 说没人在用、但有本进程自己的标记，是 here。起因：`owner` 只记最后写入的一个，两个窗口开同一会话，后写的退出后，另一个还开着的存档会被清理（`test/owner-many.test.mjs` 用真实进程复现）。改写 `owner` 前，先把原来的文件硬链接成 `owner.old-<hex>`（不支持硬链接就复制）：0.5.5 是原地写的，这一刻正往里写的号也会留下；原来没有 `owner` 时独占新建，改名前也确认还是留过底的那个文件，中途冒出来的先留底再换。换好以后再看留下的：带换行且进程已退出的删掉；带换行、进程还在的，替它留一个标记后删掉；其余（0.5.5 的号、空的、不是号的）都留着，和 `owner` 按同一套规则判断，否则新版打开过一次就会把「判断不了」的证据盖掉。内容相同的只留修改时间最新的一个（时间相同按名字），所以两个版本交替写不会越积越多；一分钟内的空文件先不清，0.5.5 可能正往里写。upkeep 只删写于本次开机之前且超过 24 小时的。标记在进程退出时自己删；被杀的由 upkeep 的 `sweepArchiveTemps` 按「进程已退出」清掉；清理存档时和 `owner` 一起删，隔离放回时一起并回，不计入文件数。代价：被杀进程的号若在清掉之前又被别的程序占用，存档会多留到那个程序退出。限制：0.5.5 只读 `owner`，它自己的清理挡不住；0.5.5 的进程被另一个 0.5.5 盖掉后也无从得知。改名一直被拒、只好直接覆盖写时，另留一个 `owner.old-<hex>`，写本进程的号加一个制表符：0.5.5 的短号可能盖掉前几位（`972` 盖在 `8236` 加换行上，成了带换行的 `9726`）。这个记号在，`owner` 里带换行的号也按 0.5.5 写过的处理；下一个改名成功的进程把 `owner` 当时的号去掉换行留下来，再把记号换成不带换行的号。以下是 `owner` 的规则。pid 有效且进程在：在用；进程已退出（`process.kill(pid, 0)` 明确报 ESRCH）或文件不存在：没人在用；查不了进程（EPERM 以外的其他错误）：在用，不设期限；内容为空或不是 pid：在用，直到 `owner` 和文件夹里其他文件都超过 24 小时没动过（时间在未来不算旧；`source.json`、`missing.json`、临时文件和 `cards.json.bad` 是 Strata 自己的记录，不算会话活动：`missing.json` 每 6 小时改写一次，算进去残留就永远到不了期）；其他读取错误：在用，不设期限。起因：0.5.5 及以前直接覆盖写 `owner`，另一个进程可能读到空文件，把运行中会话的原文当成已结束会话删掉（`test/atomic-owner.test.mjs` 用真实多进程复现）。pid 没变就不重写。会话在本进程第一次用到时（`stateFor`），已有存档文件夹就认领，不等第一次写入；没认领上（标记和 `owner` 都没写成）的，下次用到再试。写入以换行结尾：两个进程同时直接覆盖写时，不同长度的 pid 会混成一个已退出的号（`972` 盖在 `8236` 上变成 `9726`），有换行就仍能认出或判为无效。号和本进程相同、但不带换行的，是以前用过同一个号的 0.5.5 写的，也按已退出算。0.5.5 写入不带换行：不带换行且进程已退出的号不可信（可能混号，也可能是同开一个会话的另一个进程最后写完就退出了），按在用处理，直到满足上面的 24 小时规则和下面的附加条件。只看 24 小时不够：开着但没有动静的会话几天都不写文件。附加条件分两种：自动清理（总量上限、保留天数、跟随删除）要求 `owner` 写于本次开机之前（`os.uptime()`，留 1 分钟余量），开机之前的进程一定不在了，晚删没关系；用户确认过的 `/strata purge ended`（`byHand`）不等重启，因为很多人几周才重启一次，但只要有正在运行的进程，它的号是这个文本的真前缀，就按在用处理：混号时最后写入者的完整进程号必是前缀（属于别的用户的进程不算，否则 1 号进程会让半数存档永远清不掉）。没清的在提示里单独计数并说明原因（`purgeEnded.keptOld`）；会清的在确认前的提示里也单独计数，请用户先关掉旧版 DSH（`purgeEnded.oldVersion`，靠 24 小时规则放行的都算，包括空的和不是号的，电脑重启过也算：旧版可能重启后又开着会话却没写过；判断是不是旧版时读取出错就保留，不列入）。手动清理不等重启是用户定的规则（2026-12-24）。前提是用户看过那句提示：`warnedOld` 记下预览里提示过的旧存档和它当时内容的摘要（文件夹没了就忘掉），确认时只删对得上的；没提示过、预览后才满 24 小时、内容或归属变过的都保留，回复 `purgeEnded.oldUnseen`。**没有完全挡住的情况：** 前缀那个进程已退出，另一个号更长的进程（`9726` 里的 `8236`）还开着，但超过 24 小时没写，用户又手动确认清理，它的存档会被删；同理，两个 0.5.5 进程没有混号，但后写入的先退出时也一样。代价：升级后 0.5.5 的存档要等下次重启电脑才会被自动清理；默认不按总量删，设了上限时写入照常放行（`overCap`）。0.5.5 自己的清理代码改不了：它仍在运行时，读到混号照旧会当成已结束。
  - 本进程里开着哪些会话（`lib/open-sessions.js`）：只问 DSH 的 `ctx.sessions.list()`。引擎自己的 `sessionState` 只留最近 64 个，也含已关闭的，不能用来判断：曾因此在开着 80 个会话时，手动清理删掉了最早 16 个的存档（0.5.5 也有）。手动清理里，不在名单上的就是已结束，本进程留过标记也照清；总量上限和保留天数在名单之外，仍保留有本进程标记的（重启后才清）。小切还没做完的会话算开着。名单读不到时一律不删。
  - 整文件覆盖写（`lib/atomic.js`）：`cards.json`、`owner`、`settings-*.json`、跟随删除的 `source.json`、`missing.json`、`.follow-state.json`、修复或 scrub 改写的原文，都先写同目录临时文件 `<目标>.tmp-<pid>-<hex>`，再改名替换；除 `owner` 外改名前 fsync。改名遇到 EPERM / EACCES / EBUSY（Windows 上目标被占用）重试，最多等 150ms。仍失败时：索引和记录保留旧文件并警告一次，`cards.json` 的新条目另存成小文件、下次并入（见下）；`owner` 和跟随删除的三种记录退回直接覆盖写（留着旧的冲突、序号、计时或取消记录，可能让本该保留的存档被删）；只有把占用记录换成完整 `source.json` 这一步不退回，占用记录本来就不会被跟随，之后的保存会再试。占用记录要独占新建（`createWhole`）：写好临时文件后用硬链接放到目标名上，已有文件就报 EEXIST；文件系统不支持硬链接时退回 `wx` 直接新建。从不先删旧文件。
  - 删除时别的进程正在写（`lib/aside.js`；保留天数、`purge ended`、跟随删除经 `purgeSessions`，总量上限轮换经 `rotateShadow`，都走这里）：先把会话文件夹在存档根目录里改名成 `.purge-<pid>-<毫秒>-<hex>.<原名>`，在那里再查一遍。每个文件的大小、修改时间、ctime、inode 都没变，`owner` 仍没人在用，原位置没有出现新文件夹，才删；跟随删除还要求会话文件仍不在、状态文件没被别的进程改过。否则放回，计入 `kept`。每删一个文件前再看一次原位置，会话已重新打开就停手，剩下的放回。总量上限只删选中的原文，其余文件总是放回；遇到在用或改名被拒的会话就跳过，改删下一批最旧的，删不够就超上限照常写入。写入方一律先认领 `owner` 再打开文件（`intoFolder`），所以改名前已打开、改名后才写完的文件由 `owner` 拦住；改名后按路径写会得到 ENOENT，就重新建文件夹、认领、再写。放回时原位置已有新文件夹，就逐个文件合并，从不覆盖：内容相同的留一份；同名不同内容的，新文件夹里的保留原名，旧的换一个能被列出、搜索和清理的名字（工具原文连同校验记录一起换，折叠取下一个空号并改好上级的指向）；折叠先下级后上级处理（换过号以后编号大小不再可靠），下级的号没变、内容变了，上级的校验值也跟着改；换了名字的原文，它的卡片条目和折叠里的指向一起改名；新旧名字的对应先写进隔离文件夹的 `.renamed.json` 再用，中途停下，下次接着用同样的名字，全部放回后删掉；原文没放成时，卡片条目和折叠都等下次，免得指到同名的另一份；只放回了一部分、另一半所在的文件夹又被移走时，也留着等它回来；`cards.json` 经 `mergeCards` 在锁内取并集，新文件夹里的条目优先；没合并成（等不到锁、读写出错）就把这份索引留在隔离文件夹里，下次清理再合并，不当成已处理，期间读索引、折叠和原文时隔离文件夹也一起读；锁和临时文件丢弃，不带进新文件夹；`missing.json` 丢弃；`source.json` 记的是另一个会话就标冲突，旧的没有来源就标 `unproven`。放回时如果原名已经被另一个会话用了，就放到自己带哈希的名字下。删到一半会话重新打开的，提示里算「没删完整」，不算「保留」。改名后被杀：隔离文件夹以 `.` 开头，不算会话，不进列表、合计和轮换；按原会话名仍能读到；下次清理或会话开始时放回（`recoverAside`，从不接着删；改名的进程还在，就留给它 10 分钟），再重新判断。改名被拒（Windows 上文件夹里有打开的文件）：保留，计入 `incomplete`。新折叠的编号同时看会话日志和隔离文件夹，不重用旧号。限制：0.5.5 及以前的进程写入时撞上改名不会重试，那一次写入会失败（切卡和折叠放弃这一次，原文仍在上下文里；工具原文以后从上下文补）。
  - 坏的 `cards.json`：只有文件不存在才算空索引。解析失败时先等：0.5.5 是先清空再写，可能只写了一半，最多重读约 157ms（搜索时约 17ms）。仍是坏的才改名为 `cards.json.bad`（改名前确认还是刚读到的那个文件、锁还在；每个会话最多一份，空文件不顶替已有备份），再从会话日志重建（卡片的检查点紧跟着列出 `shadowedSeqs` 的 `compaction/prune`）；重建不了就从空索引继续。已有的 `.bad` 其实是完整的，就先改名成一个小文件（见下一条）再放新的；改名之后又冒出来的 `cards.json` 没读过，不替换，重读再写。以后每次读写都看一眼 `.bad`：如果已经完整（写它的进程后来写完了），就把条目并回来并删掉它。读取出错时不写。
  - 多个进程写同一会话的 `cards.json`（`lib/atomic.js` 的 `withLock`）：读、合并、写这一段持有 `cards.json.lock`。锁文件用 `createWhole` 独占新建，内容是持有者 pid 和随机 token。等锁最多约 250ms（会阻塞进程），等不到就按写入失败处理：新条目立刻单独写成一个小文件 `cards.json.held-<pid>-<hex>`（`createWhole` 独占新建，落盘，不需要锁，写后不再改）；读索引时先读小文件、再读 `cards.json`，同一 id 以 `cards.json` 为准；下一个拿到锁的写入方把它们并进去，重读确认都在，再删小文件。并入之后、删除之前被杀，下次再并一遍，结果一样。小文件读不出或格式不对就跳过并保留，不影响其他条目。所以进程正常退出不用等锁，被 SIGKILL 也不丢已写出的条目；没有定时重试，也没有退出补写。写小文件的瞬间文件夹被清理移走，就和写 `cards.json` 一样重新建文件夹、认领、再写（这时会话正在写，不是已结束）；写完之后没有任何东西会再去写它，所以存档清理后不会被重新建出来。小文件是真数据，和 `cards.json` 同等对待（`lib/names.js` 的 `HELD_FILE`，归在 `SESSION_FILE` 和 `ROTATION_FILE`）：计入大小和文件数，算会话活动，总量上限不删，清理存档时一起删，隔离放回时照搬，不按临时文件清掉。0.5.5 不认识它：搜不到这几条，它自己清理存档时会留下这个文件和文件夹。连小文件也写不成（磁盘满、没有权限）时，条目才留在内存里，随下一张卡片一起写；这时进程结束就会丢，还有正在等锁的那约 250ms 内被杀也会丢；这个会话在之后的进程里下次写卡片时（同一进程每个会话只读一次会话日志，在拿锁之前读），从会话日志补回索引里缺的 id，已有的 id 不动。持有者进程已退出（ESRCH）、锁超过 10 秒（任何一次写都用不了这么久，也挡住 pid 被复用），或 2 秒后仍读不出 pid 时，锁算作遗弃：先改名到一边，只有一个等待者能拆成功；拆下来的发现是新锁就放回去。释放时只删 token 对得上的锁。写完再读一次，自己这批条目不在（0.5.5 及以前不加锁的进程盖掉了）就合并后重写，最多 3 次，仍不在就存成小文件；读到过的旧条目也一起核对，不会因为 0.5.5 用旧快照覆盖而丢。0.5.5 在改名前一刻打开的是旧文件，写的内容进了被换下的那份：替换时先开着旧文件，并给它留第二个名字（按小文件的名字；Windows 上那时改名会被拒，不需要），换完、重读过新索引以后再看它变了没有，变了就并进来；等不到它写完就把这个名字留下，写完后按小文件并入。本进程写过的条目记在内存里（只认同一个文件夹），下次写时补上被盖掉的；先存成小文件的、从别人的小文件里并进来的和从会话日志补回的也记，记的是索引里最后的那份。小文件并入后，先改成一个没人用的名字，确认还是读到的那个再删。写入途中文件夹被清理改名带走（ENOENT，锁随文件夹一起走）时，重新建文件夹、重新拿锁再写一次；带走的那份由清理负责合并回来。`mergeCards(dir, entries)` 在锁内把条目并进索引，已有的 id 不覆盖，供清理放回存档时合并用，不认领 `owner`。清理随时可能把文件夹连锁一起移走再放回，所以每次尝试改名前都确认两件事：锁还在、还是自己的，现在的索引正是刚才读到的那个文件（inode、大小、修改时间）；读到「不存在」时只用独占新建，不替换。对不上就重新拿锁、重读、再写。只查锁不够：读的那一刻文件夹被移走，写之前又带着锁放回，会用空索引盖掉整份旧索引（`test/card-index-aside.test.mjs` 用真实进程抓到过）。锁随文件夹移走、释放时找不到的，或删除被拒的（Windows），20ms 到 2 秒内再找几次，文件夹放回后就删掉；仍没删掉的按上面 10 秒的规则作废。代码在 `lib/card-index.js`，`lib/aside.js` 和 `lib/archive.js` 都从它引用，不成环。
  - 临时文件：upkeep 清理写入进程已退出且超过 1 小时的；purge 删掉本会话的临时文件、`cards.json.bad` 和拆锁时的 `cards.json.lock.stale-<pid>-<hex>`。锁 `cards.json.lock` 只随已改名隔离的文件夹一起删；`/strata purge` 清理本会话时不动它（查看和删除之间，遗弃的锁可能已被拆掉、换成别人的新锁），留给下一个写入方拆或 upkeep 清。这些都不计入大小、不参与搜索和轮换，也不算会话活动。
  - 跟随删除（`lib/follow.js`）：DSH 0.3 没有删除会话的 API 或事件。存档写入时，用 `sessionPersistence.stat(id).location`（JSONL 后端给出 `{kind:'jsonl', path}`）和 `config.root` 确认会话文件。存档文件夹第一次使用时就同步写下会话 id 和当前会话根目录（`claimSourceFolder`，在任何 DSH 查询之前；独占新建，撞上就重读）；折叠保存、工具原文抓取和 `ensureArchiveDir` 都走 `noteSessionSource` 这一个入口，结果按「会话 + 文件夹」缓存，用文件夹 inode 和 `source.json` 的 inode/大小/修改时间做轻量校验，文件夹或来源被删、被换就重新占用和记录；原文抓取时查询失败最多每分钟重试一次。确认后写完整的 `source.json`。同一 id 在另一个根目录或文件夹下，或者没有根目录的旧占用记录，都标为冲突，不再跟随；另一个 id 来占用时返回 `other`，什么都不改，由它改用自己的文件夹（见下一条）。本进程要先确认过根目录（保存时 DSH 找到过 jsonl 文件，或者检查时用已记录、文件还在磁盘上的会话 `stat` 一次）才检查；确认不了时什么都不做（不记中断、不动计时），gate 在第一次确认时立即补查（`onRootConfirmed`），6 小时维护间隔留了 1 分钟余量。明确不是 JSONL（如 SQLite）只是停用。会话服务取不到、抛错或没有根目录，启动时短暂重试后仍不行，就给本 profile 上次记录的根目录记一次中断（按「DSH_HOME + profile 名」记；拿不到 profile 名时，这个 DSH_HOME 下记过的根目录全部记中断）；重试的等待不拖住进程退出（定时器 `unref`），gate 卸载后不再继续检查。gate 的 upkeep 只看记录的根目录与当前一致的存档。每次检查从存档根目录的 `.follow-state.json`（v2）取一个递增序号；状态文件还记各根目录的失败序号、各 profile 的上次根目录、各文件夹的大量消失标记和取消记录；保存时持有 `.follow-state.json.lock`，重读、取较大值、再写，所以两个进程不会拿到同一个序号，也不会盖掉对方刚写的取消记录；建不了锁就不写，这次检查无效，但会话已经回来的计时照样取消。会话缺失时写计时文件 `missing.json`（首次发现时间、累计时间、上次有效检查的时间和序号、起始序号、是否属于大量消失），只累计相邻两次有效检查之间的时间。会话根目录的失败（缺失、不可读、为空，`stat` 或已加载会话查询抛错，取 `sessions` 服务抛错）只记在该根目录下；存档目录本身的失败（存档根目录、任一存档文件夹、`source.json` 或计时读不了，状态文件存不了）记在全局；跨过失败或中断的那段不计（按序号比较，不受时间倒退影响）。时间倒退不累计，`lastSeen` 保留最高值。计时文件格式不对或 `accrued > lastSeen - since` 时，按 7 天从头计；状态文件丢失或损坏后会换一个新的 `epoch`，之前的计时（`epoch` 对不上）同样按 7 天从头计，因为取消记录可能跟着丢了。本次累计的时间在最后复查通过后才写盘，写之前确认 `missing.json` 还是开头读到的那份，被别的进程取消或改过就不写。确认会话还在（含 `recordSessionSource` 看到文件）立即取消计时；`missing.json` 删不掉时把取消记录写进状态文件；两处都写不进时这次检查无效，并留一个记号：空文件夹 `.follow-lost-<存档根哈希>-<cancel|break>-<hex>`，先试存档根目录，再试 `<DSH_HOME>/strata/.state`（哈希取真实路径，经链接打开也认得；记号目录列不出来时这次检查无效；每次删除前再看一次有没有新的 `cancel` 记号）；还没取到序号就失败的检查也留。同类记号已经有一个时改它的名字，不再多建。记号也留不下时，下次检查、下次记录来源和进程退出时再试。每次检查先把自己记进状态文件的 `open`（进程号和开始时间），结束时去掉；下次检查看到已退出进程留下的 `open`、超过 1 小时或时间不对的 `open`（进程号可能已被别的程序占用），或 `cancel` 记号，就换新的 `epoch`；其他保存都原样保留中断的 `open`，不会抹掉，旧计时全部按 7 天从头计。计时还记下存档里最新的文件时间（`newest`）和有哪些存档文件（`files`，时钟不准时新文件的时间可能更早；没有这一项的旧计时从头计一次），之后变大或文件不同说明会话又用过（例如 0.5.5 写的，它不会取消计时），从头计。文件变新、`owner` 暂时读不了、删除途中记录或内容被改，都不等于会话回来了：原来按 7 天的，重新计时仍按 7 天；只有确认会话回来或正在使用才取消。要从头计而 `missing.json` 写不进时，把旧计时的取消写进状态文件，状态文件也写不进就留 `cancel` 记号。已知限制：从取消到进程退出，存档目录和 `.state` 都一个字也写不进时，重启后无从得知。少量缺失累计满 24 小时就走 `purgeSessions` 删除。超过 3 个，或 2–3 个且超过 20%，算大量消失（只数里面有存档文件的文件夹；空文件夹照样计时和清理），这批会话等 7 天，并一直按 7 天，直到各自重新出现；标记在删除前先写进状态文件，`missing.json` 写不进也不会丢；刚被划入的那次检查不删。等待期间，日志和 `/strata detail` 提示几个会话不见了、最早删除日期和手动清理办法（首选删列出的文件夹；`purge ended` 作备选，会清理全部已结束会话）；只列当前根目录下有效、无冲突、未在使用、列出时再查一次会话文件仍不在的存档；拿不到或读不了当前根目录就不提示。`ownerState(dir)`（`lib/owner.js`）返回 free / here / elsewhere / uncertain，只有 `process.kill(pid, 0)` 明确报 ESRCH 才算 free，EPERM 算 elsewhere，超出 32 位或其他错误算 uncertain，只有 free 才会删：本进程写过存档的会话（`owner` 是当前 pid，会话关闭时不清除）、另一个运行中的 DSH 写过的会话、`owner` 为空或读不出的存档（空的或不是 pid 的，满 24 小时没动静后除外）都跳过，所以同一次运行里删掉的会话要等 DSH 重启（或那个 DSH 退出）后才开始计时。最后一个 `await` 之后，每个 `purgeSessions` 之前都紧挨着同步复查这一个文件夹（来源、owner、根目录、文件、已加载会话、计时和取消记录）：会话回来或被占用就取消计时，计时被别的进程改过就不删也不写回；复查和删除之间不再 `await`；移到旁边后再问一次时出错，也算出错；中途出错就停，已删的照实计数，剩下的保留且不累计这次时间。`purgeSessions` 有文件删不掉时返回 `incomplete`，保留 `source.json`/`missing.json` 供重试，不计为已删除并记警告。
  - 会话文件夹的名字（`lib/folder.js`，全仓库只有这一处从 id 得出文件夹）：
    - DSH 自己生成的 id 是 `session-<uuid>`、`cua-mcp-<uuid>` 或 uuid，不会撞名；但桌面版 API 的 `session/create`、SDK 的 `session/query` 和子会话的 `childId` 都接受调用方给的任意 id（0.3.0-rc.3 源码），所以撞名要处理。
    - 原名 = id 去掉 `[A-Za-z0-9_-]` 以外的字符，和以前一样；带哈希的名字 = `<原名>-<sha256(id) 前 8 位>`，这个名字也已是别的会话的，就依次用前 16 位、全部 64 位。带哈希的文件夹已存在就用它。否则：没去掉字符的 id 用原名，除非能证明那个文件夹是别人的；去掉过字符的 id 只有能证明原名文件夹是自己的才用，否则用带哈希的。
    - 原文首行是 `# strata-session <去掉空白的 id>`，不是 DSH 自己生成的 id 再加 ` id:<sha256 前 16 位>`；工具原文的 `meta.json` 记 `session`。0.5.5 的首行分不清 `a b` 和 `ab`，工具原文没写归属：这两种用会话日志判断（DSH 已加载这个会话时，看日志里有没有这个工具调用或卡片）。
    - 文件夹归属依据依次是 `source.json` 的 id，原文首行的 id 和折叠记录的 `session`，不分大小写的磁盘上还看真实文件夹名的大小写。有任何一个文件写着别人的 id，就算别人的。
    - 写入前都走 `openFolder`：建文件夹、占用来源、认领 `owner`。占用时发现已被另一个 id 抢先，就重新选文件夹，不改对方的记录。已计划好路径的切卡遇到这种情况放弃这一次，下次重算。
    - 占用时文件夹里已有内容，且不能证明全是自己的（包括卡片索引里的条目），来源带 `unproven: true`，不跟随删除，手动清理照常；之后保存时最多每 10 分钟重查一次，全部对上就去掉。隔离文件夹放回时，没有来源的旧文件同样让新文件夹变成 `unproven`。跟随删除前最后再看一次，文件夹里出现写着别的 id 的文件就不删（0.5.5 仍按原名写）。
    - 用带哈希文件夹的会话，在自己的文件夹里找不到时再看原名文件夹（只读，打开时也在那里留 `owner.<pid>` 标记，免得被清理）：能证明是自己的才列出和搜索；按 id 取时，写着别人 id 的、0.5.5 留下又对不上会话日志的都不给。自己的文件夹里混进了别人的文件（0.5.5 仍按原名写），也按同样的规则不读、不列；`/strata purge` 不删这些文件，回复里写明留了几个（`purge.keptOthers`）。代价：可能共用过的文件夹里，0.5.5 留下的工具原文要等 DSH 加载了这个会话才读得到。
    - 按文件夹名做的保护（当前会话、打开的会话、DSH 归档、总量上限）用 `FolderNames`：两个名字都算，不分大小写，只会多留。
    - 限制：0.5.5 与新版本同时运行，并且有两个 id 同名时，0.5.5 写进原名文件夹的工具原文没有 id，分不出是谁的，会跟着原名文件夹的会话一起删。DSH 自己生成的 id 不会同名。
  - 会话日志里的 `shadowedSeqs` 是第二份来源：存档被删了，也能从 DSH 日志里取回原文。
- **工具**（参考 billion-context 的名字和语义，方便模型迁移）：
  - `compress({ content })`：同 billion-context 的单字符串格式，引用 id 用 DSH 的事件 seq，映射成短 id（如 `s01234`）；
  - `decompress({ id, full?, toFile? })`：默认往下展开一级（T3 → 它包含的 T2 摘要 + 相邻内容；T1 → 卡片和原话；卡片 → 原文）；`full:true` 直接还原原文；`toFile` → 写到工作区，只返回路径。返回内容里带下一级的 id，方便模型继续展开；
  - `search_context({ query, limit })`：MVP 用本地倒排 / BM25（纯 JS，无需外部服务），覆盖 L1 卡片、各级 L2 摘要、L3 原文；结果标明命中在哪一级，以及从当前 surface 节点展开到它的路径（如 `f9(T3) → f4(T2) → f2(T1) → card c17`）；
  - `strata_status()`：各层 token；L2 按 T1/T2/T3 分别显示块数和 token；可折叠区间（包括「可升级」的相邻 fold 组）；上次命中率。
- 卡片和摘要里不放本机绝对路径，只放存档内的相对 id（live-compact 1.0.3 的做法）。

---

## 6. 和 DSH 自带压缩的关系

| DSH 组件 | 处理 |
|---|---|
| `compaction-basic`（`ctx.compaction` 提供者） | **由本插件接管**：继承 `BasicCompactionEngine`，`cordis.patch.yml` 里把原行 `disabled: true`，插入自己的引擎（live-compact 的方式） |
| Web 预设（standard / ptc / minimal / cordis）里嵌套的压缩行 | 用 `internal/config` 在加载时把 `dsh-compaction-basic` 换成本插件（live-compact `gate.js`；billion-context 用的是按结构匹配，对自定义预设更稳，可以参考） |
| `toolResultPruner` | 保留，但修剪前先存档（live-compact `ensurePruneGuard`） |
| `/compact` | 保留：先存档，再做 L∞ 整段摘要 |
| TUI | MVP 不支持，检测到就不接管，日志说明 |
| 与 dsh-live-compact、billion-context 同时安装 | 启动时检测，发现就不接管并大声警告（两者都会去禁用 / 替换同一行） |

`shell.js` 那种保护层要保留：引擎装不上 → 退回原版；原版也装不上 → `/compact` 立刻报错，不让预设一直等待。

---

## 7. MVP 范围

**做：**
1. L3 存档 + L1 卡片：从 live-compact 1.0.6 分叉移植，换包名、目录、日志前缀，保留它的测试。
2. stratum 标签和「不重复压缩」规则。
3. `compress` / `decompress` / `strata_status` 三个工具，compress 推迟到本轮结束落地。
   **多级蒸馏 T1–T3**（§2.1 第 2、3 条）：fold 可以再被折叠成更高一级；`decompress` 一级一级往回展开，`full:true` 直接还原原文；`strata_status` 按级别显示 token。升级提醒和普通折叠共用 §3 的阈值：可升级的相邻 fold 组的 token 总量也算进「可折叠量」。
4. L2 提醒：可折叠量增长 50K、75% 强制。
5. `search_context`：本地关键词检索。
6. `/strata` 状态命令：各层 token、命中率。
7. headless 和 Web/Desktop profile；接管检测和退回原版。
8. 评测：重跑 live-compact 的「长填日志」和「失忆对比」两套，再加两套：「L2 折叠后用 decompress / search 找回细节」；「多级折叠（到 T3）后，用 decompress 逐级展开和 search_context 找回原文细节」。

**不做（之后再说）：**
- TUI；
- T3 以上的级别；
- 用模型做提醒时机判断（billion-context 的 `nudgeModelDecided`）；
- 向量检索；
- 设置页 / Web 客户端（DSH-Mem0 那种）；
- 图片 / 媒体内容的折叠。

---

## 8. 许可和署名

| 上游 | 许可 | 如果复用代码 |
|---|---|---|
| dsh-live-compact | MIT，© 2026 Merkyor | 保留版权声明和许可文本。计划分叉它，所以 `LICENSE` 里加上它的声明，README 里写明来源 |
| billion-context | MIT + **产品署名附加条款**，© 2026 ranxianglei | 只要用了它的代码（包括 `acp-kernel`），就要在首页、文档或「关于 / 致谢」中至少一处写明「使用了 billion-context」，附链接 `https://github.com/ranxianglei/billion-context`（用了 kernel 还要加 `https://github.com/ranxianglei/acp-kernel`） |
| acp-kernel | MIT（同上署名条款） | 同上 |
| deshark42/dsh-compaction-basic-disable | MIT | 只有在照搬它的 overlay 时才需要 |

建议：**只借鉴 billion-context 的思路和工具接口，不复制它的代码**（例如 compress 的提示词文本）。即使这样，README 也主动致谢两个上游。如果之后决定移植某段提示词或算法，就按附加条款在 README 的「致谢」中写明，并在文件头标注来源。

---

## 9. 需要用户拍板的决策

| # | 问题 | 选项 | 建议 |
|---|---|---|---|
| **D1** | 包名（`dsh-strata` 在 npm 已被别人的 DSH 插件占用） | a. `@light-cheng/dsh-strata`（scope）<br>b. 换名，如 `dsh-context-strata`、`dsh-strata-context`<br>c. 只用 GitHub tgz 发布，不上 npm | a：保留项目名，不撞包名；但 DSH 插件市场里同名会混淆，展示名可以叫 “Strata Context” |
| **D2** | 基础代码 | a. 分叉 live-compact，L2 自己写，只借鉴 billion-context 的思路（不用代理）<br>b. 分叉 billion-context<br>c. 全部从零写<br>d. 组合：直接依赖 billion-context，只加 L1 层 | a。b 体量太大，而且是代理架构；c 浪费 live-compact 已有的测试和边界处理；d 两个层互相打架（见 §0.1 第 2 条） |
| **D3** | compress 何时生效 | a. 本轮结束统一落地（缓存最好）<br>b. 下一步立刻生效（模型马上看到结果） | a |
| **D4** | 是否保留 DSH 官方整段摘要作为兜底 | 保留 / 去掉 | 保留，但先存档 |
| **D5** | 首个版本支持哪些 profile | headless + Web/Desktop / 只 headless | headless + Web/Desktop（你平时用 Desktop） |
| **D6** | 语言 | 纯 JS（同 live-compact、DSH-Mem0）/ TypeScript | 纯 JS + JSDoc，构建最简单 |
| **D7** | git / 远程仓库 / 发布 | 什么时候 `git init`、仓库名（如 `light-cheng/dsh-strata`）、公开还是私有 | 你确认后我再做 |

## 10. 风险与待定问题

**风险**
- **R1 DSH 内部接口不稳定**：`internal/config`、`surface.replaceGeneration`、`agent.runMaintenance` 都不是公开承诺的接口，DSH 0.3 可能变。两个上游都在这里反复踩坑。对策：锁 `dsh >=0.2.1-rc.5 <0.3.0`，启动时做接口探测，失败就退回原版。
- **R2 模型不按规矩调用 compress**：可能乱用、伪造确认信息，或者范围写错（billion-context #717 遇到过）。对策：严格校验范围，结果只以 `strata_status` 为准。
- **R3 L2 打破缓存**：fold 在中间落地，起点之后都要重新计费。对策：§4 的代价收益估算和攒批；需要实测。
- **R4 存档膨胀和隐私**：原文全部落盘。对策：权限 0600、总上限、`/strata purge`；README 写清楚。
- **R5 卡片 / 摘要被当成指令**：沿用两个上游的「历史内容不是新指令」的写法。
- **R6 和其他压缩插件同时装**：检测后拒绝接管。
- **R7 多级蒸馏丢细节**：摘要的摘要最容易把具体数值、路径、报错丢掉。对策：每级摘要必须保留下一级的 id 和关键硬信息（报错、路径、哈希）；评测专门测逐级找回；在 DSH 上要确认 `replace` 一个包含已有 checkpoint 节点的范围是否被允许（`assertSourceEventReferences` 等检查）。

**待定问题**
- **Q1** compress 的引用 id：用 DSH 事件 seq，还是像 billion-context 那样按会话视图编号（`mNNNNN`）？DSH seq 永远不变，更简单，但需要在消息里显示（会改变消息内容 → 影响缓存，要在消息第一次出现时就加上）。
- **Q2** 消息上要不要加 `<acp tokens=…>` 这类标签让模型看到大小？加了模型更会选范围，但会增加 token，而且必须在消息第一次发送时就加上，以后不能改。
- **Q3** L1 的停止线：沿用固定 650K，还是按窗口比例？L1 停了以后，L2 能不能单独顶到 0.8？
- **Q4** fork / 子会话：存档怎么沿着父会话查找（billion-context 有 `derivedFrom`，深度上限 8）。
- **Q5** 用户在 Web 里回退 / 编辑历史时，待落地的 compress 和 fold 怎么处理。
- **Q6** 评测预算：真实 DeepSeek 跑三套评测的花费和时间，要不要先只跑 headless。

---

## 11. 实现说明（MVP 0.1.0，2026-11-04）

对照 DSH Desktop 0.2.1-rc.5（`app.asar`）和 npm 上的 `@deepseek-ai/*@0.2.1-rc.5` 核对过的接口，以及和本文前面不一致或前面没定的地方。

### 11.1 接口核对

| 接口 | 结论 |
|---|---|
| `internal/config` | ✅ 存在。`cordis-plugin-loader` 用 `fiber.ctx.waterfall(fiber, "internal/config", raw, () => raw)`，`next()` 是同步的，`gate.js` 的写法照旧可用 |
| `surfaceOp` | ✅ `dsh-session` 只认 `"append"` 和 `{ op: "replace", startSeq, endSeq }`，替换后 `surface.replaceGeneration += 1`。fold 用的就是 replace，和 L1 卡片同一条路。replace 一个**已经含有 checkpoint 的范围**也允许，见 §11.7 |
| `agent.runMaintenance` | ✅ 存在，原版 `compactNow` 也在里面跑。fold 落地和 L1 小切都在 live-compact 原有的 `finishTurn` 这一次维护里完成（先 L2 后 L1） |
| 工具执行上下文 | ✅ `tool.execute(args, exec)`，`exec.agent.session` 可用 |
| 命令 | ✅ `ctx.commands.register({ definitionId, name, description, input?, handler })`，`handler(invocation)` 拿到 `invocation.agent` 和 `rawInput` |
| 提醒（nudge）通道 | ⚠️ 文档里没写怎么注入。实际用的是 `agent/pre-step` waterfall：在 `decision.messages` 末尾追加一条 `createUserMessage`（DSH 自己切换模型时就这样追加提示）。最初只在这一步本来就有新用户消息进入时追加；现在（22957eb 之后）任意步骤都可以追加，所以单轮很长的任务中途也会收到提醒。没理会的提醒在再增长 ½ 步长后重新出现，75% 以上为 ¼ 步长；连续两次没理会且超过 50%（或超过 60%）时，轮次结束时由 Strata 自己写抽取式自动摘要（`auto=1`，见 README「自动摘要」）。来源写成 `{ kind: "strata", form: "notice" }`，这个自定义 kind 没有在持久化校验里验证过，真机要看一眼 |
| 缓存命中 | ✅ `assistant/message` 事件的 `data.usage`：`inputTokens` 是未命中部分，`cacheReadTokens` 是命中部分 |
| 上下文窗口 | ✅ `session.requestHeader().config.{provider,model}` + `ctx.llm.resolveModelInfo(...).context.contextWindow`；拿不到时用 `STRATA_CONTEXT_WINDOW`（默认 1M） |
| cordis 可选依赖 | ⚠️ cordis 没有 optional inject。工具行必需 `tools` + `compaction`；`commands`、`systemPrompt` 用嵌套的 `ctx.inject([...])`，缺了也不影响工具 |
| 两个 compaction 提供者 | ⚠️ cordis 第二次 `provide("compaction")` 会抛 `service "compaction" has been registered at <…>`。live-compact 原来的 `releaseCompaction` 在构造失败后会删掉 store 里的 compaction，**可能删掉别的插件的**。Strata 在构造前先查 store，已有别人就让出（不 provide、不删），见 §11.3 |
| Config | ⚠️ 引擎的 `Config` 是原版的 zod schema，加字段不稳。Strata 自己的阈值全部用 `STRATA_*` 环境变量（和 live-compact 读 `SPINE_*` 一样），README 有表 |

### 11.2 待定问题的处理

- **Q1 引用 id**：用 DSH 事件 seq，显示成 `s00123`。**不往消息里加标签**（Q2 选「不加」）：模型通过 `strata_status` 看到可折叠区间的起止 ref（`detail:true` 列出每条），提醒消息里也带最大的三段。这样消息字节不变，不影响缓存。
- **Q3 L1 停止线**：改成按比例 `窗口 × STRATA_L1_STOP_RATIO`（默认 0.65）。L2 没有单独的停止线，75% 以上提醒按 ¼ 步长重新出现、并且无视代价直接落地；再往上交给 L∞（0.8 + headroom）。
- **Q4 fork / 子会话**：没做。存档只按当前 session id 找。
- **Q5 回退 / 编辑**：待落地的 fold 记的是 seq 列表；落地前逐个重新校验（节点还在、顺序不变、仍是 raw/card），变了就丢弃并记日志，不会落到错的位置。L1 这一刀如果和待落地的 fold 重叠，这一轮不切。
- **多级（T1–T3）**：已按 55b37db 的范围实现，见 §11.6。

### 11.3 接管检测

- 构造时：别的插件已经提供 `ctx.compaction` → **让出**（返回一个不注册服务的空对象，日志警告）；`dsh-live-compact` 或 `billion-context` 能从同一棵 `node_modules` 里 resolve 到 → **不接管，跑原版引擎**并警告。注意「装了但禁用」也算冲突，可用 `STRATA_IGNORE_CONFLICTS=1` 跳过。
- `gate.js`：预设配置树里出现这两个包的启用行，或者包已安装 → 不改写预设。
- 工具行：`ctx.compaction` 不是 Strata 引擎时不注册四个工具和系统提示，只注册 `/strata`，说明为什么没接管。
- TUI：没有单独检测。gate 只改写 standard / ptc / minimal / cordis 四个 Web 预设，TUI 预设不动，仍跑原版。

### 11.4 代价估算（§4 的具体公式）

```
cost    = (fold 起点之后的 token − 回收量) × (未命中单价 − 命中单价)    一次性
benefit = 回收量 × 命中单价 × 预计剩余请求数
```

单价默认 1 : 0.1（`STRATA_PRICE_MISS` / `STRATA_PRICE_HIT`，只有比例有意义）。剩余请求数默认取「本会话已经发过的请求数」，夹在 [4, 200]。同一轮的多个 fold 合起来算一次；`benefit < cost` 或回收量低于 `max(5K, 窗口 1%)` 就推迟，最多推迟 3 次轮末，之后丢弃。compress 的返回里写明估算。

### 11.5 和前文的其他差异

- **卡片和指针里不再出现本机绝对路径**：live-compact 1.0.6 的 `pointerFor` 和 `backupHint` 还写绝对路径（README 说 1.0.3 去掉了，实际 1.0.6 代码里还在）。Strata 改成存档 id（`cut-…`、`archive:raw-….txt`），并提示用 `decompress` 取回。
- **L∞ 摘要**：原版摘要前插一块 `[strata:full id=official-…]`，写明存档 id；存档失败也照写「没有存档成功」。
- **`decompress toFile`** 写到会话工作目录下的 `.strata/restore/`（工作目录取最新的 `working-directory/change`，否则 session header 的 `cwd`），因为 `~/.dsh/strata` 可能在文件工具的沙箱外。目录里写一份 `.strata/.gitignore`（内容 `*`），避免被误提交。
- **`emergencyPct` 95% 截断**：§3 表里有，§7 MVP 清单没有，没做。
- **评测**：live-compact 仓库里没有「长填日志」「失忆对比」两套的脚本，`eval/` 是按描述重写的（fill / amnesia / recall 三套，strata 和 stock 两组）。默认只打印计划，`--run` 才真跑，每组用 `eval/.work/` 下独立的 `DSH_HOME`。**本会话没有跑。**
- 去掉了 live-compact 的 `bin/`（指向上游的下载域名）。

### 11.6 多级蒸馏 T1–T3

- **级别从内容推出来**，模型不用指定：范围里只有 raw/card → T1；含有 fold → 里面最高一级 + 1。T3 的 fold 不能再折（返回「T3 is the highest tier」）；official 摘要（full）永远不再折。
- **不会切开下级 fold**：fold 在 surface 上是单个节点，范围要么整个包住它，要么不碰它，所以「不能切开」天然成立；校验时 fold 节点和 raw/card 一样要满足 tool-pairing 边界。
- **标签**：`[strata:fold:t1|t2|t3 id=fN range=sA-sB]`。旧的不带级别的 `[strata:fold …]` 当 T1 读。
- **存档**：`fold-fN.json` 加 `tier` 和 `children`，每个直接子节点记 `kind`（fold / card / raw）、`id`、`tier`、`seq`、`ref` 和指针：下级 fold → `fold-fM.json` + sha256 前 16 位；卡片 → `cut-….txt` + sha256；工具原文 → `raw-….txt` + sha256；其他原话 → DSH 会话日志里的 `sessionSeq`。另外新增 `cards.json`，记录每张 L1 卡片替换了哪些 seq 和工具调用 id，`search_context` 用它从原文找回所属的卡片。
- **checkpoint 文本**：每级都列出直接子节点的 id（`Contains: f1 (T1), f2 (T1), card cut-…`），并把下面各级折掉的工具调用 id 合并列出（R7：摘要的摘要即使丢了细节，下一级的入口还在）。
- **decompress**：默认只往下一级——T3/T2 → 它包含的下级 fold 的摘要（每段标出 `→ decompress({"id":…})`），T1 → 原来的消息和卡片，卡片 → 原文；标题行写出「Next tier: …」。`full:true` 递归到底，卡片换成 cut 原文，工具结果换成 raw 原文。
- **search_context**：每条结果标明级别（raw tool output / card original / T1–T3 fold），并给出从最外层 fold 往下的路径，例如 `f7(T3) → f6(T2) → f3(T1) → raw call-12 [on the surface]`；最外层不在 surface 上时标 `archive only`。
- **strata_status**：多一行 `Folds by tier: T1 … · T2 … · T3 …`（块数和 token）；可折叠区间会标「含 N 个 fold → 会变成 Tn」；单独列出「Upgradable fold groups」（同一可折叠区间里两个以上 fold，从第一个到最后一个）。
- **提醒和门槛**：T3 以下的 fold 也算「可折叠量」，所以提醒同样会覆盖升级。含升级的批次最小收益是普通门槛 × `STRATA_UPGRADE_BENEFIT_FACTOR`（默认 1.5）。

### 11.7 DSH 是否允许 replace 一个含 checkpoint 的范围

**允许。** `dsh-session` 0.2.1-rc.5 的 `planSurfaceEvent` 对 replace 只检查：起止 seq 都在 surface 上且顺序正确（`replacementRange`）；`sourceEventSeqs` 非空、无重复、都早于当前事件，并且**包含所有被替换的 surface 节点**（`assertSourceEventReferences`）；被替换的是 tool/result 时的改写规则（`assertToolResultRewrite`）；第 0 个节点是 system prompt 时只能由 system/message 改写（`assertSystemHeadRewrite`）。没有「不能替换 checkpoint」的规则（原版的大压缩本来就会把旧 checkpoint 一起压掉）。`test/tiers.test.mjs` 最后一个用例直接调用真实的 `foldSurface` 验证：两个 T1 replace 之后再 replace 这两个 checkpoint 成 T2，surface 变成 `[0, T2]`；`sourceEventSeqs` 漏掉被替换节点时报 `must include every shadowed surface node`。Strata 的 `sourceEventSeqs` 是 `[start, summary, ...被替换的 seq]`，满足要求。

### 11.8 真机冒烟（不调模型）

用 DSH Desktop 自带 CLI（`/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`，0.2.1-rc.5），临时 `DSH_HOME`，**不设 API key**，所以请求在发出前就因 `MISSING_CREDENTIAL` 失败，不产生费用：

1. 只装 Strata：`--dump-config` 显示 `compaction-basic` 被 `disabled: true`，插入 `compaction-strata` / `strata-gate` / `strata-tools`。启动 headless 后，会话日志的 request header 里有 `compress`、`decompress`、`search_context`、`strata_status` 四个工具和 Strata 的系统提示段；stderr 没有任何「未接管」警告；`agent/pre-step` 的提醒钩子跑过第 1 步没有报错。
2. 同时装 Strata 和 dsh-live-compact：stderr 打出 `strata: 本会话未接管。另一个插件 <LiveCompactEntry> 已经提供压缩。`，request header 里没有 Strata 的工具和提示段——让出路径（构造函数返回不注册服务的空对象）在真实 cordis loader 里可用。这次 live-compact 先加载；Strata 先加载的顺序（会走「包已安装 → 跑原版引擎」那条路）没有在真机上试。

还没验证：真实模型下的 L1 切、fold 落地、提醒注入（需要 API key，属于评测）。

### 11.9 安装与改动记录

全部在临时目录里，没有碰用户日常的 profile、`~/.dsh/settings.yaml` 或任何全局配置。

| 时间 | DSH_HOME / profile | 安装或改动 | 版本 / 来源 |
|---|---|---|---|
| 2026-11-04 | `$TMPDIR/dsh-home-smoke`（`/private/tmp/claude-501/dsh-home-smoke`）/ `headless` | `dsh plugin --profile headless add` Strata 本地包 | `@light-cheng/dsh-strata` 0.1.0，本分支 `npm pack` 的 `light-cheng-dsh-strata-0.1.0.tgz` |
| 2026-11-04 | 同上 | 启动 `dsh headless --json "say hi"`（无 API key），生成一个会话目录 | — |
| 2026-11-04 | `$TMPDIR/dsh-home-conflict`（`/private/tmp/claude-501/dsh-home-conflict`）/ `headless` | 同时安装 Strata 和 dsh-live-compact | Strata 0.1.0（同上）；`dsh-live-compact` 1.0.6，从 `768eff9` 源码本地 `npm pack`，未从上游下载站下载 |
| 2026-11-04 | 同上 | 启动 `dsh headless --json "say hi"`（无 API key） | — |
| 2026-11-04 | — | pnpm 因为不能硬链接用户的 `~/Library/pnpm/store`，自动改用 `/private/tmp/claude-501/.pnpm-store/v11` | pnpm 11.28.5（DSH 自带） |

两个 profile 的设置文件（`cordis.patch.yml`）都保持 DSH 初始化时的空数组 `[]`，没有改。billion-context 没有安装。清理：删掉上面两个 `dsh-home-*` 目录和 `.pnpm-store` 即可。

2026-11-05 补充：
- `smoke` 这个 home 又跑了几次 headless 小任务，都走 magpie（见 §11.10）。
- 真实模型评测每次在 `eval/.work/<时间>/{strata,stock}/dsh-home` 里新建 home，并从本地 `npm pack` 装 Strata。`eval/.work/` 已加进 git 忽略，清理时直接删掉整个目录即可。
- 模型调用都走用户本机的 magpie 网关（`127.0.0.1:3425`），用 `DEEPSEEK_BASE_URL` 加 `--patch` 指过去，没有改任何 profile 文件。

2026-11-05 收尾：
- 已删除 `dsh-home-smoke`、`dsh-home-conflict`、`.pnpm-store`，以及 `eval/.work/*` 下所有 DSH home，只留下各轮的 `results.json`。
- 用户日常的 `desktop` profile（`~/.dsh/profiles/desktop`）：
  - 卸载了 `billion-context` 0.1.212，用的是 `dsh plugin remove`，它同时从 `dependencies` 和 bundles 里去掉；
  - 装上了 `@light-cheng/dsh-strata` 0.1.0，来源是 GitHub Release 的 tarball；
  - 改动前的 `package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`、`pnpm-workspace.yaml` 备份在 `~/.dsh/profiles/desktop/.backup-before-strata-20261105/`；
  - 用户自己的 `cordis.patch.yml` 没有改。
- desktop profile 只能由 Electron 应用加载，CLI 不能 `--dump-config`，所以要打开 DSH Desktop，用 `/strata` 确认已经接管。

2026-11-05 补记：
- **v0.1.1 修复。** 修复了 Web / Desktop 预设无法新建会话的问题。验证用的临时 home `/private/tmp/claude-501/dsh-home-web` 已删除。
- **v0.2.0 浮标。** 新增输入框状态浮标，用临时 home `/private/tmp/claude-501/dsh-home-dock` 做 Web 端到端验证（走 magpie），验证后已删除。
- **用户日常的 `desktop` profile。** 0.2.0–0.2.2 用的是 GitHub Release 的 tarball。0.3.0 起改名为 `@lightcheng/dsh-strata` 并发布到 npm；`desktop` profile 已卸掉旧名字，从 npm 装上 `@lightcheng/dsh-strata@^0.3.0`。0.3.0 的验证用临时 home（`dsh-conf-*`、`dsh-web-030`）都已删除。
- **0.4.1（2026-11-06）。** 0.4.0 只打了标签，没发布到 npm。`desktop` profile 用 `dsh plugin --profile desktop add @lightcheng/dsh-strata@^0.4.1` 从 npm 升到 0.4.1，`package.json` 里只改了这一行依赖（`^0.3.0` → `^0.4.1`），其他插件和设置都没动。DSH Desktop 下次启动时，会对 `~/.dsh/strata/` 自动做一次存档清理（标记文件 `.scrub-runtime-context-v2`），用户已同意；重启后用户在 `/strata` 里确认 0.4.1 已接管。

### 11.10 真实模型评测（2026-11-05，recall + tiers）

**环境**
- DSH Desktop 自带 CLI 0.2.1-rc.5，model 是 `workbuddy/deepseek-v4.1-flash`，经 magpie 转发；DSH 认为窗口是 1M。
- 另一个 provider `workbuddy-ai/...-sg` 返回 503，没有用。
- 命令：`DSH_EVAL_PATCH=<把 agent-default-model 的 model 改成 magpie id 的 patch> DEEPSEEK_BASE_URL=http://127.0.0.1:3425/v1 node eval/run.mjs --run --suite recall,tiers`。

**第一轮跑出来的问题，已修，见 `37f2d1c`**
- 源文件还在磁盘上，模型直接重新读文件，根本没有用到恢复工具。现在提问之前先把源文件删掉。
- 窗口是 1M、会话又短，代价估算把小 fold 都推迟了，最后丢掉。这是 §4 的设计行为。但 `compress` 回复第一行写的是「本轮结束落地」，模型照着转述成「已完成」。现在推迟时第一行就写 `compress deferred, NOT applied this turn`。
- 评测里给 Strata 设了 `STRATA_EXPECTED_REQUESTS=50` 和 `STRATA_MIN_BENEFIT_TOKENS=1000`，所以这次测的是折叠和恢复机制本身，不是落地经济学。

**第二轮结果**

| 套件 | 臂 | 召回 | 说明 |
|---|---|---|---|
| recall | strata | 4/4 | fold 落地了；源文件已删，靠 `search_context`、`decompress`（`full:true`、`toFile`）找回，然后 grep 恢复出来的文件 |
| recall | stock | 4/4 | 1M 窗口里根本没压缩，原文一直在上下文里，所以这一项不能说明 Strata 更好 |
| tiers | strata | 4/4 | 只落地了 2 个 T1；T2 和 T3 一次都没做成 |

**第三轮：只跑 tiers，L2 单独测（`STRATA_L1_STOP_RATIO=0.0001`、`STRATA_FORCE_PCT=0.0001`，只在这个套件里设）**

- 中间试过只关 L1，结果第 2 到 4 个 T1 仍然被代价估算推迟。原因是范围小，又离尾部近，§4 的规则就会推迟它，这是对的。新的回复文字起了作用，模型如实转述成「deferred, not applied」。
- 加上强制落地之后，4 个 T1 → 2 个 T2 → 1 个 T3 全部落地，存档里有 7 个 fold。最后 `strata_status` 显示 `T3 419 (1)`。源文件已删，靠 `search_context` 5 次加 `decompress` 1 次，召回 4/4。
- 小毛病：T3 的范围写成了 `s00296–s00292`，起点 seq 比终点大。原因是 fold checkpoint 拿的是新的 seq，surface 顺序和 seq 数字大小对不上。功能没问题，但看着让人困惑。可以考虑让 ref 按 surface 位置显示，或者在 status 里注明。

**结论：插件里 L1 先、L2 后的顺序不改。** 每轮 L1 切卡片便宜、不调模型。真实长会话里，一个 T1 fold 会盖住很多张卡片，收益够大才落地。原来的评测每读完一个小任务就要求 fold 一次，不像真实的用法。

**第四轮：amnesia（含 fill），窗口 400K，两臂都跑**

**环境与修正**
- 窗口：`DSH_CONTEXT_WINDOW` 在 headless profile 里不生效。要在 patch 里写 `llm-deepseek` 的 `defaultContextWindow: 400000`，会话日志里 `contextWindow: 400000` 确认生效。
- fill 题目：第一次的异常行 level 字段不是 ERROR，已改正。
- fill 提示：stock 第一次把读文件派给了 subagent，提示里已改成「本会话自己读，不许委派」。

**结果**

| 臂 | 请求数 | 输入 token | 单次请求峰值 | 记住 3 条事实 | fill 找到 ERROR 行 |
|---|---|---|---|---|---|
| strata | 20 | 1.11M | ~87K | 3/3 | 0/2，读到第 6 个文件后停下，说明做不到 |
| stock | 46 | 2.75M | ~88K | 3/3 | 0/2，声称全读完、没有 ERROR，**这是假的** |

**读法**
- **fill 在 DSH 里压不出上下文压力。** DSH 自己会把大工具结果的中间部分截掉（`[... tool result middle pruned ...]`），所以两臂峰值都只有约 87K，远低于 400K。stock 做过一次官方整段摘要，Strata 只切了 L1 卡片。
- 要测窗口压力，需要换一种不会被截掉的累积方式，比如很多次小的读取，或者长的对话文字。
- **Strata 的 3 次 `compress` 都没落地：**
  - 第 1 次被推迟了，那一版还是旧的回复文字，第一行没写 deferred，原因同第一轮；
  - 第 2 次的 ref 不在 surface 上；
  - 第 3 次和还没落地的 f1 重叠。
- **模型指出了一个真实的设计限制：** fold 只在本轮结束时落地，所以一轮很长的任务里，L2 帮不上忙。轮内的压力只能靠 DSH 官方触发去走 L∞。这符合 §2.2 的设计，但 README 里应该写明。
- amnesia 两臂都是 3/3：峰值低，事实一直在上下文里，所以这一项也区分不出两臂。

**还没解决**
1. **L1 会先吃掉 L2 要折的东西（评测层面已经处理，见上）。** 每轮结束时 L1 先把读文件的输出切成卡片，下一轮再让模型 fold，这段只剩几百 token，`compress` 会以「摘要不比原范围小」拒绝，或者回收太少被推迟。所以真实模型下 T2/T3 没被走到，单测覆盖了，真机还没有。可选的办法：
   - L2 nudge 早于 L1 切卡；
   - 允许 fold 用卡片背后存档的 token 数估算收益；
   - 或者评测改用不会被 L1 切掉的长对话内容。
2. **stock 臂在 1M 窗口里不压缩。** 要和 stock 拉开差距，需要 fill 或 amnesia 那种超过阈值的长任务，这两项还没跑。
3. **评测分数只看答案里有没有关键串。** `tools` 字段记录了实际调用了哪些工具，可以用来判断是真恢复还是绕过去的。

### 11.11 轮次中途折叠（75% 以上）：不做，以后再看（2026-11-06）

> **2026-11-07 更新：** 已批准并实现，只在质量优先预设下开启，见 §11.13。下面是当时的分析。

**决定：** 用户决定不做（"Skip it"）。没有实现，也没有放在开关后面。**以后再看（revisit later）。**

自动摘要只在轮次结束时落地。曾考虑在单轮内上下文超过 75% 时就地折叠。不做的依据（数据见共享报告 "Nudge re-arm + automatic digests"）：

- **单轮增长有限。** JIMA 在 1M 窗口里平均每轮约 75K（6 轮 447.7K，239 步）。128K 的 effect 对比跑里，每一组单轮最多涨 20–27% 窗口（25–34K）。
- **很难在一轮里越过 75%。** 自动摘要在轮次结束时把上下文降到约 30%（后来改为：固定开销之外的部分降到 30%，见 §11.12），下一轮要在一轮之内再加超过 45% 窗口（1M 下约 450K，JIMA 平均一轮的 6 倍）才会越过 75%。已有数据里没有接近的。
- **缓存代价。** 中途折叠和轮末折叠单次代价相同：一次未命中，量是（上下文 − 折叠起点）。例如 1M 下 75% 时从 10% 处开始折叠，约 650K 未命中一次，约合 9 次请求的缓存输入（未命中:命中价格 10:1）；之后每次请求少约 45K 命中 token，约 13–15 次请求回本。轮末折叠时，如果用户停顿让缓存过期，这次未命中本来就要付；中途折叠总要付，而且长轮次里可能折好几次。
- **DSH 里的落地路径没验证。** Strata 的折叠在 `turn/end` 之后的 `agent.runMaintenance` 里落地。中途折叠只能走压力路径（`compactIfNeeded(agent, "pressure")`，原版在打开的轮次里、`agent/pre-step` 上运行）或 Strata 自己的 pre-step hook。原版允许在轮次中途写 compaction 事件，但 Strata 在打开的轮次里 replace 更早的范围没测过：当前步的 tool-call/result 配对和运行时上下文快照都必须留在范围外，L1/L2 的记账（pending、baseline）也假设轮末顺序。
- **L∞ 可能在 75% 之前就触发。** 原版阈值是 min(0.8 × 窗口, 窗口 − 适配器 maxTokens − headroom)。maxTokens 大时这条线低于 75%（例如 1M − 256K − 64K ≈ 68%），75% 的中途触发就永远轮不到。

**以后重新考虑时的做法：** 在压力路径里、调用官方摘要（L∞）之前先落地自动摘要，放在开关后面；前提是先有一次真的在单轮内越过 75% 的运行数据。

### 11.12 自动摘要的目标不含固定开销（2026-11-06）

用户的 Windows 会话（0.4.1）总量 290.5K，其中 raw + card 只有约 167K，其余约 123K 是系统提示、工具定义、技能列表和运行时上下文，折叠动不了。原来的目标是「总量 ≤ 30% × 窗口」，所以开销大的会话会折过头；开销加受保护尾部接近目标时 `need` 永远到不了 0，每轮都把剩下的可折叠内容再折一遍（成本检查只能压住一部分）。

- **固定开销**：最初算成 DSH 的 `totalTokens − surfaceTokens` + 表面上的 system 行，这是错的，见下面「校准」。`strata_status` 和 `/strata detail` 单独一行显示。
- **目标** = 固定开销 + `STRATA_AUTO_FOLD_TARGET_PCT` × (窗口 − 固定开销)，不高于折叠线减最小收益（§11.16）。触发条件（≥50% 且有未回应提醒 / ≥60%）仍按真实总量。
- **不空转：** 一次自动摘要落地后，要等可折叠量再涨 `STRATA_NUDGE_GROWTH_TOKENS`（或总量 ≥ 75%）才会再折；剩下的只有固定、受保护或已折叠的内容、折完也到不了目标时，不提议（75% 以上仍折能折的）。

**校准（2026-11-07）。** 用户在 Windows 上测 main（d346af6）时，「固定开销」每轮涨约 40K。原因：DSH 的 `totalTokens` 以服务商上一次真实的 prompt 用量为锚（加启发式增量），而 `surfaceTokens` 和每个节点的 tokens 都是 chars/4 启发式。日志、数字、时间戳在 DeepSeek 上的实际 token 远多于 chars/4，所以 `total − surface` 里装的是每条消息的估算误差，随读入内容一起涨。各行之和与 `surfaceTokens` 完全相等（节点没有漏算的部分），也没有重复计数。复现（`eval/measure-repro.mjs`，magpie，每轮 5 个约 11K 的日志）：

| 轮 | total | surface | 工具（启发式） | 旧「固定」 | 比例 | 新「固定」 |
|---|---|---|---|---|---|---|
| 1 | 106.2K | 59.1K | 5.5K | 48.0K | 1.645 | 10.5K |
| 2 | 165.5K | 92.9K | 5.5K | 73.6K | 1.683 | 10.7K |
| 3 | 225.7K | 127.5K | 5.5K | 99.0K | 1.697 | 10.8K |
| 4 | 305.0K | 172.8K | 5.5K | 133.0K | 1.710 | 10.9K |

现在：固定开销按启发式单位算（表面上的 system 行 + DSH `contextBreakdown` 投影里的 `toolsTokens`，经 `ctx.sessionProjections` 读取），再乘以本会话的比例 `total / (surface + tools)`（限制在 0.25–8）。拿不到投影时，用本会话见过的最小 `total − surface` 当作工具（服务商单位），比例只按表面算。自动摘要的 need 是服务商单位，换算成本地单位（÷ 比例）再和各段的回收量比。比例偏离 1 超过 5% 时，`strata_status` 在固定开销那行注明。`STRATA_MEASURE_TRACE=<文件>` 在每次轮末写一行测量记录（默认不写）。

**步长按服务商 token（2026-11-07）。** 提醒步长 `STRATA_NUDGE_GROWTH_TOKENS`（含 ½ / ¼ 重新提醒）和自动摘要后的等待量，现在都按服务商 token 计：比较前把设置值除以上面的比例，换成本地估算单位。`strata_status` 写成 `+50.0K (provider; ~29.2K local at ×1.71)`。L1 的 32K 上限和代价估算不变。

**挂起的模型折叠不再挡住自动摘要（2026-11-07）。** Windows 复测（8cb8506）：69.7% 也没有自动摘要。`autoFold` 开头有 `if (state.pending.length) return []`；模型的 compress 被代价检查推迟时会挂起最多 `STRATA_MAX_DEFER_TURNS`（3）轮，期间每个轮末都直接返回。现在挂起折叠的回收量计入目标，自动摘要只折它们范围以外的部分（按挂起范围切开、两端保持工具调用配对），和它们同批过代价检查。每个轮末的结果记在 `strata_status` 的 `Automatic fold at last turn end: …` 一行（landed / skipped 原因 / 未落地原因 / error）。

**时间线更正与批次规则（2026-11-07）。** 实际经过：第 5 轮模型的 compress 成为挂起的 T1 f1，被代价检查推迟；第 6–7 轮上下文超过 60%，`autoFold` 因为有挂起项直接返回；第 8 轮末超过 75% 时 f1 被强制单独落地（重算约 457.6K，只回收约 115.2K），停在 69.7%。现在：
- 轮末到达自动折叠线时，挂起的模型折叠和自动摘要组成一批（摘要绕开挂起范围、按轮切分、从最旧的开始，直到够目标），一次落地、一次缓存未命中。到达自动折叠线时，含模型折叠的这一批不再被代价检查推迟（`autoDue`），低于这条线时照旧过代价检查。
- 一次落地后仍高于目标，同一个轮末再跑一轮（最多三轮，都在下一次请求之前，所以仍只有一次未命中）。
- +50K 等待只在上一次自动尝试「能折的都折了」（走完所有段仍未达到 need）之后生效；达到 need 的折叠或单独落地的模型折叠不触发等待。

**受保护尾部上限（2026-11-07）。** Windows 复测（6bc1f4b）：四段自动摘要落地后停在 39.7%，目标约 330K。原因是受保护尾部（最近 3 轮工具调用）每轮是 5 个并行的约 11K 读取，三轮约 117.8K 本地 ≈ 357K 服务商（×3.03）。现在尾部取最近 `STRATA_KEEP_ROUNDS` 轮和 `STRATA_PROTECTED_TAIL_PCT` × 窗口（默认 10%，服务商 token，÷ 比例换成本地）中较小的：从最新一轮往前加，加上一轮会超过上限就停；最新一轮无论多大都完整保留；边界总在发起调用的助手消息上，所以调用和结果不会分开。最新用户消息和当前运行时上下文快照照旧受保护。L1 用自己的 `STRATA_KEEP_ROUND_TOKENS`，不受影响。`strata_status` 一行 `Protected tail: …` 写出轮数、本地和服务商大小，以及是否被上限截短。

### 11.13 预设、按轮摘录和轮次中途摘录（2026-11-07）

**预设。** `STRATA_PRESET=cost`（默认）保持 50% / 60% / 目标 30%，只在轮末折叠。`STRATA_PRESET=quality`：自动折叠线 25%、强制线 35%、目标 15%，并开启轮次中途摘录。显式的 `STRATA_*` 优先于预设。`STRATA_NUDGE=off` 关掉提醒（较低那条线不再要求未回应的提醒）；`compress` 工具不受影响。

**按轮摘录。** 自动摘录的单位从整轮改成工具轮：一条发起调用的助手消息加上它的全部结果，从不拆开；前面的用户消息和助手文字并入它开启的那一轮；小于 2K 本地 token 的轮次和相邻的合并（摘录有固定的头部，太小的段折了反而不省）。从最早的折起，如果再折一段会让总量低于「目标 − 这一段的一半」就停（停下后仍高于触发线时照折）。主动停下不触发 +50K 等待。

**轮末多遍的总量。** 一次落地后，DSH 的 `totalTokens` 要到下一次请求才重新以服务商用量为锚，此前仍是旧值（比例被夹到 8）。轮末第二、第三遍据此继续折，真实运行里从 53% 折到 3.9%（目标约 16%）。现在后面几遍用「上一遍的总量 − 已回收 × 比例」。

**轮次中途摘录。** 只在 `quality` 预设下开启（`STRATA_MID_TURN_FOLD=off` 关闭）。在 `compactIfNeeded(agent, "pressure")`（`agent/pre-step`）里、调用原版 L∞ 之前：总量超过强制线时，只对当前轮（最后一条用户输入，不算提醒等通知）之前的内容做自动摘录并立即落地；当前轮的调用/结果配对、当前运行时上下文快照都不动；挂起的模型折叠留在 pending，等轮末。落地后更新 baseline、autoFoldedAt，清掉 nudgedAt / unanswered（和轮末落地一致）；状态另记 `lastMidTurnFold`，不覆盖轮末那一行。之后 L∞ 照常判断阈值，只有摘录不够时才会执行。

compaction 事件必须属于打开的那一轮：轮末（`turn/end` 之后）是 `turn: null`，轮次中途要写当前打开的 turn，否则 DSH 重新加载会话时报「compaction/start does not match the open turn」，会话损坏。第一版就是这样坏的（评测里一个会话在下一轮无法加载），已修复，测试替身也按这个规则拒绝不匹配的事件。

**数据（magpie，deepseek-v4.1-flash，1M 窗口，临时 DSH 主目录）。** 每个会话：3 轮埋入 12 个事实，10 轮「并行读 5 个约 11K 的密集日志」（每轮 +144–170K，服务商/估算比约 1.9–2.7），1 轮 18 步顺序 shell（每步约 20K，共 +370–415K），然后删掉工作区，问 12 个问题（闭卷 / 可用 decompress）。用户实际数据：JIMA 6 轮 447.7K（平均约 75K/轮），Windows Detector-Test 10 轮 791K（平均约 79K/轮，单轮可到 100K 以上），日志模式每轮约 170K。所以在 15–16% 的目标之上，任何超过约 9% 窗口的单轮都会越过 25% 的线，超过约 19% 的单轮会越过 35% 的强制线（日志轮有时、长 shell 轮总是）。

| 组（有效运行） | 平均峰值 | 最高峰值 | 每请求成本（miss + 0.1·hit） | 闭卷 | 开卷 |
|---|---|---|---|---|---|
| cost 50/60/30 | 36.8 / 34.7 / 19.1% | 80.0 / 80.2 / 44.5% | 93K / 91K / 48K | 4, 2, 12 | 12, 12, 12 |
| quality 25/35/15 | 23.7 / 23.6% | 53.4 / 46.0% | 60K / 68K | 6, 5 | 12, 12 |
| 20/30/10 | 23.7 / 19.3% | 53.6 / 44.9% | 67K / 49K | 2, 11 | 12, 12 |
| 30/40/20 | 27.6 / 25.3% | 53.1 / 53.5% | 80K / 68K | 4, 2 | 10, 12 |
| quality，提醒关 | 24.7 / 24.5% | 52.9 / 53.1% | 70K / 75K | 2, 2 | 12, 12 |
| quality，中途关 | 26.8 / 18.9% | 67.5 / 44.1% | 73K / 48K | 2, 11 | 12, 11 |

- 差异最大的因素是模型有没有回应提醒：模型每轮都自己 compress 的运行（11 个模型折叠 + 10 张卡片）成本约 48–49K/请求，闭卷 11–12/12；以自动摘录为主的运行闭卷只有 2–6/12。开卷几乎都是 12/12。
- 自动摘录为主时，quality 比 cost 平均占用低约 1/3（24% 对 36%），每请求成本低约 30%（60–68K 对 91–93K），最高峰值约 50% 对 80%；闭卷差不多（5–6 对 2–4）。20/30/10 和 30/40/20 都没有比 25/35/15 更好。
- 提醒关掉后全靠自动摘录：闭卷 2/12（两次），每请求 70–75K，比提醒开时贵；输出 token 少（9K 对 16–24K），但远抵不过。结论：提醒默认保持开启。
- 按轮摘录的落点：提醒关的两次运行里 13 次轮末落地，12 次落在目标下方 0.4–0.7 个百分点，1 次低 6.4 个百分点（在半轮以内，一轮约 14.5%）。原来按整轮切分时，同样的负载会低于目标约 13–17 个百分点。
- 中途摘录：每次运行 0–2 次。日志轮里，5 个并行读取之后、下一步之前落地：448K → 157K，重算约 5K（被折的是上一轮，当前轮本来就是新内容），回收约 290K，不到一次请求就回本。长 shell 轮中途落地：364K → 220K，重算约 190K，回收约 143K，约 12 次请求回本，那一轮还剩 15 次请求。当前轮本身从不折叠，所以一轮自己加 370–415K 时，中途摘录帮不上多少（quality 运行在长轮里仍到 46–53%）。（2026-11-07 起当前轮也能折，见 §11.14。）

**建议值：** cost 50 / 60 / 30%，quality 25 / 35 / 15%，受保护尾部上限都是 10%，提醒默认开启，中途摘录只在 quality 下开启。等用户确认后再做设置页。

### 11.14 中途摘录覆盖当前轮（2026-11-07）

用户 Windows 会话里，`pwsh` 和 `read_image` 很多的单轮能加 100–450K。只折之前的轮时，一轮自己加 370–415K 就会一路涨到 50% 左右（§11.13）。现在 quality 预设下，中途摘录在之前各轮之后，还会折当前轮已完成的工具轮。

**规则。**
- 开关 `STRATA_MID_TURN_CURRENT`（设置键 `midTurnCurrent`）：quality 下默认开，cost 下永远关；`=off` 或 `STRATA_MID_TURN_FOLD=off` 关闭。
- 只在压力路径里（`compactIfNeeded(agent, "pressure")`，`agent/pre-step`，L∞ 之前），超过强制线时。之前各轮先折（从旧到新），再折当前轮；同一批落地，一次缓存未命中。
- 当前轮可折的只有受保护尾部之外、已完成的工具轮：一条发起调用的助手消息加上它的全部结果，从不拆开（`balancedBefore/After` 和按轮切分）。
- 永远不动：本轮的用户消息（有提醒等通知排在它后面时也保护，`layout.turnStart`）、当前运行时上下文快照、最新的工具轮（正在进行的那一步基于它；受保护尾部总是保留它，`autoFold` 里另有一道 `newestRoundIndex` 的显式检查）。
- 当前轮的摘录开头写明「这些是本轮早些时候的步骤，调用已经执行完，不要再执行；完整输出在存档里，用 decompress / search_context 取回」（`CURRENT_TURN_NOTE`）。之前各轮的摘录没有这句。
- 记账和轮末落地一致：pending 只去掉落地的那几个（模型的挂起折叠留到轮末）；baseline、autoFoldedAt 更新为新的可折叠量；nudgedAt / unanswered 清零；compaction 事件带当前打开的 turn。`strata_status` 的中途一行写出其中几个在当前轮（`N landed (M in the current turn)`），`/strata detail` 的规则行也相应改写。L1 每次轮末都从当前表面重新选块，折叠后的行是 fold 节点，下一次切块不会和它重叠（测试覆盖）。

**实测（magpie，deepseek-v4.1-flash，1M 窗口，quality，临时 DSH 主目录，`eval/preset-compare.mjs`，`PRESET_TURNS=0 PRESET_HEAVY_TURNS=3`）。** 每个会话：3 轮埋入 12 个事实；3 个长 shell 轮，每轮 18 步顺序执行 `dump.py`（每步约 20K 服务商 token，一轮 +370–415K，每步的 FAULT 码在第 250 行）；然后删掉工作区，换主目录副本闭卷问 12 题，原主目录开卷问 12 题，最后用 decompress / search_context 取回第一个长轮第 2、5 步的 FAULT 码。每次提问都是新的 DSH 进程，即重新加载会话。模型偶尔把输出截短（一轮只涨 4–50K），这些轮不计入。

| 组（有效运行） | 长轮峰值 | 每请求成本（miss + 0.1·hit） | 闭卷 | 开卷 | 取回 | 本轮答案（18 个 FAULT 码） |
|---|---|---|---|---|---|---|
| 当前轮也折（5 次） | 34.6–35.3% | 37–43K | 2, 2, 2, 2, 5 | 全部 12 | 全部 2/2 | 加提示前 4/5 轮全对、1 轮 0/18；加提示后 9/9 轮全对 |
| 只折之前的轮（2 次） | 38.8–51.4%（每次最高 49.7 / 51.4%） | 40 / 42K | 2, 2 | 12, 12 | 2/2, 2/2 | 6/6 轮全对 |

- **安全：** 所有运行的 compaction 事件都和当时打开的 turn 一致（0 处不匹配，共 176 次落地在打开的轮里，其中 125 次覆盖本轮自己的行）。长轮在落地后继续执行并正常结束；之后的每次提问都重新加载会话，都正常；被折的行用 decompress / search_context 取回，全部 2/2。
- **峰值：** 每个长轮停在强制线（35%）附近：一到线，下一步之前就落地，降到约 15–16%（目标），然后继续涨。不折当前轮时一轮停不下来，到 39–51%。
- **每次落地的代价：** 每个长轮通常落地一次（多数在第 12–22 次请求前），346–353K → 144–205K。重算 66–157K（重算起点在之前的轮里时多，起点只在本轮时少），回收约 167–224K；按未命中:命中 = 10:1，回本需要 9 × 重算 / 回收 ≈ 2.7–6.8 次请求。之后的请求和后面的轮继续受益。总成本两组差不多（每请求 37–43K 对 40–42K）：当前轮多付的未命中，大致被之后每次请求少带的 200K 抵消。
- **召回：** 闭卷两组都是 2/12（12 个事实在最早的埋入轮里，两组都被折掉了）；开卷全部 12/12。没有看到折当前轮带来的召回下降。
- **本轮答案和提示语：** 第一版摘录没说明这些是本轮已完成的步骤。一次运行里，第三个长轮折了三次，模型把下一批命令（54–71）也执行了，最后没有给出 FAULT 码（0/18，38 次调用）。加上 `CURRENT_TURN_NOTE` 后，3 次运行共 9 个长轮全部 18/18，没有重复执行。

**结论：** quality 下默认开启。长轮峰值从约 50% 降到 35%，成本持平，召回和本轮答案没有变差；代价是长轮里每次落地一次未命中，约 3–7 次请求回本。cost 预设不受影响。

### 11.15 按 token 数的折叠上限（#36，2026-12-23）

**问题：** 各条线都是窗口的百分比。有的模型在提示超过固定大小（1M 窗口里的 272K）后整次请求按更高价格计费；成本优先的 50% / 60% / 75% 在 1M 窗口上是 500K / 600K / 750K，全在这条线之上。

**规则（用户确认「一个数，其余推算」）：** 设置页只有一个数 C（`autoFoldMaxTokens`，默认 0 = 关闭；环境变量 `STRATA_AUTO_FOLD_MAX_TOKENS` 优先）。读取时低于 64K 的按 64K 算（设置页直接拒绝保存）。每条线取百分比线和 token 线里较低的那个。C 是自动折叠线，不是立即折叠：到 C 先提醒模型，连续 `autoFoldAfterNudges`（默认 2）次没回应才自动折叠（提醒关闭时到线即折）；到强制折叠线则不再等提醒。

| 线 | 百分比来源 | token 线 |
|---|---|---|
| 自动折叠线 | `autoFoldPct`（含小窗口下调） | C |
| 强制折叠线 | `autoFoldForcePct`（含小窗口下调） | 1.2 C |
| 硬强制线 | `forcePct` 0.75 | 1.3 C |
| 目标 | 固定开销 + `autoFoldTargetPct` ×（W − 固定开销） | 固定开销 + 0.6 ×（C − 固定开销） |
| 受保护末尾上限 | `protectedTailPct` × W（0 = 不设上限，保持） | 0.2 C |

`l1StopRatio` 不动。C ≥ 64K 时顺序「目标 < 折叠线 ≤ 强制线 ≤ 硬强制线」总成立；C ≤ 209K 时硬强制线不超过 272K。涨价点是 200K 的模型（如 Gemini Pro）设置页建议填 150000：180K 时强制线 216K、硬强制线 234K 都过了 200K，150K 时是 180K / 195K。预填仍是 180000。设置页在开关打开后用固定文字解释涨价机制和这两个值（只讲预填值，不随输入框变）：核对 2026-12-23 的官方定价页，OpenAI 长上下文模型超过 272K 整次请求按长价（输入和缓存输入 2 倍、输出 1.5 倍），Gemini 3.1 Pro 超过 200K 同样倍数；文案里的 180K / 234K / 38K 由测试按 `CAP.suggested`、`CAP.hardRatio` 校验。

**为什么硬强制线也要压：** 强制线以上、硬强制线以下，落地仍要过缓存成本检查（§11.4）。只压折叠线和强制线时，成本检查可以把落地一直推迟到 750K，照样越过 272K。所以 `hardLine()` 统一给出 min(W × forcePct, 1.3 C)，l2 的强制检查、`flushPending`、`sweepStale`、自动折叠、提醒和重新提醒、`budget` 的 critical 阶段都改用它。

**和小窗口下调（`officialLine`）的关系：** 先下调，再和 token 线取小。只有 token 线时不降低提醒阶段（`MIN_STAGE_GAP` 的规则仍只由下调触发）。`foldLines` 的 `clamped` 只在下调是实际生效的那条线时为真；新增 `capped`、`cap`、`forcePct`（硬强制线 / W）。

**显示：** `/strata detail` 的规则行在上限生效时把线写成 token 数，并加一句「折叠上限 C 生效：硬强制线 X，超过它不再计较缓存成本」；上限设了但百分比更低时说明没有生效；填的数低于最小值时说明按 64K 算。`strata_status` 加 `(token cap …)`。

**关闭时不变：** C = 0 时所有函数走原来的百分比路径；`test/abs-cap.test.mjs` 用冻结的旧实现（`legacyFoldLines`）逐项对比各预设和窗口。

**已知限制：** 成本优先只在轮末折叠，一轮里读入很多内容仍会越过 C；设置页的提示里写明了。


### 11.16 折叠目标不高于折叠线（2026-12-23）

固定开销大时，目标（固定开销 + 目标比例 × 剩余空间）会高过折叠线：quality、200K、固定 30K 时目标 55.5K，折叠线 50K。折叠线被官方摘要线压低（小窗口）时更明显，128K 窗口的折叠线约 24K，目标却在 28K 以上。结果是到了折叠线也不折（「已低于目标」），刚过目标时提的折叠又小于最小收益，落不了地，实际要涨到强制线以上才折。固定开销超过 (a − t)/(1 − t) 就会出现：quality 11.8%，cost 28.6%。

现在用 `effectiveTarget`（lib/settings.js）：

- 目标 = min(原目标, 实际折叠线 − 最小收益)。实际折叠线已含官方摘要线下调和 token 上限；最小收益是 `minBenefitFor`，即 max(5K, 窗口 × 1%)，所以在折叠线提的折叠至少能回收这么多。
- 折叠线 − 最小收益 < 固定开销时（折叠线就在固定开销附近），目标照旧。目标若等于固定开销，受保护的末尾和当前轮永远在它上面，「目标够不着」一直为真，反而要等到硬强制线才折。
- 「目标够不着」的判断不因目标降低而变严：新目标够不着、原目标够得着时照常尽力折，最小收益和缓存检查不变。
- 折叠线比原目标高出至少最小收益的组合，数值不变（测试逐个比对）。
- l2 的轮末和轮中摘录、`strata_status`、`/strata detail` 都用它，显示的目标就是实际用的目标。设置页不变。

逐轮模拟（quality 和 cost；128K、200K、256K、400K；固定 10–60K，每 5K 一档；每轮约 +6K，提醒不回应）：首次折叠都不比改前晚，平均每次回收至少是最小收益的 2 倍，没有连续两轮都折。峰值只有 quality 128K 固定 10K、15K 两组比改前高 10% 以上（68K→75K、70K→78K），原因是 24K 的折叠线终于生效，折得更勤（这两组首次折叠从第 17 轮提前到第 9、6 轮）。
