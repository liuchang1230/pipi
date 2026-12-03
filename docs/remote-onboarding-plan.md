# 远端首次接入 —— 端到端可验证（规划）

状态：规划设计 v1（**三个缺口是读代码发现的，尚未实测**；Step 1 的存在就是为了确认或否掉它们）
日期：2026-10-13
触发：「远端 + AI 的整合层」是产品定位，而这条链最长、最缺验证

引规则：`docs/invariants.md`（硬规则 8「失败必须带 code + 人话 + 技术原因 + 可执行建议 + 可复制证据」；
稳定性契约第 1 条「跨进程/跨网络调用必须有 deadline」）。术语用 `GLOSSARY.md`。

---

## 0. 症状 → 根因一览

| 用户会看到 | 代码级根因 | 证据 |
|---|---|---|
| 新服务器上会话能开，但**没有本 app 的扩展 / 子代理** | 密钥认证（无密码）那条 transport 只同步 extensions+agents+skills，**不同步主题** | `theme-sync.ts` 只有 `syncThemesViaSftp`；调用点只有密码分支 `index.ts:1407` |
| 同上，而且**什么都没有**、连提示也没有 | 密钥认证 + 自定义 `agentDir` 直接 `return`，只写一行 `console.log` | `index.ts:800-804` |
| 出了问题不知道为啥 | provisioning 的结果/失败**全走 `console.*`**（打包版 stdout 不存在） | `index.ts` 内 11 处 `console.*`，`debugLog*` 0 处 |
| 远端只有 SFTP（无 exec）时官方包装不上 | 文档已记的已知缺口 | `GLOSSARY.md`「官方包」条 |

**共同点**：这三条都不在「点得动 / 点不动」那一类，而是「**用起来缺东西，而且没人会告诉你**」——
正是硬规则 8 要防的形状（失败伪装成「就是这样」）。

---

## 1. 目标（「做完」的定义）

一台**干净的**目标机（SSH 免密 / 密码 / WSL 三种之一）从零接入后，一次会话应该同时具备：

1. 会话能开、能对话（今天已成立）；
2. 目标机 `<agentDir>` 里**本 app 随包分发的内容**齐全且与 app 内的清单**逐字节一致**：
   `extensions/`（overwrite 策略）、`agents/analyst.md`（preserve 策略）、`skills/`（journal 策略）、`themes/`；
3. `<agentDir>/settings.json` 里有精选包条目（`CURATED_AGENT_PACKAGES`，今天 = `npm:pi-subagents` + `npm:pi-web-access`）与
   （若设置过）子代理模型 pin；
4. 目标机上的 `pi` 版本与**捆绑版本**（`bundledPiVersion()`）一致或明确在允许的漂移态里（ADR 0008/0009）；
5. 以上任一项缺失时，**用户看得见**（FailureCenter 条目 + 可执行建议），而不是只有 stdout。

**不变量**：这条链的每一步都必须能在**真机上从外面验证**（`docs/invariants.md` 里
「远端/WSL 路径只能靠真机使用验证」在这条路上要被一条可运行的检查取代）。

---

## 2. 步骤（每步带验收判据）

### Step 0 · 观测与失败面（前置，必须先做）

- provisioning 的每个动作（主题 / 扩展 / agents / skills / 官方包）结果改走 `debugLog`/`debugLogWarn`，
  每次连接产出**一行**汇总：`[provision] host=… digest=… theme=… extensions=… agents=… skills=… packages=…`
  （含 written / retired / **kept-diverged** / failed；dev 级细节另开一行）。
- 缺失或失败时给一条**用户可见**的线：toast + FailureCenter（哪台服务器、缺什么、怎么重试）——硬规则 8。
- **验收**：在真机上跑一次连接 → `<userData>/pipi-debug.log` 有那条汇总；
  人为制造一次失败（把远端 `extensions/` 目录设为只读）→ FailureCenter 出现条目且带技术原因。
- **为什么先做它**：后面每一步的失败都要靠它才看得见；不做就是继续「靠感觉」。

### Step 1 · 从外面读终态（可运行的验收脚本）

