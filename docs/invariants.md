# 不变量与硬规则

本文件是**可以被代码注释和评审直接引用**的规则源。引规则时引这里，不要引某次讨论。

- 词汇定义：`GLOSSARY.md`
- 规则的来由（谁在什么时候踩了什么坑）：`docs/diagnosis/`
- 历次架构决策（含理由与契约）：`docs/architecture-decisions.md`
- 少数需要完整「动机 / 决策 / 后果」的主题：`docs/adr/`

## 硬规则（无日期，长期有效）

- **扩展的 UI 调用按 `void | Promise` 处理，且不得排在必须生效的动作之前**：上游 `ExtensionUIContext.notify` 的签名是 `void`，本地 SDK worker（`chat-backend/sdk-worker.ts`）与远端 `pi --mode rpc`（`rpc-mode.js`）都只发一帧就返回 `undefined` —— 所以 `ctx.ui.notify(...).catch(...)` 必然抛 `TypeError: Cannot read properties of undefined (reading 'catch')`。任何 `ctx.ui.*` 的返回值都要按「void 或 promise 或抛异常」三种形态处理（写成一个永不抛的 helper），且扩展里**改 payload / 夹取 / 剔除**这类必须生效的动作一律排在通知之前：2026-10-12 事故里那条 TypeError 出现在夹取**之前**的通知分支，于是 pi 只收到一条 `extension_error`，**夹取整段没执行**。守住：`src/main/__tests__/context-guard-runtime.test.ts`（在真 handler 上跑）+ `context-guard-extension.test.ts` 的源码顺序断言。来由与现场证据：`docs/diagnosis/2026-10-12.md`。
- **正确性不得挂在可被手改/猜出来的数字上**：凡是「还剩多少资源」的决策（输出预算、超时、重试上限）都不能只用本地配置值，必须与**上游/对端的权威事实**取保守值 —— 上游报错文案里的数字优先（如上下文窗口），配置只当上界。**而且这个信念必须持久化 + 双向学习**：只向下学（只有 400 才学）会把用户永久困在「压得太早」里（2026-10-13 实测守卫在 pi 只计 38.8k 时就压了），只存内存则 pi 一重启就忘（同一条链会在「永不压」与「压太早」之间来回跳）。抬高门的唯一证据是**成功**（这次塞进去了 ⇒ 至少这么大），压低的唯一权威是**上游明说**；陈旧的上游上限要有时效。守住：`src/main/extensions/pipi-context-guard.ts` 的 `foldWindowEvidence`/`effectiveWindow` + `src/main/__tests__/context-guard-extension.test.ts`。**而「我们自己估算出来的数字」也必须用对端实报校准**：同一份估算值被同时用于（a）夹取的安全余量（该保守）与（b）「上下文有多满」的度量（该真实），实测两者相差 **2.11 倍** ⇒ 真实只占 ~39% 窗口就压缩（`docs/diagnosis/2026-10-13.md` §十五）。规则：估算口径与真实口径**分开用** —— 夹取继续用悲观估算，触发线用 `calibratedTokens`（每个成功调用的上游 `usage` 是一条样本，按模型落盘）；且**样本不足时必须与旧行为逐值等价**（不许在没证据时悄悄改时机）。来由：2026-10-12 的 400 就是 `models.json` 写了 1,310,720 而上游只给 1,048,576（`docs/diagnosis/2026-10-12.md` §二）。
- **点击的可见反馈不得排在跨进程往返之后**：`tabsStore.selectTab` 曾先 `await window.api.tab.activate(id)` 再 `set({ activeTab: id })`，于是标签高亮要等一次 IPC 往返（实测 39–73ms 才有第一处上屏，而同期的主进程长任务并不存在）；`closeTab` 同样等 `tab:close` 的确认。规则：**能乐观的动作先应用意图，再把请求发给主进程**，由主进程的权威推送（`tabs:update` / `tabs:active`）对账；对账**必须有期限**（`withDeadline`，2s —— 稳定性契约第 1 条）且失败要**显式**回退（不是裸 `catch`），且只回退「用户还没转到别处」的那一次（`get().activeTab === id` 才回退，否则迟到的失败会覆盖用户的新选择）。乐观移除的行由主进程的推送自然对账回来（`tab:close` 对未知 id 也会重发列表），所以不需要自己的回滚。来由与数字：`docs/diagnosis/2026-10-12.md` §五；守住：`src/renderer/src/stores/__tests__/tabsStore.test.ts` 的 optimistic 两组（同 tick 生效 / false 回退 / 迟到失败不覆盖新选择 / 2s 超时回退 / 关标签先撤行）。
- **视口的读写只能有一处，而且必须有名有姓**：屏幕上那块滚动区域的 `scrollHeight / clientHeight / scrollTop` 只许经「转录视口」（`src/renderer/src/panes/transcript-viewport.ts`）注入的 adapter 读写，**任何 pane/对话框都不许自己读**（包括滚轮手势里的「离顶还有多远」这种小判断 —— 阈值属于视口）。为什么：这些读写曾经散在 6 个 ref + 4 个 effect + 9 处调用里，代价是「跳到底」那一拍偷偷读了两次布局（一次 840ms 没人发现），而「读者是否贴底」还会读到陈旧副本、把视口拽回底部。守住：`__tests__/transcript-viewport.test.ts`（读次数本身就是断言：会决策的事件恰好 1 次，什么都不做的事件 0 次）+ 真机 `scripts/diagnose-click-latency.mjs`（`topRowHeld` 验「加载更早」不许移动读者的首行）。
- **系统动作不得伪装成用户动作**：只有在**能证明**是用户做的时候才那么说（界面文案与分类都算）。反例（2026-10-13）：pi 自己的 `AbortSignal.timeout(15_000)` 把 stalled 请求 abort 掉时抛的是 `AbortError`，文案 "This operation was aborted" 与「用户按了停止」**逐字相同**；我们的取消分类按文案判定，于是两次上游超时被渲染成「■ 已停止（你中断了本轮）」，而那段时间 app **一次 abort 都没发过**（`[rpc-send] … abort` 零条）、守卫也从不 abort。规则：通用 abort 措辞**必须**配合「我们确实请求过中断」（`abortRequestedAt`，2 分钟窗内 + 内容为空 + 文案不是具名失败）或「这是历史快照（无从判断 → 中性的『本轮被中断』）」；点名用户的措辞（`user aborted` / `cancelled by user`）才可以单独成立。守住：`src/shared/abort-message.ts` 的 `cancellationSource` + `__tests__/abort-message.test.ts`（含「通用措辞 + 没有停止记录 ⇒ 按失败显示」这条回归）。来由：`docs/diagnosis/2026-10-13.md` §十二。
- **控件不得假装有选择**：「能点」必须等价于「点了会改变结果」。禁止把**一个真实开关**画成菜单里的多个档位、或反过来把多档画成一个开关；禁止把「只读信息」画成按钮，也禁止给被动计数挂一个几十行的 tooltip 当作功能。判据只有一条：**点下去之后，发出去的请求/落盘的配置变不变？** 2026-11-05 的现场：`思考等级` 在 deepseek 网关上列 `high` / `max` 两档，而 pi 的 openai-completions 构造器在 `compat.supportsReasoningEffort: false` 时只发 `thinking: {type:"enabled"}`、永不发 `reasoning_effort`（且 `thinkingLevelMap.off` 为 `null` ⇒ 连「关闭」都发不出去）── 两档请求**逐字节相同**，菜单是假选择。守住：`shared/__tests__/pi-events.test.ts` 的 `thinkingSelectable`（只判两个确知的否定，其余保持旧行为不猜）+ `pi-events.ts` 的 `thinkingSelectability`。来由：`docs/architecture-decisions.md` 2026-11-05。
- **渲染层的卡顿必须留下数字**（与主进程 `perf.ts` 对称）：主进程的事件循环 lag 监控**量不到渲染层**，而 2026-10-12 那次「点按钮有延迟」的量级全在渲染层（1.7s 的单次长任务），主进程那侧一切正常 —— 日志里最后一次 `[perf] lag BUSY` 停在 2026-10-04。`src/renderer/src/interaction-lag.ts` 在渲染层观察 longtask + 点击→首个 DOM 变化，**一个 10s 窗口只报最差的一次、且要过 100ms**（正常点击实测 8–23ms，一行都不写，日志量不随点击频率涨），经既有 `window.api.debug.log(line, "warn")` 以 `[renderer]` 落盘。新增 UI 交互不需要为它做任何事（它挂在 document 捕获阶段的 click 上），但**「这条交互为什么慢」必须能从这行日志定位到元素** —— 所以文案里必须有 `目标=`。守住：`src/renderer/src/__tests__/interaction-lag.test.ts`（纯部分）+ 真机验证：`scripts/diagnose-click-latency.mjs` 跑钉住的会话，再拿探针的数字与 app 自己写进 `<profile>/pipi-debug.log` 的那一行对比（两侧必须吻合）。**不要**用探针注入的忙等当验证 —— CDP `Runtime.evaluate` 里的忙等不会被记成 longtask（实测 300ms 注入两侧都量不到），那种「测试」只会给出假阳性。

