# 战略备忘

## 产品定位
远程 AI 编程工作台，不是"终端壳"。卖点 = 在远程服务器上跑 AI 编程（SSH/SFTP 会话、远程会话浏览、远程模型配置）。

## 核心判断
- **agent（pi）不是我们的资产**：MIT 开源、上游维护。价值核心是"远程 + AI"的整合层，不是 agent 本身。
- **不 fork pi**：分叉税（永远追上游）不可承受。定制全部走扩展层：
  - 扩展示例：`~/.pi/agent` npm 包的 `examples/extensions/`（`ssh.ts` 是远程执行种子）
  - 增强代码放本仓库，随 app 分发到 `~/.pi/agent/extensions/` 和 `skills/`
  - 探索路径：痛点 → 复制示例 → `~/.pi/agent/extensions/` + `/reload` 热加载试错 → 迁移进 app
- **不当 API 中转商**：法律/合规风险、价格战、压资金、无粘性。默认 BYOK（用户自带 key），app 只做"配置便利化"（模型一键配置模板：DeepSeek/硅基流动/Kimi/智谱 + 自定义 OpenAI 兼容端点）。

## 文档地图
- `GLOSSARY.md` — 领域词汇（唯一语言；`domain-modeling` 技能只认这个文件）
- `docs/invariants.md` — 6 条硬规则 + 稳定性契约：**引用规则时引这里**
- `docs/architecture-decisions.md` — 52 条带日期的架构决策（决策 + 理由 + 当时定的契约）
- `docs/adr/` — 少数需要完整「动机 / 决策 / 后果」的决策，引用时给 `file:line`
- `docs/diagnosis/<YYYY-MM-DD>.md` — 按日期的调试记录（历史，按需读，别整读）
- `.out-of-scope/` — 明确不做的方向（有人再提，先读这里）

## 变现
本地免费开源（open-core）；付费点 = 远程/团队/便利功能，与 API 成本无关。

## 下一步

2026-10-13 核对：下面三条**都已落地或被架构取代**，别再当成待办。

1. ~~读 `ssh.ts` 示例，做「本地输入、远程执行」扩展原型~~ → **已决定不做这个形态**。
   本仓采用的是「**远端跑 AI**」：pi 直接跑在远端，由远程 RPC 标签驱动（`main/ssh-exec.ts`、`ssh2-exec.ts`、`wsl-exec.ts`、`runner.ts`、`target-fs.ts`）。
   2026-10-13 明确：**「本地会话 + 远程工具」这个形态不做**（当时讨论的 A/B 分叉，选 A）。
2. ~~模型一键配置模板~~ → **已完成**：`src/shared/model-presets.ts`（DeepSeek / 硅基流动 / Kimi / 智谱，含各家官方 URL 与核对日期），已接进 `dialogs/ModelConfigDialog.tsx` 渲染成一键芯片；自定义 OpenAI 兼容端点本来表单就支持。
3. ~~补 LICENSE~~ → **已完成**：根目录 `LICENSE`（MIT）。

### 待定（下一步在这里选，按证据）

