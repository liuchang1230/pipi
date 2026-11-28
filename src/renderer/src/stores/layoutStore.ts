// Cross-pane geometry: the middle/right pane widths, the preview collapse flag,
// the sidebar rail state and the window's viewport width. Both sides of each
// resizer write here, so they live in a store (docs/invariants.md rule:
// cross-pane data must be in a store, not App useState).
// The sidebar's own vertical split (sidebarSplit) stays local to SidebarPane.
import { create } from "zustand";
import { NARROW_BREAKPOINT, RIGHT_MAX, RIGHT_MIN, LEFT_MAX, LEFT_MIN } from "../panes/layout-columns";

const LAYOUT_STORAGE_KEY = "pipi-layout";
// Narrower sidebar: 232 default / 190 floor (was 260/220). Saved layouts are
// honored as-is; this only changes the default and the drag floor.
const DEFAULT_LAYOUT = { leftWidth: 232, rightWidth: 420, viewerCollapsed: false, sidebarCollapsed: false };

type PersistedLayout = Partial<typeof DEFAULT_LAYOUT>;

/** 视口宽度：首帧就要有值，否则右栏会按 0 宽算出一列空白再跳一次。 */
function readViewport(): number {
  return typeof window !== "undefined" && Number.isFinite(window.innerWidth) && window.innerWidth > 0
    ? window.innerWidth
    : 1280;
}

function readLayout(): typeof DEFAULT_LAYOUT {
  if (typeof localStorage === "undefined") return { ...DEFAULT_LAYOUT };
  try {
    const value = JSON.parse(localStorage.getItem(LAYOUT_STORAGE_KEY) ?? "null") as PersistedLayout | null;
    return {
      leftWidth: typeof value?.leftWidth === "number" ? Math.max(LEFT_MIN, Math.min(LEFT_MAX, value.leftWidth)) : DEFAULT_LAYOUT.leftWidth,
      rightWidth: typeof value?.rightWidth === "number" ? Math.max(RIGHT_MIN, Math.min(RIGHT_MAX, value.rightWidth)) : DEFAULT_LAYOUT.rightWidth,
      viewerCollapsed: value?.viewerCollapsed === true,
      // 旧版本的 localStorage 没有这个键：默认展开（保留用户原来看到的布局）。
      sidebarCollapsed: value?.sidebarCollapsed === true,
    };
  } catch {
    return { ...DEFAULT_LAYOUT };
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;

function saveLayout(layout: PersistedLayout) {
  if (typeof localStorage === "undefined") return;
  // Resizers can emit dozens of updates per second; defer the synchronous
  // storage write so dragging remains on the render path only.
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(layout));
    } catch {
      // Storage can be unavailable in private/sandboxed renderers. Layout still works in memory.
    }
  }, 160);
}

interface LayoutState {
  leftWidth: number;
  rightWidth: number;
  viewerCollapsed: boolean;
  /** 宽屏下用户用 Ctrl+B 收起了侧栏（持久化）。 */
  sidebarCollapsed: boolean;
  /** 窄屏下手动临时展开图标轨（不持久化：窗口一关就回到自动判断）。 */
  narrowExpanded: boolean;
  /** 预览全屏：覆盖中栏，Esc 退出（不持久化，属于一次阅读动作）。 */
  viewerFullscreen: boolean;
  /** 最近一次量到的视口宽度，窄屏判定与右栏上限都读它。 */
  viewport: number;
  narrow: boolean;
  setLeftWidth: (w: number) => void;
  setRightWidth: (w: number) => void;
  setViewerCollapsed: (v: boolean) => void;
  toggleViewer: () => void;
  setViewport: (width: number) => void;
  toggleSidebar: () => void;
  toggleViewerFullscreen: () => void;
  setViewerFullscreen: (v: boolean) => void;
}

const initialViewport = readViewport();
const initial = readLayout();

export const useLayoutStore = create<LayoutState>()((set) => ({
  ...initial,
  narrowExpanded: false,
  viewerFullscreen: false,
  viewport: initialViewport,
  narrow: initialViewport < NARROW_BREAKPOINT,
  setLeftWidth: (leftWidth) => set((state) => {
    const next = { leftWidth: Math.max(LEFT_MIN, Math.min(LEFT_MAX, leftWidth)) };
    saveLayout({ ...state, ...next });
    return next;
  }),
  setRightWidth: (rightWidth) => set((state) => {
    const next = { rightWidth: Math.max(RIGHT_MIN, Math.min(RIGHT_MAX, rightWidth)) };
    saveLayout({ ...state, ...next });
    return next;
  }),
  setViewerCollapsed: (viewerCollapsed) => set((state) => {
    // 收起优先级最高：正全屏时按收起 = 退出全屏并收起。
    const next = { viewerCollapsed, viewerFullscreen: viewerCollapsed ? false : state.viewerFullscreen };
    saveLayout({ ...state, ...next });
    return next;
  }),
  toggleViewer: () => set((state) => {
    const next = { viewerCollapsed: !state.viewerCollapsed, viewerFullscreen: false };
    saveLayout({ ...state, ...next });
    return next;
  }),
  /**
   * 视口宽度变化。窄屏判定只在跨过断点时才翻转，但 viewport 每次都要更新
   * （右栏的 70% 上限按它算）。离开窄屏时清掉临时展开，下次进入窄屏重新自动收起。
   */
  setViewport: (width) => set((state) => {
    if (!Number.isFinite(width) || width <= 0) return state;
    const narrow = width < NARROW_BREAKPOINT;
    if (state.viewport === width && state.narrow === narrow) return state;
    return {
      viewport: width,
      narrow,
      narrowExpanded: narrow ? state.narrowExpanded : false,
    };
  }),
  /** Ctrl+B：窄屏切「临时展开」，宽屏切「用户收起」。两套状态互不覆盖。 */
  toggleSidebar: () => set((state) => (state.narrow
    ? { narrowExpanded: !state.narrowExpanded }
    : { sidebarCollapsed: !state.sidebarCollapsed })),
  toggleViewerFullscreen: () => set((state) => (state.viewerCollapsed
    ? state
    : { viewerFullscreen: !state.viewerFullscreen })),
  setViewerFullscreen: (viewerFullscreen) => set((state) => {
    if (state.viewerFullscreen === viewerFullscreen) return state;
    return { viewerFullscreen, viewerCollapsed: false };
  }),
}));
