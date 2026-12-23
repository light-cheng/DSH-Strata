# DSH-Strata

[English](README.md) | **简体中文**

<p align="center"><img src="assets/icon.png" width="96" height="96" alt="Strata Context 图标"></p>

给 DeepSeek Harness（DSH）使用的分层、可还原上下文管理插件。

仓库：<https://github.com/light-cheng/DSH-Strata>

旧上下文不会被直接扔掉。它像沉积层一样一层层往下沉，每一层都能取回：

```text
原文（L0）→ 工具卡片（L1）→ 模型写的折叠摘要 T1–T3（L2）→ 本地存档（L3）
                                          DSH 官方整段摘要兜底（L∞）
```

- **L1 工具卡片**：确定性，不调模型，每轮结束时切。
- **L2 折叠摘要**：模型自己给较早的范围写摘要，摘要还能再折叠（T1 → T2 → T3）。模型不理会提醒时，Strata 自己把最早的内容折成自动摘录。
- **L3 本地存档**：任何内容被替换之前，原文都先存到本机；`decompress` 和 `search_context` 可以取回。

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/dock-zh-dark.png">
  <img src="assets/screenshots/dock-zh-light.png" width="483" alt="输入框下方的 Strata 状态栏和悬浮卡片">
</picture>
</p>
<p align="center"><em>输入框下方的状态栏和悬浮卡片。</em></p>

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/settings-zh-dark.png">
  <img src="assets/screenshots/settings-zh-light.png" width="600" alt="Strata 设置页：模式、开关、存档、联动卡片和悬浮保存栏">
</picture>
</p>
<p align="center"><em>设置页，底部是「联动」卡片和悬浮保存栏。</em></p>

## 功能