**新增代码违反下列任一规则，在评审里按 bug 处理。** 每条都对应一次真实故障，证据在 `docs/diagnosis/`。

- **改会话名 = 追加 `session_info`，不得重写会话文件；开着的会话必须交给 pi**：会话 JSONL 是 append-only 日志，pi 会一边跑一边追加 —— 任何「读全文件 → 改一行 → 写回」都会把读与写之间 pi 写的条目清零（旧实现正是这样）。名字只能像 `SessionManager.appendSessionInfo` 那样追加一条 `{type:"session_info", id, parentId, timestamp, name}`，且 `parentId` 必须是**真实最后一条树条目的 id**（pi 用 parentId 回走重建对话，悬挂的 parent 会让恢复后的会话几乎是空的；文件头里的 session id 不是树位置，拿它当 parent 就是这个 bug）。会话正开在标签上时**连追加也不许做**：走 pi 的 `set_session_name`（`/name` 的路），由文件的所有者自己写。**读名字的读者不许只看文件首尾窗口**：改名条目后面还可能跟着几 MB 对话（实测 25.2 MB 会话里改名条目离 EOF **3.7 MB**），远端侧栏补名字一律先在目标机上查最后一条 `session_info`（`session-name-lookup.ts`，复用 SFTP 连接的 exec 通道，一条命令一个批次），查不到才回退窗口；「查不到（exec 被拒）」不得读成「没有名字」。守住：`src/main/__tests__/session-rename.test.ts`（真 pi oracle：改名后名字变、消息数不变；悬挂 parent 的对照组变 0）+ `src/main/__tests__/session-name-lookup.test.ts`（命令形状、埋深 2 MB 的改名条目、目录不存在必须硬失败）。来由：`docs/architecture-decisions.md`（2026-10-17 / 2026-10-20）、`docs/diagnosis/2026-10-20.md`。
- 点击会话 → 中间页显示的路径上，主进程不允许出现同步全量 JSONL 解析（会阻塞全部 IPC，包括终端流）。一切会话列表读取必须走 SessionIndex（异步 + 缓存 + 增量）。
- 点击路径上主进程不允许出现同步子进程 spawn（`where.exe` / `node --version` / `pi --version` 各阻塞 0.03-1.2s）：检测结果（pi 路径 / node 是否安装 / pi 是否可用）必须在启动时预热并缓存（`localPi.warm()` / 检测缓存）。**会话的名称/标题只能经权威读**：本机与 WSL 走 `SessionIndex`（整文件权威解析：整份读或**逐字节追加解析**，两者都读完、按顺序读一次；不是窗口），SSH 远端走会话目录的权威查询（`session-name-lookup.ts`），**不得自带一套更弱的文件窗口解析** —— 2026-10-20 的「改名后重启名字回去」就是 `pty.ts` 自带首尾 64KB 读者丢掉了离 EOF 3.7 MB 的那条 `session_info`。守住：`src/main/__tests__/session-name-lookup.test.ts`、`session-label-source.test.ts`、`src/shared/__tests__/session-label.test.ts`。
- 渲染层任何跨面板数据必须放在 store，不得重新放回 App 的本地 useState；App 保持为组合壳 + 事件编排。
- 终端输出（pty → 渲染层）必须合并写；输入路径（渲染层 → pty）不合并。
- 跨 pane 动作必须收进 store action（`viewerStore.openFile` / `sessionsStore.openSession` 族 / `tabsStore.createTab` 族），容器不许把动作重新放回 App 回调；App 的 selector 订阅只覆盖对话框/编排真正读的 slice。
- 对话框是自含模块：状态不回流到 App，App 只持打开标志；store 的 `set` 一律用函数式更新，循环内禁止用一次性快照（会互相覆盖）。
- **投递里的「读不到」不等于「不存在」**：任何传输层（本机 fs / `\\wsl$` UNC / SFTP / 免密 ssh 脚本）读目标文件失败时，必须返回失败或哨兵（`UNREADABLE`），不得当空值继续 —— 空值会被写掉，而读不出来的那个文件可能正是用户的手改；账本（`.pipi.json`）读不出来则整次拒绝同步，绝不把空账本当新账本写回去。**当作「账本/播报」的 shell 脚本（`sh -s`）还必须 `set -e` 开头**，且写入与 rename 必须分成两条语句（`set -e` 在 `A && B` 左侧不生效）；账本写在最后。来由：`docs/diagnosis/2026-10-01.md`。
- **传输死亡必须能自愈，而主动关闭不得伪装成掉线**：远端 RPC 传输以 `code === -1`（传输层自造的「管道没了」，pi 自己不会报它）死亡时，必须在**同一 tab 内**退避重建并带上原 `sessionFile`，UI 走「重连中」而不是终态；而 app 自己发起的关闭（关标签 / 结束会话 / 模式切换）必须走 `expectedClose`/`closing` 短路：不写掉线横幅、不落 `EXIT` 统计。真实退出码（pi 自己退出、认证失败）必须照旧报错，**不得复活**。为什么：旧代码把主动关闭与真掉线写进同一条 `reportDropped` 路径，于是「掉线率」这个指标被自己的关闭动作污染、无法区分（历史 52 次 `EXIT` 里有多少是真掉线根本看不出来）。守住：`src/main/rpc-session.ts` 的纯函数 `shouldAutoReconnect`/`reconnectDelayMs` + `src/main/__tests__/rpc-reconnect-policy.test.ts` + `src/renderer/src/stores/__tests__/chatStore-reconnect.test.ts`；实测证据：`docs/diagnosis/2026-10-05.md` §12.1 / §14。

