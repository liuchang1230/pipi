/**
 * 滚动边界淡出（edge fade）——「内容被容器边缘硬切」这件事的视觉修法。
 *
 * 借鉴 percho 的 `.edge-fade`（percho: packages/desktop/src/renderer/src/lib/use-edge-fade.ts）：
 * 把一个容器**当前在哪一边还有内容**写成 `data-fade-top` / `data-fade-bottom`，
 * CSS 用 `mask-image` 做出「还有内容的那一头渐隐」，没有内容的那一头保持干净。
 *
 * 为什么值得：滚动容器的边界原来是一条硬裁切线，长转录在顶部被切掉半行字，
 * 读起来像「上边还有东西但被挡住了」。渐隐把「还有」这件事画出来，而且不增加
 * 任何结构线（Apple 的层次靠阴影与 hairline，不靠框）。
 *
 * 契约（三条，都是为了不碰已有的滚动/视口逻辑）：
 * 1. **只读容器 + 只写 data-***：不 setState，滚动期间零 React 渲染；
 * 2. **不拦滚动、不改 scrollTop**：原生滚动与 `transcript-viewport` 的显式补偿照旧
 *    （那一层对 scrollTop 的所有权是 2026-10-14 定下的，见 ChatPane 里的 overflow-anchor 注释）；
 * 3. 不溢出的容器**不挂属性**：没有「另一边」就不淡，否则整段内容被一起糊掉。
 */
import { useEffect } from "react";

export type EdgeFadeEdges = "both" | "top" | "bottom";

export interface EdgeFadeMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

/** 判定「这一侧还有内容」的容差。亚像素布局（缩放、非整数行高）会留下 0.5px 残量，
 *  不设容差就会出现「已经贴底了但下沿还淡着」的永久假象。 */
export const EDGE_FADE_SLOP_PX = 4;

/**
 * 纯判定：哪一侧应该淡。
 *
 * `edges` 决定容器允许淡哪一边——聊天流的**下沿贴着输入框**，那里淡出会把读者
 * 正在读的最后一行压暗（percho 同款取舍：叫它时传 `"top"`）。
 */
export function edgeFadeFor(
  { scrollTop, clientHeight, scrollHeight }: EdgeFadeMetrics,
  edges: EdgeFadeEdges = "both",
  slop: number = EDGE_FADE_SLOP_PX,
): { top: boolean; bottom: boolean } {
  // 内容不超过一屏：两边都没有「还有」，什么都不淡。
  if (scrollHeight - clientHeight <= slop) return { top: false, bottom: false };
  return {
    top: edges !== "bottom" && scrollTop > slop,
    bottom: edges !== "top" && scrollTop + clientHeight < scrollHeight - slop,
  };
}

/**
 * 把判定写进容器（幂等）。不需要的边**删掉**属性而不是写 "false"：CSS 只要
 * `[data-fade-top="true"]` 一条规则，容器换状态时也不会留下残影。
 */
export function syncEdgeFade(el: HTMLElement, edges: EdgeFadeEdges = "both"): void {
  const want = edgeFadeFor(
    { scrollTop: el.scrollTop, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight },
    edges,
  );
  if (want.top) el.dataset.fadeTop = "true";
  else delete el.dataset.fadeTop;
  if (want.bottom) el.dataset.fadeBottom = "true";
  else delete el.dataset.fadeBottom;
}

/**
 * 接线：滚动位置、容器尺寸、内容结构三处任一变化都重算。
 *
 * - `MutationObserver` 是必需的：`.chat-scroll` 的内容变化（占位行消失、挂载更多
 *   历史、流式追加）不改容器尺寸，只看 scroll/resize 会漏掉「上边突然有了内容」。
 * - rAF 合帧：流式期间 DOM 每帧都在变，不合并就是每条 delta 一次布局读取。
 * - `contentVersion` 让调用方在 React 换掉子树、DOM 结构却没被 MutationObserver
 *   看见时也能强制重算（传个小原始值即可，比如 `wait.kind`）。
 */
export function useEdgeFade(
  ref: { current: HTMLElement | null },
  edges: EdgeFadeEdges = "both",
  contentVersion?: string | number,
): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        syncEdgeFade(el, edges);
      });
    };

    syncEdgeFade(el, edges);
    el.addEventListener("scroll", schedule, { passive: true });
    const resize = new ResizeObserver(schedule);
    resize.observe(el);
    const mutation = new MutationObserver(schedule);
    mutation.observe(el, { childList: true, subtree: true });

    return () => {
      if (frame) cancelAnimationFrame(frame);
      el.removeEventListener("scroll", schedule);
      resize.disconnect();
      mutation.disconnect();
    };
  }, [ref, edges, contentVersion]);
}
