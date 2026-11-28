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
 * **转录身份（2026-10-17 已修）**：身份曾经是「最旧一条消息的对象」，于是早绘的文件窗口
 * 与挂载快照各自重建消息对象时，同一条会话被读成「换了会话」——挂载预算 60→10→60
 * （真机实测 ~580ms 空闲切片）。现在身份由 pane 给：`tabId + sessionPath`
 * （`ChatPane` 的 `transcriptKey`），跨重新解析稳定；两条不同的会话仍因 path 不同而分开。
 * 同一个文件内的 fork/导航由 `loaded: false` 重新起欠跳债接管，不依赖身份变化。
 *
 * ## 边界（明确不做）
 *
 * 等待态（`chat-transcript-wait.ts`：还没有东西可显示 / 加载失败 / 引导超时）留在外面：
 * 它的输入来自 store 与任务注册表，与视口正交。本 module 只需要知道「快照在途」这一个
 * 事实（`提交` 的 `loaded: false`）。
 */
import { AUTO_CEILING, initialMount, clampMount, nextMount, type MountState } from "./transcript-mount";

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
  /**
   * 这条预算属于哪条转录。**必须是跨「同一条会话被重新解析」稳定的键**
   * （pane 传 `tabId + sessionPath`，见 ChatPane 的 `transcriptKey`），而不是
   * 最旧一条消息的对象身份 —— 早期文件窗口与后续挂载快照会重建消息对象，
   * 用对象当身份会把「同一会话」读成「换了会话」，挂载预算 60→10→60
   * （真机实测 ~580ms 空闲切片浪费，2026-10-14 记录）。
   */
  transcriptKey: unknown;
  /**
   * 上一次提交时这条转录的总条数。存在的唯一理由：判断「这一拍新来了几条」。
   * 上滚读历史期间窗口必须跟着总量长（见 `mountFor`），而增量的唯一可靠来源
   * 是两次提交之间的总量差。
   */
  total: number;
  /** 已排的补钉：同一帧不重复排（今天的 `scrollFrameRef !== null` 守卫）。 */
  repin: boolean;
  /**
   * 上一次跟随所钉到的**内容总高**。存在的理由：贴底判定有 60px 松弛，内容长高
   * 21px 时「物理上还在底部」仍然成立 —— 旧实现于是两条分支都不走，读者**没上滚**
   * 却被累积离底 21px，下次提交才猛拽回底。探针实测的「顶走→拽回」锯齿
   * （文字上下抖）就是这个。有了这个高度，
   * 「高度变了 + 读者想贴底」就立即跟随，而「什么都没变」仍然零写入。
   */
  pinnedHeight: number;
  /** 主动上滚立即暂停；只有滚动回实际底部才恢复，60px 松弛不能覆盖此意图。 */
  followPaused: boolean;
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
  input: { historyLoaded: boolean; clientHeight: number; scrollHeight: number; hadContent: boolean; atBottom: boolean },
): { state: ViewportState["jump"]; jump: boolean } {
  if (!input.historyLoaded) return { state: { owing: true }, jump: false };
  if (!state.owing) return { state, jump: false };
  if (input.clientHeight <= 0) return { state, jump: false };
  // An EMPTY snapshot has nowhere to jump: writing scrollTop on a zero-height
  // container is a no-op, and spending the debt here is how a session opened on
  // an empty list left the reader at the top of the first real window (the
  // auto-growth then read "not at bottom" and stopped at one screenful).
  if (input.scrollHeight <= 0) return { state, jump: false };
  // 债两清：要么跳到最新，要么明确把上滚的读者留在原地。
  return { state: { owing: false }, jump: !(input.hadContent && !input.atBottom) };
}

export function initialViewportState(): ViewportState {
  return {
    jump: INITIAL_JUMP_STATE,
    reveal: { anchor: null, locked: false },
    mount: initialMount(0),
    transcriptKey: undefined,
    total: 0,
    repin: false,
    pinnedHeight: 0,
    followPaused: false,
  };
}

export type ViewportEvent =
  /** 一帧提交完成：pane 在 layout effect 里带上此刻的事实。`transcriptKey` 必须是
   *  跨重新解析稳定的身份（tabId + sessionPath），不是消息对象。 */
  | { type: "提交"; total: number; transcriptKey: unknown; loaded: boolean; streaming: boolean; readerAtBottom: boolean }
  /** 读者要更早的消息（点折叠条）。 */
  | { type: "请求更早"; total: number }
  /** 滚轮/触摸板往上滚了一次（阈值由视口判断，JSX 不做布局读）。 */
  | { type: "读者上滚"; total: number }
  /** 读者发了一条消息：明确要看最新（恢复跟随 + 跳底）。 */
  | { type: "读者发送" }
  /** 滚动完成后检查是否回到实际底部；测量仍归 adapter 所有。 */
  | { type: "滚动已到" }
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
 *
 * 一个例外：**读者上滚读历史（跟随已停）时，新来的条数留在窗口里**（挂载数跟着总量长，
 * 窗口起点不动）。因为窗口是尾部锚定的（`windowStart = total - mounted`），mounted 停住
 * 时每来一条新消息就把最旧那一行从读者**上方**抽走 —— 而补偿滚动锚定的 `overflow-anchor`
 * 是我们自己关掉的（见 `.chat-scroll`），于是读者读的那一行被顶上去整整一个行高，跟随即
 * 停，他就停在那边。真机实测（`scripts/diagnose-send-jump.mjs`，1200 条会话里上滚到离底
 * 1440px 后按回车）：视口里那一行位移 **-174px**（用户报告：「页面跳上去了，很奇怪」）。
 * 贴底读者不受影响：那里窗口照旧滑动（`AUTO_CEILING` 是滚动可见性的契约），反正他会
 * 被重新钉到底部。
 */