## 稳定性契约 / Stability Contract（2026-09-24）

一次系统性的稳定性整改（诊断与规划见 `docs/robustness-plan.md`）。上面那些"教训"条目是**逐例**修出来的；
这一节把它们固化成**规则**，并写清每条规则靠什么守住。**新增代码违反规则时，在评审里按 bug 处理。**

| # | 规则 | 为什么（本仓库的复发证据） | 靠什么守住 |
|---|---|---|---|
| 1 | **跨进程/跨网络的调用必须有 deadline**，且 deadline 到期必须在 UI 上可见（停滞 → 终态） | `tree-poll-guard`（get_entries 12949 次）→ `history-gate`（get_messages 多 MB 重下）→ 本轮 `get_messages` 17–45s；同一个教训出现三次 | `src/main/op-guard.ts`（主进程，超时**必须**释放资源）、`src/shared/with-deadline.ts`（两侧共用）、`src/renderer/src/__tests__/no-eternal-spinner.test.ts` |
| 2 | **loading 状态不得手写**：从任务注册表派生（置位必复位由构造保证） | 曾有 7 个手写标志分布在 4 个 store，靠"记得清" | `src/renderer/src/stores/tasksStore.ts`（T1 停滞/T2 终态）；`viewerStore` 已迁移，`treeStore`/`sessionsStore` 用 `withDeadline` 兜住；聊天的会话历史等待（`panes/chat-transcript-wait.ts`，T1 15s/T2 200s）已走任务 |
| 3 | **interval / 事件驱动 + 大载荷 + 慢链路** 必须 single-flight + 失败退避 | 同 #1 的三次 | `tree-poll-guard.ts` / `history-gate.ts`（待合并为 shared 原语） |
| 4 | **来自模型/网络/文件的渲染期数据 = 不受信**，在 store/纯函数边界归一化 | 畸形 edit args（`{"edits":[{"newText":…}]}` 缺 `oldText`）在渲染期抛错 → 白屏 | `components/diff-utils.ts` 的 `parseEditArgs`/`normalizeEdits` + 根级 `ErrorBoundary` |
| 5 | **禁止裸 `catch {}`**：要么进 error 态，要么显式 best-effort | 多处 `.catch(() => undefined)` 把失败变成"没有反应" | 评审 + `failureStore`（失败必须留痕） |
| 6 | **错误不得伪装成数据**（不得把失败文案写进 `content` 或返回成占位节点） | 远程浏览失败曾返回一行假"文件"；`file:read` 曾把 `⚠️ 读取失败` 当 `content`（会被保存回磁盘） | `src/shared/outcome.ts`（`Outcome` 互斥）+ `robustness-smoke.mjs` 的断言"失败读 → 有 error 且 content 为空" |
| 7 | **用户数据写入必须原子 + 可恢复**；解析失败不得静默返回空值 | `writeFileSync` 直写 + 读失败 `return []` + `writeProjects` 读-改-写 → 一次损坏读就把全部项目写没 | `src/main/json-store.ts`（tmp→fsync→rename、`.bak`、`.corrupt-*`、**写封锁**）+ `projects-corrupt.test.ts` |
| 9 | **历史重读的触发要分类**：只有「内容变了」的触发（重连 / `fork` / `new` / `clone` / 导航）才配 `force`，允许在飞行途中重跑一次；合并型的（挂载、`state_ready`）在飞行途中**不许白读第二遍** —— 正在飞的那次请求自己就 `await` 了 pi 的 `get_state`，它带回的快照已经比触发点新。为什么：远端一次读取实测 5.5s，白读一次就是 5.5s（`docs/diagnosis/2026-10-13.md` §十） | 一次远端会话被读两遍（探针的「读了几次历史」计数发现） | `ChatPane` 的 `requestHistory({force})` + `forcedRerunRef`；`scripts/diagnose-click-latency.mjs --remote` 把「读了几次」当固定断言 |
| 8 | **失败必须带 code + 人话标题 + 技术原因 + 可执行建议 + 可复制证据** | 三种错误契约并存；错误是现场拼的字符串，无法聚合也无从下手 | `shared/outcome.ts`（每个 code 一条 hint）、`failureStore` + `FailureCenter`（持久 + 复制全部） |

