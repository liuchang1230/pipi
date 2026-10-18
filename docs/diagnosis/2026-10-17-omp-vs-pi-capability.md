# 2026-10-17 · 引擎能力裁决：pi 1.3.0 vs oh-my-pi 18.11.3

**问题**：后端引擎要不要从 pi 换成 oh-my-pi（OMP）？只按 agent 能力判，不按接入成本判。

**结论**：**不换**。九任务 × 两模型 × 两轮，双方 **pass 率都是 100%**——任务集饱和，
测不出「能力更强」。唯一稳定的差异是**成本**：OMP 每轮新鲜 token 少 38%（flash）/ 55%（pro），
但工具错误率高 1.7pp / 7.6pp，弱模型上墙钟慢 43%。按预登记规则（pass +10pp，或 token −25%
且错误率不升 5pp）：flash 臂达标、pro 臂不达标（错误率 +7.6pp）→ 混合，不构成换的理由。

## 方法（可复跑）

`scripts/ab-bench/`（`npm` 依赖为零）：

- 9 个任务：修 by-one 循环、跨文件改名、新函数语义、魔数提常量、O(n²)→O(n)、
  分支文案、2200 行文件读答，外加两个硬任务（430 行模块拆三文件 + barrel；按 README 规格
  实现 `parseDuration`/`formatDuration` 含全部拒绝规则）。
- 每个 run 一份干净 fixture 副本 + 独立 `PI_CODING_AGENT_DIR`（本机扩展/包/技能不参与）。
- 判定在引擎退出后才落地：隐藏 grader 导入源码验行为；agent 改测试不计分。
- 密钥只经子进程 env，不进 argv。
- 采集：`--mode json` 事件流里的 turns / tool calls / tool errors / usage，外加墙钟与超时。

## 数据（每臂 9 任务 × 2 次 = 18 run）

| 臂 | pass | 新鲜 token（in+out） | cacheRead | 平均墙钟 | 工具错误率 |
|---|---|---|---|---|---|
| OMP · deepseek-v4-flash | 18/18 | 410k | 4.34M | 30s | 11.5%（25/217） |
| pi · deepseek-v4-flash | 18/18 | 657k | 4.16M | **21s** | **9.8%**（18/184） |
| OMP · deepseek-v4-pro | 18/18 | **415k** | 3.41M | **46s** | 12.7%（23/181） |
| pi · deepseek-v4-pro | 18/18 | 928k | 8.47M | 52s | **5.1%**（11/215） |

逐任务看，唯一的「翻车」出现在 pro 臂的 `fix-sum`：pi 有一轮 30 turns / 234k token 才收敛，
OMP 14 turns / 73k。其余任务两边一轮到底。

跑不了的臂（如实记录）：`crscu`（GLM/Kimi 网关）与 `rightcode`（glm-5.3）都返回
`403 预扣费额度失败`，所以**中文模型族没有数据**；本表只有 DeepSeek 直连的两档。

## 判读

1. **pass 率没有区分度** = 这套任务（grep + 读 + 改 + 跑测试）本来就在 pi 的能力圈内。
   OMP 的 LSP/DAP/持久内核/AST 编辑在这类任务上**没有用武之地**，所以测不出来。
2. **OMP 的真实收益是成本**：token −38%~−55%，pro 臂 cacheRead 只有 pi 的 40%。
   对远程链路（我们的场景）意味着更少的上下文压力与更快的首字，但墙钟不是单调改善
   （弱模型上 OMP 慢 43%，因为它工具调用更多：217 次 vs 184 次）。
3. **pi 的真实收益是工具可靠**：错误率在两个模型上都更低（5.1% vs 12.7% 是最刺眼的一组）。
   对「远程稳定工作台」这是产品属性，不是实现细节。

## 为什么仍然不换（能力口径）

换引擎的正当理由只能是「pi 做不到的事，OMP 能做到」。而这套 fixture 上**双方都做到了**，
所以 OMP 的优势只表现为「用更少的 token 做同样的事」——那是效率，不是能力。
按预登记规则它甚至只过了一半（pro 臂错误率恶化 7.6pp）。

**能力差距只会出现在「pi 结构上不可能」的任务上**，那才是下一个决策点：

| 任务类型 | pi | OMP |
|---|---|---|
| 跨文件符号重命名（走 `workspace/willRenameFiles`） | 靠 grep 猜，易漏 barrel/别名 | LSP 精确 |
| 断点调试一个段错误的 C 程序 / 挂住的 Go 服务 | 只能加 print | lldb-dap / dlv |
| 数据文件在持久 Python 内核里分析并回调工具 | 每次新起进程 | 常驻内核 + 回调 |
| 需要 IDE 级跳转的 20 文件重构 | 多轮 grep/read | LSP + AST/hashline |

这三类上 pi 不是「得分低」，是 **0 分**。如果产品要卖这些能力，引擎就必须换；
如果产品继续卖「远程 + AI 的整合层」，那 OMP 解决的不是我们的问题。

## 顺带核实到的两个事实（换的时候要用，不是反对理由）

1. OMP 的 pi 扩展兼容 shim **不完整**：我们的 `pipi-context-guard` 在 OMP 下
   `Export named 'DEFAULT_COMPACTION_SETTINGS' not found` → 直接加载失败（守卫静默消失）；
   `pipi-static-indicator` 因 `ctx.ui.setWorkingIndicator` 不存在而抛错。
   其余四个扩展（approval-gate / ask-user-question / model-sync / tree-nav）正常加载。
2. OMP 是 **Bun-only**（`node dist/cli.js` → SyntaxError），本地聊天必须从 in-process
   SDK worker 改成「spawn bun + omp」；远程/WSL 目标机要装 bun 或预编译二进制。
   好消息：`--mode json` 的事件词表与 pi 相同（session/agent_start/turn_start/message_*/
   tool_execution_*/agent_end/agent_settled），会话层不用重写。

## 下一步

1. **本次不动引擎**。把 `scripts/ab-bench` 留作常备工具。
2. 要真正裁决能力，需要**三类 pi 不可能完成的任务**（上表），预期 pi 0/3、OMP 2–3/3；
   那才是换的决策点。这批任务成本约 1 天（要装 lldb-dap / 造 C 与 Go 样本）。
3. 独立的、现在就该做的一件事：pi pin `1.0.4 → 1.3.0` + 主题 `$schema` 换代
   （`docs/adr/0007` 已核：RPC/session/theme-schema 逐字节相同，扩展类型纯加法，
   我们的三个主题通过 1.2.0 的严格校验）。这跟 OMP 无关，纯属把基线补齐。

## 复跑命令

```bash
node scripts/ab-bench/run.mjs --engine pi  --model deepseek:deepseek-v4-pro --repeat 2
node scripts/ab-bench/run.mjs --engine omp --model deepseek:deepseek-v4-pro --repeat 2
# 硬任务：--tasks hard-split,hard-spec
```

产物落在 `%TEMP%/ab-bench/<engine>-<model>/{results,logs,summary.json}`。
注意：临时 agent 目录里会有 models 配置副本（含 key），跑完请清掉。
