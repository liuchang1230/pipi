# ADR 0024：失败中心记的是「没被救回来的失败」，不是「尝试过的失败」

Status: **accepted**（2026-10-19）。修 2026-10-17「回合失败留痕」留下的一个语义错误：那条记录是**在 pi 的重试决定之前**写下的，所以它可能是一句已经被 pi 自己推翻的话。

## 动机

用户 2026-10-19 报告失败中心出现一条解释不了的失败：

```
本轮没有完成（模型/上游错误）
Request timed out.
网络或服务器响应慢。可稍后重试；若总是超时，检查该服务器上的 pi 是否在正常运行。
```

「明明没啥问题」——三个来源各不相同：

| 行 | 来源 |
|---|---|
| `本轮没有完成（模型/上游错误）` | 我们自己的标题（`stores/chatStore.ts` 的 `reportTurnFailure`） |
| `Request timed out.` | **pi 传上来的** provider 错误：pi 把 `retry.provider.timeoutMs ?? httpIdleTimeoutMs`（默认 300000ms）当 OpenAI SDK 的 `timeout` 传进去，而该 SDK 的计时器在**拿到响应头**后就清了（`openai/src/client.ts` 的 `fetchWithTimeout`）——即「5 分钟内没等到首字节」 |
| `检查该服务器上的 pi 是否在正常运行` | 我们自己的：`shared/outcome.ts` 的 `classifyError` 按 `timed out` 关键字落成 `timeout`，套 `HINTS.timeout`。那句建议是写给 SSH/SFTP 操作的，套在模型错误上指错了对象 |

真正的错在时序。pi 的 agent loop 对每条终态 assistant 消息都发 `message_end`，**之后**才在 `_handlePostAgentRun` 里决定要不要重试；可重试时它会 `auto_retry_start`、把失败尝试从上下文里省略（`_omitRecoveryAttempt`）并重新起一次 run。于是：

1. 第 1 次请求超时 → `message_end`（`stopReason:"error"` + `errorMessage:"Request timed out."`）→ 我们**立刻**写了一条「本轮没有完成」；
2. `auto_retry_start` → 第 2 次成功 → 新的 `message_end` 把红色横幅清掉；
3. 失败中心那条**没人清**（全仓只有 `report()`，没有撤销）。

结果：回合正常答完，失败中心却永久留着一句「本轮没有完成」。2026-10-19 的日志佐证这段链路里确实有 47 分钟的回合（14:43 发 prompt、15:30 settled），而 `auto_retry_*` 一个字段都没落库——**当时连分辨都做不到**。

## 决策

1. **记录可撤回。** `reportTurnFailure` 返回记录 id，`message_end` 把它存进 `ChatTabState.turnFailureId`。
2. **只有 `auto_retry_end success:true` 撤回**（`useFailureStore.dismiss`）：那意味着这一轮其实答完了。`success:false`（重试耗尽）、`"Retry cancelled"`、以及根本没走重试的失败（401 之类不可重试）都**必须留下**——那些才是真的没完成。
3. **撤回凭据的生命周期挂在「用户提交新提示」上，不挂在 `agent_start` 上。** pi 每重试一次就重新 `agent_start`（`runAgentLoop` 的 `emit({type:"agent_start"})`），所以 `agent_start` 处清空凭据会把刚要挣到的撤回直接扔掉。`sendPrompt` 的非 steer 分支（`turnSeq + 1`）才是「上一轮的重试生命期到此结束」的诚实边界。

## 后果

- 「本轮没有完成」现在只在真没完成时出现。代价：重试窗口内（默认 2s 起指数退避）那条记录会短暂出现在失败中心，撤回后就没了——可以接受，比永久留一条假失败好。
- 回归测试（`stores/__tests__/chatStore.test.ts`）：重试成功 → 失败中心为空（中间夹一条重试引发的 `agent_start`，守住第 3 条决策）；重试耗尽 → 记录留着、`cause` 原样。全套 1896 passed。
- **仍未改（明知）**：`Request timed out.` 这类模型错误依旧套用 `HINTS.timeout` 那句「检查该服务器上的 pi 是否在正常运行」。失败中心现在至少不会在回合成功时报它，但真失败时指向的仍是错的对象；要改就得给模型/上游错误单独一句建议（换个 `ErrCode` 或让调用方传 `hint`），那是另一次决策。
- 判断真假的依据仍然只有控件上的痕迹：`auto_retry_*` 未写进 `pipi-debug.log`，事后仍无法从日志复原「重试了几次、第几次成功」。这条留给下一次真机复现时再补。