**诊断层**（"卡"和"没反应"必须能变成数字，而不是感觉）：
- `src/main/perf.ts` + `src/main/in-flight.ts`：事件循环 lag 采样 + **归因**（启动时对 `ipcMain.handle` 打一次补丁，
  覆盖全部 handler，无需逐点记账）→ 渲染层「应用繁忙（延迟 Xms）· 正在：ipc:file:list」。诚实边界：同步冻结只能事后记录。
- 渲染层的另一半（2026-10-12 起）：`src/renderer/src/interaction-lag.ts` 观察 longtask + 首次 DOM 变化，
  10s 窗口只报最差一次、阈值 100ms，经 `debug:log` 以 `[renderer]` 落盘（实测两半会互相印证：同一次打开会话，
  探针量到 `长任务 108ms`，app 自己写的是 `阻塞=108ms 上屏=12ms 目标=div.session-preview`）。
  真机复现与归因用 `scripts/diagnose-click-latency.mjs`（CDP + 真鼠标事件；帧间隔 / 点击→上屏 / event timing / longtask，
  `--profile` 时逐次 V8 CPU profile 按 self time 归因 —— 本次的 1.7s 就是这样落到那一行 `useLayoutEffect` 上的）：
  `--runs=N` `--only=<子串>` `--early=<ms>` `--linger=<ms>`，`PIPI_DIAG_CWD` / `PIPI_DIAG_SESSION` 可钉住一条固定会话做前后对比。
- 日志：`PIPI_LOG=debug|info|warn|error`（默认 info）。逐帧 RPC、轮询路由、对话框轮询是 **debug**；
  失败一律 warn（立即落盘）。异步批量写 + 8MB×3 轮转。实测 11.4MB/13 万行 → 一次完整运行 ~345 字节。
- 异常必须落盘：主进程 `uncaughtException`/`unhandledRejection`、渲染进程 `render-process-gone`（+ 单次自动 reload）、
  配置损坏（`config:problems` 拉 + `config:corrupt` 推）。
- 真机回归：`npm run smoke:robustness`（CDP 驱动打包版，26 项断言，不依赖模型回复；含"损坏配置必须被用户看见"）。

**尚未覆盖（已知缺口，别当成已修）**：S3 preload 全 channel deadline 表（现由 op-guard 60s + 调用点 `withDeadline` 覆盖）；
`treeStore.fileTreeStatus` / `sessionsStore.projectLoading` / `remoteHydration` 未迁到任务层（缺"10s 停滞"那一级，
但已有 30s/60s 终态）；失败面只有少数调用点 opt-in；**远端/WSL 路径只能靠真机使用验证**（smoke 覆盖不到）。

