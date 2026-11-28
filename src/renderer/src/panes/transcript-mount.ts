/**
 * 挂载预算 (Mount Budget) —— 转录尾部窗口里「这一帧挂哪几条、什么时候补」的唯一决策点。
 *
 * 「打开一个会话」曾经是 app 里最贵的一次点击：`ChatTimeline` 一次把尾部窗口的
 * 60 条消息全部挂上，而每条消息的 Markdown + highlight 实测约 5.6ms（见
 * `scripts/perf-transcript.mjs`），于是一次点击在渲染层留下一个 **349–390ms 的
 * 长任务**（`scripts/diagnose-click-latency.mjs` 实测 4 次；同一路径把挂载条数换成
 * 8 条 → 95ms，这就是本模块存在的因果证据）。
 *
 * 所以「挂多少」不是渲染体的一个常量，而是一份策略，它要同时满足四件事：
 *
 *  - **首帧有界**：点击那一下只付一屏（看得见的那些），不付整个窗口；
 *  - **不让读者看见内容在眼皮底下长出来**：只有读者仍贴底时才继续补，他一上滚
 *    就停（在视口上方插行会顶走他正在读的东西 —— 这个文件所在的窗口方案已经因为
 *    估算行高翻过两次车，见 ChatPane 里的窗口注释）；
 *  - **首屏填充量是滚动可见性的契约**：自动补足以 `AUTO_CEILING` 为终点，而不是
 *    无限往回补；已经展开到更宽时也不许被缩回去。它**不是「窗口大小」**：一次打开
 *    的窗口现在是文件路读到的那一页（≤400 条），所以「剩下的怎么看到」是读者上滚
 *    或折叠条的 `REVEAL_STEP`，不是自动增长。**唯一的另一个例外**是读者上滚
 *    期间新来的消息：视口（`transcript-viewport.ts` 的 `mountFor`）会把它们吸收进
 *    窗口（挂载数跟着总量长）—— 否则窗口滑动会把读者读的那一行从他上方抽走
 *    （V7，2026-10-16）。
 *  - **换会话就是换转录**：新的快照从一屏重新开始（否则每次切会话都要再付一次
 *    整个窗口的代价），但**同一条转录的尾部刷新**（store 保留已挂行身份的那条路）
 *    必须保住读者已经展开的宽度。
 *
 * 纯函数 + 单测（`__tests__/transcript-mount.test.ts`）。挂载条数只是转录视口
 * （`transcript-viewport.ts`）的状态之一：**什么时候**问它要下一步由视口决定，
 * 「挂多少」由这里决定。
 */

/** 首帧挂载条数：一屏左右，实测 ≈95ms。 */
export const INITIAL_MOUNT = 10;

/**
 * 一个空闲切片最多补几条。由实测的 5.6ms/条反推：2 条 ≈ 11ms，仍在一帧预算内
 * （6 条会是 ~34ms，等于每补一次掉一帧 —— 那就只是把一次大冻结换成九次小冻结）。
 */
export const GROWTH_CHUNK = 2;

/**
 * 自动补足的终点 —— 读者**贴底**时自动向前铺几条。
 *
 * 它**不是窗口大小**：窗口是「一次打开从文件里读到了多少」（页引擎给的，≤400 条），
 * 这个数只回答「这一趟自动铺到哪」。两者曾经是同一个数（窗口 = `tail: 120`），
 * 于是一个「渲染成本」的常量被当成了「历史有多少」的契约
 * （`docs/diagnosis/2026-11-03-chat-oldest-unreachable.md`）。
 *
 * 它仍是滚动可见性的契约：读者贴底就往回铺，到 60 条停手，剩下的交给 `REVEAL_STEP`。
 * 别随手改大 —— 6 条一片时，每补一次掉一帧，那就只是把一次大冻结换成九次小冻结。
 */
export const AUTO_CEILING = 60;

/** 读者显式「加载更早」一次跨多少条（点击/滚到顶）：这一下是他要的，不受上限约束。 */
export const REVEAL_STEP = 60;

/**
 * 读者等待下一个切片的上限。空闲回调带 timeout：机器一直不空闲时也要往前走，
 * 否则读者会停在「只看到 10 条」的状态上，而那看起来就像消息丢了。
 */
export const IDLE_TIMEOUT_MS = 250;

export interface MountState {
  /** 当前挂了多少条（尾部计数）。 */
  mounted: number;
  /** 还有没补完的（补足期间不显示「更早的消息已折叠」那条，免得数字跳）。 */
  growing: boolean;
}

