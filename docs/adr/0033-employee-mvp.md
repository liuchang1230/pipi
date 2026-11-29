# ADR 0033：员工——独立 agentDir + 任务级会话 + app 侧调度的 MVP

Status: **accepted**（2026-11-07）。同向：复用 `docs/adr/0018-bundle-collaboration-layer.md` 的隔离 agentDir 与同步链路、`docs/adr/0013-retire-hand-written-delegation.md` 之后的委派通道；划界：员工**不是** pi 的 agent/子代理（见 GLOSSARY「员工」条）。

## 动机

用户观察 Grok Bot（xAI，2026-08~11）后提出「AI 员工」：每个员工有独立记忆空间、自己的技能、能定时自己干活。核对 Grok Bot 公开文档与发布文，其「员工」由五件构成：身份（名字 + 岗位描述，长期规则写描述、一次性任务走消息）、per-bot 独立记忆（bot 自决记什么）、账号级共享技能库、每 bot 一台 7×24 云电脑、Routines 事件/定时触发。

我们的底座上每一块都已有「一半」：agentDir 隔离（ADR 0018 全链路）、schedules 存储、`agents/*.md` 人设雏形、pi-subagents 委派通道。缺的是把它们组装成「一个有名有姓、记得住事、能自己醒」的实体。经四轮拷问（grilling）定下全部主干决策，本文记录之。

## 决策

1. **员工是 app 的一等功能**，不是个人脚本或概念验证。
2. **一个员工 = 独立 agentDir + 人设**。身份落在员工自己的 agentDir（本机 `<app-data>/employees/<id>/`；远程走 ADR 0018 的隔离 agentDir 通路，远程排障沿用 `provisioned` 技巧）；人设文件（`AGENTS.md`）三段式：岗位 / 记忆协议 / 权限边界。
3. **记忆员工自写自管**：agentDir 内 `memory/`，员工用 pi 自己的文件工具在任务结束/重要决策时写（偏好、事实、带日期工作日志），对齐 Grok Bot「bot 自决记什么」；app 只读展示，不代写、不做后台提取。代价（记录在案）：记忆质量靠模型自觉，无确定性保证。
4. **会话是任务级**：跟员工的每段对话 = 一条新 pi 会话（绑定该员工的 agentDir），连续性靠 `memory/` + 人设跨会话延续。**刻意不做常驻主会话**——会话无限增长正好撞本仓花大力气优化的读取预算痛点（读取预算、转写尾部窗口那一线）；记忆文件因此成为员工的真核心资产。
5. **本机与远程都是一等**：员工可以住本机，也可以住远程目标机；远程经远程 RPC 派发。
6. **触发 = 被动 + 定时**（MVP 不做事件触发）。**调度器住 app：app 开着才跑**；启动时补跑错过的定时任务一次（记 `lastRunAt`，不按次数追平）。**「7×24 常驻（远端守护进程）」明确不做**——那是 ADR 0018 认定最痛的安装/升级/生命周期链路，进 `.out-of-scope/`。
7. **无人值守（定时触发、人不在场）权限 = 只读 + 报告**：可读辖区、跑诊断、写自己的 `memory/` 与 `reports/`；不改仓库、不 git push、不外发。复用 approval-env / op-guard 收窄权限。产物**不混进对话流**：报告写员工 agentDir 的 `reports/`，侧栏员工区以**报告时间线**呈现，跑完可选系统通知。
8. **辖区创建时绑定**：一个员工绑一个工作目标（本机项目目录或远程机路径）——巡检员巡的是「某台机器上的某个仓」而不是全世界；权限面与定时任务都以此为准绳。
9. **技能全局共享 + 私有叠加**：全局 skills 所有员工可用（复用 ADR 0018 同步链路，零新增同步代码），员工可叠加自己 agentDir 里的私有技能。对齐 Grok Bot 的「账号级技能库」模型。
10. **模型跟随全局**：员工会话用 app 全局 BYOK 模型配置（一键模型预设直接生效）；每员工模型覆盖后置——员工是「同事」不是「API 路由」。
11. **UI = 侧栏员工区**：每员工条目下 = 新建对话 / 会话历史 / 报告时间线 / 记忆只读查看 / 人设与定时配置。MVP 不做记忆编辑 UI（要改直接改文件）、不做员工间移交、不做主动推送。
12. **创建 = 新建 + 内置岗位模板**；MVP 唯一内置模板是**运维巡检员**（定时巡检磁盘/服务/日志错误，只读 + 写报告）——它把定时、只读+报告、远程、记忆四条决策串成一个可验收场景，且验收就在我们自己的真机（`crscu@192.168.10.49`）上。
13. **术语定名「员工」**（GLOSSARY 单一词条）。刻意避开：`bot`（中文语境偏客服机器人）、`agent`/子代理（本仓已指 pi 的委派机制与 agentDir，撞词污染沟通）、`分身/Persona`（弱化「能交办工作」）。

