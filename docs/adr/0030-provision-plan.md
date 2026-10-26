# ADR 0030：接入铺装是一张表，不是三段手写流程

Status: **accepted**（2026-10-20）。架构评审候选 #5（最后一张）。

## 动机

「连上之后要给目标机铺什么」此前写在 `index.ts` 三段互不相干的分支里：

| 通道 | 位置 | 自带的门 |
|---|---|---|
| 密码 SFTP | `index.ts:1485-1606` | 主题 TTL、扩展 digest、搜索配置 digest、用户包镜像开关、官方包「本会话已 ensure」 |
| 免密 ssh | `syncKeyAuthExtensions` `:864-944` | 扩展 digest（铺完才置）、镜像开关、搜索 digest |
| WSL | `:1617-1672` + `syncWslExtensions` / `syncWslSkills` | 官方包集合、搜索 digest |

于是「哪条通道铺什么」只存在于读过那三段的人的脑子里，而**漏格已经发生过两次**：

- 官方包在密码服务器上「静默缺席」（代码注释自己记着，`192.168.10.49` 上实测 `pi-subagents` 不在，而 app 宣称有能力）；
- **用户包镜像在 WSL 上从来没接过**（密码/免密都有，WSL 分支没有）—— 这次补上。

## 决策

1. **矩阵即数据**：`src/main/provision.ts` 声明 `PROVISION_CONTENTS`（themes / extensions / skills / webSearch / officialPackages / userPackages）、`PROVISION_TRANSPORTS`（sftp-password / ssh-key / wsl），以及纯函数 `provisionPlan(ctx) → ProvisionStep[]`。每个 `skip` 必须带**人话原因**，不是「没实现」。
2. **明确写下两处刻意的缺口**（它们以前只是「没写」）：
   - 免密通道不铺主题 —— 只有 ssh 脚本、主题要写多份文件，且只影响观感；
   - WSL 不同步主题 —— 发行版保留自己的 pi settings/主题（2026-08 的决定）。
3. **免密 + `agentDir` 覆盖 → 文件类内容整条 stand down**：铺装脚本的落点是 `$HOME/.pi/agent`，覆盖后不成立。这条以前是一个早退 `if`，现在由计划里的 skip 原因解释（密码通道不受影响：SFTP 能把覆盖目录写进路径）。
4. **计划是 load-bearing 的**（不只是注释）：
   - 三条通道在入口处算一次 `provisionPlan` 并把 `describePlan` 结果写进 `pipi-debug.log` 的 `[provision]` 行 —— 真机上「为什么没铺」第一次有据可查；
   - 用户包镜像在**三条通道**都由 `planned(plan, "userPackages")` 决定，WSL 用同一套 `reconcilePackages` + `CommandRunner`（`runWslCommand`）补齐；
   - 免密通道的 stand-down 与镜像判断改读计划。
5. **不动传输体**。密码 SFTP 那段里各内容的 TTL / digest 门（「这一次要不要真的传」）留在原处：它们判断的是**缓存**，不是矩阵。把这些门搬进计划会把「该不该铺」和「现在要不要重传」混成一件事。

## 后果

- 新增一种内容：在 `PROVISION_CONTENTS` 加一项 → `provisionPlan` 的 switch 必须给它三条通道各一个答案（TS 的穷尽检查），矩阵测试同时要求「每一条通道的清单 === 内容清单」。
- 守护：`src/main/__tests__/provision.test.ts`（9 例：矩阵无空格、顺序稳定、三条通道各自的清单（含 WSL 用户包已 run）、免密 `agentDir` stand down、密码通道不受影响、镜像关掉时给出原因、`describePlan` 单行可读）。
- 真实收益：WSL 的用户包镜像从「不存在」变成「开关打开就跑」；密码/免密/WSL 的跳过原因进调试日志，下一次「为什么这台机器没有 X」不用再读三点代码。
- 仍存的已知边界：免密通道没有主题同步（计划里明写理由，不是遗漏）；`agentDir` 覆盖的免密服务器仍需手动铺装。
- 全量：`typecheck` ✅ ｜ `vitest --maxWorkers=50%` **1959 passed** ✅ ｜ `build` ✅。