export interface MountInput {
  /** store 里现在有多少条消息。 */
  total: number;
  /** 读者贴底（与 live follow 用的是同一个 stickiness）。 */
  atBottom: boolean;
  /** 读者显式要求更早的消息（点击折叠条 / 滚到顶）。 */
  requested: boolean;
  /** 这次快照是否延续了预算所针对的那条转录（尾部刷新 → true）。 */
  sameTranscript: boolean;
}

/** 一条新转录的起点：一屏，剩下的留给空闲切片。 */
export function initialMount(total: number): MountState {
  const messages = count(total);
  const mounted = Math.min(INITIAL_MOUNT, messages);
  return { mounted, growing: mounted < messages };
}

/**
 * 尾部窗口的起点下标 —— 挂载条数到 `slice` 的唯一转换点。
 *
 * 这一个函数是有来由的：`mounted === 0` 曾经写成 `slice(-mounted)`，而
 * `slice(-0)` 就是 `slice(0)` —— **挂载零条变成了挂载全部**。实测：一条 355 条的
 * 转录在快照落地的那一帧提交了全部 355 行，单次阻塞 1773ms，然后才被预算裁回 10 条。
 * 所以「零就是零」必须由模块保证，不能留给每个调用方自己算负数。
 */
export function windowStart(total: number, mounted: number): number {
  const messages = count(total);
  const shown = Math.min(Math.max(0, count(mounted)), messages);
  return messages - shown;
}

/**
 * 把挂载条数夹到真实区间：**上界是真实条数，下界是「一屏」**（装得下的话）。
 *
 * 上界：store 会变小（clear / fork / 树导航 / 尾部刷新），不夹的话 `windowStart` 会把整个
 * 数组当作已挂载，而 `growing` 还在说谎。
 *
 * 下界：**已经在挂的行不许因为新行到来而被挤出窗口**。窗口是尾部锚定的（`total - mounted`），
 * 所以条数固定时每来一条新消息，最旧那条就会滑出窗口 —— 对一个只有两三条的会话，读者
 * 刚问完的那句话会当场消失（真机实测：流式期间 `roles` 从 `["user"]` 变成 `["assistant"]`，
 * 用户气泡没了）。旧的 `slice(-60)` 不会这样，因为切片长度大于总条数时它从头开始取。
 * 所以这里保证「至少一屏」：转录比一屏短时，窗口跟着总条数走；比一屏长时，窗口照旧
 * 按预算滑动（那才是尾部窗口该有的行为）。
 *
 * 刻意不做的事：**不生长**。多挂行只发生在显式的空闲切片上（`nextMount`），
 * 内容变化自己最多补到「一屏」这个下限。
 */
export function clampMount(state: MountState, total: number): MountState {
  const messages = count(total);
  const floor = Math.min(messages, INITIAL_MOUNT);
  const mounted = Math.min(Math.max(Math.max(0, state.mounted), floor), messages);
  const growing = state.growing && mounted < messages;
  // 身份稳定：什么也没变时把同一个对象还回去，pane 侧的依赖比较就不会白重渲染。
  if (mounted === state.mounted && growing === state.growing) return state;
  return { mounted, growing };
}

/**
 * 走一步。返回的 `mounted` 就是这一帧该挂的条数 —— 调用方只把它交给 `slice(-mounted)`，
 * 不需要自己算增量。
 */
export function nextMount(state: MountState, input: MountInput): MountState {
  const total = count(input.total);
  // 换转录：这一步就是重置。放在最前面，因为它优先于「读者在哪」。
  if (!input.sameTranscript) return initialMount(total);
  // store 会变小（clear / fork / 树导航）：先夹回真实条数，否则 slice(-mounted) 会把
  // 整个数组当作「已挂载」而 growing 却还是 true。
  const mounted = Math.min(Math.max(0, state.mounted), total);
  if (mounted >= total) return { mounted, growing: false };
  // 自动补足的终点：上限，或读者已经展开到的宽度（展开过就不许被缩回去）。
  const autoTarget = Math.min(total, Math.max(AUTO_CEILING, mounted));
  if (input.requested) {
    // 显式请求不看 atBottom：他正在往上读，那正是他要的更早内容，而调用方会用
    // revealAnchor 把视口钉回原处。
    const next = Math.min(total, mounted + REVEAL_STEP);
    return { mounted: next, growing: next < autoTarget };
  }
  // 读者上滚了：停。在视口上方插行会顶走他正在读的位置。
  if (!input.atBottom) return { mounted, growing: false };
  const next = Math.min(autoTarget, mounted + GROWTH_CHUNK);
  return { mounted: next, growing: next < autoTarget };
}

function count(n: number): number {
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}
