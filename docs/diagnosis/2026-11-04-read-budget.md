# 2026-11-04 · 打开一次远端会话的读取代价：读取预算（真机）

承接 `docs/diagnosis/viewport-first-principles-follow-up.md`（首次上屏 3010ms，其中 2700ms 是一次 3MB 尾页读）。
那篇把归因钉在「传输物理」上，并把**取舍**留成未定：窗口故意比挂载条数深（读 109 条 / 挂 60 条），
换成一页窗口（≈1.3–1.5s 上屏）就得接受「加载更早」变慢。这次的结论是：这个取舍不该由
`PAGE_BUDGET.maxEntries`（400 条目）替用户做，因为它按**条目数**定深度，而代价按**字节**算。

## 一、修前的事实（同一台机、同一条会话）

```
from-file tail OK messages=109 window=400 complete=true pages=1 bytes=3000000 ms=2700
挂载曲线(条数@ms): 0@56 10@3010 … 60@3760     最终 distFromBottom=1
```

- 3MB 是把一页填到 **400 条目**的结果，不是「聊天要显示 120 条」的结果（那 3MB 里只有 109 条消息）。
- 同一组常数在本地是 ~10ms：**深度一样、代价差 270 倍**。
- 换算两者需要的速率（`bytes/ms`）每次读都已经测出来了（`TailPageTrace`），此前只被拼进一行 debugLog。

## 二、改法（`src/main/read-budget.ts`，ADR 0012 的 2026-11-04 补记）

`planRead(target)` 用「延迟目标 1200ms × 该链路实测吞吐」换出首屏页大小与整次打开的总字节封顶；
`recordRead(target, …)` 把每次真实读喂回内存 EWMA（速率 + 每条消息字节，按通道记）。
页引擎与 `transcriptTailFromSource` 只收到一组数字：按剩余量缩页、剩余不够一页就停、整份读兜底也要买得起才做。
下限 60 条（= 渲染层 `AUTO_CEILING`）、上限「最大等待」4000ms、一页下限 128KB、显式 `tail` 请求当下限。

## 三、修后（真机，`node scripts/diagnose-click-latency.mjs --remote`）

```
read-budget channel=sftp:crscu@192.168.10.49:22 latency=1200ms rate=1100B/ms density=27500B/msg first=1320000 total=1650000 fresh=1
transcript-ready notified total=108 tag=2859b63a pages=1 bytes=1320000 ms=1333
挂载曲线(条数@ms): 0@46 10@1613 … 60@2365     最终 distFromBottom=0
```

| 量 | 修前 | 修后 |
|---|---|---|
| 首次上屏（10 条） | 3010ms | **1613ms** |
| 自动铺满 60 条 | 3760ms | **2365ms** |
| 贴底残差 | 1px | **0px** |
| 一次打开的读量 | 3,000,000 B | **1,320,000 B** |
| 窗口消息数 / 完整 | 109 / complete | 108 / complete |

关键是「读浅了但没读浅错」：第 1 页就包含那次 compaction，`complete=true` 依然成立，
所以严格计数校验与「这条会话的历史就这么多」的判断都没变。

（修掉 §四 那次白读后同一探针复跑：首次上屏 **1453ms**、铺满 60 条 **2262ms**、贴底 0px、传输合计 **1,320,000B**。）

第二次样本（同一次打开里的权威读）把信念修正了：`rate 1100 → 1067 B/ms`、`density 27500 → 19861 B/msg`，
下一份计划因此变成 `first=1280400`（1200 × 1067）—— 预算确实在用实测值，而不是把常数换了个名字。

## 四、验收时暴露的既有缺陷（**同轮已修**）

窗口 `complete=true` 而 pi 的 `messageCount` 多 1（文件落后一条未落盘）时：

```
transcript reconcile: file total=108 pi=109 — asking renderer to re-read via RPC
read-budget … first=1280400 total=1280400 fresh=0        ← 第二次读
transcript-ready notified total=108 … bytes=1280400 ms=1175
tail window complete but pi disagrees: file behind pi state (108 != 109)
```

第二次读拿回**同一份** 108 条，白花 1.28MB / 1.2s。ADR 0012 决策 3 已经写着「窗口完整时不再重读，
直接交给 RPC 兜底」，而 `index.ts` 的后台对账这一支仍会发 `transcript_recheck` 让渲染层重读。

先说清它是**既有**缺陷（与读取预算无关，修前每次打开都在付这 1.28MB）。两处一起改：

1. `index.ts` 删掉这支「后台对账」通知。完整的窗口只有两种结局，而两种都不需要它：tip 探针补上缺的那条
   （计数校验通过、正常返回），或补不上（`ok:false` → 渲染层的 `get_messages` 兜底）。主路径本来就在说这句话，
   不该在它旁边再起一次读。渲染层那边 `transcript_recheck` 的回调随之退役（否则留一个永远不触发的分支）。
2. 探针的断言改成「每个标签有几个**真的传了字节**的 read-budget 周期」：一个周期里可能落两行带 `bytes=` 的日志
   （`transcript-ready notified` 与 `from-file tail OK` 是同一次传输），所以取 max 而不是相加。旧版只数
   `from-file tail OK`，而这条缺陷打的是 `complete but pi disagrees` —— 断言一直是绿的，盲区就在这里。

修后同一条会话（`--remote`）：

```
read-budget … first=1320000 total=1650000 fresh=1
transcript-ready notified total=108 pages=1 bytes=1320000 ms=1182
tail window complete but pi disagrees: file behind pi state (108 != 109)
每个标签读了几次历史: rpc-1: #1 FAILED → 合计 0B / rpc-2: #1 1320000B → 合计 1320000B
→ 没有白读 ✓          （这一次的「没有白读」是真的：真的传输只有一次）
```

首次上屏 **1453ms**、铺满 60 条 **2262ms**、贴底 0px。整次打开的真实传输因此是 **1,320,000 B**
（设计值），而不是 2.6MB。

## 五、没做的事

- **会话树那条路不动**（`tree:from-file` 仍用 `PAGE_BUDGET`）：首次开树的读量不变；代价是聊天这次读到的
  raw 窗口更小，`treePageCache` 能复用的字节也少了一页。
- **`ssh cat` 通道不受益**：没有分段读（`whole-file-read`），预算买不到「少读」。
- **整份读兜底仍留 16MB 上限**，但必须先买得起（预算约束），否则只给诚实的后缀。
- **不新增 `degraded` 词汇**：截断仍走 `complete=false`，只多 `stoppedBy: "budget"` / `budgetBytes` 两个诊断字段。
