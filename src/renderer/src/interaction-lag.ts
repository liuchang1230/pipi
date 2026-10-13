/**
 * interaction-lag —— 渲染层的交互延迟，落成一行日志（「卡」必须在两侧都有数字）。
 *
 * 主进程那一半是 `perf.ts`：事件循环 lag + in-flight IPC 归因。它量不到渲染层，
 * 而 2026-10-12 那次「点按钮感觉有延迟」的量级**全部**在渲染层：打开一条会话在
 * 主线程上留下 1.7s 的长任务（`scripts/diagnose-click-latency.mjs` 实测），主进程
 * 那侧一切正常（日志里最后一次 `BUSY` 停在 2026-10-04）。没有这个模块时，这样一条
 * 报告只能靠现写探针 + CDP 才能变成数字。
 *
 * 它记三件事，因为它们回答的问题不同：
 *  - **阻塞**：这次交互期间主线程被长任务占掉多久（读者感觉到的是「卡住」）；
 *  - **上屏**：点击 → 屏幕上有第一处变化。它和「阻塞」分开量，因为「点了没反应」
 *    的成因恰好经常不是阻塞，而是反馈被排在了一次跨进程往返之后；
 *  - **目标**：点了哪里。没有它，一行数字没法定位到代码。
 *
 * 两条纪律，都是这个仓库的既有约定：
 *  - **不是每点一次都写日志**：一个窗口（默认 10s）只报**最差的一次**，且要过阈值
 *    （默认 100ms）。正常点击（实测 8–23ms）一行都不写，日志量不随点击频率涨。
 *  - **量测工具不许自己制造卡顿**（`perf.ts` 同一条理由）：观察者只在一次点击后
 *    存活到观察窗结束，回调全部吞异常，且**永不抛**。
 *
 * 纯部分（窗口归并 / 判定 / 文案）与浏览器接线分开：`attachInteractionLag` 只负责
 * 接 PerformanceObserver / MutationObserver，决策全在 `fold` 里，因此可以单测。
 */

export interface InteractionSample {
  /** 点了哪里 —— 稳定、可 grep 的定位符（如 `div.session-row`）。 */
  target: string;
  /** 点击 → 屏幕上有第一处变化；-1 = 观察窗内什么都没变。 */
  feedbackMs: number;
  /** 这次交互期间长任务阻塞的总时长。 */
  blockingMs: number;
  /** 最长的一次长任务。 */
  worstBlockingMs: number;
  /** 长任务（>50ms）个数。 */
  longTasks: number;
}

export interface LagPolicy {
  /** 低于这个严重度不进日志（正常点击不该留痕）。 */
  thresholdMs: number;
  /** 一个上报窗口的长度：窗口内只报最差的一次。 */
  windowMs: number;
  /** 一次点击后观察多久（够覆盖「点击之后才落地」的那次快照挂载）。 */
  observationMs: number;
}

export const LAG_POLICY: LagPolicy = { thresholdMs: 100, windowMs: 10_000, observationMs: 1_200 };

export interface LagWindow {
  startedAt: number;
  worst: InteractionSample | null;
}

/** 严重度：阻塞与上屏哪个更慢就以哪个为准（两者都是「读者等了多久」）。 */
export function severity(s: InteractionSample): number {
  return Math.max(s.blockingMs, s.feedbackMs);
}

export function openWindow(startedAt: number): LagWindow {
  return { startedAt, worst: null };
}

/**
 * 把一个交互（或「什么都没发生」的 `null`）折进窗口。
 *
 * `report` 只在窗口**结束**的那一次返回，且只返回够阈值的那个：一个窗口一次，
 * 这就是日志量不随点击频率涨的原因。窗口结束时到达的样本属于**新**窗口 —— 它发生
 * 在旧窗口之后，报旧窗口的数字时把它算进去就是张冠李戴。
 */
export function fold(
  window: LagWindow,
  sample: InteractionSample | null,
  now: number,
  policy: LagPolicy = LAG_POLICY,
): { window: LagWindow; report: InteractionSample | null } {
  const elapsed = now - window.startedAt >= policy.windowMs;
  if (!elapsed) {
    const worst = sample !== null && (window.worst === null || severity(sample) > severity(window.worst)) ? sample : window.worst;
    return { window: { ...window, worst }, report: null };
  }
  const report = window.worst !== null && severity(window.worst) >= policy.thresholdMs ? window.worst : null;
  return { window: sample !== null ? { startedAt: now, worst: sample } : openWindow(now), report };
}

/** 一行、可 grep、带目标。 */
export function formatReport(s: InteractionSample): string {
  const feedback = s.feedbackMs < 0 ? "未上屏" : `${s.feedbackMs}ms`;
  return `interaction 阻塞=${s.blockingMs}ms 上屏=${feedback} 最长=${s.worstBlockingMs}ms 长任务=${s.longTasks} 目标=${s.target}`;
}

