# ADR 0014：上下文守卫随 app 分发（夹取输出预算保正确性，主动压缩只是质量旋钮）

Status: **accepted**（2026-10-11）。补充 `docs/adr/0009-no-chase-latest.md`（远端不搬运 `settings.json`，所以策略必须是代码）与 `docs/adr/0005-capability-layer-ships-with-app.md`（能力层随 app 分发的那一半）。诊断与实测数字见 `docs/diagnosis/2026-10-11.md`。

## 动机

用户在 1M 窗口的模型上连续撞两个错：`400 … maximum context length is 1048576 tokens … you requested 1049797 tokens (885957 in the messages, 163840 in the completion)`，随后 `Context overflow recovery failed: Summarization failed: generation hit the token cap and the summary is incomplete`，会话卡死。

三条链都在 pi 内部，且**都不在"阈值调一调"能解决的范围内**（pi 1.0.4 定位到行，见诊断记录）：

1. pi 的估算器硬编码 4 字符 = 1 token；中文/markdown 实测 2.4–2.8 字符/token，usage 缺失时误差叠加到 1.78×（进度条 47.6% vs 上游 885,957）。
2. 发请求前的输出预算夹取用的是**同一个乐观估算**：`min(requested, window − est − 4096)`。估算越低 → 分给输出的越多 → `真实prompt + max_tokens = window + (k−1)·est − 4096`，k>1 时必然越窗。**估算误差因此从显示问题升级成越界问题。**
3. 溢出恢复的摘要输出预算硬编码 `0.8×reserveTokens` = 13,107，写不下 → `stopReason="length"` → `getSummarizationFailure` 判硬失败 → 会话永久损坏（恢复路径本身会失败，没有兜底）。

可选路径只有三条：fork pi（违反 `AGENTS.md`：不 fork、分叉税不可承受）、在 `settings.json` 里调 `compaction.reserveTokens`（ADR 0009：远端 `settings.json` 永不随 app 分发 → 覆盖不到远端/WSL，而那正是用户在用的环境）、或者**扩展层**。选扩展层。

## 决策

1. **正确性由"与上下文无关的夹取"保证，触发线只做质量。** 扩展在 `before_provider_request` 重算输出预算：CJK 感知估算（0.65 token/字、英文 4 字符/token，与实测校准）→ 乘 **1.15 悲观系数** → `room = window − 1.15×est − margin(3%, ≥8192)` → `next = min(requested, max(floor, room))`。只要真实占用 ≤ 1.15×估算，`真实prompt + max_tokens ≤ window − margin` 与上下文多大无关（R 越大 C 自动越小）。**只收紧，绝不放大**：`min(requested, …)` 的顺序是刻意的——早先写成 `max(floor, min(requested, room))` 会把我们自己的摘要调用（显式 8,192）抬到下限，白烧预算（已回归测试钉住）。
2. **`ANSWER_FLOOR_*`（2%、plain 8k / reasoning 16k、上限 32k）是唯一的质量旋钮。** 它同时是夹取的下限和主动压缩的触发点：小 → 触发晚（贴近窗口满）、压缩少，但回答短甚至被截断；大 → 触发早、压缩勤。实测下限 1,024 时推理模型 thinking 吃光预算返回**空回答**（`stopReason=length`），这是下限不能无限小的证据。代价写清楚：1.15 + 3% 吃掉约 16% 窗口，"真实 95% 才压缩"数学上做不到——1M 窗口的触发线是悲观口径 82.6% ≈ 真实 72%。
3. **主动压缩由扩展在 `turn_end`/`agent_end` 触发**（官方 `examples/extensions/trigger-compact.ts` 同款时点、`ctx.compact()` fire-and-forget + `onComplete/onError`），并且**尊重用户**：`compaction.enabled=false` 或 `/pipi-context-guard off` 或 `PIPI_CONTEXT_GUARD=off` 时只关主动压缩，**夹取照旧**（正确性不可关）。压缩前用 pi 自己的口径核对投影（`estimateTokens` over `sessionManager.buildSessionProjection()`）是否 > `keepRecentTokens`，否则跳过并提示——避免 pi 报 `Nothing to compact (session too small)` 白刷屏。
4. **摘要接管，永不返回"摘要失败"。** `session_before_compact` 里自己分块摘要（≤12 块 × 60k token 预算、并发 3；推理模型给更大输出预算 + 空文本翻倍重试一次），**`stopReason="length"` 的截断内容也接受**（pi 的死因），LLM 不可用/异常时退回**本地**压缩记录（上一份摘要 + 文件改动清单 + 最近用户诉求），保证压缩一定成功。
5. **一个策略一个主人。** 中途我一度把 `compaction.modelOverrides` 写进 app 的 `settings.json`——那是第二个主人，且会把用户自己的线也挪走。已移除，pi 自己的 98% 线恢复默认作兜底，扩展只负责"回答被压到没意义之前压缩"。
6. **作为 shipped 扩展分发**：源码住在 `src/main/extensions/pipi-context-guard.ts`（构建期 `?raw` 内嵌，policy `overwrite`），随 `extension-sync.ts` 的四条传输（本机 / key-auth ssh / SFTP / WSL UNC）到达每台跑 pi 的机器；远端是否重推由 `shippedProvisionDigest()`（内容哈希）决定，所以新增文件会自动随下一次连接下发，而不是只在首次装机。类型表面按仓库惯例记进 `pi-api-stub.d.ts`（新增：`ctx.model`/`getContextUsage`/`compact`/`isIdle`、`modelRegistry.complete`、`sessionManager.buildSessionProjection`、`SessionBeforeCompactEvent`、以及五个**值**导出）。

