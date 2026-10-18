# 2026-10-16 — 「明明只有 24%，怎么还会自动中断和压缩」：图片 base64 被当成文本计价

用户原话（远端标签 `rpc-2` → `crscu@192.168.10.49`，模型 `deepseek/deepseek-flash`）：

> 怎么还会出现「模型错误：This operation was aborted / 正在压缩上下文（compaction）…已 11s /
> 手动触发，上下文约 247k tokens：pi 正在调用模型把早期对话总结成摘要」，压缩完还显示
> 「Compaction failed: Nothing to compact (session too small)」。
> 明明只有 24%，怎么触动自动中断和压缩的，用户体验感很差。

一句话结论：**24% 是真的，压缩是假的。** 触发它的是上下文守卫的估算器把两张 4K 截图的
base64 当成普通文本按 0.25 token/字符 计价（177 万「token」 vs 真实 255k），而触发判定
只用这个估算、不看 pi 自己的诚实占用（那 255k 当时就打印在同一行日志里）。中断则是
`ctx.compact()` 走 pi 的手动入口时**先 abort 掉正在跑的回合**，标签「手动触发」是 pi 对
「扩展调 compact」的固定文案。四层缺陷叠在一起，才成了用户看到的那一段。

## 一、取证回路（三方可对账）

不必猜，三条独立记录都指向同一个时刻：

| 来源 | 位置 | 关键行 |
|---|---|---|
| app 日志 | `%APPDATA%/pipi/pipi-debug.log` | `06:42:42.766 [compaction] start tab=rpc-2 reason=manual … contextTokens=247114` → `06:43:13.072 end before=255456 after=30617 ok` → `06:43:56.432 start contextTokens=255456` → `06:43:56.433 end failed error=Compaction failed: Nothing to compact (session too small)` |
| 守卫决策日志 | `49:~/.pi/agent/context-guard.log` | 见下表（每次请求的 est/图片数、每次回合结束的判定） |
| 会话文件 | `49:…/sessions/--data-liuchang-CRSCU…/2026-10-12T03-27-42-441Z_*.jsonl` | 第 2050 行 2,829,984 字符、第 2052 行 4,251,384 字符的 `type:"image"` 工具结果；两条 `stopReason:"error" errorMessage:"This operation was aborted"`（06:42:41.461 / 06:43:56.120） |

守卫日志（远端，UTC）逐行：

```
06:42:03 payload … est=914640  pessimistic=1051836 room=-560635  field=max_tokens requested=128000 next=20971
06:42:19 payload … est=1977824 pessimistic=2274498 room=-1744582 floor=20971      next=20971
06:42:40 guard piTokens=255456 lastPayloadPessimistic=2274498 calibrated=1443726 bias=0.63 trigger≈866216 window=1048576 → 压缩
06:42:41 会话：assistant error 'This operation was aborted'
06:42:42 compaction_start reason=manual        ← 界面写「手动触发」
06:43:13 compaction_end before=255456 after=30617（成功，白压）
06:43:55 guard piTokens=40849 lastPayloadPessimistic=2075174 calibrated=1013844 bias=0.49 trigger≈866216 → 压缩
06:43:56 会话：assistant error 'This operation was aborted'；compaction_end failed: Nothing to compact
```

## 二、归因：算术闭合

会话文件里那两条巨型条目就是根因，**逐字节能算回来**：

| 时间 | 类型 | `data`（base64 字符数） |
|---|---|---|
| 06:42:02 | `read` → image/png（4K 截图） | 2,829,984 |
| 06:42:17 | `read` → image/png（4K 截图） | 4,251,384 |

```
(2,829,984 + 4,251,384) / 4 + 206,805(文本部分) = 1,977,824   ← 与日志 est=1977824 完全一致
× 1.15（ESTIMATE_SLACK）                        = 2,274,498   ← 与日志 pessimistic 一致
2,274,498 × 0.635（当时学到的 bias）             = 1,443,726 ≥ 866,216（触发线）→ 压缩
```

而同一行日志里的 `piTokens=255,456` 就是真实上下文（24%）；会话文件里 pi 自己算的
`tokensBefore=255,456` 与之一致，上游实报 prompt 也是 247k–250k —— **也就是这次请求里图片
几乎没有花掉 token**（网关对纯文本模型不吃图），只有守卫自己在给它计 177 万。

四条链各自独立成立：

1. **触发线被打穿（本次抱怨的主症状）**：`calibrated` 走的是「估算 × 校准系数」，而校准系数
   是**每模型一个标量**的 EWMA（α=0.25）。图片回合的 `raw = 实报/估算 ≈ 0.11–0.24`、纯文本回合
   ≈1.0，标量追不上这种跳变，卡在 0.635 → 24% 就压。
2. **压完立刻又压**：压缩只摘掉了会话历史，两张图还在保留尾段里 → 下一次请求 `pessimistic` 仍是
   207 万 → `1,013,844 ≥ 866,216` 又压一次；此时真实上下文已 40,849，pi 的 `prepareCompaction`
   找不到可摘内容 → `Nothing to compact (session too small)`。
