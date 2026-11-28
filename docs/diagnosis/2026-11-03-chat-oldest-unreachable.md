# 诊断 2026-11-03 · 长会话里聊天向上滚不到「最开始」

用户现象：会话一长，聊天视图往上滚，滚到某个位置就停住了 —— 看不到这次对话的第一条。
**结论：现象成立。** 对远端 / WSL 会话，聊天里**永远只有这次上下文最后 120 条消息**
（渲染层每次只请求 `tail: 120`），视口把 store 里这 120 行全挂上之后，手指继续滚就是零反应，
折叠条也同时消失 —— 界面既没内容也没提示，看起来像「会话就是从这儿开始的」。

**这不是滚动 / 视口 / 挂载预算的问题**（那三个都被排除，见 §四），是「读多少」的那一层把历史切掉了。

## 一、反馈环：一条会话文件跑完整条链路

两个半边都在单测里（`npx vitest run` 即可，毫秒级、确定性、无需真机）：

| 半边 | 文件 | 钉住的事实 |
| --- | --- | --- |
| 主进程读完切尾巴 | `src/main/__tests__/transcript-tail.test.ts` →「聊天的历史长度（`tail` 缺省 = 整个窗口）」 | 300 条的会话：不切是全 300 条，**切了只有最后 120 条**，而 `total` 仍报 300；900 条的会话：页引擎走一页（400 条）就停，即使不切也只到 400 |
| 渲染层往上翻 | `src/renderer/src/panes/__tests__/transcript-reach.test.ts` | 给 300 行能一路翻到第 0 条（视口无责）；给 120 行也能翻到第 0 行 —— 然后 `读者上滚` 原样返回入参状态 |

两侧相乘就是用户的数：**300 条的会话，最旧只能看到第 181 条；900 条的最旧到第 781 条。**
症状那条在渲染层测试里用 `it.fails` 表达（今天必然失败 ⇒ 套件是绿的；哪天历史真放开了，
它会以「passed unexpectedly」变红，那一刻改成 `it` 就是回归测试）。

## 二、机制：切点在 `tail`，而 store 里的条数就是视口的天花板

1. `ChatPane.tsx:1041` —— 全仓库**唯一**一处请求历史：
   `transcriptFromFile(tabId, { tail: TRANSCRIPT_WINDOW_MESSAGES })`，而
   `TRANSCRIPT_WINDOW_MESSAGES = 120`（`shared/transcript.ts:71`）。它从来不涨。
2. `transcript-from-file.ts` 的 `resolveTranscriptAttempt` 按请求切：`messages.slice(-tail)`
   （`tail` 是渲染层说「我要这么多」）。`total` 仍报全量（`win.complete ? messages.length : max(…, expected)`）。
3. `chatStore.initMessages` 拿 `total` 只做一件事：`keepCount = total - messages.length`
   用来**保留已经在屏上的旧行**（`chatStore.ts:920`）。冷开时 `previous` 是空数组，
   于是 `kept = []` —— **`total` 知道了也补不上来**，store 里就 120 行。
4. 视口的「加载更早」只在 store 里翻：`请求更早 / 读者上滚` →
   `transcript-mount.ts` 的 `nextMount` +`REVEAL_STEP`（60），上界是 `total`（这里 = 120）。
   `600` 行的那半边根本不存在，所以翻到头之后就是终点。
5. 折叠条 `hiddenCount = messages.length - visibleMessages.length`（`ChatPane.tsx:442`）——
   分母是 **store 的条数**，不是会话的条数。120 行全挂上时 `hiddenCount === 0`，那条
   「更早的消息已折叠（还有 N 条）」当场消失：读者得不到「上面还有」的任何信号。

**第二个天花板**（比 120 高，现在被 120 盖着）：页引擎往回翻到「≥120 条」就停，
一页 `PAGE_BUDGET.maxEntries = 400`（`shared/session-page.ts:65`）。所以就算把 `tail` 放开，
>400 条的会话也只到最近一页的页首 —— `TranscriptWindow.oldestCursor` 记着更好的位置，
但今天**没有任何人读它**（GLOSSARY「会话页」：`the transcript does not page backwards today`）。

## 三、真机数据：这不是理论损失

`src/main/__tests__/transcript-tail-real-sessions.test.ts` 在本机三份最大的会话上跑过
（`npx vitest run src/main/__tests__/transcript-tail-real-sessions.test.ts --reporter=verbose`）：

```
597 条 13.1MB  window 解析出 358 条 complete=false → 聊天 120 条 → 最旧能翻到第 478 条
 99 条 10.5MB  window 解析出  99 条 complete=true  → 全在里面（上下文本来就短）
281 条  8.1MB  window 解析出 281 条 complete=true  → 聊天 120 条 → 最旧能翻到第 162 条
```

第二行是最刺眼的一例：**整份上下文已经在主进程手里了**（`complete=true`），
聊天还是丢掉其中 161 条 —— 那 120 条纯粹是渲染层那句请求，与读取代价（ADR 0012 要解决的东西）
已经没有关系：页引擎早就不读全文件了。

