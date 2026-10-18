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

- **远端打开一次会话的读取代价**（2026-10-14 真机复测，`crscu@192.168.10.49`）：63.3MB 会话首次上屏 **3010ms**、窗口补满 60 条 3760ms、结束贴底 1px，且**没有白读历史**。归因变了：不再是「转录窗口读取 20.4s / degraded=window-too-large」，而是 **一次 3MB 尾页读 = 2.7s**（`from-file tail OK pages=1 bytes=3000000 ms=2700`，~1.1MB/s）——即传输物理，不是 pi 启动、不是渲染。窗口故意比挂载条数深（读 109 条 / 挂 60 条）是为了「加载更早」不必再走 SFTP；换成一页窗口（≈1.3–1.5s 上屏）就得接受「加载更早」变慢。取舍未定。同轮实测：分支树 `SERVED-CACHE 52–56ms`（此前 2.7–2.9s）、本地缓存链 cold→serve→REPLAY→serve 全绿。诊断：`docs/diagnosis/viewport-first-principles-follow-up.md`。
- ~~**转写身份跨重解析不稳定**~~ → **已修（2026-10-17，真机复测）**：视口身份改为 pane 提供的 `tabId + sessionPath`（`ChatPane` 的 `transcriptKey`），跨重新解析稳定；同一条会话的快照重应用不再把挂载预算 60→10→60。修的过程还暴露出一条被旧行为掩盖的缺陷：`growing` 会被「某一帧物理上离底」置 false 后永不重启（旧身份每次重解析都重置成 initialMount，把它盖住了），现在 `mountFor` 按**读者意图**（`followPaused`）重新起债，上界仍是 `AUTO_CEILING`。真机（`diagnose-click-latency.mjs`，冷开侧栏会话）实测：10→60 条 685→1281ms 单调补满、离底 0–1px、`topRowHeld:true`、打开长任务 227ms（与修前 214ms 同档）。
- **远端首次接入的端到端可验证**：定位是「远程 + AI 的整合层」，而这条链最长、最缺验证（探测/凭据 → agentDir 隔离 → 主题/扩展/skills 同步 → 官方包安装）；`GLOSSARY.md` 自己记着「SFTP 通道无 exec → 装不了」这个已知缺口，`docs/invariants.md` 也写着「远端/WSL 路径只能靠真机使用验证」。ADR 0018 又往这条链上加了「搜索 Key 随连接过境」与「全局 AGENTS.md 第三根」，同样只能在真机上验收。
- ~~ADR 0018 留下的两个尾巴（`disabledFeatures` 裁剪、远端 XDG 未覆盖）~~ → **已做（2026-10-15，ADR 0019 决策 5）**：XDG 改为探针**问交互式 shell** 后按扩展原始分支选路径（XDG 分支不看 agent 目录那份）；`disabledFeatures` 做成 app 开关（默认关，只写/删我们自己的 `panes/schedules/lane-metadata`，用户手写的组合不碰）。同一拍还落地了「目标机扩展包落后」的页面提示 + 「同步扩展包」按钮（ADR 0019：参照物＝本机已装版本，不查 registry、不追新；本机永不提示），并在 49 上**真按过**：两个包同步到本机版本（11.1s）、复探测归零、二次运行零变更。
- ~~真机暴露的两个缺口（ADR 0018 验收）~~ → **已修并真机复验（2026-10-15，同日）**：官方包 ensure 现在走密码通道的 `runSsh2Command` 与 WSL 的 `runWslCommand`（`installOfficialPackagesViaExec`），安装命令一律在交互式 shell 里跑（nvm 装的 `pi` 背后 `node` 也只在 `.bashrc` PATH 上——只解析路径会退 127）；用户包镜像同因同修。49 上 `pi-subagents` 已从 absent 装上 0.78.0。残留：目标机 sshd 允许 sftp 但拒绝 exec 时仍装不了。见 ADR 0018 补记。
- 本地性能线已收尾（见 `docs/diagnosis/2026-10-12.md` §五、`docs/diagnosis/2026-10-13.md` §六–§八）：打开会话 294–390ms → 92–108ms，锚点与流式跟随真机验证通过，两侧诊断层都在。**别再动本地性能**（侧边栏 42 个订阅实测 9–14ms、无归属）。
