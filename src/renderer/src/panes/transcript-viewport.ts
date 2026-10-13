/**
 * 转录视口（Transcript Viewport）—— 「读者在哪、上面挂几行、什么时候读布局」的唯一决策点。
 *
 * ## 为什么需要一个 module
 *
 * 这个不变量以前散在 `ChatPane` 的 **6 个 ref + 4 个 effect + 9 处读写布局/滚动** 里，
 * 而仓库自己的注释记着它出过的事：
 *
 *  - 估算行高的双向窗口失败 ×2（「滚着滚着就空白了」/「滚不动了」）；
 *  - 「每次打开会话都要自己往下滚」（欠一次跳）；
 *  - 陈旧的 stickiness「yanked the viewport back to the bottom」（`ChatPane.tsx:778`）；
 *  - 行在布局 pass 之后才长高 →「停在稍偏上」；
 *  - `slice(-0)` 把「挂 0 条」变成「挂全部」（一帧提交 355 行，单次阻塞 1773ms）；
 *  - 跳底那次强制布局吃掉 840ms（布局读散在两个 effect 里，没有 owner）。
 *
 * 四条规则各自有 module 与测试，**它们的组合没有** —— 而上面六次事故全部发生在组合里
 * （顺序、谁先读、读的是不是刚写的值）。这个 module 就是那个组合。
 *
 * ## interface（调用方只需知道这些）
 *
 * 状态（一个对象，pane 持一个 ref）：
 *   欠跳 · 锚点锁 · 挂载预算 · 转录身份 · 补钉在飞
 *   —— **没有「读者位置」字段**：它在每次需要时向 adapter 测。
 *
 * 事件（pane 派发）：`提交` · `请求更早` · `空闲切片到点` · `补钉到点` · `解锁已到`
 * 转移：`step(状态, 事件, adapter) → { 状态, 效果 }`，纯转移（I/O 只经 adapter）
 * 效果（pane 执行）：`请求补钉` / `请求解锁` —— 都是「过一帧再把这个事件派回来」
 *
 * ## 契约（测试钉住，改这些要改测试）
 *
 *  1. **每次事件至多一次布局读**（只有 `adapter.measure()` 会读；它返回的是数字快照，
 *     之后的 `m.scrollHeight` 是数字，不再碰 DOM）。做不到任何事的事件读 **0** 次。
 *  2. **跳底那一拍的补钉是计划里显式的第二次读**：`补钉到点` 会再测一次并重钉。
 *     这不是多余 —— 行可能在布局 pass 之后才长高（图片解码、懒形状块落定），
 *     省掉它就会重现「打开会话停在稍偏上」。
 *  3. **读者位置不存** ⇒ 陈旧这一类故障在结构上不可表达。副产品：`onScroll` 无事可做
 *     （今天那 9 处里最热的 1 处直接消失）。
 *  4. **不拥有定时器、不读时钟**：module 只说「还要再来一次」，`rAF` 由 pane 提供
 *     （同 `history-gate.ts` 的「no timers, no DOM」与 `tree-poll-guard.ts` 的注入时钟）。
 *  5. **锚点是高度差补偿**：`top + (scrollHeight - height)`，不假设行高。树那套按行号
 *     还原（`shared/scroll-anchor.ts`）依赖统一行高，聊天用它会重现上面第 1 条。
 *  6. 挂载策略常量（首帧 / 每片 / 上限）属于 `transcript-mount.ts`，这个 module 只负责
 *     **什么时候**问它要下一步。
 *  7. 调用关系：pane 在 layout effect 里派发事件、执行效果；**不要在 React 的 state
 *     updater 里调 `step`** —— 转移会经过 adapter 读写 DOM，而 updater 可能被调用两次。
 *  8. **无变化的转移原样返回入参状态**（身份稳定）。这不是洁癖：pane 的每一次渲染后
 *     都会派发 `提交`，如果没变化也返回新对象，`dispatch → render → dispatch` 就会自激
 *     成死循环。`step` 的全部返回路径都经过 `settled()`，它保证这一点。
 *  9. **「挂哪几行」必须是纯的、且 render 期就能问**（`mountFor`）。视口测量只有在行已经
 *     进了 DOM 之后才有意义，而「这一帧显示多少行」必须与这一帧的 `messages` **同时**就位：
 *     第一版把预算整个放在 effect 里，于是首次提交渲染了一个**空容器** —— 跳底量到的高度
 *     是空的、写了个 0，读者停在顶部、生长按规则停摆（真机实测 `msgs` 卡在 10、折叠条
 *     一直显示）。所以 `mountFor` 是纯函数、render 与 `step` 共用同一份实现，而需要测量的
 *     决策（跳底 / 锚点 / 跟随）留在 effect 里。
 *
 * ## 落地状态（slice ①：先落契约与测试，再换接线）
 *
 *  - 本文件与 `__tests__/transcript-viewport.test.ts` 先落；`ChatPane` **尚未接线**。
 *    `chat-scroll.ts` 已内联进来并删除（它的用例改写成这里的转移用例）；三个 layout
 *    effect 已换成「派发事件 + 执行效果」；`onScrollPosition` 已消失。
 *  - 挂载预算的策略仍住 `transcript-mount.ts`（slice ② 再决定是否内联进来）。
 *
 * ## 「量不出高度」这一态：机器怎么处理，以及它今天为什么够不到
 *
 * 容器量不出高度时（`clientHeight === 0`）欠债被保留、不跳 —— 这是对的（往未布局的盒子上
 * 写 `scrollTop` 是空操作，等于没跳）。真正要写清楚的是它**被清掉**的条件：`hadContent`
 * 问的是「之前有没有一个值得保住的位置」，而直觉上很容易写成「之前有没有消息」——
 * 后者会把「容器还没被量过」当成「读者已经上滚」，于是在不跳的情况下把债清掉。
 *
 * **实测（`scripts/diagnose-click-latency.mjs --bg-load`，3/3 次）：今天够不到这个状态。**
 * 隐藏的标签用的是 `visibility: hidden`（不是 `display: none` —— 注释写着「SSH pty 必须
 * 活着」），布局盒还在：后台加载完的会话量到 `scrollHeight 14137 / scrollTop 13632`（就是
 * 底部），切回去 `distFromBottom 0`。所以它现在是一段**防御性**规则，不是活的缺陷。
 *
 * 什么时候它会变成真的：谁把 `.terminal-pane.hidden` 换成 `display: none`，或者把面板塞进
 * 零高度容器（折叠布局、被 `content-visibility` 跳过）。那时该做的就是这一件事：状态里记
 * 「这条转录是否曾以非零高度量过」，用它当 `hadContent`（而不是 `mounted > 0`）。
 * **不要**在没有可复现场景的情况下先加这个字段 —— 场景在探针里（`--bg-load`），先让它红。
 *
 * 另外记一笔**未决**问题：`oldest` 的对象身份分不清「同一条会话被重新解析」（重试/尾部刷新）
 * 与「换了另一条会话」。两者对「欠跳」的期望相反（前者保住读者的位置，后者应该跳到最新），
 * 今天的规则按前者处理，所以「在旧会话里上滚着、然后切到另一条会话」会停在窗口顶部。
 * 要修它需要一个**跨重新解析仍稳定**的转录身份（比如 `sessionPath`），那是单独一轮。
 *
 * ## 边界（明确不做）
 *
 * 等待态（`chat-transcript-wait.ts`：还没有东西可显示 / 加载失败 / 引导超时）留在外面：
 * 它的输入来自 store 与任务注册表，与视口正交。本 module 只需要知道「快照在途」这一个
 * 事实（`提交` 的 `loaded: false`）。
 */