- **确定性工具卡片（L1）**：每轮结束时，把最新一段已完成的工具输出换成卡片，卡片保留报错、命令、退出码和存档指针。不调模型，切点之前的字节不变，前缀缓存继续命中。
- **三级模型折叠（L2）**：模型调用 `compress`，给出 `strata_status` 里的范围和自己写的摘要。范围里包含已有折叠时，自动成为更高一级，最高 T3。折叠当场校验，本轮结束时一起落地。
- **按代价决定是否落地**：落地前，Strata 估算一次性的缓存未命中和之后每次请求省下的 token。太小或不划算的折叠会等一等，工具结果第一行就会说明「已推迟」；上下文超过窗口 75% 时不论代价都落地。
- **逐级还原**：`decompress` 一次往回走一级：T3 → T2 → T1 → 卡片 → 原文；`full: true` 直接取原文；`toFile: true` 把大段内容写到 `.strata/restore/`（并写一份 `.strata/.gitignore`，不会被 git 提交）。
- **本地检索**：`search_context` 用 BM25 关键词检索（支持中日韩双字切分），范围包括各级摘要、卡片原文和工具输出；每条结果标出所在级别和展开路径，例如 `f9(T3) → f4(T2) → f2(T1) → raw call-7`。
- **提醒看的是对的数**：L1 会把总量压低，所以 Strata 看的是「可折叠 token」。可折叠内容增长 50K 真实（服务商）token 时提醒模型（本地估算按本会话测得的比例换算，`strata_status` 会显示这个比例），一轮中的任何一步都可以提醒，不必等新消息。提醒没有得到回应时，再增长 25K 会再提醒一次（超过窗口 75% 后是 12.5K）。
- **模型不折叠时自动摘录**：轮末时，如果上下文超过窗口 50% 且已有两次提醒没有回应（或超过 60%，不论提醒），Strata 不调用模型，从最早的可折叠内容折起，直到可折叠部分约为“窗口减去固定开销”的 30%（固定开销指系统提示、工具定义等任何折叠都动不了的部分）。一次摘录落地后，要再积累 50K 可折叠内容（或上下文超过 75%）才会再折；剩下的只有固定或受保护的内容时，不再提议。每段摘录保留用户消息、助手回复的开头、每个工具调用的路径或命令及其第一行结果，以及错误；标签带 `auto=1`，正文写明由 Strata 生成。摘录和普通折叠一样先存档、可还原，不会覆盖当前的运行时上下文、最新的用户消息和受保护的尾部，也要通过同样的代价估算。模型挂起的折叠不会挡住它们：挂起的部分计入目标，摘录绕开它折。摘录按工具轮切分（一条助手消息加上它的全部结果，从不拆开；小的轮次合并），从最早的折起；如果再折一轮会让上下文低于目标超过这一轮的一半，就在它之前停下。`strata_status` 会写上一次轮末做了什么（`Automatic fold at last turn end: …`）。`strata_status` 单独统计它们，浮标显示为「自动折叠」。
- **官方压缩仍然兜底**：L1、L2 都顶不住时，DSH 官方整段摘要照常运行，运行前先存档。Strata 引擎加载失败时改用原版引擎；原版也失败时，`/compact` 立刻报错，不会卡住。
- **Web / Desktop 各预设都生效**：标准、PTC、精简、Cordis 四个 Agent 预设各有一个 Strata 引擎，阈值相同。使用原版压缩引擎的第三方预设（例如 dsh-ops 的 OPS (PTC)，包括插件在运行时注册的预设）也一样接管。同一会话切换预设后，存档、卡片和折叠都保留：它们按会话保存，不按预设。DSH 0.3 内置的 **chat** 预设例外：默认继续用官方压缩，chat 会话完全不经 Strata（没有卡片、折叠、存档和整理提醒）；在设置页打开「接管 chat 预设」（或设环境变量 `STRATA_TAKE_OVER_CHAT_PRESET=1`）并重启 DSH 后，chat 也由 Strata 管理。
- **输入框下方的状态浮标**：在聊天输入框下方、dsh-mem0 记忆地球仪旁边，有一个 18px 的地层图标，旁边常驻一行白话：估算已经省了多少（`Strata · 估算已省约 120K（本次启动后整理 3 次）`；刚落地时写 `…估计再过约 4 次请求开始省`），还没整理过时显示上下文占用。「已省」是估算：按缓存命中/未命中的价差折成未命中价的 token，扣掉了重新计费，只算本次 DSH 启动以来；「整理 N 次」按落地次数算，一次轮末折叠不论几段都算 1 次。悬停可以看到最近一次整理、现在的占用、下次大约什么时候整理（提醒模型看的是可折叠内容又多了约 50K，不是占用比例），以及最近的拒收或失败。插件第一次在某个 profile 里生效时，浮标上方会弹出一次提示（浮标显示出来以后才记下，每个 profile 一个标记文件，放在 `<DSH 主目录>/strata/.state/`，不会发给模型）。某一层改动上下文时播放一次动画：L1 切卡片时一粒点落进最上层；L2 折叠或官方摘要时这粒点穿过每一层沉到底部；标签显示回收的 token（`折叠 T1 −23.3K`）。成功时浅蓝，失败时红；开启「减少动态效果」时不动；点击打开插件页面。
- **状态一眼可见**：`strata_status`（给模型看）显示每一层、每一级的 token、可折叠范围、待落地的折叠、缓存命中率和存档大小。`/strata detail` 给人看同样的内容，按界面语言分节显示，并算出已落地变化的成本和节省。

## 工作方式

```text
本轮进行中
  工具结果到达             → 原文写进存档
  模型调用 compress        → 校验范围，记为待落地，返回估算
  decompress / 检索        → 只读，结果追加到尾部
本轮结束（agent 维护阶段）
  ⓪ 自动摘录                → 只在提醒没有回应时（见上）
  ① 落地待处理的折叠        → 从后往前，一次完成
  ② L1 尾部切卡             → 最新一段已完成的工具输出 → 卡片
  ③ 记录前缀指纹，更新状态
```

折叠推迟到本轮结束，是为了本轮的每一步前缀都逐字节不变；下一轮只付一次缓存未命中，而不是好几次。

## 工具

| 工具 | 作用 |
|---|---|
| `strata_status({ detail? })` | 每层（raw / card / fold / full）和每级（T1 / T2 / T3）的 token，带 `s00120` 这类编号的可折叠范围，可升级的折叠组，待落地的折叠，前缀缓存命中率，存档大小 |
| `compress({ content })` | 第一行写 `"<起点编号>–<终点编号> <主题>"`，后面是摘要。当场校验，本轮结束落地；返回回收量和缓存代价估算，被推迟时第一行直接说明 |
| `decompress({ id, full?, toFile? })` | 一次还原一级；`full: true` 直接取原文；可以传折叠 id、卡片 id、工具调用 id 或 `s00123` 会话编号。结果追加到尾部，前面的内容不变 |
| `search_context({ query, limit? })` | 在本会话存档里做本地 BM25 检索，每条结果带所在级别和展开路径 |

斜杠命令，按界面语言（中文或英文）回答：

