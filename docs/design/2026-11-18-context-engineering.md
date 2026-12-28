# 上下文工程设计（事件词表 · 组装 · 投影 · 压缩）

本文说明一次对话从「用户发言」到「模型收到请求」的完整链路：事件怎么落日志、请求怎么组装、历史怎么投影、窗口不够时怎么压缩与裁剪。实现索引见文末；主设计文档为 [2026-09-harness.md](2026-09-harness.md)，本文是其 §5/§7/§8 的展开与现行事实。

## 0. 三条贯穿原则

1. **日志是唯一真相，模型可见面是日志的纯函数投影**。任何时刻把 `conversation_events` 表的全部事件喂给 `deriveMessages`，都能重建当时发给模型的消息列表。修改历史（切换伙伴/模型、热更新人设）不需要改日志，只需换装配参数重投影。
2. **model-visible means logged**。发给模型的每一个字节都能从日志推导（`test/invariants.test.ts` 守护）。新增模型可见内容的唯一途径：新增日志事件，或在投影里做确定性推导。
3. **易变内容不进 system**。system 只装跨回合字节稳定的块，为厂商前缀缓存（KV cache）保命；模型身份行、技能目录、记忆召回这些每回合可变的内容走「回合上下文」，随 `user/message` 事件的 `context` 字段落日志；2026-12-25 Phase 3 起每回合 `event.context` 保持不可变（不再剥离上一回合注入），以保厂商 KV cache 前缀严格稳定；2026-12-28 起消息日期与时刻收敛为投影层唯一时间锚 `〔YYYY-MM-DD 周X HH:MM〕`，不再在回合上下文重复注入钟面。

## 1. 九事件词表：为什么是这九个

会话日志（`conversation_events` 表，按 `(cid, seq)` 主键、append-only）只记九类事件（`src/harness/session/events.ts`）。分三组：

**消息组（模型可见历史的原料）**

| 事件 | 载荷 | 为什么存在 |
|---|---|---|
| `turn/start` / `turn/end` | 回合编号；结束原因（completed / max-tokens / aborted / error / budget-exhausted） | 回合边界。`turn/end` 的 reason 让「为什么这轮停了」可追溯；`turn/start` 的 seq 兼作图片回合窗口的切割点 |
| `user/message` | channel（followup 正常发送 / steer 运行中插话 / inject 系统注入）+ 消息体 + 可选 `context` | 用户输入的原文。channel 落日志使插话语义可重建；`context` 存回合注入原文（模型身份行/技能目录/记忆），满足原则 2 |
| `assistant/message` | 消息体（文本 / tool_call 块 / 思维链）+ 可选 usage | 模型输出原文。思维链存日志供前端显示，发给厂商时剥离（见 §3.4） |
| `tool/result` | callId + isError + 回执内容块 + 可选 code | 工具执行结果。回执文本是模型实际看到的形态（render 后的内容） |

**执行组（协议记录，投影时跳过）**

| 事件 | 载荷 | 为什么存在 |
|---|---|---|
| `tool/call` | callId + name + args | 工具执行流水（先落日志再执行，崩溃时能定位卡在哪个调用）。投影跳过：调用信息已在 `assistant/message` 的 tool_call 块里 |
| `llm/retry` | provider/model/attempt/code/delayMs | 重试轨迹。供排查与重试预算核算，与模型可见面无关 |
| `request/header` | provider/model + system/tools 指纹与字符数 | 请求头的版本序列。指纹变化才落一行，由此可定位「哪一步开始 system 变了」，并推导当时 systemChars/toolsChars |

**压缩组**

| 事件 | 载荷 | 为什么存在 |
|---|---|---|
| `compaction/summary` | shadowed（被遮蔽的 seq 闭区间）+ summary 全文 + generation | 压缩的全部痕迹就这一行：区间原文永不删除，投影按此事件替换可见面；generation 单调递增，作溢出恢复重试的闸门 |

**刻意不记**：`assistant/chunk`（流式动画增量——还原动画不值得手机端写盘成本）、`step/start|end`（可从消息序列推导）。设计哲学：能从已有事件确定性推导的东西不单独记，日志保持最小完备。

