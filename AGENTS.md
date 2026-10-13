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

- **远端打开一次会话的读取代价**（已量，数字在手）：一条 63.3MB / 2005 条目 / 107 条消息的远程会话，打开时 `pi` 启动 3.7s、**转录窗口读取 20.4s**（`degraded=window-too-large`，即页预算走满）、渲染层只占 ~250ms。这是「远端跑 AI」路径上最大的一块，且与 ADR 0012「打开耗时与文件大小解耦」的承诺不符（该会话没有解耦）。诊断：`scripts/diagnose-click-latency.mjs --remote`。
- **远端首次接入的端到端可验证**：定位是「远程 + AI 的整合层」，而这条链最长、最缺验证（探测/凭据 → agentDir 隔离 → 主题/扩展/skills 同步 → 官方包安装）；`GLOSSARY.md` 自己记着「SFTP 通道无 exec → 装不了」这个已知缺口，`docs/invariants.md` 也写着「远端/WSL 路径只能靠真机使用验证」。
- 本地性能线已收尾（见 `docs/diagnosis/2026-10-12.md` §五、`docs/diagnosis/2026-10-13.md` §六–§八）：打开会话 294–390ms → 92–108ms，锚点与流式跟随真机验证通过，两侧诊断层都在。**别再动本地性能**（侧边栏 42 个订阅实测 9–14ms、无归属）。