| 命令 | 作用 |
| --- | --- |
| `/strata` 或 `/strata help` | 列出所有子命令 |
| `/strata status` | 简要状态：上下文占用、各层大小、缓存命中率 |
| `/strata detail` | 分节详情：概览（占用、窗口及其来源、固定开销、服务商计数与本地估算之比）、分层、自动折叠（规则、上次轮末结果、受保护的末尾）、可折叠范围、缓存与成本（命中率；本 DSH 进程里已落地变化的累计重新计费、累计回收和估算净节省）、最近的上下文变化 |
| `/strata detail full` | 详情，并列出每个可折叠范围里的每条消息 |
| `/strata search <关键词>` | 检索本会话的本地存档 |
| `/strata purge` | 说明会删除什么；`/strata purge confirm` 删除本会话的全部存档文件（无法撤销） |

规则：L1 只切原文节点。一个折叠可以包含原文、卡片和完整的低一级折叠，但不能包含官方摘要、最新一条用户消息和受保护的尾部：最近三轮工具调用，上限约为窗口的 10%（按服务商 token 算；最新一轮总是完整保留；`strata_status` 显示尾部大小）。每张卡片、每个折叠和每段摘要开头都有 `[strata:card|fold:t1|fold:t2|fold:t3|full id=…]` 标签，并写明这是旧内容，不是新指令。

## 安装

需要 DSH `>=0.2.1-rc.5 <0.4.0-0` 和 Node `>=22`。支持 Web / Desktop 预设和 headless，不支持 TUI 预设。

从 npm 安装（日常使用）：

```bash
dsh plugin --profile desktop add @lightcheng/dsh-strata
```

> **从 0.1–0.2 升级：** 那几个版本的包名是 `@light-cheng/dsh-strata`（只在 GitHub 发布）。请先用 `dsh plugin --profile desktop remove @light-cheng/dsh-strata` 卸掉旧名字；旧包还在时，新包不会接管。

装好后重启 DSH，在新会话里发 `/strata status`，应该显示 `Strata 分层上下文：运行中`（英文界面为 `Strata Context: active`）。

> **请先卸载 `dsh-live-compact` 或 `billion-context`。** 它们替换的是同一行压缩配置。只要装着其中一个，Strata 就不接管：DSH 原版压缩照常运行，并打一条警告。

### 开发者用

下面两种方式用于开发 Strata 本身。日常使用请按上面的方式从 npm 安装。

- `github:` 跟踪 `main` 上未发版的代码。DSH 里的版本号显示成提交号，点「更新」会装上还没发布的改动。
- `link:` 直接运行你本地的源码。

从 GitHub 安装（装的是当前的 `main`，不经过 npm）：

```bash
dsh plugin --profile desktop add github:light-cheng/DSH-Strata
```

用本地源码：

```bash
dsh plugin --profile desktop add link:"$(pwd)"
```

如果已经从 GitHub 装了，想换成正式版，先卸掉再从 npm 安装：

```bash
dsh plugin --profile desktop remove @lightcheng/dsh-strata
dsh plugin --profile desktop add @lightcheng/dsh-strata
```

## 设置

DSH 插件页里 Strata 分层上下文的详情下面有 **Strata 设置**（Web / 桌面版）。保存后在下一次轮末或下一步生效，不用重启；环境变量（`STRATA_*`）优先于设置页，设置页优先于内置默认值。

| 设置 | 默认值 | 含义 |
|---|---|---|
| 模式 | 成本优先 | **成本优先**：自动折叠线 50%（连续 2 次提醒没有回应时），强制折叠线 60%，目标 30%，受保护末尾最多占窗口 10%，只在轮末折叠。**质量优先**：25% / 35% / 目标 15%，末尾上限 10%，开启轮中摘要。**自定义**：显示各条线、末尾上限、轮中摘要和"也折叠当前轮"，自己设置 |
| 折叠上限（按 token 数） | 关 | 可选。填的数就是自动折叠线（token 数）；强制折叠线取它的 1.2 倍，硬强制线 1.3 倍，目标约 0.6 倍。每条线取百分比和 token 数里较低的那个，所以小窗口仍按百分比。最小 64000；打开开关时预填 180000 |
| 自动折叠 | 开 | 提醒没有回应时，Strata 自己把最早的内容折成摘要 |
| 提醒模型折叠 | 开 | 环境变量 `STRATA_NUDGE=off` 也能关掉 |
| 存档位置 | `<DSH_HOME>/strata` | 对新会话生效；已打开的会话继续用原来的文件夹 |
| 存档大小提醒上限 | 1024 MB | 超过时在日志和 `/strata detail` 里提醒；提醒本身不删文件 |
| 存档总量上限 | 0（不设上限） | 大于 0 时，所有存档加起来超过它，会删已结束会话里最旧的原文文件；当前会话、DSH 里已归档的会话和折叠记录不删。旧版本留下的平铺文件按首行判断归属，认不出归属的保留。读不到归档状态时（例如 TUI），已结束会话的原文一律不删，照常写入并警告。`STRATA_SHADOW_MAX_MB` / `_BYTES` 优先，设成 `0` 也优先 |
| 已结束会话的存档保留天数 | 0 天（从不删除） | 大于 0 时，超过这么多天没用过的会话存档会被自动删除，DSH 里已归档的会话也一样 |