## 2. 一次请求的组装（三要素）

每个 step 派发请求前，`buildRequest`（`src/harness/core/agent.ts`）组装：

```text
LlmRequest = {
  system:  composeAssistantPrompt(...)     ← app 层合成，每步重读（人设热更下一步生效）
  tools:   registry.publicSchemas()        ← 装配期快照（伙伴绑定/白名单/MCP 决定）
  messages: projectSurface(日志) 投影结果   ← 每步现算（§3）
}
```

### 2.1 system 的段式结构与域条件注入

`composeAssistantPrompt`（`src/app/persona.ts`）按固定顺序拼装（身份块与人设相邻合成为首段）：

1. **身份块**：伙伴名 + 描述（默认助手则省略）
2. **人设**：伙伴的自由 markdown 正文
3. **任务会话规则**（仅 `feed:` 前缀的定时提醒会话）
4. **守则**：段表按工具域条件注入（见下）
5. **语言指令**：伙伴设置强制 zh/en 时追加

守则段级条件注入的机制：每个 app 工具在注册处声明 `domain`（ledger / task / scene / widget / memory，`AppTool.domain`）；装配完成后从最终 tools 数组派生 `presentDomains`（`conversations.ts` assemble）；段表 `RULE_SEGMENTS` 里认领该域的段注入，**该域一件工具都没装配时整段不出现**。守则段**零工具名**（2026-11-18）：政策写守则、工具用法归工具 description——工具增删改名守则不漂移，`test/app-prompt-contract.test.ts` 断言守则输出与全部注册工具名零命中。工具与守则的关联只有注册处这一处真相——工具增删、白名单开关后，守则自动跟随。前缀缓存安全：presentDomains 是装配期快照，会话内不变；同文件守护同输入字节一致、易变标记（钟面/模型身份行/记忆信封/技能目录）不进 system、域缺席断言、domain 拼写。

### 2.2 tools 的装配

装配期一次性收口（会话池按 `uid:cid` 缓存 Agent 实例）：账本/任务/场景/卡片/记忆工具按伙伴白名单过滤 → 绑定技能加载 `load_skill`/`read_skill_file`（有镜像再装 `skill_exec`）→ 系统级工具（`compact`、`read_shadow`、`save_preference`、`search_memory`）恒装配 → MCP 注册表追加。改绑定后 `evictAgentConversations` 弃池，下一回合重装配。

### 2.3 回合上下文：易变内容的家

`send()` 在回合开始前拼回合上下文（`turnContextFor`，`src/app/conversations.ts`）：

```text
〔系统上下文〕
当前底座：deepseek · deepseek-chat               ← 模型身份行（被问「你是什么模型」时如实回答）
已安装技能（…调用 load_skill 按名载入…）：        ← 技能目录（伙伴绑定了技能才有；2026-11-18 从 system 移入，
- 技能名：描述（何时用：…）                          注入块每回合重建、目录挤入零缓存代价）
<user_memory>…常驻记忆 + 情境召回…</user_memory>  ← 记忆块（词法与向量 RRF 融合，预算 900+600 字）
```

它随 `user/message` 事件的 `context` 字段落日志；2026-12-25 Phase 3 起投影保留每条未遮蔽 `user/message` 自身的 `event.context`（不可变前缀缓存），不再剥离历史回合的注入块。日期与时刻统一由投影层在每条用户消息正文前注入唯一时间锚 `〔YYYY-MM-DD 周X HH:MM〕`（见 §3），不在此重复拼接。技能目录只放一行摘要（名字 + 描述 + 何时用），技能全文由模型按需调 `load_skill` 现拉。

记忆块（2026-12-25 Phase 2 升级为三态模型 `slot` / `state`+14d TTL / `fact` 多条共存 + FTS5 BM25 校准融合 + Sticky Query）：画像、偏好、兴趣常驻（溢出条目自动降级回情境候选池）；进行中状态单独成节；相关记忆按本回合用户消息召回。偏好与状态的显式管理走 `save_preference` / `manage_memory`，后台提取仅读取真实用户对话（切断账本/任务与助手回声）。

## 3. 投影：从日志到 messages