## 后果

- **保住了什么**：越窗从"必然后果"变成"只在两种边界下可能"（见下）；溢出恢复从"永久损坏会话"变成"一定有摘要 + 一定有兜底"。用户可自救：`/pipi-context-guard`（状态）、`off|on`、`PIPI_CONTEXT_GUARD_DEBUG=<path>`（远端排障的数字）。
- **残留越窗带**：下限带内（1M = 2%、393k = 4.2%、128k = 12.8% 窗口）仍可能 400；再往上抬下限就能消掉，代价是回答更短。这是**明知的取舍**，不是遗漏。
- **估算的边界**：base64/十六进制这类"字符看着像 4/token、实际更密"的载荷（视觉模型内联图片是典型）会被低估。15% 余量覆盖实测方差，不覆盖这种极端。
- **值导出带来一个版本依赖**：扩展运行时 `import` pi 的 `DEFAULT_COMPACTION_SETTINGS`/`estimateTokens`/`convertToLlm`/`serializeConversation`/`getAgentDir`（另几个 shipped 扩展只做 type-only import，运行时零依赖）。本仓库 pin 1.3.0（2026-10-17 起；此前 1.0.4，五个导出在两个版本里都在）；远端版本未对齐时扩展会**加载失败 = 静默失去守卫**（有告警，但没人会看）。对齐流程在 `pi-version.ts`。若将来要消掉这条依赖，做法是 namespace import + 逐项兜底，代价是多一份退化实现。
- **没有 UI**：用户看不到"守卫挡了多少"。数字只在 debug 日志与 `/pipi-context-guard` 里。要暴露到聊天页（例如"输出预算被压到 X"）得走既有的事件通道，本次没做。
- **坏数字的源头还在**：远端那台 `~/.pi/agent/models.json` 的 `maxTokens: 163840`（本机 grep 为 0）没定位；夹取会兜住它，但它是这类事故的输入。相关的还有 `src/main/specs-lookup.ts`——它用 OpenRouter 公共目录按 id 后缀匹配写 `contextWindow/maxTokens`，属于"猜出来的数字"，写入校验（拒绝 `maxTokens > contextWindow`、标注出处）是另一拍。
- **验证**：A/B 真机（`PIPI_CONTEXT_GUARD=off`，窗口临时 80,000，5 轮推到 ~60k）全程 0 个 400，夹取按预期生效（`18632→16384`）、pi 自己的阈值线触发、我们的摘要 `chunks=1 parts=1 failures=0`、压缩后 `stop=stop`；本轮改完复跑冒烟仍加载并生效（`est=11648 pessimistic=13395 room=1003723 requested=131072 next=131072 → 放行`）；`context-guard-extension.test.ts` 21 例（不变式扫描、事故算术、触发线/下限金标、分块上限、分发契约：与磁盘源码逐字一致 + 命令名 + 四个挂钩点 + `notify` 必须 await + 每个 `catch` 必须留痕）；全量 1498 passed | 4 skipped，node/web `typecheck` 干净。
- **顺带纠正一条仓库内的错误认知**：我以为 `pi-api-stub.d.ts` 是死代码（第一次负控改坏 `hasUI` 没报错），实际是**权威**的——`hasUI` 没被任何 shipped 扩展用到，所以改了也不报错；补 `pipi-context-guard` 的类型时立刻报出「模块没有导出 `DEFAULT_COMPACTION_SETTINGS`」等一串错，证明扩展只看到 stub 声明的表面。stub 头部已补上这个验证方法。