**恢复默认** 会清掉设置页上的全部值。这些值存在 profile 的 `cordis.patch.yml` 里 `strata-gate` 这个 id 下，所以 headless、TUI 等 profile 也可以直接在那里写（例如 `mode: quality`）。内部参数（缓存价格比、升级系数、最小批量、L1 上限）仍然只用环境变量。

**小窗口自动下调。** DSH 官方摘要（L∞）的触发线是 min(0.8 × 窗口, 窗口 − maxTokens − 65536)。窗口小于约 204K 时，这条线会低于预设的线，Strata 就永远赶不上在它之前折叠。这时 Strata 把自动折叠线和强制折叠线降到它下面 5 个百分点（目标不变，自定义值也会下调）；`/strata detail` 里会显示，例如 `官方摘要触发线 约 118.1K（59%）；已按窗口下调到 54%`。1M 窗口不受影响。

**按 token 数的折叠上限。** 有些模型的提示一超过固定大小（例如 1M 窗口里的 272K），整次请求就按更高的价格计费，和窗口多大无关。百分比表达不了这种线，所以设置页有一个可选的 **折叠上限（按 token 数）**。设为 C 时：自动折叠线取 min(百分比线, C)，强制折叠线取 min(…, 1.2 C)，硬强制线（`STRATA_FORCE_PCT`，超过后每轮都提醒、不再计较缓存成本）取 min(…, 1.3 C)，目标取 min(…, 固定开销 + 0.6 ×（C − 固定开销）)，受保护末尾上限取 min(…, 0.2 C)。1M 窗口填 180000，得到 180K / 216K / 234K，都在 272K 以下。200K 窗口按百分比算出的线本来就更低，不受影响。低于 64000 时设置页不让保存；环境变量 `STRATA_AUTO_FOLD_MAX_TOKENS` 优先于设置页，低于 64000 时按 64000 算。默认关闭（0），关闭时行为和以前完全一样。成本优先模式只在一轮结束时折叠，一轮里读入很多内容时仍可能越过这个数；质量优先，或打开了轮中摘要的自定义模式，在轮中也能折叠。实际生效的线和上限是否起作用，见 `/strata detail`。

只读信息在 `/strata detail` 里：模式及其来源、窗口及其来源（服务商报告或 1M 默认值）、本会话和全部会话的存档大小、存档位置、官方摘要触发线。`/strata purge ended` 清理已结束会话的存档（不含本会话、本进程里打开的会话、另一个仍在运行的 DSH 正在写的会话，以及 DSH 里已归档的会话），需要再发 `/strata purge ended confirm` 确认。要连已归档的会话一起清理，先发 `/strata purge ended archived`，再发 `/strata purge ended archived confirm`。读不到 DSH 归档状态时（没有会话归档功能的 profile，例如 TUI），普通的 `purge ended` 保留全部存档。purge 命令只接受上面这几种写法，多了或写错参数只显示用法，不删任何东西。设了保留天数后，到期的存档不论会话是否归档都会自动清理。

**怎样算「在用」的存档。** 每个会话的存档文件夹里有一个 `owner` 文件，记着最后写入它的 DSH 进程号。所有清理（总量上限、保留天数、`/strata purge ended`、跟随删除）都按它判断：

- 进程还在运行：在用，任何清理都不删。进程已退出，或没有 `owner` 文件（老存档）：没人在用。
- `owner` 是空的，或内容不是进程号：按在用处理。只有 `owner` 和文件夹里其他文件都超过 24 小时没动过，才算残留，不再保护这个存档（Strata 自己的记录不算在内：`source.json`、`missing.json`、临时文件和坏索引备份）。
- `owner` 读不了（没有权限、被别的程序占用），或系统查不了它记的进程是否在运行：按在用处理，不设期限。

