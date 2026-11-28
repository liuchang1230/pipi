# ADR 0029：按回合的改动与耗时（turn chip）

Status: **accepted**（2026-10-20）。架构评审候选 #6，形态借自 percho 的 `turn-files.ts` / `turn-timings.ts` / `TurnDiffChip.tsx`。

## 动机

远程机器上没有本地编辑器回答「**这一轮**到底改了什么」。右栏的 `ChangesView` 是**工作区**视角（现在和 git 差多少），不是**这一轮**视角（这次 agent 动了什么、花了多久）。读者要在工具卡里自己数「edit 了三个文件？哪三个？」。

## 决策

1. **纯派生，零新增传输**（`panes/transcript/turn-files.ts` 的 `turnChanges(tools)`）：
   - `edit` → 解析 `args.edits` 的 `oldText/newText`，用**同一份** `editsToDiff` + `diffStat` 计数（所以 chip 上的数字与工具卡里展开的 `+24 −8` 必然一致）；
   - `write` / `write_file` → 整份内容算新增、删除记 0（旧内容未知，不猜）；
   - `apply_patch` / `patch` → 按 `diff --git` / `+++ b/` 切分文件（`splitFileDiffs`），逐节计数；
   - **失败的工具不计**（`isError` 的 edit 没落到磁盘上，算进「改了 3 个文件」就是撒谎）；
   - 同一文件多次改动**合并**成一行（读者要「a.ts +12 −4」，不是三行）；
   - 同一条目里顺手保存该文件的 diff 原文（合成或补丁切片），展开 chip 时直接喂 `<DiffView>`。
2. **耗时来自消息自己的时钟**：`ChatMessage` 加 `startedAt` / `endedAt`（`message_start` 的助手条目打开始、`message_end` 定稿打结束），chip 只在两者都有时显示时长 —— 历史消息没有这两个值，就**不显示**，不编一个数。
3. **只在回合结束时渲染**（`status === "done"`）：流式中数字一直涨会变成噪音。
4. UI：`<details>` 胶囊（`文件数 · +add −del · 时长`），展开是文件列表，再展开单个文件是它的 diff。样式走 hairline + `tabular-nums`，不用色底。

## 后果

- 远程会话里「这一轮动了什么」变成一眼可见，且**不依赖主进程**：历史会话、断线重连后的会话、回放都能算出同一份数。
- 已知边界：
  - `bash` 里用 `sed -i` / 重定向改的文件**不会被算进去** —— 那是命令，不是文件工具。诚实的做法是不猜（README 与工具卡仍然是唯一真相）。
  - `write` 的删除数恒为 0（旧内容不在参数里）。
  - `apply_patch` 只认带文件头的补丁；裸 hunk 只能记到 `args.path` 名下，无路径就不记。
  - 历史消息没有时长（pi 的会话条目里有 `timestamp`，我们没带过来）；要补是 `initMessages` 的另一刀。
- 守护：`transcript/__tests__/turn-files.test.ts`（10 例：行数口径 / 分节 / edit / write / apply_patch / 同文件合并 / 失败不计 / bash 与坏 JSON 不计 / 空 oldText 被拒）+ `chatStore.test.ts` 新增一例（`startedAt`/`endedAt` 真的写了）。
- 全量：`typecheck` ✅ ｜ `vitest --maxWorkers=50%` **1949 passed** ✅ ｜ `build` ✅。

**2026-11-04 补充（路径口径收成一个 owner，`file_path` 这条边界上数字会变）**：本决策第 1 条写着「chip 上的数字与工具卡里展开的 +24 −8 必然一致」——那只兜住了 `diffStat`，**路径口径没兜住**。同一份知识（工具名 → 参数里哪个键是路径）当时有四个 owner，拼法互不相同：工具摘要 `file_path ?? path`、`ToolBlock` 的 `writePreview` 只认 `path`、本决策的 `turn-files` 认 `path ?? filePath`、会话树回滚认 `path ?? filePath`。于是 `write` 带 `file_path` 时**卡片有路径、chip 不计这个文件**，「这一轮改了 2 个文件」在两个地方说法不同。

修法：新增 `src/renderer/src/components/tool-call.ts` 的 `projectToolCall({name, argsText, resultText, isError})`，把「解析一次 / 路径归一 / 改动 / 预览 / 摘要」收成一个 interface，三个消费面（工具卡、本 chip、会话树回滚）只读它：

- 路径键顺序只有一处：`path → filePath → file_path`，找到后**写回 `args.path`**，所以 `parseEditArgs`（第四个 owner）也不必知道第三种拼法；
- 单文件改动（`edit` / `write`）由投影直接给出 `{path, add, del, diff}`，本 chip 不再自己解析；`apply_patch` 例外 —— 一个补丁可以改多个文件，单个 `change` 表达不了，所以它仍由 `splitFileDiffs` 按文件切（diff 从投影的 `preview` 来）；
- **行为变化（显式记下）**：`write` 带 `file_path`（Claude 风格参数）现在**计入** chip。以前是 0 —— 那是漏计，不是设计。同理 `edit` 带 `file_path` 现在也能计数。
- 顺带修掉一处重复渲染：改前同一个 `edit` 的 diff 会被画两遍（「编辑参数（diff 视图）」与「编辑预览」两个块的条件同时成立）。

守住：`components/__tests__/tool-call.test.ts`（13 例：三种路径拼法、同时出现时的优先顺序、`file_path` → `change`、坏 JSON/半截 args → 全 null、edit 坏 entries 只留可用对、四种预览、JSON 结果格式化、`summary` 与 `summarizeTool` 逐值一致）、`transcript/__tests__/turn-files.test.ts` 新增 2 例（`write` 三种拼法都算、`edit` 带 `file_path` 也算）。真机：`diagnose-click-latency.mjs --remote` 打开 60 行的真实会话，工具卡正常渲染、无错误横幅。全量：`typecheck` ✅ ｜ `vitest` **2093 passed** ✅ ｜ `build` ✅。