- **远端打开一次会话的读取代价** → **已定（2026-11-04，读取预算）**（2026-10-14 真机复测，`crscu@192.168.10.49`）：63.3MB 会话首次上屏 **3010ms**、窗口补满 60 条 3760ms、结束贴底 1px，且**没有白读历史**。归因变了：不再是「转录窗口读取 20.4s / degraded=window-too-large」，而是 **一次 3MB 尾页读 = 2.7s**（`from-file tail OK pages=1 bytes=3000000 ms=2700`，~1.1MB/s）——即传输物理，不是 pi 启动、不是渲染。窗口故意比挂载条数深（读 109 条 / 挂 60 条）是为了「加载更早」不必再走 SFTP；换成一页窗口（≈1.3–1.5s 上屏）就得接受「加载更早」变慢。取舍未定。同轮实测：分支树 `SERVED-CACHE 52–56ms`（此前 2.7–2.9s）、本地缓存链 cold→serve→REPLAY→serve 全绿。诊断：`docs/diagnosis/viewport-first-principles-follow-up.md`。
  - **结果（2026-11-04）**：新增「读取预算」（`src/main/read-budget.ts`：`planRead` + `recordRead`），深度改由「延迟目标 1200ms × 该通道实测吞吐」决定，下限 60 条（= 渲染层 `AUTO_CEILING`）、上限「最大等待」4000ms、一页下限 128KB、显式 `tail` 请求当下限；页引擎只收到一组 `SessionPageBudget` + `totalBytes`。真机同一条 63.3MB 会话（`diagnose-click-latency.mjs --remote`）：首屏 **3010 → 1613ms**、铺满 60 条 **3760 → 2365ms**、贴底 **0px**、读量 **3MB → 1.32MB**，窗口仍 `complete`（108 条，compaction 落在新页内）。取舍由此变成「改目标」而不是「改常数」。见 ADR 0012 的 2026-11-04 补记、`docs/diagnosis/2026-11-04-read-budget.md`。
  - **顺带发现的既有缺陷（同轮已修）**：窗口完整而 pi 的计数多 1 时，后台对账会让渲染层**再读一次**（实测 1.28MB / 1.2s 拿回同一份 108 条）——ADR 0012 决策 3 本来就写着「完整窗口不再重读、直接交给 RPC 兜底」。现在那支 `transcript_recheck` 通知与渲染层回调都已退役；探针的「没有白读」断言从「数 `from-file tail OK` 行」改成「数真的传了字节的 read-budget 周期」（旧断言对 `complete but pi disagrees` 这一支是绿的，有盲区）。修后同一标签只有一次读：合计 1,320,000B；首次上屏 1453ms、铺满 60 条 2262ms。