想手动清理这种存档，先确认没有 DSH 开着这个会话，再到存档目录里删掉该会话的文件夹；或者只删里面的 `owner` 文件，然后运行 `/strata purge ended`。

写到一半被中断时，可能留下 `<文件名>.tmp-<进程号>-<十六进制>`。写它的进程已退出、且文件超过 1 小时后，Strata 会自动清掉。发现某个会话的卡片索引损坏时，坏文件会保留为 `cards.json.bad`，并尽量从会话日志重建；卡片和原文不受影响。清理该存档时，这两种文件会一起删除。

**删掉的会话，存档也会跟着删。** DSH 没有删除会话的按钮：你自己去目录里删，或者让模型删。Strata 会发现并删掉对应的存档，规则很保守：

- 会话在哪里由 DSH 告诉 Strata（DSH 配置的会话根目录和这个会话自己的日志文件），不猜默认路径。DSH 找到文件后，每个存档会在 `source.json` 里记下来源。没有这条记录的存档（0.5.5 及以前的，在会话再次使用之前；有新的工具结果或折叠就会记下）不会被这样删。第一次往存档文件夹里保存时，也会记下会话 id 和会话根目录。两个会话 id 落到同一个存档文件夹，或者同一个会话在另一个根目录或文件夹下使用时，存档标为冲突，不再跟随。
- 只支持 JSONL 会话后端（DSH 默认）。用 SQLite 后端时，这个功能不启用。DSH 启动后，要等 Strata 看到 DSH 找到过会话文件（已记录、文件还在磁盘上的会话也算）才开始检查，一确认就立即检查一次。DSH 的会话服务不可用时，记为一次中断，跨过中断的时间不计。
- Strata 只删除记录的会话根目录和当前一致的存档。所以换了 `DSH_HOME`、profile 用了自己的根目录、几个 DSH home 共用一个存档目录时，都不会把会话误判成已删除。根目录不存在、不可读、为空，或者任何读取出错，全部保留，这一次也不算一次有效检查。根目录出问题只暂停记在这个根目录下的存档；存档目录本身出问题，全部暂停。
- 第一次发现会话不见了，开始计时。计时存在存档里，重启也不重置。只累计相邻两次有效检查之间的时间。检查失败（根目录不存在、不可读、为空，或任何读取出错）时计时暂停，磁盘断开再接上不会让存档马上到期。系统时间倒退不累计，再拨回来也不会重复计同一段。一次检查累计的时间，要等这次检查删除前的最后复查通过后才保存。少量会话不见了，满 24 小时就删除存档。会话回来了立即取消计时（同一次检查里别的会话出错也照样取消），以后再消失从头计。计时文件损坏时，按 7 天从头计；存档目录里的 `.follow-state.json` 丢失或损坏时，所有计时都这样重来。
- 本进程里打开的会话、另一个仍在运行的 DSH 正在写的会话，都不删；`owner` 文件为空、读不出来，或记的进程查不了的存档，也不删（空的到成为残留为止，见上面「怎样算『在用』的存档」）。「本进程里打开」指这次 DSH 启动后写过存档的任何会话：存档里的 `owner` 文件记的是当前进程号，会话关闭时不清除。所以在同一次 DSH 运行里删掉的会话，要等 DSH 重启后才开始计时（另一个 DSH 写过的，要等那个 DSH 退出）。
- 很多会话同时消失（超过 3 个，或者 2–3 个且超过跟随存档的 20%；只数里面有存档文件的文件夹）时，这些会话改为等 **7 天**，而且一直按 7 天，直到它回来为止，其他会话回来也不改。哪个会话回来了，就只取消那一个。刚被划入大量消失的会话，在划入的那次检查里不删，提醒里一定先列出它。等待期间，日志和 `/strata detail` 会显示：几个会话不见了、最早哪天删除（检查失败期间日期会顺延；各会话日期不同时分别列出）、怎么提前手动清理。首选在存档目录里删掉列出的文件夹；`/strata purge ended` 只作为备选，它会清理**全部**已结束会话的存档（已归档的除外），不只是这几个。提醒只列当前会话根目录下、正在跟随、没在使用、而且会话文件仍然不在的存档（显示时再查一次）；根目录读不了时不给清理建议；会话都回来或都清完后，提醒消失。
- 每删一个存档之前，Strata 都紧挨着再单独检查一次这个存档：来源、`owner`、根目录、会话文件和计时。会话回来了或存档被占用，取消计时；计时被另一个 DSH 进程改过，就不动它。存档里有文件删不掉时，保留它的记录，不算已删除，日志里给出警告，下次检查再试。
- 只动 Strata 自己的存档目录，绝不写 DSH 的会话目录。检查和其他存档维护一起进行：启动 30 秒后一次，之后每 6 小时一次。

