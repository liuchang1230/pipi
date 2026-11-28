// Layout store: cross-pane geometry that both resizer directions write.
import { beforeEach, describe, expect, it } from "vitest";
import { useLayoutStore } from "../layoutStore";

beforeEach(() => {
  useLayoutStore.setState({
    leftWidth: 260,
    rightWidth: 420,
    viewerCollapsed: false,
    viewerFullscreen: false,
    sidebarCollapsed: false,
    narrowExpanded: false,
    narrow: false,
    viewport: 1400,
  });
});

describe("layout store", () => {
  it("tracks the pane widths written by either resizer side", () => {
    useLayoutStore.getState().setLeftWidth(320);
    useLayoutStore.getState().setRightWidth(500);
    const s = useLayoutStore.getState();
    expect(s.leftWidth).toBe(320);
    expect(s.rightWidth).toBe(500);
  });

  it("toggleViewer flips the collapse flag (drives viewer + hydration-toast position)", () => {
    expect(useLayoutStore.getState().viewerCollapsed).toBe(false);
    useLayoutStore.getState().toggleViewer();
    expect(useLayoutStore.getState().viewerCollapsed).toBe(true);
    useLayoutStore.getState().toggleViewer();
    expect(useLayoutStore.getState().viewerCollapsed).toBe(false);
  });

  it("derives the narrow flag from the viewport and resets the manual expand on the way out", () => {
    useLayoutStore.getState().setViewport(900);
    expect(useLayoutStore.getState().narrow).toBe(true);
    useLayoutStore.getState().toggleSidebar();
    expect(useLayoutStore.getState().narrowExpanded).toBe(true);
    // 宽屏再回来：临时展开不是用户偏好，不能带过去。
    useLayoutStore.getState().setViewport(1400);
    expect(useLayoutStore.getState().narrow).toBe(false);
    expect(useLayoutStore.getState().narrowExpanded).toBe(false);
  });

  it("toggleSidebar spends the wide-mode preference only in wide mode", () => {
    useLayoutStore.getState().toggleSidebar();
    expect(useLayoutStore.getState().sidebarCollapsed).toBe(true);
    expect(useLayoutStore.getState().narrowExpanded).toBe(false);
    useLayoutStore.setState({ narrow: true, sidebarCollapsed: false, narrowExpanded: false });
    useLayoutStore.getState().toggleSidebar();
    expect(useLayoutStore.getState().narrowExpanded).toBe(true);
    expect(useLayoutStore.getState().sidebarCollapsed).toBe(false);
  });

  it("fullscreen preview is a reading action: collapsing leaves it, and a collapsed preview can't go fullscreen", () => {
    useLayoutStore.getState().toggleViewerFullscreen();
    expect(useLayoutStore.getState().viewerFullscreen).toBe(true);
    useLayoutStore.getState().setViewerCollapsed(true);
    expect(useLayoutStore.getState().viewerFullscreen).toBe(false);
    useLayoutStore.getState().toggleViewerFullscreen();
    expect(useLayoutStore.getState().viewerFullscreen).toBe(false);
    expect(useLayoutStore.getState().viewerCollapsed).toBe(true);
  });

  it("only notifies subscribers whose slice actually changed", () => {
    const seen: string[] = [];
    const unsub = useLayoutStore.subscribe((s, prev) => {
      if (s.rightWidth !== prev.rightWidth) seen.push("right");
      if (s.viewerCollapsed !== prev.viewerCollapsed) seen.push("collapsed");
    });
    useLayoutStore.getState().setRightWidth(600);
    expect(seen).toEqual(["right"]);
    useLayoutStore.getState().toggleViewer();
    expect(seen).toEqual(["right", "collapsed"]);
    unsub();
  });
});