- **会话索引每 4s 整份重解析** → **已做（2026-11-04，主要矛盾）**：13.1MB 量级真实会话一次轮询 **98.5ms → 0.2ms**（只读新追加的 1,116B），首次索引 68.7ms（与文件长度无关的只有第 2 次之后）。做法是 `SessionParse` 一台状态机（`consumedBytes` + `pending` + 流式解码）同时服务整份读与增量读，`SessionIndex` 按文件留状态、只定点读 `[consumedBytes, size)`；三条兜底整份重来（无状态 / 文件变短 / 单行 >8MB）。权威性没变（不是窗口），`docs/invariants.md` 的口径已同步。见 `docs/diagnosis/2026-11-04-session-index.md`。
- ~~**转写身份跨重解析不稳定**~~ → **已修（2026-10-17，真机复测）**：视口身份改为 pane 提供的 `tabId + sessionPath`（`ChatPane` 的 `transcriptKey`），跨重新解析稳定；同一条会话的快照重应用不再把挂载预算 60→10→60。修的过程还暴露出一条被旧行为掩盖的缺陷：`growing` 会被「某一帧物理上离底」置 false 后永不重启（旧身份每次重解析都重置成 initialMount，把它盖住了），现在 `mountFor` 按**读者意图**（`followPaused`）重新起债，上界仍是 `AUTO_CEILING`。真机（`diagnose-click-latency.mjs`，冷开侧栏会话）实测：10→60 条 685→1281ms 单调补满、离底 0–1px、`topRowHeld:true`、打开长任务 227ms（与修前 214ms 同档）。
- **远端首次接入的端到端可验证**：定位是「远程 + AI 的整合层」，而这条链最长、最缺验证（探测/凭据 → agentDir 隔离 → 主题/扩展/skills 同步 → 精选包安装）；`GLOSSARY.md` 自己记着「SFTP 通道无 exec → 装不了」这个已知缺口，`docs/invariants.md` 也写着「远端/WSL 路径只能靠真机使用验证」。ADR 0018 又往这条链上加了「搜索 Key 随连接过境」与「全局 AGENTS.md 第三根」，同样只能在真机上验收。
- ~~ADR 0018 留下的两个尾巴（`disabledFeatures` 裁剪、远端 XDG 未覆盖）~~ → **已做（2026-10-15，ADR 0019 决策 5）**：XDG 改为探针**问交互式 shell** 后按扩展原始分支选路径（XDG 分支不看 agent 目录那份）；`disabledFeatures` 做成 app 开关（默认关，只写/删我们自己的 `panes/schedules/lane-metadata`，用户手写的组合不碰）。同一拍还落地了「目标机扩展包落后」的页面提示 + 「同步扩展包」按钮（ADR 0019：参照物＝本机已装版本，不查 registry、不追新；本机永不提示），并在 49 上**真按过**：两个包同步到本机版本（11.1s）、复探测归零、二次运行零变更。
- ~~真机暴露的两个缺口（ADR 0018 验收）~~ → **已修并真机复验（2026-10-15，同日）**：精选包 ensure 现在走密码通道的 `runSsh2Command` 与 WSL 的 `runWslCommand`（`installCuratedPackagesViaExec`，改名前的旧名 `installOfficialPackagesViaExec`），安装命令一律在交互式 shell 里跑（nvm 装的 `pi` 背后 `node` 也只在 `.bashrc` PATH 上——只解析路径会退 127）；用户包镜像同因同修。49 上 `pi-subagents` 已从 absent 装上 0.78.0。残留：目标机 sshd 允许 sftp 但拒绝 exec 时仍装不了。见 ADR 0018 补记。
- 本地性能线已收尾（见 `docs/diagnosis/2026-10-12.md` §五、`docs/diagnosis/2026-10-13.md` §六–§八）：打开会话 294–390ms → 92–108ms，锚点与流式跟随真机验证通过，两侧诊断层都在。**别再动本地性能**（侧边栏 42 个订阅实测 9–14ms、无归属）。
- **「AI 员工」MVP（2026-11-07，grilling 四轮定案）**：对标 Grok Bot 的持久 AI 同事——独立 agentDir + 人设（三段式：岗位/记忆协议/权限边界）、员工自写 `memory/`、任务级会话（刻意不做常驻主会话，避开读取预算那条性能线）、辖区创建时绑定、无人值守 = 只读+报告（复用 approval-env / op-guard）、调度器住 app（开着才跑 + 启动补跑一次，**7×24 远端守护进程不做**）、技能全局共享+私有叠加、模型跟随全局 BYOK、侧栏员工区（新建对话/会话历史/报告时间线/记忆只读）、MVP 唯一内置模板 = 运维巡检员（真机 49 验收）。全文见 `docs/adr/0033-employee-mvp.md`，词条见 `GLOSSARY.md`「员工」。
- **「AI 员工」MVP 已落地（2026-11-07，本地验收全绿）**：实体存储（`src/main/employees.ts` + `src/shared/employees.ts`）→ 家目录供给（`employee-persona.ts`：三段式人设 + **models/auth 播种**——`PI_CODING_AGENT_DIR` 整根替换，不播种员工就没有模型）→ 派发（`tab:create` 收 `employeeId`，`createTabInternal` 与手开同路；本机 SDK env / WSL·远程 bash -ic export）→ 调度器（`employee-scheduler.ts`：30s tick、single-flight、`agent_settled` 才记账、关 tab/超时不记账下次再试；事件 tap 走 `tab-events.ts`）→ 侧栏员工区 + 新建对话框（`EmployeesSection`/`EmployeeDialog`/`employeesStore`）。**32 例新测试**（employees 7 / persona 7 / scheduler 11 / store 7），全量 2212 passed、typecheck 双绿、build 干净。**残留**：① 真机五断言（49 上巡检员）；② 报告时间线 UI（会话历史已做：员工行展开 = 员工 agentDir 作用域的会话列表，SessionIndex 增加员工 target 变体）；③ 无人值守只读在审批 off 时是文本约束。**信息架构（2026-11-07 用户定）**：会话各归各家——项目行=你的会话、员工行=员工的会话+定时状态，员工区在侧栏第一位；见 ADR 0033 落地记录。全文见 `docs/adr/0033-employee-mvp.md`。
- **员工复利循环三件套（2026-11-07，第一性分析第一轮）**：① 报告时间线 + 三键回执（feedback.md，用户输入 app 代写）；② 失败升级（成功/失败都记账防风暴、连败≥2 进失败中心、员工行「失败 ×N」徽标）；③ 记忆机械加载未做（下一轮第一项）。路由记忆（memory/routes.md）与人设「不进辖区」禁令已进模板。见 ADR 0033。
- **员工第二轮：机械保证（2026-11-07）**：① `readonly` 审批档（非设置项；扩展直接 block，员工 agentDir 例外）+ pi-env 一次性覆盖（take-once）；② 记忆机械加载（custom_message display:false 注入，4KB/16KB 预算，sdk-worker openTab 落盘）；路由记忆 stat 验证未做（下一轮）。见 ADR 0033。
- **性能/美观第一轮（2026-11-07，探针驱动）**：点击延迟探针复测基线（交互全绿 16-89ms，无 >100ms 长任务），性能大头在首屏 bundle——**2.3MB 单 chunk → 1.34MB（-42%）**：xterm/TerminalPane、TreeDialog、ModelConfigDialog、RemoteDialog、RemotePasswordDialog 改 React.lazy（本地文件 chunk 加载毫秒级，Suspense fallback 兜住）；高亮去重（FileViewer 弃独立 highlight.js/lib/common，与 Markdown 共用 lowlight + hast-util-to-html，-300KB；dockerfile 语言 common 集不含，降级 plaintext）。模型配置对话框 73ms 长任务 → 0（探针复测）。美观：147 处硬编码圆角全部归一到 DESIGN_SCALE 五档（135 处 var），状态点三处统一（7px+语义色+pulse 单份），chip 基准 token（--chip-fs/--chip-pad-x/--chip-bg/--chip-radius），语义色 16 处双 fallback 清理。未动：流式光标、微动效（用户未选）、交互长任务细优（已无 >73ms）。探针数据：打开会话 65→50ms，主题切换 45→17ms。
- **多 agent 运行在聊天页可见（2026-11-07，实际链路排查后落地）**：排查结论——前台 `subagent` 委派本来就有泳道（subagent-lane），但 ①后台 run 的状态流到了 widget 通道却没人解析（RPC 模式下 pi-subagents 发的是 `PI_SUBAGENT_ASYNC_JSON:` 结构化快照，躺在输入框上方当原始文本）；②完成回执等 custom 消息（`role:"custom"`）被历史/实时两条路径整类丢弃。本轮补上：`src/shared/subagent-async.ts`（快照解析，kind/version 门禁、坏节点丢弃、`subagent-inspect` 永不渲染）+ `ExtensionUiZone` 渲染运行树（状态点/当前工具/模型/时长）；`src/shared/subagent-notice.ts`（回执投影，display 门槛与 pi 交互模式一致，customType 限定 0.78.0 MESSAGE_VIEWS 清单）+ chatStore 历史/实时两路接入 `role:"notice"`。注意：async workflow **没有**内联 live-card（上游 chat-progress.js 刻意 `background → off`），运行树只在 widget 区。**根级行序是稳定序**（状态秩 → startedAt 升序 → id）：上游快照在同级内按 updatedAt 降序，并行 run 每次工具调用都换位、界面闪烁（真机三个 researcher 复现），重排后行序不随推送变（子节点不排，workflow 阶段顺序是信息）。13 例新测试（subagent-display）。
- **聊天页与终端的显示对齐（2026-11-07，实际清点后补齐）**：逐一对照 pi 1.5.0 interactive-mode 与我们的聊天页，一致面（消息/工具卡/对话框/notify/widget 文本行/display 门槛）不动；补齐两个真实场景缺口：①`bashExecution`（`!命令`）整类丢失 → `session-content.ts` 投影 + 折叠卡（历史/实时两路）；②`<skill>` 调用重开后显示 XML 墙 → `parseSkillBlockView`（pi 同正则）折叠块，只走历史路径（发送时是短文本）。维持现状：其它扩展 display:true custom 消息的通用兑底（当前无实际损失，装第三方包再补）、supervisor reply entry（信息价值中等，改动面大）、ADR 0006 降级面（组件跨不过 JSON seam，inspector 有 RPC 兑底）。10 例新测试（session-content），全量 2343 passed、typecheck 双绿。词条见 GLOSSARY「会话内容形状投影」。词条见 GLOSSARY「异步状态快照」「子代理回执」。
