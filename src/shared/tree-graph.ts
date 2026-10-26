/**
 * 会话图谱（Session Graph）—— 把会话树的**可见行**算成 git-graph 形状的泳道。
 *
 * 为什么换掉旧设计（2026-10-18）：旧行用「每层 14px 缩进 + 每分支一个 12px
 * ASCII 字符列」表达层级，分支靠 `├ └ │` 拼出来；深一层缩进就吃掉一列，分支一多
 * 就分不清哪条线连哪一行（用户：「根本看不清具体的分支」）。这里改成真正的泳道：
 *
 *  - 每条**分叉出来的分支**占一条泳道（x = lane × LANE_W），从分叉行一直画到
 *    它的子树结束；分叉点画曲线，兄弟分支以竖线穿过正在浏览的那支；
 *  - 第一个子节点（活动分支优先）留在父泳道上 —— 所以「当前路径」天然是一条
 *    连续的线，不需要额外的缩进列；
 *  - 泳道会在一条分支结束后被复用（同 git log），宽度不会随会话变长而膨胀。
 *
 * 纯函数、无 DOM：输入是 `flattenTree` 的 preorder 行 + 可见 id 集合，输出
 * 行 id → 该行要画的线段。窗口化/滚动/选中都不影响几何。
 */
import type { TreeFlatRow } from "./tree-layout";

/** 一条泳道的宽度（px）。行高 24px 时，曲线半径 5 仍留得下。 */
export const GRAPH_LANE_W = 14;
/** 最多画几条泳道；超出时后面的分叉共用最后一条（极深的分叉宁可变糊也不无限变宽）。 */
export const GRAPH_MAX_LANES = 10;

export interface TreeGraphRow {
  /** 本行节点所在的泳道。 */
  lane: number;
  /** 穿过本行（上到下）的其它泳道。 */
  through: number[];
  /** 在本行分叉出去的泳道（从本行中心拐下去）。 */
  started: number[];
  /** 本行泳道在中心之上有线段（不是这条泳道的起点）。 */
  incoming: boolean;
  /** 本行泳道在中心之下还有线段（还有后续节点）。 */
  outgoing: boolean;
  /** 直接子节点数（可见的）；0 表示叶子，不画折叠按钮。 */
  childCount: number;
  /** 本行是否在当前会话路径上（用于强调色）。 */
  active: boolean;
  /** 本行需要多宽（泳道数）。 */
  width: number;
}

interface Interval {
  lane: number;
  start: number;
  end: number;
}

const EMPTY: TreeGraphRow = {
  lane: 0,
  through: [],
  started: [],
  incoming: false,
  outgoing: false,
  childCount: 0,
  active: false,
  width: 1,
};

/**
 * @param all   `flattenTree` 的完整 preorder 行（未过滤）。
 * @param shown 实际要渲染的 id（可见 + 折叠后）；其它行不占泳道，但仍是祖先链的一部分。
 */