## 配置

不需要任何配置，默认值按 1M token 窗口调好。除了设置页，所有参数都是 DSH 启动时读取的环境变量；环境变量优先于设置页。`…_PCT` 变量和设置页一样，填比例或百分比都行：`0.5` 和 `50` 都表示一半。

| 变量 | 默认值 | 含义 |
|---|---|---|
| `STRATA_MIN_TOKENS` | 20000 | 低于这个量时 L1 不动 |
| `STRATA_KEEP_ROUNDS` / `STRATA_KEEP_ROUND_TOKENS` | 3 / 32000 | L1 保护的尾部 |
| `STRATA_PROTECTED_TAIL_PCT` | 0.10 | 折叠受保护尾部（最近 `STRATA_KEEP_ROUNDS` 轮工具调用）的上限，占窗口的比例，按服务商 token 算；超过时去掉较早的轮次，最新一轮总是完整保留；`0` 或 `off` 关闭上限 |
| `STRATA_L1_STOP_RATIO` | 0.65 | 超过窗口的这个比例后 L1 停止 |
| `STRATA_CONTEXT_WINDOW` | 1000000 | 模型没报告窗口时使用 |
| `STRATA_NUDGE_GROWTH_TOKENS` | 50000 | 可折叠内容增长这么多（服务商 token）时提醒；自动摘要后的等待量也用它 |
| `STRATA_FORCE_PCT` | 0.75 | 超过后立刻提醒，并且不论代价都落地 |
| `STRATA_NUDGE_REARM_RATIO` / `STRATA_NUDGE_FORCED_REARM_RATIO` | 0.5 / 0.25 | 提醒没有回应时，再增长「增长步长 × 这个比例」就再提醒（低于 / 高于 `STRATA_FORCE_PCT`） |
| `STRATA_PRESET` | cost | 模式（`cost`、`quality` 或 `custom`；优先于设置页）。`cost`：用下面的线，只在轮末折叠（缓存未命中少，带的上下文多）。`quality`：自动折叠线 25%、强制线 35%、目标 15%，并在轮次中途摘录。显式设置的 `STRATA_*` 值优先于预设 |
| `STRATA_NUDGE` | on | `off`：不再提醒模型折叠，折叠交给自动摘录（较低那条线也就不再要求提醒没有回应）。`compress` 工具照常可用 |
| `STRATA_MID_TURN_FOLD` | `quality` 下为 on | 只在 `quality` 预设下生效：在一步之前、超过强制线时，摘录当前轮之前的各轮（当前运行时上下文不动）；`off` 只在轮末折叠 |
| `STRATA_MID_TURN_CURRENT` | `quality` 下为 on | 只在 `quality` 预设且开启中途摘录时生效：之前各轮摘录完后，再摘录当前轮已完成的工具回合，从旧到新，每个回合整体处理（调用和它的全部结果）。受保护尾部、本轮的用户消息、正在进行的那一步和当前运行时上下文都不动；`off` 让中途摘录只处理之前的轮。这类摘录会告诉模型这些调用已经执行过，输出可以用 `decompress` 取回 |
| `STRATA_AUTO_FOLD` | on | 设为 `off` 关闭自动摘录 |
| `STRATA_AUTO_FOLD_PCT` / `STRATA_AUTO_FOLD_AFTER_NUDGES` | 0.5（`quality` 0.25）/ 2 | 超过窗口这个比例、且这么多次提醒没有回应时自动摘录 |
| `STRATA_AUTO_FOLD_FORCE_PCT` | 0.6（`quality` 0.35） | 超过这个比例时不论提醒都自动摘录 |
| `STRATA_AUTO_FOLD_MAX_TOKENS` | 0（关闭） | 按 token 数的折叠上限（见「设置」）；`0` 或 `off` 关闭，低于 64000 按 64000 算 |
| `STRATA_AUTO_FOLD_TARGET_PCT` | 0.3（`quality` 0.15） | 从最早的内容折起，直到可折叠部分约为（窗口 − 固定开销）的这个比例（`strata_status` 显示固定开销） |
| `STRATA_AUTO_DIGEST_RATIO` | 0.12 | 一段摘录最多保留被折叠文字的这个比例（至少 1200 字符） |
| `STRATA_MIN_BENEFIT_TOKENS` / `STRATA_MIN_BENEFIT_RATIO` | 5000 / 0.01 | 最小折叠批量：`max(token 数, 窗口 × 比例)` |
| `STRATA_UPGRADE_BENEFIT_FACTOR` | 1.5 | 批量里有升级折叠时，最小批量乘这个系数 |
| `STRATA_PRICE_MISS` / `STRATA_PRICE_HIT` | 1 / 0.1 | 估算用的相对缓存价格 |
| `STRATA_EXPECTED_REQUESTS` | 自动 | 估算假设的剩余请求数 |
| `STRATA_MAX_DEFER_TURNS` | 3 | 小折叠最多等几次轮末，之后丢弃 |
| `STRATA_RESTORE_MAX_CHARS` | 24000 | `decompress` 直接返回的字符上限 |
| `STRATA_SHADOW_DIR` | `<DSH_HOME>/strata` | 存档根目录（设置页：存档位置） |
| `STRATA_ARCHIVE_MAX_MB` | 1024 | 所有存档加起来超过这个值时提醒；`0` 不提醒；提醒本身不删文件 |
| `STRATA_ARCHIVE_KEEP_DAYS` | 0 | 删除超过这么多天没用过的已结束会话的存档；`0` 从不删除 |
| `STRATA_SHADOW_MAX_MB` | 不设（无上限） | 存档上限，优先于设置页的总量上限（`STRATA_SHADOW_MAX_BYTES` 又优先于它）。明确写 `0` 表示不设上限，同样优先（`STRATA_SHADOW_MAX_BYTES=0` 优先于 `_MB`，两者都优先于设置页）；空值、负数、非数字当作没设。超过时删已结束会话里最旧的原文文件；当前会话、其他正在运行的 DSH 打开的会话、DSH 里已归档的会话、所有会话的折叠记录和卡片列表都不删。只剩这些时照常写入并记一条警告。旧版本留下的平铺文件按首行（`# strata-session …`）判断归属，没有首行的照旧删。读不到归档状态时分两种：完全没有 registry（TUI、headless），无法识别已归档会话，按旧规则删，**TUI 和桌面版共用存档目录时，TUI 可能删掉已归档会话的原文**；DSH 有 registry 但读取出错，已结束会话的原文全部保留，照常写入并警告。0.5.5 及以前默认是 128 MB |
| `STRATA_IGNORE_CONFLICTS` | 不设 | 设为 `1` 跳过接管检查（不建议） |