3. **「This operation was aborted」**：守卫调的 `ctx.compact()` 走 pi 的 `session.compact()`
   手动入口，而它开头就是 `await this.abort()`（pi 源码注释：「Aborts the current agent
   operation first」）→ 正在跑的回合被杀，落一条 error 形状的 assistant。守卫的 `turn_end`
   那条路径**没有** `ctx.isIdle()` 检查（`agent_end` 有），所以它能压在一次活回合中间。
4. **「手动触发」标签**：pi 对「用户 /compact」与「扩展调 `ctx.compact()`」用**同一个入口**
   （`reason: "manual"`），我们的界面把 `manual` 直接翻成「手动触发」。
   顺带一个次要伤害：`room` 长期为负 → `max_tokens` 被夹到地板 20,971，这几轮回答一直被压短。

## 三、修法（四层，缺一层这条链就还在）

| # | 落点 | 改动 |
|---|---|---|
| 1 | `pipi-context-guard.ts` `estimatePayload()` | 请求体估算**文本按文本、图片按图片**：走 `JSON.stringify` 的 replacer（`this` 是持有该值的对象，所以看得见兄弟字段的 `mimeType`/`media_type`），图片数据换成占位符并按 `IMAGE_TOKENS = 1,200` 计价（= pi 自己的 `ESTIMATED_IMAGE_CHARS 4800 / 4`，两套数从此能对账）。覆盖 pi 内容块 / Anthropic / OpenAI `data:` URL / Gemini `inlineData` 四种形状；没有 mime 兄弟字段的长 base64 **不享受图片价**（宁保守，不把可能的文本算漏）。 |
| 2 | 同上 `maybeCompact()` | 触发要**双信号**：`byEstimate`（估算口径）与 `byHonest = max(usage.tokens, piTokens) >= trigger`（诚实口径）都越线才压。于是「估算虚高」类假阳性不可能再单凭估算触发——那次 `piTokens=255,456 < 866,216` 就已经把它挡住了。 |
| 3 | 同上 `maybeCompact()` 首行 | `if (!ctx.isIdle()) return;` —— 宁可晚一点压，也不 abort 正在跑的回答。`turn_end` 早到就让给 `agent_end`。 |
| 4 | `chatStore.ts` / `ChatPane.tsx` | ① 只有 app 自己发过 `/compact`（`manualCompactPendingAt`，15s 自过期）才显示「手动触发」，否则「自动（上下文守卫）」；② `Nothing to compact` / `Already compacted` 降级成普通提示（时间线一条可「知道了」消掉的通知条，带当时上下文大小），**不再当红字模型错误**；真正的压缩失败照旧红字。 |

调试日志同时加了 `images=` 字段：事故里最先要回答的问题就是「这次请求到底带图了没有」。

## 四、复验

- 单测/运行时回归（全部新增，改前必失败）：
  `context-guard-extension.test.ts` 新增 5 例纯函数（四种 wire 形状的图片都不按字符计、普通长文本照旧、
  无 mime 的长 base64 不享受图片价）+ 3 例源码级契约（图片计价、双信号、`isIdle`）；
  `context-guard-runtime.test.ts` 新增 4 例**真 handler** 回归：图片把估算吹起来但诚实口径只有 24% → 不压缩；
  诚实口径越线 → 压；agent 非空闲 → 绝不压；图片估算不按 base64 计。
  `chatStore.test.ts` 新增 5 例（守卫触发不叫手动、过期标记不误认、两条空压缩降级、真失败照旧红字）。
- 全量：`npx vitest run` **1782 passed | 19 skipped**；`npm run typecheck` 干净。
- **尚未真机复验**（`docs/invariants.md`：远端路径只能靠真机使用验证）。一条命令可复现本页的归因与修后行为：
  重新构建 app（扩展随 `extension-sync` 推到 49）→ 在同一个会话里发一句话（两张图仍在上下文里）→
  `ssh crscu@192.168.10.49 "tail -5 ~/.pi/agent/context-guard.log"`。
  期望：`payload … est≈20 万 images=2`、`guard … honest≈25 万 … byEstimate/ byHonest → 放行`。

## 五、诚实的边界

- **图片计价是有意低估的方向**：若某个网关真把 base64 当文本计价，`IMAGE_TOKENS` 会低估 →
  夹取不再保证不 400。兜底是 `clampPromptEstimate` 的校准系数与 `CLAMP_SAFETY`（上游实报一旦偏高就会把
  系数抬起来）以及 `updateBias` 那条「估算校准假设被打破」的留痕——这条取舍写在常量注释里。
- **校准系数仍是每模型一个标量**，所以「一次请求里文本/图片比例剧变」仍会让它来回晃。这次靠双信号
  把「晃动的估算」从**触发**里摘出去（它只再影响输出预算的松紧），但没消除晃动本身。
- **双信号的语义代价**：诚实口径用的是 pi 的 usage/投影，若某上游**低报** usage，守卫会压得更晚。
  这比按虚高估算早压安全（早压是用户能看见的伤害），但值得记住这是刻意的偏向。
- 「空压缩」的降级只覆盖 pi 的两句固定文案；其他 extension 自己调 `ctx.compact()` 也会被标成
  「自动（上下文守卫）」（我们的分发里只有守卫会这么做）。