- 新脚本 `scripts/diagnose-remote-onboarding.mjs`（凭据从真实 profile 的 `remote-history.json` 读，
  与 `diagnose-click-latency.mjs --remote` 同一套做法）：
  1. 按目标机的 agentDir 逐根目录做**对端计算摘要**（在服务器上 `find … sha256sum`，不传输文件）；
  2. 与 app 内的清单比对：`SHIPPED_EXTENSION_FILES` / `SHIPPED_AGENT_FILES` / `SHIPPED_SKILL_FILES`
     （内容摘要，不是文件名）+ 主题文件；
  3. 读远端 `settings.json`：官方包条目 + 子代理模型 pin；
  4. 跑一条远端 `pi --version` 与 `bundledPiVersion()` 比对（漂移态用 `shared/pi-drift.ts` 的分类器判）。
- 输出：expected / found / **missing** 三列表格 + 非零退出码。
- **验收**：在 `crscu@192.168.10.49` 上跑一次并给出结论 —— **它的输出就是 Step 2 的输入**（今天到底缺什么）。
- **两种认证方式都要覆盖**（密码 → SFTP；免密 → ssh+cat），因为缺口按 transport 分布。

### Step 2 · 按 Step 1 报出来的缺口修（每条：要么修，要么明说）

候选（按 Step 1 的结论定优先级；三条都是**读代码**的发现，未实测）：

| 缺口 | 两条出路 |
|---|---|
| 免密路径不同步主题 | ① 补一条 `syncThemesViaSsh`（主题是小文件，走既有 `CommandRunner` 很便宜）；② 或明确「主题只在密码路径同步」并写进 `GLOSSARY.md` 的「通道」条 |
| 免密 + 自定义 `agentDir` 完全不 provision | ① 走 ssh 通道真同步（通道有 exec，能力是够的 —— 它只是被那条 `if (remote.agentDir) return` 挡住了）；② 或在连接流程里**明说**「此服务器需手动部署扩展」并给一步说明（随后落进 FailureCenter） |
| SFTP-only（无 exec）装不了官方包 | ① 首次连接改用既有 exec 通道装；② 或保住「已知缺口」但让它**可见**（Step 0 的汇总里写明 packages=unavailable） |

- **验收**：Step 1 脚本在一台干净服务器上全绿；且「干净服务器 → 第一次会话」里
  扩展 / agents / skills / 主题 / 官方包都到位（Step 0 的日志 + Step 1 的表格两条独立证据）。

### Step 3（可选）· 把「准备远端」变成显式动作

- 一个「测试连接 / 准备远端」入口：跑同一套 provisioning 并把结果按 Step 0 的形式**当场**报出来，
  替代「只有开标签时才悄悄做，失败也没人说」。它也让 Step 1 的检查变成用户可点的动作。

---

## 3. 验证手段（与今天那条线同一套纪律）

- **两侧各一把尺子**：app 自己的日志（Step 0）与外部脚本（Step 1）必须**互相印证** ——
  今天「交互延迟」那对就是这样做的（探针数字 ↔ app 自报数字）。
- **真机**：远端路径不做 mock 验收；目标机用用户手里那台可达的服务器。
- **守住**：Step 1 的脚本成为这条路的回归检查；Step 0 的行成为它的对照。

---

## 4. 明确不做（附理由）

- **不做「本地会话 + 远程工具」**：2026-10-13 已定 A 读法（远端跑 AI），见 `AGENTS.md`。
- **不改 ADR 0009 / 0013 的结论**：本方案只补「接入的可验证性」，不碰「pi 不追最新」与
  「官方包取代手写委派」这两条既定决策。
- **不做团队 / 付费功能**：等接入这条路可验证之后再谈（付费点本来就在它上面）。
- **不动本地路径**：本地 provisioning（`ensureShippedAgentHome`）已有测试覆盖，不是这次的对象。

---

## 5. 诚实边界

- **三个缺口是读代码的结论，没有实测**：`theme` 那条尤其要看免密路径的真实行为（`syncKeyAuthExtensions`
  是否在别处被补过）—— Step 1 就是为了不让这个判断悬着。
- **WSL 与 SFTP-only 两种形态**，Step 1 的脚本要分别跑；WSL 走 `\\wsl$` UNC（`wsl.ts` 已有映射）。
- **远端 pi 的安装/对齐**（banner 那个按钮）今天已经是可见的，本方案不重复造；只把它纳入 Step 1 的检查项。
