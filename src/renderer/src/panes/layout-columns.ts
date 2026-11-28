/**
 * 三栏几何的唯一决策点（参考 DSH Desktop 的列预算，数值沿用本仓现状）。
 *
 * 为什么是纯函数模块：几何失败是静默的——中栏被右栏挤到 300px、侧栏在
 * 1024 窗口里还占 232px，都不会抛错，只会在真机上表现为「聊天区域怪怪的」。
 * 所以「收不收、多宽」必须能用 node 断言（`__tests__/layout-columns.test.ts`），
 * 而不是散在 App 的 mousemove 与 ViewerPane 的 inline style 里各算一遍。
 *
 * 三条规则：
 * 1. **窄屏自动收成图标轨**（`NARROW_BREAKPOINT`），但仍可手动临时展开；
 *    宽屏的收起是用户自己的选择（Ctrl+B），与窄屏不是同一个状态。
 * 2. **中栏保底** `CENTER_MIN`：右栏可以让步到 0，中栏不让。
 * 3. **读的是保存宽度，画的是有效宽度**：用户拖到 500px 的预览栏在 900px
 *    窗口里显示 320px，窗口拉回去仍是他保存的 500px。
 */

/** 侧栏收成图标轨后的宽度（与 DSH Desktop 的 56px rail 一致）。 */
export const SIDEBAR_RAIL = 56;
/** 视口低于这个宽度就自动收侧栏。 */
export const NARROW_BREAKPOINT = 1024;
/** 中栏（会话/终端）永远保底这么宽，右栏先让步。 */
export const CENTER_MIN = 400;
/** 预览栏的拖拽/显示范围（与 layoutStore 的历史契约一致）。 */
export const RIGHT_MIN = 320;
export const RIGHT_MAX = 900;
/** 预览栏最多占视口这么多比例（参考 DSH 的 70% 上限）。 */
export const RIGHT_MAX_RATIO = 0.7;
export const LEFT_MIN = 190;
export const LEFT_MAX = 520;

export interface LayoutGeometry {
  leftWidth: number;
  rightWidth: number;
  viewerCollapsed: boolean;
  viewerFullscreen: boolean;
  /** 宽屏下用户用 Ctrl+B 收起了侧栏。 */
  sidebarCollapsed: boolean;
  /** 当前视口是否低于 NARROW_BREAKPOINT。 */
  narrow: boolean;
  /** 窄屏下用户手动把图标轨临时展开。 */
  narrowExpanded: boolean;
  /** 最近一次量到的视口宽度（px）。 */
  viewport: number;
}

/** 当前是否显示图标轨：窄屏由自动断点决定，宽屏由用户选择决定。 */
export function sidebarIsRail(layout: Pick<LayoutGeometry, "narrow" | "narrowExpanded" | "sidebarCollapsed">): boolean {
  return layout.narrow ? !layout.narrowExpanded : layout.sidebarCollapsed;
}

/** 侧栏实际画多宽：收起时是图标轨，展开时是用户保存的宽度。 */
export function resolvedSidebarWidth(layout: LayoutGeometry): number {
  return sidebarIsRail(layout) ? SIDEBAR_RAIL : clamp(layout.leftWidth, LEFT_MIN, LEFT_MAX);
}

/**
 * 预览栏实际画多宽。0 表示这一帧不占列（收起 / 全屏覆盖 / 窗口放不下）。
 * 全屏时它覆盖在中栏上，不再参与 flex 列宽。
 */
export function resolvedRightWidth(layout: LayoutGeometry): number {
  if (layout.viewerCollapsed || layout.viewerFullscreen) return 0;
  const available = layout.viewport - resolvedSidebarWidth(layout) - CENTER_MIN;
  if (!(available >= RIGHT_MIN)) return 0;
  const ratioCap = Math.max(RIGHT_MIN, layout.viewport * RIGHT_MAX_RATIO);
  return Math.round(Math.min(clamp(layout.rightWidth, RIGHT_MIN, RIGHT_MAX), available, ratioCap));
}

/** 拖拽侧栏分隔条时的上界：侧栏同样不能把中栏压到保底下。 */
export function leftWidthLimit(viewport: number, rightWidth: number): number {
  return Math.max(LEFT_MIN, Math.min(LEFT_MAX, viewport - rightWidth - CENTER_MIN));
}

/** 拖拽预览栏分隔条时的上界（让拖不出「中栏被压到 400px 以下」的布局）。 */
export function rightWidthLimit(viewport: number, sidebarWidth: number): number {
  const available = viewport - sidebarWidth - CENTER_MIN;
  return Math.max(RIGHT_MIN, Math.min(RIGHT_MAX, available, Math.max(RIGHT_MIN, viewport * RIGHT_MAX_RATIO)));
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}