## 后果

- **零新机制的红利**：隔离走 ADR 0018（远程 RPC 已有 agentDir 注入；本机 SDK 会话本来就按 agentDir 参数化，只有 index.ts 调用点写死——员工会话解开它）、技能同步走既有全局模型、审批收窄复用 approval-env、模型零额外配置。MVP 的净新增 = 员工实体存储（`employees.json`，json-store 纪律）+ 员工家目录供给（人设 + 模型播种，三条通道）+ app 侧调度器 + 员工区 UI。
- **已知代价（诚实记录）**：
  1. 记忆质量靠模型自觉（决策 3 的代价），写坏/写多没有 app 兜底——MVP 接受，观察巡检员真机表现再定要不要「app 整理」。
  2. app 关着员工不醒（决策 6 的代价）：「7×24 同事」的故事在 MVP 里是假的，产品文案不得许诺。以后要做，走远端守护进程那条 ADR 0018 最痛的链路，须单独立项。
  3. 定时任务卡审批的死法已被决策 7 排除，但代价是无人值守面很窄（只读）——巡检员「看到了问题也修不了」，只能报。这是刻意的。
  4. 任务级会话意味着员工「像老同事一样记得」的体验取决于记忆质量，不取决于会话历史；试点期要在人设的记忆协议里写清「该记什么」。
- **真机验收标准（巡检员，49 上）**：① 定时报告按时出现在时间线；② 记忆跨会话延续（第二次对话能引用上次巡检结论）；③ 无人值守零审批卡死；④ app 关闭期间错过的任务，启动时补跑一次；⑤ 权限收窄生效（尝试写辖区被拒）。
- **明确不做（各有一个「以后再说」的位置）**：记忆编辑/遗忘 UI、员工间移交、事件触发（PR/Slack/webhook）、7×24 远端守护进程、模板导出分享（Grok Bot Templates 的等价物）、每员工模型覆盖、app 提取式记忆。

## 落地记录（2026-11-07，代码验收）

