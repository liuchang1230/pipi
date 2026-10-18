# ab-bench — pi vs oh-my-pi 能力 A/B

裁决「后端引擎要不要换」的实验台。**只测 agent 能力**（工具质量、上下文经济、
纠错闭环），不测接入成本——那是通过之后再谈的事。

## 为什么这样设计

- **同一任务、同一模型、同一 Key**：两个引擎各自起一份干净的 fixture 副本跑，
  谁也不继承谁的编辑。用户配置被隔离在临时 `PI_CODING_AGENT_DIR` 里，
  本机已装的扩展/包/技能不会进来加戏。
- **判据在引擎退出后才落地**：断言写在 `tasks.mjs` 的 `grader/` 字段里，
  跑完才复制进工作区，用它自己的隐藏测试导入源码验行为。这样「agent 改了测试
  让测试变绿」不计分。
- **先写死判定线再跑**：见下面「决策规则」。避免看完数据再找角度。

## 用法

```bash
# 列出任务
node scripts/ab-bench/run.mjs --list

# 单引擎单模型（provider:model；pi 走 --provider/--model，omp 走 provider/model）
node scripts/ab-bench/run.mjs --engine pi  --model deepseek:deepseek-flash --tasks all
node scripts/ab-bench/run.mjs --engine omp --model deepseek:deepseek-flash --tasks all

# 正式矩阵（建议 3 次重复；成本见下）
for m in deepseek:deepseek-v4-pro crscu:glm-5.3-flash crscu:kimi-k3; do
  node scripts/ab-bench/run.mjs --engine pi  --model "$m" --repeat 3
  node scripts/ab-bench/run.mjs --engine omp --model "$m" --repeat 3
done
```

产物：`<out>/<engine>-<model>/{results/*.json,logs/*.jsonl,summary.json}`。
默认 `--out` 是系统临时目录下的 `ab-bench`。

## 环境前提

| 引擎 | 需要 | 本机已验 |
|---|---|---|
| pi | node ≥22.19 + 已装 `@earendil-works/pi-coding-agent`（默认用全局 1.2.0 的 bundle，可用 `AB_PI_CLI` 指向别处） | 是 |
| omp | `bun` ≥1.3.14 + `bun install -g @oh-my-pi/pi-coding-agent@18.11.3`（`AB_OMP_CLI` 指到 `dist/cli.js`） | 是 |

Key 只从 `~/.pi/agent/auth.json` 读、只经**子进程 env** 传（`<PROVIDER>_API_KEY`），
不进 argv、不落日志。走 `crscu` 这类自定义网关时，runner 会把 pi 的
`models.json` 里该 provider 镜像成 omp 的 `models.yml`（两者打到同一个端点）。

## 任务集（`tasks.mjs`）

| id | 类型 | 测什么 |
|---|---|---|
| fix-sum | code | 定位并修一个 by-one 循环 bug（不许改测试） |
| rename | code | 跨文件改名 + 保持行为 |
| feature-truncate | code | 新函数语义（含 Unicode 省略号）+ 接入调用点 |
| const-extract | code | 三处魔数提常量（行为不变） |
| dedupe-linear | code | O(n²) → O(n)，输出顺序不变 |
| cli-wording | code | 只在「缺失」分支换文案（不误伤正常分支） |
| read-answer | answer | 2200 行数据文件里读一个函数的返回值（只答一个数） |
| hard-split | code | 430 行模块拆成 3 个域文件 + 薄 barrel，原有测试全绿、行数上限 |
| hard-spec | code | 按 README 规格实现 `parseDuration`/`formatDuration`（含全部拒绝规则与往返） |

## 采集指标

每个 run 从 `--mode json` 事件流里取：turns、tool calls、tool errors
（`tool_execution_end.isError`）、input/output tokens、墙钟、退出码、超时、abort。
判定由 grader 给 pass/fail。

## 决策规则（先写死）

对每个模型，比较两侧 7 个任务 × 3 次的均值：

1. `pass` 提升 ≥ **10pp**，或
2. 每任务 token 下降 ≥ **25%** 且 tool error 率不上升 ≥ 5pp

→ 满足任一条即「能力上值得换引擎」，把证据写进 `docs/diagnosis/`，再谈落地；
  都不满足 → 引擎留在 pi，OMP 记为「评估过」。

## 第一轮结果（2026-10-17，9 任务 × 2 次 = 每臂 18 run）

| 臂 | pass | 新鲜 token | cacheRead | 平均墙钟 | 工具错误率 |
|---|---|---|---|---|---|
| OMP · v4-flash | 18/18 | 410k | 4.34M | 30s | 11.5% |
| pi · v4-flash | 18/18 | 657k | 4.16M | 21s | 9.8% |
| OMP · v4-pro | 18/18 | 415k | 3.41M | 46s | 12.7% |
| pi · v4-pro | 18/18 | 928k | 8.47M | 52s | 5.1% |

pass 率饱和（双方都 100%），只测出成本差异，没测出能力差异。判读与结论见
`docs/diagnosis/2026-10-17-omp-vs-pi-capability.md`。GLM/Kimi 臂因网关
`403 预扣费额度失败` 未跑。

## 已知边界

- fixture 是合成的小仓库；真实任务是「多文件 + 既有测试 + 长上下文」，这里只
  覆盖了其中几个形状。正式跑之前建议再加 2–3 个从本项目历史里脱敏出来的任务。
- 两个引擎的默认工具面不同（pi 极简、omp 31 个内建 + discoverable），这正是
  要测的差异；但 `--approval-mode yolo` 只给 omp 加，pi 侧不用（pi 默认无门禁），
  这一点对等。
- token 只能比「同侧相加」，两家 usage 统计口径不同（缓存命中、reasoning token）。
