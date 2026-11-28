// 三栏几何：收不收、多宽、中栏保底。这些失败都是静默的（不抛错、不写日志），
// 所以判据必须能在 node 里直接断言。
import { describe, expect, it } from "vitest";
import {
  CENTER_MIN,
  leftWidthLimit,
  resolvedRightWidth,
  resolvedSidebarWidth,
  rightWidthLimit,
  SIDEBAR_RAIL,
  sidebarIsRail,
  type LayoutGeometry,
} from "../layout-columns";

function geom(patch: Partial<LayoutGeometry> = {}): LayoutGeometry {
  return {
    leftWidth: 232,
    rightWidth: 420,
    viewerCollapsed: false,
    viewerFullscreen: false,
    sidebarCollapsed: false,
    narrow: false,
    narrowExpanded: false,
    viewport: 1400,
    ...patch,
  };
}

describe("sidebar rail", () => {
  it("wide viewport keeps the saved width until the user collapses it", () => {
    expect(sidebarIsRail(geom())).toBe(false);
    expect(resolvedSidebarWidth(geom())).toBe(232);
    expect(resolvedSidebarWidth(geom({ sidebarCollapsed: true }))).toBe(SIDEBAR_RAIL);
  });

  it("narrow viewport auto-collapses, and manual expand restores the saved width", () => {
    expect(sidebarIsRail(geom({ narrow: true, viewport: 900 }))).toBe(true);
    expect(resolvedSidebarWidth(geom({ narrow: true, viewport: 900 }))).toBe(SIDEBAR_RAIL);
    expect(sidebarIsRail(geom({ narrow: true, narrowExpanded: true, viewport: 900 }))).toBe(false);
    expect(resolvedSidebarWidth(geom({ narrow: true, narrowExpanded: true, viewport: 900 }))).toBe(232);
  });

  it("the wide-mode collapse preference does not leak into narrow mode", () => {
    // 窄屏下「用户收起过侧栏」不再是判据：自动收起 + 手动展开说了算。
    expect(sidebarIsRail(geom({ narrow: true, sidebarCollapsed: false }))).toBe(true);
    expect(sidebarIsRail(geom({ narrow: true, narrowExpanded: true, sidebarCollapsed: true }))).toBe(false);
  });
});

describe("preview column", () => {
  it("keeps the saved width when it fits", () => {
    expect(resolvedRightWidth(geom())).toBe(420);
  });

  it("yields to the center floor before the center does", () => {
    const right = resolvedRightWidth(geom({ viewport: 1000 }));
    expect(right).toBe(1000 - 232 - CENTER_MIN);
    expect(right).toBeLessThan(420);
  });

  it("disappears when not even the minimum fits", () => {
    expect(resolvedRightWidth(geom({ viewport: 700 }))).toBe(0);
  });

  it("is zero while collapsed or fullscreen (fullscreen covers the center instead)", () => {
    expect(resolvedRightWidth(geom({ viewerCollapsed: true }))).toBe(0);
    expect(resolvedRightWidth(geom({ viewerFullscreen: true }))).toBe(0);
  });

  it("never exceeds the absolute max, and the viewport ratio is a defensive second cap", () => {
    expect(resolvedRightWidth(geom({ rightWidth: 900, viewport: 1600 }))).toBe(900);
  });

  it("reports a drag limit that can never squeeze the center below its floor", () => {
    expect(rightWidthLimit(1400, 232)).toBe(768);
    // 窄到放不下：拖动上界退化成最小值，几何层仍会把列宽算成 0。
    expect(rightWidthLimit(700, SIDEBAR_RAIL)).toBe(320);
    // 侧栏拖宽同理：窗口 900 且预览收起时，侧栏最多到 500（= 900 - 400）。
    expect(leftWidthLimit(900, 0)).toBe(500);
    expect(leftWidthLimit(1400, 420)).toBe(520);
  });
});