引擎行的压缩阈值（`thresholdRatio` 0.8、`headroomTokens` 65536、`retainTokens` 8192）可以在 profile 的 `cordis.patch.yml` 里按 `compaction-strata` 这个 id 覆盖。

## 限制

- 折叠在**本轮结束时**才落地，自动摘录也一样（`STRATA_PRESET=quality` 时，之前各轮的摘录也可能在某一步之前落地）。当前这一轮本身从不折叠，所以一轮特别长的任务里 L2 帮不上多少；这时由 DSH 自己的阈值触发官方整段摘要（L∞），触发前先存档。
- 自动摘录是摘抄式的：工具结果第一行之后的细节只在存档里，模型要用 `decompress` 或 `search_context` 取回。
- L1 卡片也是轮末切的。所以一个已经切成卡片的短任务再去折叠，回收很少，可能被代价估算推迟。这是有意的：长会话里一个折叠会覆盖很多张卡片。
- 不支持 TUI 预设；fork 出来的会话暂时读不到父会话的存档。

## 排错

- **DSH「启动失败」对话框。** 遇到 DSH「启动失败」对话框，先选「重启」，不要选「禁用第三方插件、备份 profile patch 并重启」。选了后者，Strata 设置页的配置（`strata-gate` 块）会被清空，备份在 profile 目录的 `cordis.patch.yml.bak-<毫秒>`。之后可以在设置页重新设置，或从备份里把 `strata-gate` 块拷回 `cordis.patch.yml`。
- **「Strata 的设置可能被 DSH 重置了」。** Strata 会记下你改过的设置项的名字（不记值）。这些项全部回到默认值，并且 profile 目录里有一个文件名中的时间晚于这份记录的 `cordis.patch.yml.bak-<毫秒>` 时，`/strata detail` 会显示这条提醒，底部栏的悬浮窗也会显示一次。Strata 不读备份文件，也不改任何文件；在设置页重新保存非默认值后，提醒消失。DSH 没有提供 profile 目录时，不做这项检查。