## 更新（2026-10-12）：保证只和"配置的窗口"一样好 —— 学上游的真实窗口

事故复发的形状和上一版**完全不同**，所以这一版补了两条契约。诊断与现场数字：`docs/diagnosis/2026-10-12.md`。

- **新增：`effectiveWindow = min(配置窗口, 从上游报错文案学到的窗口)`。** 夹取的数学（`真实prompt + max_tokens ≤ window − margin`）是对的，但 `window` 是**配置值**，而配置可以被手改：本机 `models.json` 给 `crscu/deepseek-flash` 写了 1,310,720，上游网关实际只给 1,048,576 → 守卫算出 433k 输出空间，"理直气壮"放行 393,216 → `728,613 + 393,216 = 1,121,829` → 400。**当"配置"与"上游事实"是两份真相时，正确性不能挂在配置上。** 上游的 400 文案自带权威数字（`maximum context length is N tokens`），所以 `windowFromOverflowError()` 从 assistant 的 `errorMessage` 里读它（只读 assistant 报错、只扫投影尾部 40 条、只学一次），夹取与压缩触发线都改用 `min`。已知边界：只覆盖两种文案（OpenAI/网关口径 + Anthropic 口径），且**学到的时机是"第一次 400 之后"**——首撞无法避免，这也是为什么同时把数据改对了。
- **新增：`before_provider_request` 里"先改 payload、通知排最后"是顺序契约。** 守卫的 `notify()` 曾写成 `ctx.ui.notify(...).catch(...)`，而两个后端的 `notify` 都返回 `void`（上游签名就是 `notify(...): void`）→ 必然 `TypeError`。它出现在孤儿 tool 提醒分支里，于是 pi 只收到一条 `extension_error`，**同一 handler 里后面的夹取整段不执行**——一个"提示"把"安全机制"变成了失效点。现在 `notify()` 吃下 void/promise/抛异常三种形态且永不抛、永不挂，handler 里的 payload 改动全部排在通知之前（源码级测试断言 `budget.write` 早于第一个 `await notify`）。
- **新增：payload 的输出预算字段四种形状全认**（`max_tokens` / `max_completion_tokens` / `max_output_tokens` / `generationConfig.maxOutputTokens`），认不出/拿不到窗口时 debug 留痕 + 每进程提示一次。旧版只认两种，Responses/Gemini 形状会**静默不夹**——"少一个形状就等于少一个目标上的守卫，而静默是这个仓库最贵的失败模式"。
- **配套（不在本 ADR 范围内但同因）**：`extension_error` 不再被渲染层当成"模型失败"（写 `lastError` + `turn.phase="failed"` 会让一轮正常回答画成失败），改走 `failureStore`；重试横幅不再叫「模型错误」（`src/shared/retry-message.ts`）。

**验证（2026-10-12）**：`context-guard-runtime.test.ts` 4 例（void notify 不许 reject、夹取必须生效、notify 抛异常不许 reject、无需夹取时原样放行）+ `context-guard-extension.test.ts` 的源码顺序契约与 `windowFromOverflowError`/`findOutputBudget` 金标（含用事故数字重放的算术：配置 1,310,720 时放行 393,216，换成 1,048,576 后夹到 171,850 且 `728,613 + 171,850 ≤ 1,048,576`）；全量 1522 passed | 4 skipped，node/web `typecheck` 干净。会话树的真机回归（打包版 + CDP）见 `docs/diagnosis/2026-10-12.md` §四。

## 更新（2026-10-16）：图片不能按文本计价，触发要双信号，压缩只在空闲时

事故形状与上一版都不同（诊断与三方可对账的现场数字：`docs/diagnosis/2026-10-16-context-guard-image-payload.md`）。

