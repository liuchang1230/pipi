/**
 * 流式文本的「匀速吐出」控制器（pace）—— 把上游一大块一大块到达的 delta
 * 摊平成逐帧滑出的文字。
 *
 * 为什么需要：pi 的 `message_update` 颗粒度由 **provider** 决定（有的网关一次
 * 吐 20–50 个 token）。渲染层如果「来一块就整块上屏」，读者看到的是
 * 「几句话几句话」地蹦；而我们此前的做法更糟——把整块文本节流到 **400ms** 一次
 * 提交（那是为 Markdown 重解析成本加的），于是每一跳都更明显。
 *
 * 这里借 percho 的做法（markstream 的 smooth streaming controller，见其
 * `components/chat/Markdown.tsx` 的 SMOOTH_OPTIONS）：**字数按速率前进**，而不是
 * 「有数据就上屏」：
 *  - 基速 `minCharsPerSecond`（80 cps）：即便是小块也像打字机一样连续，不拖沓；
 *  - 自适应：积压按「在 `targetLatencyMs` 内追平」算速率，永远只落后一点；
 *  - 大块快进：积压超过 `catchUpThreshold` 字就切到 `catchUpLatencyMs` 内追平
 *    （上限 `maxCharsPerSecond`），大段代码不会慢慢磨，也不会越积越多。
 *
 * 纯函数 + 纯数据（`{shown, at}`），不碰 DOM 也不读时钟：调用方传 `now`。
 */
export interface PaceOptions {
  /** 小块时的基速（字/秒）。 */
  minCharsPerSecond: number;
  /** 常规积压的追平目标：只落后这么多毫秒的量。 */
  targetLatencyMs: number;
  /** 积压超过阈值后的快进目标。 */
  catchUpLatencyMs: number;
  /** 超过这个积压量才启用快进。 */
  catchUpThreshold: number;
  /** 快进的上限速率（字/秒）。 */
  maxCharsPerSecond: number;
}

/** 与 percho 的 SMOOTH_OPTIONS 同源（只显式写了 min 那一档，其余取它的默认值）。 */
export const DEFAULT_PACE: PaceOptions = {
  minCharsPerSecond: 80,
  targetLatencyMs: 900,
  catchUpLatencyMs: 350,
  catchUpThreshold: 600,
  maxCharsPerSecond: 1000,
};

export interface PaceState {
  /** 已经放出来的字数（**可以是小数**：取整会让 60fps 下的有效速率打八折，
   *  显示时 `String.prototype.slice` 自己会截断）。 */
  shown: number;
  /** 上一次前进的时间（ms，调用方的时钟）。 */
  at: number;
}

export function initialPace(fullLength: number, now: number): PaceState {
  // 挂载时已经在流式中：从头开始吐。挂载时已完成（历史消息）由调用方直接给全长。
  return { shown: 0, at: now };
}

/**
 * 推进一帧：返回下一状态（`shown` 只增不减，且不超过 `fullLength`）。
 *
 * 不变量（测试钉住）：
 * 1. `shown` 单调不减，且在 `[0, fullLength]` 内；
 * 2. `dt <= 0` 或已追平 → **原样返回同一个对象**（调用方据此停掉 rAF，别空转）；
 * 3. 积压越大速率越高，但不超过 `maxCharsPerSecond`；
 * 4. 按比例推进、不取整（见 `PaceState.shown` 的说明）。
 */
export function paceAdvance(
  state: PaceState,
  fullLength: number,
  now: number,
  options: PaceOptions = DEFAULT_PACE,
): PaceState {
  const target = Math.max(0, fullLength);
  const shown = Math.min(state.shown, target);
  if (shown >= target) return state.shown === shown ? state : { shown, at: now };

  const dt = now - state.at;
  if (dt <= 0) return shown === state.shown ? state : { shown, at: state.at };

  const backlog = target - shown;
  const perSecond = (chars: number, latencyMs: number) => (chars / latencyMs) * 1000;

  let rate = Math.max(options.minCharsPerSecond, perSecond(backlog, options.targetLatencyMs));
  if (backlog > options.catchUpThreshold) {
    rate = Math.max(rate, perSecond(backlog, options.catchUpLatencyMs));
  }
  rate = Math.min(rate, options.maxCharsPerSecond);

  const step = (rate * dt) / 1000;
  return { shown: Math.min(target, shown + step), at: now };
}

/**
 * 把正在增长的一段文本切成「已稳定前缀」与「活跃尾巴」。
 *
 * 用途：Markdown 解析（`react-markdown` + highlight.js）是整段重算的，逐帧跑不起；
 * 而**补丁式增量解析需要另一个库**（percho 用 markstream），我们不想为这一件事换渲染
 * 管线。折中：
 *  - 前缀只切在**空行**处（markdown 的块边界），并且切点之前 ``` 围栏必须闭合；
 *  - 前缀按字符串 memo 后交给 Markdown 渲染 —— 每完成一段才解析一次（每段一次，
 *    而不是每帧一次）；
 *  - 尾巴是纯文本（`.chat-stream-tail`，`white-space: pre-wrap`），逐帧滑出，零解析成本。
 *
 * 未闭合的代码围栏永不被切开（半截代码块交给 Markdown 会跳动）；没有空行时整段
 * 都算尾巴（首段就这样逐字出现）。
 */
export function splitStablePrefix(text: string): { stable: string; tail: string } {
  const fenceRe = /^```/gm;
  // 从后往前找「空行边界」，跳过位于未闭合围栏里的那些。
  let cut = -1;
  for (let i = text.lastIndexOf("\n\n"); i >= 0; i = i > 0 ? text.lastIndexOf("\n\n", i - 1) : -1) {
    const before = text.slice(0, i);
    let fences = 0;
    fenceRe.lastIndex = 0;
    while (fenceRe.exec(before)) fences++;
    if (fences % 2 === 0) {
      cut = i;
      break;
    }
    if (i === 0) break;
  }
  if (cut < 0) return { stable: "", tail: text };
  // 空行本身一起吃掉：前缀交给 Markdown 时以空行结尾会多渲染一个空块。
  return { stable: text.slice(0, cut), tail: text.slice(cut + 2) };
}