export function mountFor(state: ViewportState, total: number, transcriptKey: unknown): MountState {
  const sameTranscript = transcriptKey !== undefined && transcriptKey === state.transcriptKey;
  if (!sameTranscript) return initialMount(total);
  const mount = clampMount(state.mount, total);
  // **重新起「还要补」的意愿**：`growing` 会被一次「这一帧物理上离底」的瞬时状态置 false
  // （早绘空容器、pin 在路上、快照替换）。旧身份每次重新解析都重置成 initialMount，把这条
  // 掩盖了；身份稳定之后，必须在这里按**读者意图**（followPaused 才是唯一判据）重新起债，
  // 否则冷开路径会永远停在 10 条（真机复测：dist=1、预算 10、空闲切片不跑）。
  // 上界仍归 `AUTO_CEILING`（或读者已展开的宽度）：到顶之后不再空转 idle 循环。
  const ceiling = Math.min(total, Math.max(AUTO_CEILING, mount.mounted));
  const wantsMore = !state.followPaused && mount.mounted < ceiling;
  const base = wantsMore && !mount.growing ? { ...mount, growing: true } : mount;
  const added = Math.max(0, total - state.total);
  if (!state.followPaused || added === 0) return base;
  return clampMount({ ...base, mounted: base.mounted + added }, total);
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
    next.pinnedHeight !== state.pinnedHeight ||
    next.followPaused !== state.followPaused ||
    next.total !== state.total ||
    next.transcriptKey !== state.transcriptKey;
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

    case "滚动已到": {
      const m = adapter.measure();
      const distance = m.scrollHeight - m.scrollTop - m.clientHeight;
      // 「读者是否自己移动」= 位移里**不能用内容增长解释**的那一部分：
      //   distance - growth = pinnedHeight - (scrollTop + clientHeight)
      // 内容长高时读者没动的那些帧，这个差为 0（浏览器把内容底部往下推，
      // 钉住的位置不动）；拖滚动条 / 翻页 / 滚轮上滚才会让它变大。
      // 内容**变矮**（回合结束截断）时浏览器夹取 scrollTop，那也不是读者 ——
      // 所以 `notShrunk` 托底。容差用既有的贴底松弛：Chrome 的 scrollTop 是
      // LayoutUnit（1/64px）子像素值，实测钉到 6815 后量到 6813.9995，
      // 1px 容差会把 0.0005px 的取整当成上滚，跟随就此永久停摆。
      const growth = Math.max(0, m.scrollHeight - state.pinnedHeight);
      const moveUp = distance - growth;
      const notShrunk = m.scrollHeight >= state.pinnedHeight;
      // 已经暂停的读者：只有真的回到最底部才恢复。
      const paused = state.followPaused ? distance > 1 : notShrunk && moveUp > AT_BOTTOM_SLACK_PX;
      return settled(state, { followPaused: paused }, []);
    }

    case "读者上滚": {
      // wheel 先于浏览器实际滚动到达：即使此刻仍贴底，也立即取消跟随及待执行补钉。
      const paused = settled(state, { followPaused: true, repin: false }, []).state;
      state = paused;
      // 锁着的时候不读（正在补偿的锚点还没落地）。
      if (state.reveal.locked) return { state, effects: [] };
      const m = adapter.measure();
      if (m.scrollTop >= REVEAL_AT_TOP_PX) return { state, effects: [] };
      const mounted = clampMount(state.mount, event.total).mounted;
      if (event.total - mounted <= 0) return { state, effects: [] };
      return revealEarlier(state, m, event.total);
    }

    case "读者发送": {
      // 发送 = 「我要看最新」的最强信号（ChatGPT / Claude / Slack 同一规矩）。
      // 以前这里什么都不做：跟随一旦被暂停（哪怕只是贴底时触摸板往上蹭了 2px），
      // 发出去的问题和流式回答都长在视口下方，读者停在旧内容上 —— 用户看到的是
      // 「输入后页面跳回之前的对话位置」。真机日志（2026-11-05–11，89 次发送）里
      // 20 次发送时跟随处于暂停，其中大多数暂停发生在离底 0–13px；之后用户得自己滚到底。
      // 加载更早的锚点作废：读者已经不在历史里了。
      const m = adapter.measure();
      adapter.setScrollTop(m.scrollHeight);
      return settled(
        state,
        { followPaused: false, jump: { owing: false }, reveal: { anchor: null, locked: false }, pinnedHeight: m.scrollHeight, repin: true },
        state.repin ? [] : [{ type: "请求补钉" }],
      );
    }

    case "空闲切片到点": {
      // 已经补完 / 读者上滚后停掉 —— 不读布局。
      if (!state.mount.growing) return { state, effects: [] };
      if (state.followPaused) return settled(state, { mount: { ...state.mount, growing: false } }, []);
      const m = adapter.measure();
      // 内容高度未变时的离底只能是读者自己干的（滚轮事件丢了、拖滚动条、键盘翻页）：
      // 停止在他上方插行。
      if (m.scrollHeight === state.pinnedHeight && !isAtBottom(m)) {
        return settled(state, { followPaused: true, mount: { ...state.mount, growing: false } }, []);
      }
      // 高度变了（Markdown/高亮/字体的迟到布局）就不能把离底读成「读者走了」——
      // 旧实现这么读，于是首屏落地后的长高把补足停在 10 条，读者只看到一屏。
      // 是否继续补足问的是读者意图（`followPaused` 只由真实上滚置位）。
      return settled(state, { mount: budgetFor(state, event.total, true, false, true) }, []);
    }

    case "补钉到点": {
      if (state.followPaused) return settled(state, { repin: false }, []);
      const m = adapter.measure();
      // 读者已经上滚（或正在加载更早），这一钉会把他顶走 —— 不钉。
      if (state.reveal.locked || !isAtBottom(m)) return settled(state, { repin: false }, []);
      adapter.setScrollTop(m.scrollHeight);
      return settled(state, { repin: false, pinnedHeight: m.scrollHeight }, []);
    }

    case "提交": {
      const m = adapter.measure();
      const atBottom = isAtBottom(m);
      const sameTranscript = event.transcriptKey !== undefined && event.transcriptKey === state.transcriptKey;
      // 「有没有东西可看」必须是**本次事件之前**的值：新一轮快照落在已有转录上时，
      // 读者已经有一个位置值得保住，不能抢（见上面那四条规则）。
      const hadContent = state.mount.mounted > 0;
      // 「读者想读最新」比「读者这一帧物理上在底部」更可靠：同一转录的快照重应用
      // 会把上方内容加厚（折叠条 / total 修正），他物理上被顶离底部，但那不是
      // 上滚的意图 —— 用滚动监听持续维护的贴底位补判。上滚位由 pane 维护：任何
      // 向上滚动都清掉它，本帧几何（atBottom）只会在读者真的贴底时重置它。
      const wantsBottom = !state.followPaused && (atBottom || event.readerAtBottom);

      let { jump, reveal, mount, repin, pinnedHeight } = state;

      // 预算与 render 期用的是同一个纯函数（契约第 9 条）：这里只负责把它折进状态。
      mount = mountFor(state, event.total, event.transcriptKey);
      if (!sameTranscript) {
        // 换转录：锚点作废（它属于上一条列表），钉过的高度也作废。
        reveal = { anchor: null, locked: false };
        repin = false;
        pinnedHeight = 0;
      }

      const effects: ViewportEffect[] = [];

      /** 贴底跟随：内容一长高就跟随（读者想读最新时）。跳债与此无关。 */
      const follow = () => {
        const grew = m.scrollHeight !== pinnedHeight;
        if (grew || !atBottom) adapter.setScrollTop(m.scrollHeight);
        pinnedHeight = m.scrollHeight;
        if ((grew || event.streaming) && !repin) {
          repin = true;
          // 迟到的布局（图片/代码块/字体）会在这一帧之后再长一截：下一帧再钉一次。
          effects.push({ type: "请求补钉" });
        }
      };

      // 快照在途：**重新欠一次跳**（内容马上可能被替换，不去抢位置）。
      // 但「读取还没回来」不是冻住**已经上屏**内容的理由：一个慢到（甚至永远）不
      // 返回的历史请求会让一切停摆 —— 早绘已经把转录画出来了，之后 recheck 触发
      // 的 RPC 若挂住，读者看到的就是「只显示一屏、不再跟随」（
      // docs/diagnosis/viewport-first-principles-follow-up.md）。
      if (!event.loaded) {
        if (sameTranscript && wantsBottom) follow();
        return settled(state, { transcriptKey: event.transcriptKey, total: event.total, jump: { owing: true }, mount, reveal, repin, pinnedHeight }, effects);
      }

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
          scrollHeight: m.scrollHeight,
          hadContent,
          atBottom: atBottom && !state.followPaused,
        });
        jump = decision.state;
        if (decision.jump) {
          adapter.setScrollTop(m.scrollHeight);
          pinnedHeight = m.scrollHeight;
          effects.push({ type: "请求补钉" });
        } else if (sameTranscript && wantsBottom) {
          follow();
        }
      }

      return settled(state, { transcriptKey: event.transcriptKey, total: event.total, jump, reveal, mount, repin, pinnedHeight }, effects);
    }
  }
}