- **新增契约一：请求体估算「文本按文本、图片按图片」。** 用户在会话里用 `read` 读了两张 4K 截图，工具结果是
  2,829,984 + 4,251,384 字符的 base64（`type:"image"`）。旧的 `estimateTextTokens(JSON.stringify(payload))`
  把它们按 0.25 token/字符 算成 **1,977,824**（×1.15 = 2,274,498），而**真实上下文只有 255,456（窗口的 24%）**。
  现在走 `estimatePayload()`：`JSON.stringify` 的 replacer（`this` = 持有该值的对象，看得见 `mimeType`/`media_type`
  兄弟字段）把图片数据换成占位符，按 `IMAGE_TOKENS = 1,200` 计价——**取 pi 自己的口径**（`ESTIMATED_IMAGE_CHARS
  4800 / 4`），理由就是两套数（请求体估算 / 会话投影）本来就要能对账。四种 wire 形状（pi 内容块、Anthropic
  `source.media_type`、OpenAI `data:image/` URL、Gemini `inlineData`）都认；**没有 mime 兄弟字段的长 base64 不享受
  图片价**（宁保守，不把可能的文本算漏）。取舍写在常量注释里：若某网关真把 base64 当文本，这里会低估，兜底是
  `clampPromptEstimate` 的校准与 `CLAMP_SAFETY`。
- **新增契约二：压缩触发必须两个口径都越线。** `byEstimate`（估算口径，含校准）**且** `byHonest =
  max(usage.tokens, piTokens) >= trigger`（诚实口径 = pi 的 usage／会话投影）。理由是这次事故的判定行里就同时
  印着 `calibrated=1443726`（虚高）与 `piTokens=255456`（诚实）：**估算可以因为请求体的形状虚高，诚实口径不会**
  ——「估算虚高」这一类假阳性（2026-10-13 的 2.11×、这次的图片）从此不可能单凭估算触发。代价（写在诊断里）：
  若某上游低报 usage，守卫会压得更晚；这是刻意偏向「晚压」而不是「早压」。校准系数仍是每模型一个标量，
  所以它仍会晃，只是不再能单独决定压缩。
- **新增契约三：只在 `ctx.isIdle()` 时压缩。** pi 的 `session.compact()` 开头是 `await this.abort()`
  （源码注释：Aborts the current agent operation first），而守卫的 `turn_end` 路径原来没有空闲检查
  （`agent_end` 有）→ 它能压在一次活回合中间，把正在跑的回答 abort 掉：用户看到的就是 red 的
  「模型错误：This operation was aborted」（会话文件里两条 `stopReason:"error"` 的时间戳正是压缩前 1.3s / 0.1s）。
  现在 `maybeCompact()` 自己要求空闲，`turn_end` 早到就让给 `agent_end`。**宁可晚一点压，也不杀用户的回答。**
- **渲染层配套（不在本 ADR 的扩展范围内但同因）**：pi 对「用户 /compact」与「扩展调 ctx.compact()」用**同一个
  入口**（`reason: "manual"`），界面照抄就成了「手动触发，上下文约 247k」——用户根本没按过任何东西。现在只有
  app 自己发过 `/compact`（`manualCompactPendingAt`，15s 自过期）才叫「手动」，否则「自动（上下文守卫）」；
  并且 `Nothing to compact (session too small)` / `Already compacted` 降级成普通通知条（可「知道了」消掉，
  带当时的上下文大小），不再当红字「模型错误」弹——它其实什么都没坏，是假触发把它推到了那里。

**验证（2026-10-16）**：`context-guard-extension.test.ts` +5 例纯函数（四种形状的图片都不按字符计、普通长文本
照旧 CJK 口径、无 mime 的长 base64 不享受图片价）+3 例源码级契约；`context-guard-runtime.test.ts` +4 例
**真 handler** 回归（24% 不压 / 诚实越线才压 / 非空闲绝不压 / 图片不计 base64）；`chatStore.test.ts` +5 例
（不误标手动、过期标记不算、两条空压缩降级、真失败照旧红字）。全量 `1782 passed | 19 skipped`，node/web
`typecheck` 干净。**尚未真机复验**：期望的现场证据与一条命令写在诊断文档 §四。
