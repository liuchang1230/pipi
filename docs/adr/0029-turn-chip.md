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
