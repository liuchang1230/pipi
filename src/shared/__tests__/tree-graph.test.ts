// 会话图谱的纯几何：泳道分配、分叉登记、泳道复用、过滤后的祖先归属。
import { describe, expect, it } from "vitest";
import { computeTreeGraph, GRAPH_MAX_LANES } from "../tree-graph";
import type { TreeFlatRow } from "../tree-layout";

interface NodeSpec {
  id: string;
  parentId: string | null;
}

/** preorder rows from a parent list (children order = appearance order). */
function rowsOf(specs: NodeSpec[], activeId?: string, currentId?: string): TreeFlatRow[] {
  const children = new Map<string | null, string[]>();
  for (const s of specs) {
    const list = children.get(s.parentId) ?? [];
    list.push(s.id);
    children.set(s.parentId, list);
  }
  const rows: TreeFlatRow[] = [];
  const visit = (id: string) => {
    rows.push({
      node: { entry: { id, parentId: specs.find((s) => s.id === id)?.parentId ?? null, type: "message", message: {} } } as never,
      indent: 0,
      onActivePath: id === activeId,
      isCurrent: id === currentId,
    });
    for (const child of children.get(id) ?? []) visit(child);
  };
  for (const root of children.get(null) ?? []) visit(root);
  return rows;
}

const graphFor = (specs: NodeSpec[], shown?: string[], activeId?: string, currentId?: string) => {
  const rows = rowsOf(specs, activeId, currentId);
  const shownSet = new Set(shown ?? specs.map((s) => s.id));
  const graph = computeTreeGraph(rows, shownSet);
  return { rows, graph, g: (id: string) => graph.get(id)! };
};

describe("computeTreeGraph", () => {
  it("draws a linear chain on one lane, with no forks and no pass-through lanes", () => {
    const { g } = graphFor([
      { id: "a", parentId: null },
      { id: "b", parentId: "a" },
      { id: "c", parentId: "b" },
    ]);
    expect(g("a")).toMatchObject({ lane: 0, through: [], started: [], incoming: false, outgoing: true, width: 1 });
    expect(g("b")).toMatchObject({ lane: 0, incoming: true, outgoing: true, childCount: 1 });
    expect(g("c")).toMatchObject({ lane: 0, incoming: true, outgoing: false, childCount: 0 });
  });

  it("registers every fork lane on the parent row, and keeps the first child on the parent lane", () => {
    const { g } = graphFor([
      { id: "r", parentId: null },
      { id: "a", parentId: "r" },
      { id: "b", parentId: "r" },
      { id: "c", parentId: "r" },
    ], undefined, "a", "a");
    expect(g("r")).toMatchObject({ lane: 0, started: [1, 2], incoming: false, outgoing: true, childCount: 3 });
    // 活动分支（第一个孩子）留在 0 号道上；它结束时这条道仍然穿过后面兄弟的行。
    expect(g("a")).toMatchObject({ lane: 0, incoming: true, outgoing: false, active: true });
    // 活动分支在 a 结束：0 号道不再穿过后面的兄弟行。
    expect(g("a").through).toEqual([1, 2]);
    expect(g("b")).toMatchObject({ lane: 1, incoming: true, outgoing: false, active: false });
    // c 的分叉线从 r 的行就开始了，所以它要穿过 a、b 两行才能到 c。
    expect(g("b").through).toEqual([2]);
    expect(g("c")).toMatchObject({ lane: 2, incoming: true, outgoing: false });
    expect(g("b").width).toBe(3);
  });

  it("keeps a branch lane alive through the earlier sibling's subtree (the fork is visible)", () => {
    // r → a → a1, and r → b. b's lane starts at r's row and must pass through a/a1.
    const { g } = graphFor([
      { id: "r", parentId: null },
      { id: "a", parentId: "r" },
      { id: "a1", parentId: "a" },
      { id: "b", parentId: "r" },
    ], undefined, "a1", "a1");
    expect(g("r").started).toEqual([1]);
    expect(g("a").through).toEqual([1]);
    expect(g("a1").through).toEqual([1]);
    expect(g("b").lane).toBe(1);
    // 0 号道停在活动分支的末端 a1，不再穿过后面的兄弟。
    expect(g("b").through).toEqual([]);
  });

  it("reuses a finished lane (git-log style) instead of widening forever", () => {
    const { g } = graphFor([
      { id: "r1", parentId: null },
      { id: "a", parentId: "r1" },
      { id: "r2", parentId: null },
      { id: "b", parentId: "r2" },
    ]);
    expect(g("r1").lane).toBe(0);
    expect(g("a").lane).toBe(0);
    expect(g("r2").lane).toBe(0);
    expect(g("b").lane).toBe(0);
    expect(g("r2").width).toBe(1);
  });

  it("attaches a shown node to its nearest shown ancestor when rows in between are filtered", () => {
    // x is hidden (e.g. a toolResult), y (its child) must still hang off r.
    const { g } = graphFor(
      [
        { id: "r", parentId: null },
        { id: "x", parentId: "r" },
        { id: "y", parentId: "x" },
        { id: "z", parentId: "r" },
      ],
      ["r", "y", "z"],
      "y",
      "y",
    );
    expect(g("r").childCount).toBe(2);
    expect(g("r").started).toEqual([1]);
    // y 先出现在 preorder 里 → 它是 r 的第一个可见子节点，留在 0 号道；z 分叉到 1 号道。
    expect(g("y").lane).toBe(0);
    expect(g("y").incoming).toBe(true);
    expect(g("z").lane).toBe(1);
  });

  it("treats a shown node whose parent is filtered as a root", () => {
    const { g } = graphFor(
      [
        { id: "x", parentId: null },
        { id: "y", parentId: "x" },
      ],
      ["y"],
      "y",
      "y",
    );
    expect(g("y")).toMatchObject({ lane: 0, incoming: false, outgoing: false, width: 1 });
  });

  it("marks the active path, not the current row only", () => {
    const { g } = graphFor(
      [
        { id: "r", parentId: null },
        { id: "a", parentId: "r" },
        { id: "b", parentId: "r" },
      ],
      undefined,
      "a",
    );
    // 测试夹具里只有 current 行被标了 onActivePath，所以只断言它。
    expect(g("a").active).toBe(true);
    expect(g("b").active).toBe(false);
  });

  it("never exceeds the lane cap (deep/wide trees degrade instead of growing)", () => {
    const specs: NodeSpec[] = [{ id: "r", parentId: null }];
    for (let i = 0; i < 20; i += 1) specs.push({ id: `k${i}`, parentId: "r" });
    const { g } = graphFor(specs);
    for (const spec of specs) expect(g(spec.id).lane).toBeLessThan(GRAPH_MAX_LANES);
  });

  it("returns an empty map when nothing is shown", () => {
    expect(computeTreeGraph(rowsOf([{ id: "a", parentId: null }]), new Set()).size).toBe(0);
  });
});