## 测试

```bash
npm install
npm test
npm run check
```

`npm test` 让每个测试文件都在临时的 `HOME` 和 `DSH_HOME` 里跑（`scripts/test.mjs`），跑完如果真实的 `~/.dsh/strata` 下有文件被改过，就判失败。加载 Strata 代码的测试文件都先导入 `test/helpers/isolated-home.mjs`，单独跑某个文件时也不会碰真实目录。

54 个单元测试覆盖 L1 切卡、折叠的校验与落地、T1–T3 分级、逐级 `decompress`、检索、代价估算、各预设分别接管、回退到原版引擎，以及浮标的活动记录和状态接口。`node eval/run.mjs` 打印真实模型评测计划，加 `--run` 会在 `eval/.work/` 下的独立 `DSH_HOME` 里执行。DeepSeek V4.1 Flash 的结果记录在 [`docs/design.md`](docs/design.md) §11.10。

## 隐私与数据

- 原文写在 `<DSH_HOME>/strata/<会话>/`（默认 `~/.dsh/strata/`），目录权限 `0700`，文件 `0600`。不设上限就不会因为总量删文件；总量超过 1 GB 时在日志和 `/strata detail` 里提醒。
- 所有内容都留在本机。Strata 自己不发网络请求，也不额外调用模型；折叠摘要由会话里的模型通过普通工具调用写出。
- 浮标读取的是 DSH 自己 Web 服务上的 `GET /dsh-strata/gui/status?session=…`，经过和其他 DSH 接口相同的访问校验；只返回 token 数和事件类型，不含消息原文和存档路径。唯一的例外是设置被重置的提醒（见「排错」），它会写出 profile 目录里 `cordis.patch.yml.bak-*` 的路径。
- 设置重置检查会写 `<DSH_HOME>/strata/.state/settings-<profile>.json`：你改过的设置项的名字（不含值）、记录时间，以及发现重置后备份文件的路径和时间。
- 过期的运行时上下文快照（比如 DSH-Mem0 召回的记忆）不会存档，只换成一行很短的占位，所以在 Mem0 里删掉的记忆不会在 Strata 存档里留副本。
- 系统提示词从不存档：它每次请求都会重新生成，原位置只留一行 `[system prompt omitted]`，所以存档里不会有 DSH-Mem0 画像之类内容的副本。
- 0.3.0 和 DSH-Mem0 一起用时写下的存档里可能还留着召回的记忆或 Mem0 画像。升级后第一次启动时，Strata 会清理一次：运行时上下文快照和 `<mem0-relevant-memories>` 块换成占位，`<mem0-user-profile>` 块和官方摘要存档里的系统提示词段落也一并替换，其他内容不变；存档根目录里的 `.scrub-runtime-context-v2` 标记保证只执行一次。
- 卡片和折叠里只放存档 id，不放绝对路径。`/strata purge confirm` 删除当前会话的存档。

## 致谢

- **[dsh-live-compact](https://github.com/MerkyorLynn/dsh-live-compact)**，作者 Merkyor（MIT）。Strata 的 L1 层、存档轮换、裁剪保护和预设改写，分叉自它的 1.0.6 版（commit `768eff9`）；版权声明保留在 [`LICENSE`](LICENSE)。
- **[billion-context](https://github.com/ranxianglei/billion-context)**，作者 ranxianglei。Strata 借鉴了它的思路：模型驱动、可还原的折叠，`compress` / `decompress` / `search_context` 这套工具形态，增长和压力提醒，最小收益批量。没有包含 billion-context 的代码或提示词原文。

## 更新说明

更新说明中英双语，英文在前：[RELEASE.md](RELEASE.md)。

在 GitHub 上发布 release，就会自动发布到 npm。具体做法是 `.github/workflows/release.yml` 通过 trusted publishing 发布，并附带 provenance。release 的 tag 必须写成 `v` 加上 `package.json` 里的版本号；如果标成 prerelease，就发到 `next` 这个 dist-tag。如果第一次发 prerelease 失败，而且报错和 dist-tag 有关，以后就只发正式版。

## 许可

MIT，见 [`LICENSE`](LICENSE)。