`projectSurface(events, prune, dateAnchorTz)`（`src/harness/session/project.ts`）单遍扫描事件流：

| 事件 | 处理 |
|---|---|
| `user/message` | 原文进可见面；传了时区则正文头部注入唯一时间锚 `〔2026-11-16 周一 21:00〕`（2026-11-09 解决历史无时间戳致误打卡，2026-12-28 补全当地时分并移除回合上下文冗余钟面，覆盖 `followup`/`steer`/`inject`） |
| `assistant/message` | 原文进可见面；**悬空 tool_call**（进程崩溃留下的无结果调用）紧随其后补一条合成 isError 结果 `code: "INTERRUPTED"`——日志 append-only 无法回插，投影层确定性推导保 wire 协议合法 |
| `tool/result` | 套用裁剪规则（§4）后进可见面 |
| `compaction/summary` | 遮蔽区间（shadowed）内已累积的条目整体丢弃，checkpoint 消息（摘要 + 回读标注）插到区间起点位置 |
| `turn/start` | 记 seq，作图片回合窗口的切割点 |
| `tool/call`、`llm/retry`、`request/header` | 跳过（协议与执行记录，模型不可见） |

投影后另有三道收尾：图片回合窗口（§4.2）、历史超大文本附件头尾裁剪（§4.1）、发给厂商时思维链剥离（非同 Turn 工具循环的 assistant 只发正文与 tool_calls）；每条未遮蔽 `user/message` 自身的 `event.context` 在扫描时原地不可变保留。

## 4. 裁剪（阶段一）：零成本，恒定生效

两条规则在投影里每步生效，与压力无关（`PruneConfig` 缺省值）：

1. **超长文本头尾截断**：`tool/result` 文本块及非最新回合的历史超大 `file` 文本块 > 8192 字符（按 Unicode code point 计）→ 头 4096 + `[... tool result middle pruned ...]` + 尾 1024。首尾信息完整，中段舍弃。
2. **图片回合窗口**（`imageTurnWindow: 2`）：只有最近 2 个回合内的图片保留像素，更早回合的 image 块换成占位文本。请求体不随历史图片数线性膨胀；窗口内残存的 blobRef 引用块在每次请求前由 `hydrateImageRefs` 回填 base64。

「恒定生效」是一个明确的实现决定：裁剪规则是日志的纯函数，发出去的内容永远能从日志推导，因此无需为「裁过哪一刀」写任何事件，原则 2 天然满足。

## 5. 压缩（阶段二）：花 token，过阈才触发

### 5.1 三条触发路径

1. **压力检查**：每 step 请求派发前测 `calibratedRequestTokens`（CJK 1.0 / 非 CJK 0.3 + 历史 `usage.input` 校准锚点，图片记固定 1024）；非 `feed:` 会话受 `workingBudgetTokens: 28_000` 约束，过阈触发压缩；`feed:` 定时提醒会话改用 `maxRecentTurns: 3` 滑动窗口跳过自动压缩；失败仅告警不阻塞回合
2. **溢出强制**：厂商返回 `CONTEXT_WINDOW_EXCEEDED` → 绕过阈值强制压缩，尾部保留归零（`retainTokens: 0`），代数前进才允许重试一次（不消耗 step 预算）
3. **手动**：模型调 `compact` 工具（回合结束后的间隙执行，工具在回合内执行而压缩要求日志稳定，故只设标志）或 HTTP `/compact`（要求会话空闲）

### 5.2 区间选择：压哪一段（按完整轮次保留）

`selectShadowInterval`（`src/harness/context/compact.ts`）按完整轮次保留（2026-11-18：token 预算为主控、轮边界为切点）：

1. 日志里的 `turn/start` 事件序列把投影面切成轮分段（每个 turn/start 后的第一条消息开启新段）
2. 从最后一段起按整轮累加 token，预算 `retain = 0.16 × 窗口`内装得下就并入保留区，**装不下即停**——保留区起点恒落在轮边界，至少保留最后一段（溢出路径 `retainTokens: 0` 自然退化为只保当前回合段）
3. 保留区之前的**头部区间为可压缩区间**——区间内不分消息类型：用户原话、助手回复、工具调用、工具结果一起送进摘要；整轮切割使 tool_call/result 配对天然完整（铁律 3 保证轮内配对不悬空）

