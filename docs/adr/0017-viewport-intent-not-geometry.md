# ADR 0017 — 视口跟随：几何不是意图，在途读取不冻结已上屏内容

- 状态：已接受（2026-10-14）
- 相关：ADR 0012（转录尾部窗口）、`docs/diagnosis/viewport-first-principles-follow-up.md`、`docs/invariants.md`（视口读写只有一处）

## 动机

用户在工具/思考阶段看到「文字上下抖动」，并且**打开长会话后只显示一屏**（窗口停在 10 条）。
两者同源，都是把三个不同的物理量当成一件事：

1. 内容高度 `scrollHeight`；
2. 读者这次移动的**意图**；
3. 消息行的**身份**（渲染输入）。

离底距离 `D = scrollHeight - scrollTop - clientHeight` 会因内容长高而变大，
所以「D 超过阈值」永远不能单独证明「读者上滚」。实测四个缺陷：

- `滚动已到` 用几何当意图 → 跟随永久停摆（最大离底 4494px）；
- 空快照（`scrollHeight = 0`）把「跳到底」的债花掉（写 `scrollTop` 在零高容器上是空操作）→
  真实内容落地时停在窗口顶部；
- `空闲切片到点` 用几何判断要不要继续补足 → 首屏后 Markdown/高亮/字体的迟到长高（>60px）
  被读成离底 → 窗口永久停在 10 条；
- `提交` 在 `historyLoaded === false` 时直接返回 → 早绘已上屏的转录，遇到一次慢/挂住的
  历史读取就彻底停摆（读者被落在 3269px 之后）；
- 工具结果更新复制整份消息列表 → 视口以「最旧消息对象」为转写身份，一次工具更新被读成
  「换转写」，预算重置 + 历史行整片重渲染。

## 决策

1. **意图与几何分离**。视口状态里的「读者意图位」（`followPaused`）只由**真实手势**置位；
   几何只在「增长解释不了」时才算证据：
   `moveUp = D - growth = pinnedHeight - (scrollTop + clientHeight)`，`growth = max(0, scrollHeight - pinnedHeight)`。
   容差用既有的 60px 松弛，**不用 1px** —— Chrome 的 `scrollTop` 是 LayoutUnit（1/64px）子像素值
   （实测钉到 7690 后量到 7209.9995，残差 1.0005px），1px 容差会把取整读成上滚。
   内容**变矮**（回合结束截断）时浏览器夹取也会抬高位置，由 `notShrunk` 托底。
2. **意图只有一处**。`pane` 不再自己维护一份「贴底意图位」：`提交` 直接传
   `readerAtBottom: !followPaused`。同一判据在两处写就是两次机会读错（V5 实测）。
3. **在途读取只重新欠跳债**，不冻结已经上屏的内容：`!loaded` 时重新 `owing`（不花债、不抢位置），
   但贴底读者的跟随照旧发生。
4. **空快照不花跳债**（`scrollHeight <= 0 → 不花`）。
5. **补足问意图，不问几何**：`空闲切片到点` 在「高度未变却离底」时才认定为读者自己移动并停止补足。
6. **行身份不被无端破坏**：只改命中事件的那条消息与其块，其他行保持对象身份。

## 后果

- 判据环 `scripts/diagnose-tool-jitter.mjs` 现在同时断言**挂载窗口必须补到上限**，
  并在 FAIL 时以非零退出码结束（此前 FAIL 也返回 0）。修后非批量 3/3、批量 2/2：
  `窗口=60行 A=0 B=0 C=2 锯齿=1 最大离底=1px`，最长任务 ≤58ms。
- 相邻契约未回归：`diagnose-stream-follow.mjs` PASS、`diagnose-chat-scroll.mjs` PASS、
  本地 `diagnose-click-latency.mjs` 打开会话 40ms / 96ms（既有基线 92–108ms）。
- **诚实边界**：压缩抖动探针（`diagnose-compaction-shake.mjs --model=deepseek/deepseek-v4-flash`）
  三次 `GREEN`（A/B/C/D 全绿，压缩横幅 2.3–2.7s）；回放是确定性的，不是真实远端链路；
  auto 压缩（回合中途触发）未单独跑探针。`historyLoaded` 长期为假这件事本身没修
  （本轮只保证它不再冻住已上屏内容）。两个几何探针现在 RED 都返回非零退出码。
