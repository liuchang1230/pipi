# ADR 0028：pi 线协议有自己的主人（`src/shared/pi-events.ts`）

Status: **accepted**（2026-10-20）。架构评审候选 #3。

## 动机

这个 app 一生中大部分时间在读一条线：`pi --mode rpc` 的 stdout 帧。而它此前是 `Record<string, unknown>` 从头到尾：

- 字段名直接住在 `chatStore.applyEvent`（62 处 `event.xxx`），一句 `if (type === "auto_retry_start")` 之后读哪个字段，只有读过那 700 行的人知道；
- 容错散在各分支：`typeof event.attempt === "number" ? … : 1`、`event.toolCallId as string | undefined`、`Array.isArray(event.steering)` …；
- 测试要手拼原始帧，所以新增字段时「线上到底发没发」仍无从验证。

同一个仓里其它每一根线都有 owner 与测试（`session-page.ts`、`extension-ui.ts`、`capabilities.ts`、`pi-drift.ts`），唯独最常用的一根没有。反例也证明了成本：`abort-message.ts` 为了一个概念（谁按了停止）不得不单独开模块 + 专属测试。

## 决策

新增 `src/shared/pi-events.ts`：

1. **`PiEvent` 判别联合**：每个变体只带该事件真实拥有的字段，字段名与线上一字不差。这样 `applyEvent` 里既有的 `if (type === "…")` 会把它**窄化**到对应变体，读错字段/读不存在的字段立刻是编译错 —— 不需要把 700 行 switch 重写一遍就能拿到类型收益。
2. **`decodePiEvent(raw)` 宽容解码**：字段类型不对就当它不存在（`typeof v === "number"` 这类判断集中在 decode），**未知 `type` 返回 `null`**（pi 加新事件时老客户端不崩、也不假装处理了）。`null` 与「switch 落空」行为等价，所以是零行为变化。
3. **`streamKeyOf(event)`** 也搬进来：哪些 delta 可以相加是**线协议的知识**（`text_delta` / `thinking_delta` / `toolcall_delta` 按 `contentIndex` 分键，工具部分结果是快照按 `toolCallId` 合并），不该住在 store 的批处理循环里。
4. 排队仍在解码**之前**（`WeakSet` 认原始帧对象身份），所以 `applyEvent(tabId, rawEvent)` 先过批处理，再 decode 一次。
5. 既然 decode 已保证类型，`applyEvent` 里原先的 `typeof … === "number"` 断言与 `as string | undefined` 断言就地删掉，只留缺省值（`event.attempt ?? 1`）。

**有意没做**：出站命令（`prompt` / `abort` / `get_state` / `get_entries` / slash 命令…）仍是按需拼 `{type:"…"}`。它们分散在 `chatStore` 与 `ChatPane` 的 13 个 slash 分支里，形状多且每个都带后续刷新动作 —— 属于「命令侧的会话编排」，与入站解码不是同一种知识。留待需要时单独一刀（届时应给出 `piCommand.*` 构造器，而不是把 map 常量搬个位置）。

## 后果

- 线上字段名与容错规则集中在 300 行里；加一个新事件要动 `PiEvent` + `decodePiEvent` 两处，且**不处理它就编译不过**（`applyEvent` 的 switch 落空）。
- 未知帧的容忍变成一条被测试钉住的契约，而不是「碰巧落空」。
- 守护：`shared/__tests__/pi-events.test.ts`（12 例）—— 类型不对的字段丢弃、`false`/`0`/显式 `null` 不被当成缺失、`queue_update` 只留字符串、`message_update` 原样带 `assistantMessageEvent`、工具载荷只收对象、未知/无 type/非对象 → `null`、以及 `streamKeyOf` 的三条合并规则。
- 全量：`typecheck` ✅ ｜ `vitest --maxWorkers=50%` **1939 passed** ✅ ｜ `build` ✅（chatStore 既有 90 例行为不变）。
- 未覆盖：出站命令（见上）；`message` / `result` / `partialResult` 内部结构仍由 `shared/transcript.ts` 与呈现层解释，本模块只做「是不是对象」的门。