保留「半轮对话」的历史问题就此消失：切点永远不落在轮中间，保留区第一条消息必是某轮的开头。

system 与 tools 永不参与压缩。

### 5.3 摘要请求与三道提交检查

摘要本身是一次普通模型请求，**复用会话前缀**：同 system + 同 tools + 被压区间消息，仅末尾追加一条指令消息——前缀与正常对话相同，厂商 KV cache 照样命中。指令（app 层按个人助理口径注入，`PERSONAL_SUMMARY_INSTRUCTION`）要求输出六小节结构化 Markdown（用户近况与情绪 / 目标与计划 / 约定与承诺 / 关键事实 / 未完成与待跟进 / 关键上下文），日期数值人名原话逐字保留。

提交前：

1. **稳定性检查**：摘要期间日志新增了事件（用户插话等）→ 对比投影签名，变了放弃本次
2. **shrink 校验**：摘要 token 必须严格小于被压区间 token，否则抛错（压缩不许越压越大）
3. 通过后 append 一行 `compaction/summary`（shadowed + summary + generation+1）——这是压缩在日志里的全部痕迹，原文一个字节不删

### 5.4 压缩后与回读

投影按 §3 处理 `compaction/summary`：区间整体出可见面，checkpoint 消息（摘要 + `〔以上为压缩摘要；序号 a–b 的原文保留在日志中，可用 read_shadow 工具按区间取回〕`）落在区间起点。模型发现摘要缺细节时调 `read_shadow(start, end)`（`src/app/shadow.ts`）按区间读回原文渲染（单次 ≤500 条事件、单条文本 800 字截断）——信息完整性靠「原文永存 + 按需取回」兜底。

## 6. 一个十轮会话的实测示例

以下数字来自本机用生产代码跑出的真实会话（窗口 3500、阈值 2800，其余全生产路径）：

- **十轮对话落库 72 个事件**：每轮 `turn/start → user/message → [assistant/message → tool/call → tool/result]* → assistant/message → turn/end`；`request/header` 全程只落一行（system/tools 指纹未变不重复落档）。
- **组装**：system 1352 字符（零工具名守则、无技能目录、widget 段因工具未装配而缺席）；tools 16 件 JSON 共 7128 字符；第 5 轮起 messages 头部出现 `<user_memory>`（第 4 轮 `save_preference` 存的「称呼龙哥」进入常驻块）。
- **压力序列**：request #1 = 2163 tokens → 每轮递增 30–70 → 第 10 轮第一步 2871 ≥ 2800 触发压缩。
- **压缩**：区间选中 seq 1–16（**第 1、2 轮整轮**——轮边界切点，无半轮）；摘要请求复用前缀（实测 2344 tokens，区间 10 条消息 + 1 条指令）；摘要 92 tokens 过 shrink 校验；落一行 `compaction/summary`（generation 1）；压缩后请求 2753 tokens，checkpoint 顶在消息列表头部。
- **回读**：调 `read_shadow(1, 12)`（演示截取区间前段）返回原文逐行渲染（`#1 用户：… / #3 助手：〔调用工具 create_plan…〕 / #5 工具结果：…`）。

## 7. 实现索引

| 主题 | 文件 |
|---|---|
| 事件词表 | `src/harness/session/events.ts` |
| 投影与裁剪规则 | `src/harness/session/project.ts` |
| token 启发式计量 | `src/harness/context/meter.ts` |
| 压缩（区间选择/摘要/事务） | `src/harness/context/compact.ts` |
| 压缩触发与溢出路由 | `src/harness/core/agent.ts`（maybeCompact / runTurn） |
| system 合成与守则段表 | `src/app/persona.ts` |
| 装配（tools 收口/presentDomains/回合上下文/记忆注入） | `src/app/conversations.ts` |
| 压缩回读工具 | `src/app/shadow.ts` |
| 不变量与契约测试 | `test/invariants.test.ts`、`test/app-prompt-contract.test.ts` |
