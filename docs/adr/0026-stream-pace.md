# ADR 0026：流式输出按速率吐出（stream pace），不再「来一块上屏一块」

Status: **accepted**（2026-10-20）。用户反馈：「percho 的 agent 输出都是连续的，我们输出文字都是一段一段的，或者几句话几句话的输出，不够丝滑」。

## 动机

同一句抱怨里有两个不同的成因，先分清：

1. **上游颗粒度由 provider 决定**。pi 的 `message_update` 是 delta-only（`docs/json.md`：「Wire `message_update` records are delta-only」），它一个 token 一条还是 20–50 个 token 一条，取决于网关的 SSE 分块。有的网关就是「几句一次」。渲染层唯一能做的是**不要跟着它的节奏跳**。
2. **我们自己在渲染层加了一道 400ms 的节流**。`transcript/messages.tsx` 的 `useThrottledText`（`THINKING_MD_THROTTLE_MS = 400`）把整块文本每 400ms 提交一次，理由是 Markdown 重解析太贵。于是即便上游是逐 token 来的，屏幕也只能每 400ms 跳一下——这是「几句话几句话」最直接的原因。

percho 的做法（`components/chat/Markdown.tsx` 的 `SMOOTH_OPTIONS` + markstream-react 的 smooth streaming controller）是 **grapheme 级 pacing**：`minCharsPerSecond: 80`，常规积压按「900ms 内追平」，积压超 600 字切到「350ms 内追平」（上限 1000 cps），每次 commit ≤80 字、30fps。它把「数据到达的节奏」和「屏幕上出现的节奏」解耦了。

## 决策

新增 `src/renderer/src/panes/transcript/stream-pace.ts`（纯函数 + 纯数据，时钟由调用方传入）：

1. **`paceAdvance(state, fullLength, now, options)`**：显示游标按速率前进。
   - 基速 80 cps；常规积压按 `targetLatencyMs = 900` 追平；积压 > 600 字时按 `catchUpLatencyMs = 350` 快进，上限 1000 cps（与 percho 同源）。
   - `shown` **保留小数**：60fps 下 80 cps ≈ 1.33 字/帧，取整会把有效速率打成 62.5 cps（实测第一版就是这么慢的）。
   - `dt <= 0` 或已追平 → 返回**同一个对象**（调用方据此停掉 rAF）。
2. **`splitStablePrefix(text)`**：把文本切成「已稳定前缀」与「活跃尾巴」。前缀只切在**空行**处，且切点前 `` ``` `` 围栏必须闭合。
3. **`PacedMarkdown`（messages.tsx）**：前缀交给 `<Markdown>`（它本身是 `memo`，前缀字符串不变就零成本），尾巴是纯文本 `<span class="chat-msg-streaming">`，逐帧只改这个 span。**正文与思考块共用**这一具。
4. **尾巴从代码围栏开始时加 `.chat-stream-code`**（等宽 + 代码底色）：否则一段正在写的代码会以比例字体裸奔到结束才变等宽——对编程 agent 比「分块上屏」更刺眼。
5. 块内每次增长都**不吃掉**面板的视口通知：`PacedMarkdown` 按 10Hz 调 `onLayoutChange`（逐帧会把这个模块打成 60Hz 的布局读）。

删除 `useThrottledText` / `THINKING_MD_THROTTLE_MS`（思考块也改走同一具，不再 400ms 一跳）。

## 后果

- **屏幕节奏不再由 provider 决定**：20 字一块也按 80 cps 连续滑出；一次吐 5000 字的大块会在约 5s 里平滑追完，而不是整屏瞬间替换。
- **代价（明知）**：`react-markdown` 是整段重算，逐帧跑不起，所以「尾巴」在变成稳定前缀之前是**纯文本**——那一段里的单换行、列表符号、`**加粗**` 会先以原文出现，该段写完的那一拍才变成排版。`text_end` 仍有一次段落级重排（旧实现是整段重排，实测 -150px）。真要做到 percho 那种「排版也逐字长出来」，需要换增量解析渲染器（markstream / stream-markdown 之类），那是换渲染管线，不在这一刀里。
- 不变量由 `transcript/__tests__/stream-pace.test.ts` 的 12 例钉住：单调不减、不超全长、小数累积（240Hz 也不卡）、基速/快进的量级、`dt<=0` 与追平返回同一对象、前缀切点（无空行 / 多空行 / 未闭合围栏 / 闭合围栏 / 空串）。
- 全量：`typecheck` ✅ ｜ `1917 passed` ✅ ｜ `build` ✅。
- 上游颗粒度本身没变（那是 provider 的事）；如果某天有网关一次吐整段，这套 pacing 仍然成立——这正是「解耦」的意思。