export function computeTreeGraph(all: readonly TreeFlatRow[], shown: ReadonlySet<string>): Map<string, TreeGraphRow> {
  const out = new Map<string, TreeGraphRow>();
  if (shown.size === 0) return out;

  // 1) 可见行（保持 preorder）与「最近的可见祖先」。
  const rows: TreeFlatRow[] = [];
  const parentOf = new Map<string, string | null>();
  const stack: string[] = [];
  for (const row of all) {
    const id = row.node.entry.id;
    const parent = row.node.entry.parentId ?? null;
    // 祖先栈：preorder 下，栈顶就是直接父节点；被过滤掉的祖先留在栈里。
    while (stack.length > 0 && stack[stack.length - 1] !== parent) stack.pop();
    if (shown.has(id)) {
      rows.push(row);
      let p = stack.length - 1;
      while (p >= 0 && !shown.has(stack[p]!)) p -= 1;
      parentOf.set(id, p >= 0 ? stack[p]! : null);
    }
    stack.push(id);
  }
  if (rows.length === 0) return out;

  const index = new Map<string, number>();
  rows.forEach((row, i) => index.set(row.node.entry.id, i));
  const children = new Map<string, string[]>();
  const roots: string[] = [];
  for (const row of rows) {
    const id = row.node.entry.id;
    const parent = parentOf.get(id) ?? null;
    if (parent === null || !index.has(parent)) {
      roots.push(id);
      continue;
    }
    const list = children.get(parent) ?? [];
    list.push(id);
    children.set(parent, list);
  }

  // 2) 逻辑泳道：前向一遍，无递归（长会话的深度可以上千）。
  //    - 根 / 非首个子节点各占一条**逻辑**泳道；
  //    - 首个子节点留在父泳道上（所以「当前路径」天然连续）；
  //    - 分叉泳道的**起点是父行**（它要以竖线穿过中间兄弟的子树，直到自己第一个节点）；
  //    - 泳道的终点是「这条线上最后一个节点」，不是整棵子树的末尾 —— 分支在它的
  //      末端结束，而不是延伸到所有兄弟都画完（这正是旧设计看不清的地方）。
  const logicalOf = new Map<string, number>();
  const logicalStart = new Map<number, number>();
  const logicalEnd = new Map<number, number>();
  const pending = new Map<string, number>();
  let nextLogical = 0;

  rows.forEach((row, i) => {
    const id = row.node.entry.id;
    const parent = parentOf.get(id) ?? null;
    let logical: number;
    if (parent === null || !index.has(parent)) {
      logical = nextLogical++;
      logicalStart.set(logical, i);
    } else if ((children.get(parent) ?? [])[0] === id) {
      logical = logicalOf.get(parent)!;
    } else {
      logical = pending.get(id) ?? nextLogical++;
      if (!logicalStart.has(logical)) logicalStart.set(logical, index.get(parent)!);
    }
    logicalOf.set(id, logical);
    logicalEnd.set(logical, i); // 这条线上最新的节点
    // 本行分叉出去的其余子节点：各自从**这一行**开始一条逻辑泳道。
    const kids = children.get(id) ?? [];
    for (let k = 1; k < kids.length; k += 1) {
      const childId = kids[k]!;
      const childLogical = nextLogical++;
      logicalStart.set(childLogical, i);
      logicalEnd.set(childLogical, i);
      pending.set(childId, childLogical);
    }
  });

  // 3) 显示泳道：按起点排序后贪心复用（同 git log），宽而不是无限增长。
  interface DisplayInterval { display: number; start: number; end: number; }
  const displayOf = new Map<number, number>();
  const intervals: DisplayInterval[] = [];
  const displayEnd: number[] = [];
  const logicals = [...logicalStart.keys()].sort(
    (a, b) => (logicalStart.get(a)! - logicalStart.get(b)!) || a - b,
  );
  for (const logical of logicals) {
    const start = logicalStart.get(logical)!;
    const end = logicalEnd.get(logical)!;
    let display = displayEnd.findIndex((laneEnd) => laneEnd < start);
    if (display < 0) display = displayEnd.length;
    if (display > GRAPH_MAX_LANES - 1) display = GRAPH_MAX_LANES - 1;
    displayOf.set(logical, display);
    displayEnd[display] = Math.max(displayEnd[display] ?? -1, end);
    intervals.push({ display, start, end });
  }

  // 4) 逐行产出要画的线段。
  const activeLaneId = (() => {
    const current = rows.find((row) => row.isCurrent);
    if (current) return displayOf.get(logicalOf.get(current.node.entry.id)!)!;
    const onPath = rows.find((row) => row.onActivePath);
    return onPath ? displayOf.get(logicalOf.get(onPath.node.entry.id)!)! : undefined;
  })();

  rows.forEach((row, i) => {
    const id = row.node.entry.id;
    const ownLogical = logicalOf.get(id)!;
    const lane = displayOf.get(ownLogical)!;
    const own = intervals.find((it) => it.display === lane && it.start <= i && it.end >= i);
    const started = [...new Set(intervals.filter((it) => it.start === i && it.display !== lane).map((it) => it.display))];
    const active = row.isCurrent
      || (activeLaneId !== undefined && row.onActivePath && lane === activeLaneId);
    const through = [...new Set(intervals
      .filter((it) => it.display !== lane && !started.includes(it.display) && it.start <= i && it.end >= i)
      .map((it) => it.display))];
    const width = Math.max(lane, ...through, ...started) + 1;
    out.set(id, {
      lane,
      through,
      started,
      incoming: own !== undefined && own.start < i,
      outgoing: own !== undefined && own.end > i,
      childCount: (children.get(id) ?? []).length,
      active,
      width,
    });
  });

  return out;
}

/** 图谱行的缺省值（找不到时的安全回退：一条泳道、无连线）。 */
export function emptyGraphRow(): TreeGraphRow {
  return { ...EMPTY, through: [], started: [] };
}
