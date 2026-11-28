# 2026-11-04 · 会话索引：从「每 4s 整份重解析」到「只读新追加的那一段」

这条不是某个点击变慢，而是**一条常开的账**：SessionIndex 每 4s 轮询一次活动会话目录，
改前只要文件的 mtime/size 变了就 `readFile(整份)` + `parseSessionTextAsync(整份)`。正在跑的
会话文件**每 4s 变一次**，所以这条账在整段对话里持续生效，而且随会话长度线性增长。

## 一、修前（实测，本机真会话）

| 文件 | 大小 | 消息 | 一次轮询 |
|---|---|---|---|
| `--D--crscu-AI_Empowerment_Center-龙门吊-…--` | 13.1MB | 2455 | **98.5ms**（101.5 / 98.5 / 95.0 三轮） |
| 同一台机 63MB 会话（按 8.2ms/MB 折算） | 63MB | ~ | **~470ms** |

8.2ms/MB 的构成（`/tmp` 实跑，同一文件）：`readFileSync` 6.4ms、`toString+split` 64.8ms、
逐行 `JSON.parse` 41.7ms（13.8MB 口径）。也就是说代价里**大头是「为拿一行新事实而重新解码+解析
整个文件」**，不是磁盘。

后果不在某一次点击上，而在别处：这段时间占着主进程的事件循环（协作式切片只是把它摊开，
不是消失），而主进程同时服务终端流、全部 IPC、文件读写。会话越长，整机越「钝」。

## 二、改法

会话 JSONL 是 **append-only**：新事实只在新追加的那几行里。所以把「解析」从「一次算一个文件的
结论」改成「一台可以继续喂的状态机」：

```
SessionParse { firstMessage, messageCount, name, sessionId,
               consumedBytes, pending, decoder, broken }
createSessionParse()            → 空状态
feedSessionBytes(state, chunk)  → 流式解码 + 消费所有完整的行，半行留 pending
sessionParseEntry(state, path)  → 与整份解析同一份 entry 形状
```

- `SessionIndex.refresh` 只 `open` + 定点读 `[consumedBytes, size)`；文件没变就复用 entry（原本就有）。
- **整份读与增量读走同一台状态机**（`parseSessionText` / `parseSessionTextAsync` 也改成它的两个入口），
  所以不存在「两个解析器各自漂移」这种最坏的形态。
- 三条兜底必须整份重来：没有状态（新文件）、`size < consumedBytes`（截断/替换）、`broken`
  （单行超过 8MB —— 那不是我们认识的会话文件，不把内存押在「等换行」上）。
- 状态按文件路径存，随目录快照 prune（换项目/删会话不会让这张表无限长）。

两处容易错、都有专门的测试：

1. **块边界切在多字节字符中间**：逐块 `toString()` 会把中文字符切成乱码，而 `name` /
   `firstMessage` 正是侧栏上显示的那两个字段 → 必须用流式 `TextDecoder`（`{stream:true}`）。
2. **块边界切在一行中间**：半行必须留在 `pending`，绝不能当一行解析（半行 `JSON.parse` 必失败，
   丢的那条消息就再也不会被计入）。

## 三、修后（同一台机、同一个文件）

```
BEFORE(whole poll)  median=98.5ms   runs=101.5/98.5/95.0
AFTER (first index) 68.7ms          ← 一次性：第一次看到这个文件仍要从头读（1MB 一块、协作让出）
AFTER (poll delta 1104B) median=0.2ms  runs=0.30/0.15/0.17   readPerPoll=1116B
RATIO 580x
```

63MB 会话按同一比例：**~470ms/4s → ~0.2ms/4s**。首次索引的 68.7ms 也比改前的 98.5ms 低
（少了 `toString` + `split` 两份整文件拷贝），但这不是重点 —— 重点是**第 2 次之后的每一次轮询
都不再与文件长度有关**。

## 四、权威性：这不是「窗口读者」

2026-10-20 的事故是「改名 = 追加 `session_info`，而有界窗口读者看不到离 EOF 3.7MB 的那条」。
增量读者不属于那一类：它读过这个文件的**每一个字节**、按顺序读过一次，只是分多次读完。
守住的两条：

- `session-parse-incremental.test.ts` 的**差分**用例：同一份内容按 1 字节 / 7 字节 / 混合块喂进去，
  结果必须与整份解析**逐字段相等**。
- 「远距离改名」用例：4000 条消息之后仍能读到文件头的 `session_info`。

`docs/invariants.md` 里那条硬规则的口径同步改了：从「（整文件解析）」改成
「（整文件权威解析：整份读或逐字节追加解析，两者都读完、按顺序读一次；不是窗口）」。

## 五、已知边界（不是已修）

- **等长改写**仍是已知洞：mtime 与 size 都不变时索引根本不会去看它（改前也一样；ADR 0016 把同一个洞记在树尾页缓存上）。
- **最后一行没有换行**时，增量读者会把它留在 `pending`、下一次轮询才计入。对「写了一半」的文件
  这是**正确**的（改前会把半行解析失败后丢掉，但下一次整份重读会补上）；pi 自己总是写换行。
- `parseSessionTextAsync` 仍是**按需**整份读的入口（标题提供者、非轮询路径用它），没有改成增量 ——
  那些调用点一次只读一个文件、不是每 4s。