import { initialMount, clampMount, nextMount, type MountState } from "./transcript-mount";

/**
 * 读者的「贴底」阈值（px）。与历史实现同一个数：两处 60 曾经分别写在 scroll 处理器和
 * rAF 回调里，现在只有一个定义。
 */
export const AT_BOTTOM_SLACK_PX = 60;

/**
 * 滚轮往上滚时的「快到顶了」阈值（px）。它以前写在 `ChatPane` 的 JSX 里
 * （`e.currentTarget.scrollTop < 80`），也就是**在 seam 之外读了一次布局** ——
 * 阈值属于视口，所以搬进来，与 `AT_BOTTOM_SLACK_PX` 并列。
 */
export const REVEAL_AT_TOP_PX = 80;

/** 一次视口测量的**数字快照**（不是活对象：读完即定值，后续字段访问不再碰 DOM）。 */
export interface ViewportMeasurement {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export function isAtBottom(m: ViewportMeasurement): boolean {
  return m.scrollHeight - m.scrollTop - m.clientHeight < AT_BOTTOM_SLACK_PX;
}

/**
 * 视口 adapter —— module 与 DOM 之间的唯一 seam。
 *
 * 两个 adapter：生产（读真 DOM / 写真 scrollTop）与测试（记录器 + 固定值）。
 * 「读了几次、写了几次、顺序如何」因此可断言，而不是靠 profile 事后抓。
 */
export interface ViewportAdapter {
  /** 唯一的布局读入口。返回定值快照。 */
  measure(): ViewportMeasurement;
  /** 唯一的滚动写入口。 */
  setScrollTop(px: number): void;
}

export interface ViewportState {
  /** 欠一次「跳到最新」：快照落地时欠下，真正跳了才还。 */
  jump: { owing: boolean };
  /** 加载更早：捕获的高度/位移（等待下一个「提交」应用）+ 锁到「解锁已到」。 */
  reveal: { anchor: { top: number; height: number } | null; locked: boolean };
  /** 挂载预算（策略与不变量都在 transcript-mount.ts）。 */
  mount: MountState;
  /** 这条预算属于哪条转录：最旧一条消息的身份，只做 `===` 比较。 */
  transcript: unknown;
  /** 已排的补钉：同一帧不重复排（今天的 `scrollFrameRef !== null` 守卫）。 */
  repin: boolean;
}

/**
 * 「欠一次跳到最新」的四条规则（从 `chat-scroll.ts` 搬进来，逻辑未改）。
 *
 * 快照会**整段替换**列表（首次打开、从终端视图切回来、fork/分支导航、`/new`），
 * 落地时读者坐在 `scrollTop = 0`，也就是尾部窗口的**最旧**一行 —— 于是每次打开会话
 * 都要自己往下滚（这就是当年那条反馈）。这里的债就是为它欠的，四条规则是当年踩出来的：
 *
 *  - 只有「本来就没东西可看」或「读者已经在底部」时才花这笔债；
 *  - 快照落在一个已经上滚的读者身上（只有显式重取才够得到：重试 / fork / 导航）时，
 *    债被**清掉而不是花掉** —— 不能偷走他正在读的位置；
 *  - 还没量出高度的面板（`clientHeight === 0`，后台标签 / 切换途中）继续欠着，
 *    等下一次能量的时候再跳（`scrollTop = scrollHeight` 在未布局的盒子上是空操作）；
 *  - 加载在途（`loaded: false`）永远重新欠债：每条路径（挂载 / 重试 / fork / 导航）
 *    都在请求前标记加载，所以它同时也是「刷新一条已加载的转录」重新起债的地方。
 *
 * 已知限制见文件头：`clientHeight === 0` 与「读者上滚」在旧规则里是同一件事，
 * 所以后台加载完的会话会停在这个窗口的顶部（faithful move，本片不改行为）。
 */
export const INITIAL_JUMP_STATE: ViewportState["jump"] = { owing: true };

function nextJumpToNewest(
  state: ViewportState["jump"],
  input: { historyLoaded: boolean; clientHeight: number; hadContent: boolean; atBottom: boolean },
): { state: ViewportState["jump"]; jump: boolean } {
  if (!input.historyLoaded) return { state: { owing: true }, jump: false };
  if (!state.owing) return { state, jump: false };
  if (input.clientHeight <= 0) return { state, jump: false };
  // 债两清：要么跳到最新，要么明确把上滚的读者留在原地。
  return { state: { owing: false }, jump: !(input.hadContent && !input.atBottom) };
}

export function initialViewportState(): ViewportState {
  return {
    jump: INITIAL_JUMP_STATE,
    reveal: { anchor: null, locked: false },
    mount: initialMount(0),
    transcript: undefined,
    repin: false,
  };
}

export type ViewportEvent =
  /** 一帧提交完成：pane 在 layout effect 里带上此刻的事实。 */
  | { type: "提交"; total: number; oldest: unknown; loaded: boolean; streaming: boolean }
  /** 读者要更早的消息（点折叠条）。 */
  | { type: "请求更早"; total: number }
  /** 滚轮/触摸板往上滚了一次（阈值由视口判断，JSX 不做布局读）。 */
  | { type: "读者上滚"; total: number }
  /** 空闲切片到点（pane 的 requestIdleCallback 回调）。 */
  | { type: "空闲切片到点"; total: number }
  /** 跳底补钉那一帧到了（pane 的 rAF 回调）。 */
  | { type: "补钉到点" }
  /** 锚点还原之后的那一帧到了（pane 的 rAF 回调）。 */
  | { type: "解锁已到" };

/**
 * 这一帧该挂几行 —— **纯函数，不读视口**，因此 render 期就可以问（契约第 9 条）。
 *
 * 换转录（`oldest` 身份变了）从一屏重来；同一条转录只夹回真实条数（生长发生在显式的
 * 空闲切片上）。`step` 里的 `提交` 用的是同一个函数，所以「渲染的那一份」与「状态里那一份」
 * 不可能各说各话。
 */
export function mountFor(state: ViewportState, total: number, oldest: unknown): MountState {
  const sameTranscript = oldest !== undefined && oldest === state.transcript;
  return sameTranscript ? clampMount(state.mount, total) : initialMount(total);
}

/** pane 要执行的动作。只有「再来一次」，没有 DOM 操作 —— 读写都在 adapter 里做完了。 */
export type ViewportEffect = { type: "请求补钉" } | { type: "请求解锁" };

export interface ViewportStep {
  state: ViewportState;
  effects: ViewportEffect[];
}

/** 换转录时预算从一屏重来；同一条转录的尾部刷新保住读者已展开的宽度。 */
function budgetFor(state: ViewportState, total: number, atBottom: boolean, requested: boolean, sameTranscript: boolean): MountState {
  return nextMount(state.mount, { total, atBottom, requested, sameTranscript });
}

/**
 * 把「改了哪几个字段」变成一个**身份稳定**的返回：什么都没变就把入参原样还回去
 * （见契约第 8 条）。所有转移都走这里，所以没有任何一条能悄悄返回新对象。
 */
function settled(state: ViewportState, patch: Partial<ViewportState>, effects: ViewportEffect[]): ViewportStep {
  const next: ViewportState = { ...state, ...patch };
  const changed =
    next.jump !== state.jump ||
    next.reveal !== state.reveal ||
    next.mount !== state.mount ||
    next.repin !== state.repin ||
    next.transcript !== state.transcript;
  if (!changed) return { state, effects: [] };
  return { state: next, effects };
}

/**
 * 「加载更早」的唯一实现，两个入口共用：显式点击与滚轮上滚（阈值不同，动作相同）。
 * 调用方负责先做**不读布局**的预检（锁着 / 已经全挂上），所以什么都不用做时读 0 次。
 */
function revealEarlier(state: ViewportState, m: ViewportMeasurement, total: number): ViewportStep {
  return settled(
    state,
    {
      // 捕获此刻的位移与总高；补偿在下一个「提交」里做（那时新行已经上屏）。
      reveal: { anchor: { top: m.scrollTop, height: m.scrollHeight }, locked: true },
      mount: budgetFor(state, total, isAtBottom(m), true, true),
    },
    [],
  );
}

export function step(state: ViewportState, event: ViewportEvent, adapter: ViewportAdapter): ViewportStep {
  switch (event.type) {
    case "解锁已到":
      // 已经解锁 → 不改状态（身份稳定：pane 每次渲染后都会派发事件，不能白重渲染）。
      if (!state.reveal.locked) return { state, effects: [] };
      return settled(state, { reveal: { ...state.reveal, locked: false } }, []);

    case "请求更早": {
      // 在飞 / 没有更早的 —— 这两种情况**不读布局**（它们与视口无关）。
      const mounted = clampMount(state.mount, event.total).mounted;
      if (state.reveal.locked || event.total - mounted <= 0) return { state, effects: [] };
      return revealEarlier(state, adapter.measure(), event.total);
    }

    case "读者上滚": {
      // 锁着的时候不读（正在补偿的锚点还没落地）。
      if (state.reveal.locked) return { state, effects: [] };
      const m = adapter.measure();
      if (m.scrollTop >= REVEAL_AT_TOP_PX) return { state, effects: [] };
      const mounted = clampMount(state.mount, event.total).mounted;
      if (event.total - mounted <= 0) return { state, effects: [] };
      return revealEarlier(state, m, event.total);
    }

    case "空闲切片到点": {
      // 已经补完 / 读者上滚后停掉 —— 不读布局。
      if (!state.mount.growing) return { state, effects: [] };
      const m = adapter.measure();
      return settled(state, { mount: budgetFor(state, event.total, isAtBottom(m), false, true) }, []);
    }

    case "补钉到点": {
      const m = adapter.measure();
      // 读者已经上滚（或正在加载更早），这一钉会把他顶走 —— 不钉。
      if (state.reveal.locked || !isAtBottom(m)) return settled(state, { repin: false }, []);
      adapter.setScrollTop(m.scrollHeight);
      return settled(state, { repin: false }, []);
    }

    case "提交": {
      const m = adapter.measure();
      const atBottom = isAtBottom(m);
      const sameTranscript = event.oldest !== undefined && event.oldest === state.transcript;
      // 「有没有东西可看」必须是**本次事件之前**的值：新一轮快照落在已有转录上时，
      // 读者已经有一个位置值得保住，不能抢（见上面那四条规则）。
      const hadContent = state.mount.mounted > 0;

      // 快照在途：重新欠一次跳，其余不动（今天 `historyLoaded === false` 那条分支）。
      if (!event.loaded) {
        return settled(state, { transcript: event.oldest, jump: { owing: true } }, []);
      }

      let { jump, reveal, mount, repin } = state;

      // 预算与 render 期用的是同一个纯函数（契约第 9 条）：这里只负责把它折进状态。
      mount = mountFor(state, event.total, event.oldest);
      if (!sameTranscript) {
        // 换转录：锚点作废（它属于上一条列表）。
        reveal = { anchor: null, locked: false };
        repin = false;
      }

      const effects: ViewportEffect[] = [];

      if (reveal.anchor) {
        // 加载更早：用高度差把读者钉回原处（不假设行高）。
        const anchor = reveal.anchor;
        adapter.setScrollTop(anchor.top + (m.scrollHeight - anchor.height));
        reveal = { anchor: null, locked: true };
        effects.push({ type: "请求解锁" });
      } else {
        const decision = nextJumpToNewest(jump, {
          historyLoaded: true,
          clientHeight: m.clientHeight,
          hadContent,
          atBottom,
        });
        jump = decision.state;
        if (decision.jump) {
          adapter.setScrollTop(m.scrollHeight);
          effects.push({ type: "请求补钉" });
        } else if (event.streaming && atBottom && !repin) {
          // 流式：只在读者贴底时跟着走（不贴底就不动 —— 在他上方插行会顶走他）。
          repin = true;
          effects.push({ type: "请求补钉" });
        }
      }

      return settled(state, { transcript: event.oldest, jump, reveal, mount, repin }, effects);
    }
  }
}
