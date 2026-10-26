// 滚动边界淡出的判定（panes/edge-fade.ts）：只读几何、只写 data-*，所以真正的
// 契约都在一个纯函数里，用数字就能钉住 —— 不需要 DOM。
import { describe, expect, it } from "vitest";
import { EDGE_FADE_SLOP_PX, edgeFadeFor, syncEdgeFade } from "../edge-fade";

const viewport = (scrollTop: number, scrollHeight: number, clientHeight = 600) => ({
  scrollTop,
  clientHeight,
  scrollHeight,
});

describe("edgeFadeFor", () => {
  it("内容不超过一屏：两边都不淡（否则整段内容被一起糊掉）", () => {
    expect(edgeFadeFor(viewport(0, 600))).toEqual({ top: false, bottom: false });
    expect(edgeFadeFor(viewport(0, 603))).toEqual({ top: false, bottom: false });
    expect(edgeFadeFor(viewport(2, 604))).toEqual({ top: false, bottom: false });
  });

  it("停在中间：两边都还有内容 → 两边都淡", () => {
    expect(edgeFadeFor(viewport(400, 2000))).toEqual({ top: true, bottom: true });
  });

  it("贴顶：只淡下沿（上边已经没有东西了）", () => {
    expect(edgeFadeFor(viewport(0, 2000))).toEqual({ top: false, bottom: true });
  });

  it("贴底：只淡上沿（下边已经没有东西了）", () => {
    expect(edgeFadeFor(viewport(1400, 2000))).toEqual({ top: true, bottom: false });
  });

  it("亚像素残量不算「还有内容」：容差内按贴边处理", () => {
    // 非整数行高/缩放留下的 0.5px 残量，不设容差会变成「已贴底但下沿永久淡着」。
    expect(edgeFadeFor(viewport(1399.5, 2000)).bottom).toBe(false);
    expect(edgeFadeFor(viewport(EDGE_FADE_SLOP_PX - 0.5, 2000)).top).toBe(false);
    expect(edgeFadeFor(viewport(EDGE_FADE_SLOP_PX + 0.5, 2000)).top).toBe(true);
  });

  it("edges 限定只许淡一侧：聊天流下沿贴输入框，那里不许淡", () => {
    // 停在中间时上沿照淡，下沿永远不淡（读者正在读的最后一行不许被压暗）。
    expect(edgeFadeFor(viewport(400, 2000), "top")).toEqual({ top: true, bottom: false });
    expect(edgeFadeFor(viewport(0, 2000), "top")).toEqual({ top: false, bottom: false });
    // 反向同理：只要下沿时，上沿永远不淡。
    expect(edgeFadeFor(viewport(400, 2000), "bottom")).toEqual({ top: false, bottom: true });
  });
});

describe("syncEdgeFade", () => {
  /** 只实现这个函数用到的三个只读几何字段 + dataset。 */
  const el = (scrollTop: number, scrollHeight: number, clientHeight = 600) => ({
    scrollTop,
    scrollHeight,
    clientHeight,
    dataset: {} as Record<string, string>,
  });

  it("把判定写进 data-*，不写 false", () => {
    const middle = el(400, 2000);
    syncEdgeFade(middle as unknown as HTMLElement, "both");
    expect(middle.dataset).toEqual({ fadeTop: "true", fadeBottom: "true" });

    const top = el(0, 2000);
    syncEdgeFade(top as unknown as HTMLElement, "both");
    expect(top.dataset).toEqual({ fadeBottom: "true" });
  });

  it("状态回退时删掉属性（不留上一轮的残影）", () => {
    const node = el(400, 2000);
    syncEdgeFade(node as unknown as HTMLElement, "both");
    expect(node.dataset.fadeTop).toBe("true");

    node.scrollTop = 0; // 读者滚回顶部
    syncEdgeFade(node as unknown as HTMLElement, "both");
    expect("fadeTop" in node.dataset).toBe(false);
    expect(node.dataset.fadeBottom).toBe("true");
  });

  it("内容缩到不足一屏：两边属性都被清掉", () => {
    const node = el(0, 2000);
    syncEdgeFade(node as unknown as HTMLElement, "both");
    node.scrollHeight = 600;
    syncEdgeFade(node as unknown as HTMLElement, "both");
    expect(node.dataset).toEqual({});
  });
});
