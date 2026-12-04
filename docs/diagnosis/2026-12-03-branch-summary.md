# 2026-12-03 分支「摘要」不好使

症状：会话树窗口里选一条历史节点 → 选「带摘要导航」（自动摘要或自定义提示词），
点了没反应 / 没有摘要出现。

走 diagnosing-bugs 流程。反馈环（Phase 1）：`chatStore.test.ts` 直接调
`initMessages` 喂一条 `role:"branchSummary"` 消息断言转录产出 —— 红测试当场复现
「摘要被静默丢弃」。

## 根因一（主犯，确定）：渲染层把 branchSummary 角色吞了

pi 侧链路完整（`agent-session.js` `navigateTree` → `generateBranchSummary`
（模型调用）→ `branchWithSummary`（session-manager.js:1192）追加 `branch_summary`
条目并**把 leaf 推进到它**）→ 投影消息 `{role:"branchSummary", summary, fromId,
timestamp}`。`get_messages`、历史投影（`src/shared/transcript.ts:186
branchSummaryMessage`）都会把它送到渲染层。

但 `src/renderer/src/stores/chatStore.ts` `initMessages` 只认 compactionSummary /
user / assistant / toolResult 四个分支 —— `branchSummary` 一个都不匹配，
**静默丢弃**。所以「带摘要导航」就算模型摘要真的生成成功，转录里也永远看不到
摘要行。这个断点与通道无关，本地/远程全中。

修复：`initMessages` 接住 `role==="branchSummary"`（判定在 compaction 之前），
映射为现有 `role:"summary"` 工件 + 新字段 `summaryKind:"branch"`；
`messages.tsx` MessageView 头衔按 kind 显示「分支摘要」（compaction 保持
「上下文摘要（压缩前约 N tokens）」）。红→绿：同一条反馈环转绿
（`renders a branchSummary message as a summary row instead of dropping it`）。

## 根因二（从犯，远程/WSL 路）：`--request` 被吞进提示词 + 失败无回执

远程导航走 `/pipi-tree-nav` 提示词桥。两个叠加的协议缺陷：

1. **参数吞噬**：app 把 `--request <id>` 排在命令行**最后**，而桥（旧版解析）对
   `--instructions` 是「吃掉剩余全部 token」—— requestId 被吞进提示词文本，
   取消/失败回执永远对不上号；自定义提示词裸拼（含空格/中文把旗标拆散）。
   修复：组装提为纯函数 `treeNavPromptMessage`（`src/shared/extension-ui.ts`）——
   `--request` 提到 `--instructions` **前面**、提示词 percent-encoding（桥对称
   `decodeURIComponent`，解码失败退回原文兼容旧 app）。
2. **失败无回执**：`ctx.navigateTree` throw（最典型：远端没配模型 → pi
   `"No model available for summarization"`）时桥只发 `notify`（给人看），树窗口
   读不到，只能干等 60/180s 兜底超时 —— 用户看到的「点了没反应」主要来自这里。
   修复：新控制信号 `tree-nav-failed:<requestId>`（`CONTROL_TREE_NAV_FAILED`，
   与 `tree-nav-cancelled` 同骨架：桥 `setStatus("pipi-control", …)` 两连写 →
   主进程保留 key 透传 `tab:control` → `controlSignalOf` 认出 → TreeDialog 收帧
   即时解锁 + toast「导航失败（详见聊天区的错误提示）」）。

修复后面向的是**新桥**；目标机扩展包落后时旧行为（无解码 → 提示词变编码串、
失败干等超时）由既有的「同步扩展包」提示兜底（ADR 0019），不另做兼容层。

## Phase 3 假设清单结算

- H1 渲染层丢 branchSummary 角色 → **证实**（红测试）。
- H2 远端桥 instructions 吞 --request → 证实（桥源码 + 组装行）。
- H3 pi 对「无可摘要内容」静默成功 → 排除为主诉（`collectEntriesForBranchSummary`
  从 oldLeaf 沿 parent 走到公共祖先，正常导航都有可总结段；只有空会话等退化场景
  为空）。
- H4 SDK 路失败不可见 → 排除（`navigate_tree` 响应帧 error 有即时 toast）。

## 回归锚

- `src/renderer/src/stores/__tests__/chatStore.test.ts`「renders a branchSummary
  message as a summary row instead of dropping it」
- `src/shared/__tests__/extension-ui.test.ts`「treeNavPromptMessage /
  controlSignalOf — tree nav bridge」（--request 在 instructions 前、percent-
  encoding 往返、失败信号带/不带 requestId、未知值/非保留 key 不误认）
- `src/main/__tests__/extension-ui.test.ts`「forwards the failure signal the same
  way」（保留 key 透传 + 不漏成状态芯片）

## 验收

vitest 2285 passed | 19 skipped（160 files）；typecheck 双绿；build 干净。
无 [DEBUG-] 残留（grep 空）。

### 真机（2026-12-03，49）

scripts/verify-remote-branch-summary.mjs：凭据从本机 profile 读不打印；新桥
base64 过境铺到 `~/.pi/agent/extensions/pipi-tree-nav.ts`；node 直接驱动它的
handler（jiti 加载 TS，pi 安装位置由 realpath 解析）；五路断言全绿：

① 失败即时回执：navigateTree throw "No model available for summarization" →
   notify + `tree-nav-failed:tree-nav-9` 控制信号两连写（修前干等 60/180s）
② 中文提示词原样到达：`customInstructions: "重点看报错 与超时"`（percent-
   encoding 往返无损）
③ 取消回归：`tree-nav-cancelled:tree-nav-7` 照常
④ 成功不吵：无 --request → 无信号
⑤ 线协议闭环：app 侧 treeNavPromptMessage 真实组装串（`/pipi-tree-nav entry-1
   --summarize --request tree-nav-9 --instructions %E9%87%8D…`，经环境变量过
   境避开两层 shell 引号）喳部署桥 → 解析、回执全对

残留（人工可选）：带可用模型的会话里真点一次「从这里分支（摘要）」，确认摘
要行（「分支摘要」气泡）出现在转录——桥以上是 pi/模型的职责，桥层已全部验
证。