## 四、排除掉的三个候选（都做过预测，都被证伪）

| 候选 | 预测 | 结果 |
| --- | --- | --- |
| 挂载预算卡住了（`AUTO_CEILING` / `REVEAL_STEP`） | 若成立，给 300 行也翻不到第 0 条 | ✗ 给 300 行翻到 300（`transcript-reach.test.ts`） |
| 「滚到顶部」的手势没被识别（`REVEAL_AT_TOP_PX` / 锚点锁） | 若成立，滚到顶不触发 `请求更早` | ✗ 触发并且一直有效，直到 store 见底 |
| 页面把 120 条全挂上之前就停了（首帧 10 条后不长） | 若成立，`mounted < total` 就停 | ✗ `mounted === total`，预算工作正常 |

剩下唯一能解释现象的是「store 里本来就只有 120 条」，而这由 §二 的第 1–2 步决定。

**本机不受影响**：`session:transcript-from-file` 对本地标签直接回 `{ok:false, reason:"local tab"}`
（`main/index.ts:2820`），本地会话走 RPC `get_messages`，拿到的是 pi 上下文的全部消息 —— 不切。
所以「滚不到最开始」是**远端 / WSL 会话专属**（也正是本产品的主场）。本机若压缩过，
更早的消息确实不在 pi 的上下文里（`上下文摘要` 行替代了它们），那是 pi 的语义，不是我们切掉的。

## 五、修法选项（未实施）

1. **放开 `tail`**：按 `total` 请求（或在滚动到头时请求更大的一段）。代价是首屏 payload 变大
   （IPC + store 内存；**挂载仍受预算保护**，不影响首屏长任务）—— 只解决 ≤400 条的会话
   （本机 281 条那份立刻到顶），>400 条仍被页走读挡在 §二 的第二个天花板。
2. **真接「加载更早」**：`oldestCursor` + `pages.before(path, cursor, budget)` 已具备，
   IPC 缺一个「更早一页」的请求形状；视口的 `reveal.anchor`（高度差补偿）正是为这种前插准备的。
   远端单页读实测 ≈1–3s（3MB 尾页 2.7s）——要在折叠条上给出进行态，且不能打断贴底跟随。
3. **先把话说明白**（最便宜）：`total > messages.length` 时把折叠条改成
   「会话共 N 条，本次显示最后 120 条」，别让「滚不动了」被读成「会话开始了」。
   今天 `total` 已经在渲染层手上，只是被丢进 `keepCount` 之后没人再用。
4. **判定为设计边界**：写进 GLOSSARY / ADR（`tail=120` 是「一次打开读多少」的契约），
   接受远端长会话看不到早期历史，界面按 3 说清楚即可。

## 六、复跑

```
npx vitest run src/main/__tests__/transcript-tail.test.ts \
                src/renderer/src/panes/__tests__/transcript-reach.test.ts
npx vitest run src/main/__tests__/transcript-tail-real-sessions.test.ts --reporter=verbose   # 本机真会话的损失量
```

## 七、已修（同日，选项 1 的极简形态：把那个参数删掉）

诊断完发现最省的做法不是「放开 `tail`」而是**渲染层不再传它**：一次打开的窗口（页引擎读到的那一段）
就是这一次的历史，条数上限这件事只由读取层拥有。

- `ChatPane.tsx`：`transcriptFromFile(tabId, { tail: 120 })` → `transcriptFromFile(tabId)`；
  原来给那个常量写的注释换成了「为什么不再要条数」（指向本文与 ADR 0012 补记）。
- `chatStore.historyTotal`：`total` 不再只喂 `keepCount`，而是存成「会话真实条数」；
  与 `messages.length` 之差 > 0 时，聊天顶部（store 已全部挂上之后）显示
  「这次打开读到最近 N 条（会话共 M 条）— 更早的在会话树里」，点击打开会话树。
  会话树是同一个文件、同一个页引擎、成熟的分段「加载更早」——不在聊天里再长第二套向后翻页。
- `transcript-mount.ts` / GLOSSARY「挂载预算」：`AUTO_CEILING`（60）改口为**首屏自动填充量**，
  不再声称「等于窗口大小」（窗口现在是页，≤400 条）。
- 回归：`transcript-tail.test.ts`「聊天的历史长度（`tail` 缺省 = 整个窗口）」、
  `panes/__tests__/transcript-reach.test.ts`（原来那条 `it.fails` 翻成了正的 `it`）、
  `chatStore.test.ts`「历史累计条数」。

**效果**：窗口覆盖整个上下文的会话（今天 ≤400 条）可以一路翻到第一条；>400 条的会话仍停在
窗口页首，但界面现在**说出来**了（不再让「滚不动了」冒充「会话开始了」）。
**残余**：那 >400 条要真能在聊天里读到，只能做向后翻页（`oldestCursor` + `pages.before`），
本文 §五 选项 2，未做。