- **实体存储**：`src/main/employees.ts` + `src/shared/employees.ts`（类型/校验共享，渲染层表单同源）+ `src/main/__tests__/employees.test.ts`（7 例，含损坏封锁）。IPC 段 `employee:*` 按 ADR 0027 接入 `src/shared/api.ts`。
- **员工家目录供给**：`src/main/employee-persona.ts`——人设三段式 AGENTS.md + **模型/凭据播种**（models.json/auth.json 从所在机器的基础 agentDir 复制：`PI_CODING_AGENT_DIR` 是整根替换，不播种员工会话就没有模型）。三条通道：本机文件 IO、`runWslCommand`、`runSsh2Command`/`runSshCommand`（argv content-free、stdin 载荷、`set -e`、引号 heredoc、cp/mv 分行）。`src/main/__tests__/employee-persona.test.ts`（7 例）。测试用 `PI_CODING_AGENT_DIR` 注入播种源。
- **派发**：`tab:create` 收 `employeeId`（`createTabInternal`，与用户手开同一条路）；本机走 SDK spawn env、WSL/远程走 bash -ic 内 export（与连接级 agentDirEnv 同一先例，员工优先）。AGENTS.md 里「定时复用现有 schedules 存储」的说法不成立（app 侧原本没有调度器；pi 的 schedules 是目标机上 pi-subagents 自己的配置）——定时持久化就是员工条目本身的 `schedule`/`lastRunAt` 字段。
- **调度器**：`src/main/employee-scheduler.ts`（30s tick；single-flight；`agent_settled` 收尾才 `markEmployeeRan`；tab 被关/15 分钟超时不记账下次再试；prompt 早发——RPC stdin 自 spawn 起 writable，SDK 等 open）。事件可见性：`src/main/tab-events.ts` 给两个后端的 `forwardEvent` 加主进程侧 tap。`src/main/__tests__/employee-scheduler.test.ts`（11 例，假定时器）。
- **UI（诚实切片）**：`EmployeesSection`（列表/新对话/打开数据目录[仅本机员工]/删除）+ `EmployeeDialog`（新建：辖区三选一、定时两档、任务提示词）+ `employeesStore`（7 例）。会话历史与报告时间线**不在本片**——需要 agentDir 作用域的权威读，是独立的下一步；数据目录按钮用既有 `file:reveal` 的 rootPath 形态，远程员工不给该按钮（不画假按钮）。
- **验收状态**：全量 vitest 2224+（含员工 32 例新测试）、typecheck 双 project、`electron-vite build` 干净。真机五断言（ADR 后果节）未跑——需要带 pi 运行时的真机，见下节待办。
- **记忆系统的两分（2026-11-07，用户提出）**：员工维护两套记忆，都在自己 agentDir 的 `memory/`，**都不进辖区**——① 情节记忆（log/facts/preferences：做过什么、对话沉淀），② 路由记忆（routes.md：辖区文件的地图，「用途 → 精确路径（核对于日期）」）。路由记忆与情节记忆的衰减曲线不同：它随代码库变化而腐烂，所以纪律是「小而准」——只记岗位相关路由、带核对日期、用前验证、失效即删（**错的路由比没有更糟**）。人设模板同时显式禁止员工把 AGENTS.md/NOTES 等给 agent 看的文件写进辖区（模型有这个自发倾向）；用户自己放在项目里的 AGENTS.md 是「用户对所有 agent 的指令」，员工照常读它，但我们绝不代写。
- **信息架构定案（2026-11-07，用户拍板）**：会话**各归各家**——项目行展开 = 宿主 agentDir 里「你的」会话（现状不变），员工行展开 = 员工自己 agentDir 里的会话历史 + 定时状态；员工区升到侧栏第一位（员工是有定时/报告的主动实体）。技术落点：SessionIndex 的 target 增加员工 agentDir 变体（`localAgentDirTarget`/`wslAgentDirTarget`，缓存键 `agentdir <root>`，权威读/增量解析/缓存全复用）；远程员工会话走既有 SFTP 管道（缓存键含 agentDir，天然分流）；`employee:sessions` IPC 一次性列举（展开时拉取，不轮询）。刻意否决：「统一到项目下」（员工生命周期被绑进项目行）与「统一会话流」（要跨 agentDir 重做权威读 seam，模糊「员工=隔离数据空间」不变量）。
- **第二轮：从文本协议到机械保证（2026-11-07）**：① **机械只读档**——`ApprovalPolicy` 增加 `readonly`（非用户可选档，`USER_SELECTABLE_POLICIES` 不含），扩展在 tool_call 层直接 block bash/write/edit（不弹窗不超时——无人值守时没有人在电脑前），例外：员工自己 agentDir（`/employees/`）内的写放行（记忆/报告的产出通道）；调度器 spawn 前经 `setUnattendedEnvOverride` 一次性注入（pi-env 合流器加 take-once 覆盖点，本机 env / WSL·远程 shell prefix 两条路都生效，取出即清——普通会话绝不继承，测试钉住）。② **记忆机械加载**——SDK worker 在会话创建后把员工 agentDir 的 `memory/*.md` 追加为一条 `display:false` 的 custom_message（`appendCustomMessageEntry`，pi session-manager d.ts:280，参与 LLM 上下文不进转录），「会话开始先读记忆」从人设祈祷变成系统保证；预算：单文件 4KB / 总 16KB，超限截断并注明（记忆膨胀不再无上限进每次上下文）；快照语义（会话创建那一刻的记忆，本轮更新下轮生效）。③ 路由记忆机械验证 → 已落地（见下一条，2026-11-29）。
- **路由记忆机械验证（2026-11-29，第三轮收尾）**：第二轮留下的「③ 路由记忆 stat 验证」落地——`buildEmployeeMemoryContext`（sdk-host.ts）在注入记忆前对 routes.md 的路径行逐条 stat（人设模板教的形状 `用途 → 精确路径（核对于 日期）`，仅绝对路径）：存在标 ✓、失效标 ✗（本次开页时不存在），死路由 >0 时上下文头部加「⚠ N 条已失效，优先修正」、失效行尾加「立即修正或删除」——员工在写下一条结论前就看到死路由，纪律从祈祷变成看见。诚实边界：只验 host 侧；WSL/远程员工路径在目标机上 stat 不了 → 不标（不引入假阴性）；相对路径形状不匹配也不标。同拍完成验收门 v1 + 失败原因带回（见 architecture-decisions 2026-11-29）。测试：employee-memory-context.test.ts +2（✓/✗/不标三态、头部警告）。

- **复利循环三件套（2026-11-07，第一性分析后的第一轮优化）**：① **反馈闭环**——报告时间线（`employee:reports`：列员工 agentDir 的 `reports/`，本机 fs / 远程·WSL 一条 exec TSV）+ 每份报告三键回执（有用/误报/已处理），回执是**用户输入**，app 代写进员工 agentDir 的 `feedback.md`（与「员工自写自管」不冲突：该文件的主人是用户）；② **失败升级**——调度器成功/失败**都**推进 `lastRunAt`（失败不记账 = 每个 tick 重新触发同一个坏任务，风暴），连败累计 `consecutiveFailures`，≥2 推 `employee:run-failed` 事件进失败中心；员工行显示「失败 ×N」徽标。③ 记忆机械加载 → 已落地（第二轮 ②，见上）。
- **已知边界**：① 无人值守的「只读」当审批策略为 off 时是人设文本约束而非机械约束（调度器后续可给员工轮次注入专用审批策略 env）；② SDK 通道 tab 判活以 `getSdkTab` 非空为准（pi 进程中途死掉要等 15 分钟超时兜底）；③ 员工 tab 的标签页里没有专属徽标，与普通会话 tab 视觉相同（员工名在标题里）。