/** 一次点击的稳定定位符：标签 + 前两个 class（+ 会话文件名，便于定位是哪条会话）。 */
function describeTarget(target: EventTarget | null): string {
  const el = target instanceof Element ? target : null;
  if (!el) return "(window)";
  const classes = (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean).slice(0, 2);
  const sessionPath = el.getAttribute("data-session-path");
  const file = sessionPath ? sessionPath.split(/[\\/]/).pop() : null;
  return `${el.tagName.toLowerCase()}${classes.length ? `.${classes.join(".")}` : ""}${file ? `[${file}]` : ""}`;
}

/**
 * 接线：每次 `click` 开一次观察（首个 DOM 变化 → 上屏时长；这期间的长任务 →
 * 阻塞），观察窗结束时折进窗口。返回 detach。
 *
 * 同一个时刻只观察一次交互：新点击到来时把上一次按已观察到的部分**立即收尾**
 * （读者已经转移到别处，继续等它只会把两件事混在一起）。
 */
export function attachInteractionLag(
  report: (sample: InteractionSample, line: string) => void,
  policy: LagPolicy = LAG_POLICY,
): () => void {
  if (typeof PerformanceObserver === "undefined" || typeof MutationObserver === "undefined") return () => {};

  let lagWindow = openWindow(performance.now());
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let current: {
    target: string;
    at: number;
    feedbackMs: number;
    blockingMs: number;
    worstBlockingMs: number;
    longTasks: number;
    observer: MutationObserver | null;
    timer: ReturnType<typeof setTimeout> | null;
  } | null = null;

  const armFlush = (): void => {
    if (flushTimer !== null) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      const now = performance.now();
      const { window: next, report: out } = fold(lagWindow, null, now, policy);
      lagWindow = next;
      if (out) report(out, formatReport(out));
      armFlush(); // the window that just opened gets its own boundary
    }, policy.windowMs);
  };

  /** Hand the finished interaction to the window; report only when the window closes. */
  const finish = (): void => {
    if (!current) return;
    const done = current;
    current = null;
    done.observer?.disconnect();
    if (done.timer !== null) clearTimeout(done.timer);
    const sample: InteractionSample = {
      target: done.target,
      feedbackMs: done.feedbackMs,
      blockingMs: done.blockingMs,
      worstBlockingMs: done.worstBlockingMs,
      longTasks: done.longTasks,
    };
    const { window: next, report: out } = fold(lagWindow, sample, performance.now(), policy);
    lagWindow = next;
    if (out) report(out, formatReport(out));
  };

  const begin = (target: EventTarget | null): void => {
    finish(); // the reader moved on: close out whatever was being observed
    const at = performance.now();
    const observation: NonNullable<typeof current> = {
      target: describeTarget(target),
      at,
      feedbackMs: -1,
      blockingMs: 0,
      worstBlockingMs: 0,
      longTasks: 0,
      observer: null,
      timer: null,
    };
    try {
      observation.observer = new MutationObserver(() => {
        if (observation.feedbackMs < 0) observation.feedbackMs = Math.round(performance.now() - at);
      });
      observation.observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    } catch {
      /* observation is best-effort: a missing body must not break the app */
    }
    current = observation;
    observation.timer = setTimeout(finish, policy.observationMs);
  };

  const longTasks = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      // A long task that STARTED before the click is not this click's fault.
      if (current && entry.startTime >= current.at) {
        current.blockingMs += entry.duration;
        current.worstBlockingMs = Math.max(current.worstBlockingMs, entry.duration);
        current.longTasks += 1;
      }
    }
  });

  /**
   * The click is caught from the DOM, NOT from the `event` PerformanceObserver.
   * An event-timing entry is delivered in a task queued AFTER the event, so
   * beginning the observation there would start the clock late — after React had
   * already committed this click's render — and 「上屏」 would measure whatever
   * unrelated mutation came next (measured: 715ms for a click whose real number
   * is ~15ms). Capture phase, so the observer is live before React's own handler
   * runs and no mutation from this click can be missed.
   */
  const onClick = (event: MouseEvent): void => begin(event.target);

  try {
    longTasks.observe({ type: "longtask", buffered: false });
    document.addEventListener("click", onClick, true);
  } catch {
    return () => {};
  }
  armFlush();

  return () => {
    if (flushTimer !== null) clearTimeout(flushTimer);
    longTasks.disconnect();
    document.removeEventListener("click", onClick, true);
    if (current) {
      const done = current;
      current = null;
      done.observer?.disconnect();
      if (done.timer !== null) clearTimeout(done.timer);
    }
  };
}
