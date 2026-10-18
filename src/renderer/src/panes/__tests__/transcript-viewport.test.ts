import { describe, expect, it } from "vitest";
import { GROWTH_CHUNK, INITIAL_MOUNT, AUTO_CEILING, REVEAL_STEP, windowStart } from "../transcript-mount";
import {
  AT_BOTTOM_SLACK_PX,
  REVEAL_AT_TOP_PX,
  initialViewportState,
  mountFor,
  step,
  type ViewportAdapter,
  type ViewportEvent,
  type ViewportMeasurement,
  type ViewportState,
} from "../transcript-viewport";

/**
 * The adapter is the seam: a recorder with fixed DOM facts. Every assertion about
 * "how many layout reads" and "what was written, in what order" is possible
 * because the module has no other way to touch the viewport.
 */
function recorder(initial: Partial<ViewportMeasurement> = {}) {
  const m: ViewportMeasurement = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400, ...initial };
  const reads: ViewportMeasurement[] = [];
  const writes: number[] = [];
  const adapter: ViewportAdapter = {
    measure: () => {
      reads.push({ ...m });
      return { ...m };
    },
    setScrollTop: (px) => {
      writes.push(px);
      m.scrollTop = px;
    },
  };
  return {
    adapter,
    reads,
    writes,
    /** Mutate the "DOM" between events (a growth, a reader scroll, a resize). */
    set: (patch: Partial<ViewportMeasurement>) => Object.assign(m, patch),
    measure: () => m,
  };
}

/** Drive a sequence of events the way the pane's effects do. */
function run(events: Array<ViewportEvent | ((s: ViewportState) => ViewportEvent)>, dom = recorder()) {
  let state = initialViewportState();
  const effects: string[] = [];
  for (const e of events) {
    const event = typeof e === "function" ? e(state) : e;
    const out = step(state, event, dom.adapter);
    state = out.state;
    for (const ef of out.effects) effects.push(ef.type);
  }
  return { state, effects, dom };
}

const submit = (over: Partial<Extract<ViewportEvent, { type: "提交" }>> = {}): ViewportEvent => ({
  type: "提交",
  total: 355,
  transcriptKey: "msg-0",
  loaded: true,
  streaming: false,
  readerAtBottom: false,
  ...over,
});

describe("打开一条会话：首屏挂一屏，跳到底，并欠一次补钉", () => {
  it("mounts one screenful, scrolls to the bottom, and asks for the re-pin", () => {
    const { state, effects, dom } = run([submit()]);
    expect(state.mount).toEqual({ mounted: INITIAL_MOUNT, growing: true });
    expect(dom.writes).toEqual([1000]); // scrollHeight
    expect(effects).toEqual(["请求补钉"]);
    expect(state.jump.owing).toBe(false);
  });

  it("补钉 re-measures and re-pins, because rows can settle after the layout pass", () => {
    const dom = recorder();
    let state = initialViewportState();
    state = step(state, submit(), dom.adapter).state;
    // The rows grew after the first pass — the documented 「停在稍偏上」 case.
    // scrollTop is what the browser would have clamped it to (max = 1080-400).
    dom.set({ scrollHeight: 1080, scrollTop: 680 });
    const out = step(state, { type: "补钉到点" }, dom.adapter);
    expect(dom.writes).toEqual([1000, 1080]);
    expect(out.state.repin).toBe(false);
  });

  it("欠跳只还一次：之后每次提交都不再写", () => {
    const { dom } = run([submit(), submit()]);
    expect(dom.writes).toEqual([1000]);
  });
});

describe("读者主动上滚后暂停自动跟随", () => {
  it("上滚手势到达、浏览器还没移动时，已排补钉也必须取消", () => {
    const dom = recorder({ scrollTop: 600 });
    let state = step(initialViewportState(), submit(), dom.adapter).state;
    dom.set({ scrollTop: 600 });
    state = step(state, { type: "读者上滚", total: 355 }, dom.adapter).state;
    const writes = dom.writes.length;
    state = step(state, { type: "补钉到点" }, dom.adapter).state;
    expect(dom.writes.length).toBe(writes);
    expect(state.followPaused).toBe(true);
  });

  it("暂停后 60px 范围内不恢复，实际回到底部才恢复跟随", () => {
    const dom = recorder();
    let state = step(initialViewportState(), submit(), dom.adapter).state;
    state = step(state, { type: "读者上滚", total: 355 }, dom.adapter).state;
    dom.set({ scrollTop: 590 });
    state = step(state, { type: "滚动已到" }, dom.adapter).state;
    expect(state.followPaused).toBe(true);
    dom.set({ scrollTop: 600 });
    state = step(state, { type: "滚动已到" }, dom.adapter).state;
    expect(state.followPaused).toBe(false);
    dom.set({ scrollHeight: 1021 });
    const writes = dom.writes.length;
    step(state, submit({ streaming: true, readerAtBottom: true }), dom.adapter);
    expect(dom.writes.length).toBe(writes + 1);
  });

  it("离底仍在 60px 内时，上滚后流式增长也不能拉回底部", () => {
    const dom = recorder();
    let state = step(initialViewportState(), submit(), dom.adapter).state;
    // 用户向上滚了 10px，但仍落在贴底松弛范围内。
    dom.set({ scrollTop: 590 });
    state = step(state, { type: "读者上滚", total: 355 }, dom.adapter).state;
    const writesBefore = dom.writes.length;
    dom.set({ scrollHeight: 1021 });
    const out = step(state, submit({ streaming: true, readerAtBottom: false }), dom.adapter);
    expect(dom.writes.length).toBe(writesBefore);
    expect(dom.measure().scrollTop).toBe(590);
    expect(out.state.pinnedHeight).toBe(state.pinnedHeight);
  });
});

describe("贴底跟随是即时的：内容一长高就跟，不留「顶走→拽回」锯齿（2026-10-14）", () => {
  it("增长小于 60px 松弛时也要跟（旧实现在这里漏跟）", () => {
    const dom = recorder();
    let state = step(initialViewportState(), submit(), dom.adapter).state; // 跳底
    const writesBefore = dom.writes.length;
    // 内容长了 21px：离底 21px < 60px 松弛 → 旧实现认为「还在底部」→ 不写
    dom.set({ scrollHeight: 1021 });
    const out = step(state, submit({ streaming: true }), dom.adapter);
    expect(dom.writes.length).toBe(writesBefore + 1); // 立即跟（旧实现这里不写）
    expect(dom.writes.at(-1)).toBe(1021);
    expect(out.state.pinnedHeight).toBe(1021);
  });

  it("连续增长：每一帧都跟，离底始终为 0", () => {
    const dom = recorder();
    let state = step(initialViewportState(), submit(), dom.adapter).state;
    for (let i = 1; i <= 5; i++) {
      dom.set({ scrollHeight: 1000 + i * 21, scrollTop: 1000 + (i - 1) * 21 }); // 浏览器没跟
      state = step(state, submit({ streaming: true }), dom.adapter).state;
      expect(dom.measure().scrollTop).toBe(1000 + i * 21); // 钉到新底
    }
  });

  it("内容没变且不流式的重复提交：零写入、状态身份不变", () => {
    const dom = recorder();
    const first = step(initialViewportState(), submit(), dom.adapter);
    const writes = dom.writes.length;
    const again = step(first.state, submit(), dom.adapter);
    expect(dom.writes.length).toBe(writes);
    expect(again.state).toBe(first.state);
  });
});

describe("读者位置不存：陈旧这一类故障不可表达", () => {
  it("读者已上滚时，流式内容增长不写任何东西", () => {
    const dom = recorder();
    // 打开（跳到底），然后读者自己往上滚 —— 同一个状态继续走，而不是新建一个。
    const state = step(initialViewportState(), submit(), dom.adapter).state;
    expect(dom.writes).toEqual([1000]);
    dom.set({ scrollTop: 0 }); // 1000 - 0 - 400 = 600 > 60 → 不在底部
    const out = step(state, submit({ streaming: true }), dom.adapter);
    expect(dom.writes).toEqual([1000]); // 只有打开那一次写；这一帧什么都没写
    expect(out.state.repin).toBe(false);
  });

  it("读者回到贴底后，同一个事件就会跟", () => {
    const dom = recorder();
    let state = initialViewportState();
    state = step(state, submit(), dom.adapter).state;
    dom.set({ scrollTop: 590 }); // 1000 - 590 - 400 = 10 < 60
    const out = step(state, submit({ streaming: true }), dom.adapter);
    expect(out.effects).toEqual([{ type: "请求补钉" }]);
    expect(out.state.repin).toBe(true);
  });

  it("空快照不花掉跳债：真实内容落地时仍然跳到最新（否则停在窗口顶部）", () => {
    const dom = recorder({ scrollHeight: 0, scrollTop: 0 });
    let state = step(initialViewportState(), submit({ total: 0, transcriptKey: undefined }), dom.adapter).state;
    expect(dom.writes).toEqual([]); // nothing to jump to
    expect(state.jump.owing).toBe(true); // debt NOT spent on the empty snapshot
    dom.set({ scrollHeight: 1000 });
    state = step(state, submit({ total: 80, transcriptKey: "m0" }), dom.adapter).state;
    expect(dom.writes).toEqual([1000]);
    expect(state.jump.owing).toBe(false);
  });

  it("补足问读者意图，不问这一帧的几何（首屏后的迟到长高不再停住补足）", () => {
    const dom = recorder();
    let state = step(initialViewportState(), submit({ total: 355 }), dom.adapter).state;
    expect(state.mount).toEqual({ mounted: INITIAL_MOUNT, growing: true });
    // Late layout (Markdown / highlight / fonts) grew the content past the slack
    // before the idle slice ran; the reader never touched the wheel.
    dom.set({ scrollHeight: 1160, scrollTop: 600 });
    state = step(state, { type: "空闲切片到点", total: 355 }, dom.adapter).state;
    expect(state.mount.mounted).toBeGreaterThan(INITIAL_MOUNT);
    expect(state.mount.growing).toBe(true);
  });

  it("子像素取整（钉到 6815 后量到 6813.9995）不算读者上滚", () => {
    const dom = recorder();
    let state = step(initialViewportState(), submit(), dom.adapter).state; // pinned 1000
    dom.set({ scrollHeight: 1000.4, scrollTop: 600 - 0.0005 });
    state = step(state, { type: "滚动已到" }, dom.adapter).state;
    expect(state.followPaused).toBe(false);
    const out = step(state, submit({ streaming: true, readerAtBottom: true }), dom.adapter);
    expect(out.state.followPaused).toBe(false);
    expect(dom.measure().scrollTop).toBe(1000.4);
  });

  it("流式增长期间拖滚动条上滚：位置明显低于上次钉到的底边 → 停止跟随", () => {
    const dom = recorder();
    let state = step(initialViewportState(), submit(), dom.adapter).state; // 钉到 1000
    expect(state.pinnedHeight).toBe(1000);
    // 内容长高到 1060，同时读者拖滚动条回到 400（可见底边 800 < 钉到的 1000）
    dom.set({ scrollHeight: 1060, scrollTop: 400 });
    state = step(state, { type: "滚动已到" }, dom.adapter).state;
    expect(state.followPaused).toBe(true);
    const writes = dom.writes.length;
    dom.set({ scrollHeight: 1100 });
    step(state, submit({ streaming: true, readerAtBottom: false }), dom.adapter);
    expect(dom.writes.length).toBe(writes); // 不再把他拽回底部
  });

  it("纯内容增长（可见底边没变）不算上滚，继续跟随", () => {
    const dom = recorder();
    let state = step(initialViewportState(), submit(), dom.adapter).state;
    dom.set({ scrollHeight: 1060 }); // 长高，scrollTop 仍是浏览器留下的 600
    state = step(state, { type: "滚动已到" }, dom.adapter).state;
    expect(state.followPaused).toBe(false);
    const out = step(state, submit({ streaming: true, readerAtBottom: true }), dom.adapter);
    expect(dom.measure().scrollTop).toBe(1060);
    expect(out.state.followPaused).toBe(false);
  });

  it("内容增高造成 scroll 事件时不把自动跟随误判为读者暂停", () => {
    const dom = recorder();
    let state = step(initialViewportState(), submit({ readerAtBottom: true }), dom.adapter).state;
    // Browser scroll anchoring/clamping emits scroll as content grows, without user input.
    dom.set({ scrollTop: 600, scrollHeight: 1262 });
    state = step(state, { type: "滚动已到" }, dom.adapter).state;
    expect(state.followPaused).toBe(false);
    dom.set({ scrollHeight: 1300 });
    const out = step(state, submit({ streaming: true, readerAtBottom: true }), dom.adapter);
    expect(dom.measure().scrollTop).toBe(1300);
    expect(out.state.followPaused).toBe(false);
  });

  it("同一帧里不重复排补钉", () => {
    const dom = recorder({ scrollTop: 600 });
    let state = initialViewportState();
    state = step(state, submit(), dom.adapter).state; // jump pins first (scrollTop written)
    const dom2 = recorder({ scrollTop: 600 });
    state = initialViewportState();
    state = step(state, submit(), dom2.adapter).state;
    dom2.set({ scrollTop: 600 });
    const a = step(state, submit({ streaming: true }), dom2.adapter);
    const b = step(a.state, submit({ streaming: true }), dom2.adapter);
    expect(a.effects).toHaveLength(1);
    expect(b.effects).toEqual([]); // already in flight
    expect(dom).toBeDefined();
  });
});

describe("欠跳的四条规则（从已删除的 chat-scroll.ts 搬进转移里）", () => {
  it("快照在途（historyLoaded 长期为假）不冻住已上屏内容：贴底读者仍然跟随", () => {
    const dom = recorder();
    let state = step(initialViewportState(), submit(), dom.adapter).state; // 钉到底
    // 一次历史重读开始了：pane 会 markHistoryLoading，而它可能很慢甚至永远不回来。
    dom.set({ scrollHeight: 1021 });
    const out = step(state, submit({ loaded: false, streaming: true, readerAtBottom: true }), dom.adapter);
    expect(dom.writes.at(-1)).toBe(1021); // 跟随仍然发生
    expect(out.state.jump.owing).toBe(true); // 但跳债重新欠下（不被花掉）
    expect(out.state.pinnedHeight).toBe(1021);
  });

  it("快照在途且读者已上滚：什么都不写", () => {
    const { state, dom } = run([submit({ loaded: false })]);
    expect(state.jump.owing).toBe(true);
    expect(dom.writes).toEqual([]);
  });
  it("面板还没量出高度（隐藏的标签）时保留欠债", () => {
    const dom = recorder({ clientHeight: 0 });
    let state = step(initialViewportState(), submit(), dom.adapter).state;
    expect(dom.writes).toEqual([]);
    expect(state.jump.owing).toBe(true);
    // 这一段钉的是**规则语义**，不是活缺陷：`hadContent` 问的是「之前有没有一个值得
    // 保住的位置」（mounted > 0），而不是「那条转录是否曾以非零高度量过」。两者的差别
    // 只在「容器从没被量过」时显现，而今天够不到那个状态 —— 隐藏标签用的是
    // `visibility: hidden`（布局盒还在），探针 `--bg-load` 3/3 次量到后台加载完就是
    // 底部（见 module 头部同名小节）。一旦谁把隐藏改成 `display: none`，这条会提醒他
    // 该加的那个字段。
    dom.set({ clientHeight: 400 });
    state = step(state, submit(), dom.adapter).state;
    expect(dom.writes).toEqual([]);
    expect(state.jump.owing).toBe(false);
  });

  it("刷新（尾部刷新）落在已上滚的读者身上时，清掉欠债而不是偷走他的位置", () => {
    const dom = recorder();
    let state = step(initialViewportState(), submit(), dom.adapter).state;
    expect(dom.writes).toEqual([1000]);
    dom.set({ scrollTop: 0 }); // the reader scrolls away
    // 一次重取总是先经过「加载在途」，那就是重新起债的地方。
    state = step(state, submit({ loaded: false }), dom.adapter).state;
    expect(state.jump.owing).toBe(true);
    state = step(state, submit(), dom.adapter).state;
    expect(dom.writes).toEqual([1000]); // 没有第二次写
    expect(state.jump.owing).toBe(false);
  });

  it("刷新落在贴底的读者身上时，仍然跟着尾部走", () => {
    const dom = recorder();
    let state = step(initialViewportState(), submit(), dom.adapter).state;
    state = step(state, submit({ loaded: false }), dom.adapter).state;
    const out = step(state, submit(), dom.adapter);
    expect(dom.writes).toEqual([1000, 1000]);
    expect(out.effects).toEqual([{ type: "请求补钉" }]);
  });

  it("新转录落在已上滚的读者身上时，不抢他的位置", () => {
    const dom = recorder({ scrollTop: 0 }); // scrolled up
    let state = initialViewportState();
    // First transcript open: hadContent=false → jump regardless of atBottom.
    state = step(state, submit({ transcriptKey: "a" }), dom.adapter).state;
    expect(dom.writes).toEqual([1000]);
    // Now a DIFFERENT transcript lands while the reader is scrolled up.
    dom.set({ scrollTop: 0, scrollHeight: 2000 });
    state = step(state, submit({ transcriptKey: "b" }), dom.adapter).state;
    expect(dom.writes).toEqual([1000]); // no second jump: his position is kept
    expect(state.jump.owing).toBe(false);
    expect(state.mount.mounted).toBe(INITIAL_MOUNT); // and the budget started over
  });
});

describe("加载更早：捕获 → 补偿 → 解锁，一步都不许乱", () => {
  const growToCeiling = (dom: ReturnType<typeof recorder>) => {
    let state = step(initialViewportState(), submit(), dom.adapter).state;
    for (let i = 0; i < 100 && state.mount.growing; i++) {
      state = step(state, { type: "空闲切片到点", total: 355 }, dom.adapter).state;
    }
    return state;
  };

  it("捕获锚点、按 REVEAL_STEP 生长，补偿发生在下一个提交里", () => {
    const dom = recorder({ scrollTop: 500, scrollHeight: 3000, clientHeight: 400 });
    let state = growToCeiling(dom);
    expect(state.mount.mounted).toBe(AUTO_CEILING);
    dom.set({ scrollTop: 500 }); // the reader scrolls up, then asks for older

    const asked = step(state, { type: "请求更早", total: 355 }, dom.adapter);
    state = asked.state;
    expect(state.reveal.anchor).toEqual({ top: 500, height: 3000 });
    expect(state.mount.mounted).toBe(AUTO_CEILING + REVEAL_STEP);
    expect(dom.writes).toEqual([3000]); // nothing written at capture time

    // The new rows are on screen now: height grew by exactly the compensation.
    dom.set({ scrollHeight: 3000 + 1500 });
    const applied = step(state, submit(), dom.adapter);
    state = applied.state;
    expect(dom.writes).toEqual([3000, 500 + 1500]); // top + (new - old)
    expect(applied.effects).toEqual([{ type: "请求解锁" }]);
    expect(state.reveal.anchor).toBeNull();

    const unlocked = step(state, { type: "解锁已到" }, dom.adapter);
    expect(unlocked.state.reveal.locked).toBe(false);
  });

  it("锁住期间的重复请求不读布局也不生长", () => {
    const dom = recorder({ scrollTop: 500 });
    let state = growToCeiling(dom);
    state = step(state, { type: "请求更早", total: 355 }, dom.adapter).state;
    const readsBefore = dom.reads.length;
    const again = step(state, { type: "请求更早", total: 355 }, dom.adapter);
    expect(again.effects).toEqual([]);
    expect(again.state.mount).toBe(state.mount);
    expect(dom.reads.length).toBe(readsBefore); // 0 reads: nothing viewport-related to decide
  });

  it("没有更早的消息时不读布局", () => {
    const dom = recorder();
    let state = step(initialViewportState(), submit({ total: 5 }), dom.adapter).state;
    const readsBefore = dom.reads.length;
    const out = step(state, { type: "请求更早", total: 5 }, dom.adapter);
    expect(out.state).toBe(state);
    expect(dom.reads.length).toBe(readsBefore);
  });

  it("换转录会让在飞的锚点作废（它属于上一条列表）", () => {
    const dom = recorder({ scrollTop: 500, scrollHeight: 3000 });
    let state = growToCeiling(dom);
    state = step(state, { type: "请求更早", total: 355 }, dom.adapter).state;
    const out = step(state, submit({ transcriptKey: "another-transcript" }), dom.adapter);
    expect(out.state.reveal.anchor).toBeNull();
  });
});

describe("布局读预算：每次事件至多一次，什么都不做的事件读零次", () => {
  it("每个会决策的事件恰好读一次", () => {
    const dom = recorder({ scrollTop: 600 });
    let state = initialViewportState();
    const before = () => dom.reads.length;
    for (const event of [submit(), submit({ streaming: true }), { type: "空闲切片到点", total: 355 } as const]) {
      const n = before();
      state = step(state, event, dom.adapter).state;
      expect(dom.reads.length - n).toBe(1);
    }
    const n = before();
    state = step(state, { type: "补钉到点" }, dom.adapter).state;
    expect(dom.reads.length - n).toBe(1);
  });

  it("解锁与已补完的切片不读布局", () => {
    const dom = recorder();
    let state = initialViewportState();
    const n0 = dom.reads.length;
    state = step(state, { type: "解锁已到" }, dom.adapter).state;
    expect(dom.reads.length).toBe(n0);
    // mounted=0 → 没有生长在飞
    state = step(state, { type: "空闲切片到点", total: 355 }, dom.adapter).state;
    expect(dom.reads.length).toBe(n0);
  });

  it("读者上滚之后停止补足，且不再读布局", () => {
    const dom = recorder({ scrollTop: 0 }); // never at bottom
    let state = step(initialViewportState(), submit(), dom.adapter).state;
    // The open's jump set the reader at the bottom; simulate scrolling away.
    dom.set({ scrollTop: 0 });
    const after = step(state, { type: "空闲切片到点", total: 355 }, dom.adapter).state;
    expect(after.mount.growing).toBe(false);
    const reads = dom.reads.length;
    const again = step(after, { type: "空闲切片到点", total: 355 }, dom.adapter).state;
    expect(again.mount.mounted).toBe(after.mount.mounted);
    expect(dom.reads.length).toBe(reads); // stopped: nothing left to decide
  });

  it("空闲切片一次走 GROWTH_CHUNK，直到上限", () => {
    const dom = recorder({ scrollTop: 600 });
    const { state } = run(
      [submit(), ...Array.from({ length: 40 }, () => ({ type: "空闲切片到点", total: 355 }) as ViewportEvent)],
      dom,
    );
    expect(state.mount.mounted).toBe(AUTO_CEILING);
    expect(state.mount.growing).toBe(false);
  });
});

describe("阈值只有一个定义", () => {
  it("贴底判定与 adapter 的数字一致", () => {
    const dom = recorder({ scrollHeight: 1000, scrollTop: 1000 - 400 - (AT_BOTTOM_SLACK_PX - 1), clientHeight: 400 });
    expect(dom.measure().scrollHeight - dom.measure().scrollTop - dom.measure().clientHeight).toBe(AT_BOTTOM_SLACK_PX - 1);
    let state = step(initialViewportState(), submit(), dom.adapter).state;
    dom.set({ scrollTop: 1000 - 400 - (AT_BOTTOM_SLACK_PX + 1) });
    const out = step(state, submit({ streaming: true }), dom.adapter);
    expect(out.effects).toEqual([]); // one pixel past the slack → no follow
    state = out.state;
    dom.set({ scrollTop: 1000 - 400 - (AT_BOTTOM_SLACK_PX - 1) });
    expect(step(state, submit({ streaming: true }), dom.adapter).effects).toEqual([{ type: "请求补钉" }]);
  });
});

describe("无变化的转移身份稳定（否则 pane 的 dispatch→render→dispatch 会自激）", () => {
  it("重复派发同一个「提交」只改一次状态", () => {
    const dom = recorder({ scrollTop: 600 });
    const first = step(initialViewportState(), submit(), dom.adapter);
    const again = step(first.state, submit(), dom.adapter);
    expect(again.state).toBe(first.state); // same object → no re-render, no loop
    expect(again.effects).toEqual([]);
  });

  it("已经解锁过之后再收到「解锁已到」不改状态", () => {
    const state = initialViewportState();
    expect(step(state, { type: "解锁已到" }, recorder().adapter).state).toBe(state);
  });

  it("补钉到点在没有补钉在飞时不改状态", () => {
    const dom = recorder({ scrollTop: 600 });
    const state = step(initialViewportState(), submit(), dom.adapter).state; // repin 仍是 false
    expect(state.repin).toBe(false);
    expect(step(state, { type: "补钉到点" }, dom.adapter).state).toBe(state);
  });

  it("没有任何东西可补的切片不改状态", () => {
    const dom = recorder({ scrollTop: 600 });
    const state = step(initialViewportState(), submit(), dom.adapter).state;
    const settledState = step(state, submit({ streaming: true }), dom.adapter).state; // repin=true
    const pinned = step(settledState, { type: "补钉到点" }, dom.adapter).state;
    expect(pinned.repin).toBe(false);
    expect(step(pinned, { type: "补钉到点" }, dom.adapter).state).toBe(pinned);
  });
});

describe("滚轮上滚：阈值住在视口里，JSX 不做布局读", () => {
  it("快到顶时往上滚 = 请求更早（同一个动作、同一个锚点）", () => {
    const dom = recorder({ scrollTop: 40, scrollHeight: 3000, clientHeight: 400 });
    let state = step(initialViewportState(), submit(), dom.adapter).state;
    for (let i = 0; i < 100 && state.mount.growing; i++) {
      state = step(state, { type: "空闲切片到点", total: 355 }, dom.adapter).state;
    }
    dom.set({ scrollTop: 40 }); // 距顶 40 < REVEAL_AT_TOP_PX
    const out = step(state, { type: "读者上滚", total: 355 }, dom.adapter);
    expect(out.state.reveal.anchor).toEqual({ top: 40, height: 3000 });
    expect(out.state.mount.mounted).toBe(AUTO_CEILING + REVEAL_STEP);
  });

  it("还没到顶不加载更早，但立即暂停跟随", () => {
    const dom = recorder({ scrollTop: REVEAL_AT_TOP_PX + 1, scrollHeight: 3000 });
    const state = step(initialViewportState(), submit(), dom.adapter).state;
    const out = step(state, { type: "读者上滚", total: 355 }, dom.adapter);
    expect(out.state.followPaused).toBe(true);
    expect(out.state.mount).toBe(state.mount);
    expect(out.state.reveal.anchor).toBeNull();
  });

  it("锁着的时候不读布局", () => {
    const dom = recorder({ scrollTop: 10 });
    let state = step(initialViewportState(), submit(), dom.adapter).state;
    state = step(state, { type: "请求更早", total: 355 }, dom.adapter).state; // locks
    const reads = dom.reads.length;
    const out = step(state, { type: "读者上滚", total: 355 }, dom.adapter);
    expect(out.state.followPaused).toBe(true);
    expect(out.state.reveal).toBe(state.reveal);
    expect(dom.reads.length).toBe(reads);
  });
});

describe("流式追加不许把已经在挂的行挤出窗口（真机回归）", () => {
  it("一条会话从 1 条长到 3 条：窗口始终包含最早那条", () => {
    const dom = recorder();
    let state = step(initialViewportState(), submit({ total: 1, transcriptKey: "u1" }), dom.adapter).state;
    expect(state.mount.mounted).toBe(1);
    state = step(state, submit({ total: 2, transcriptKey: "u1", streaming: true }), dom.adapter).state;
    // 窗口 = total - mounted：如果 mounted 还停在 1，用户气泡就被挤出去了。
    expect(windowStart(2, state.mount.mounted)).toBe(0);
    state = step(state, submit({ total: 3, transcriptKey: "u1", streaming: true }), dom.adapter).state;
    expect(windowStart(3, state.mount.mounted)).toBe(0);
  });
});

describe("上滚读历史期间新消息到达：窗口起点不许动（真机回归 2026-10-16）", () => {
  /**
   * 尾部锚定的窗口是 `total - mounted`：mounted 停在 60 时，每来一条新消息
   * 最旧那一行就从读者**上方**被抽走。`overflow-anchor: none` 是我们自己关的
   * （见 `.chat-scroll` 的注释），所以没人补偿 —— 读者读的那一行会被顶上去
   * 一个行高。真机实测（`scripts/diagnose-send-jump.mjs`，1200 条会话）：
   * 上滚到离底 1440px 后按回车发送 → 视口那一行位移 **-174px**，而跟随即停
   * （读者本来就不在底部）→ 他就停在那边（用户报告：「页面跳上去了，很奇怪」）。
   */
  function readerAtCeiling() {
    const dom = recorder({ scrollTop: 600 });
    let state = step(initialViewportState(), submit({ total: 355, transcriptKey: "m0" }), dom.adapter).state;
    for (let i = 0; i < 40 && state.mount.growing; i += 1) {
      state = step(state, { type: "空闲切片到点", total: 355 }, dom.adapter).state;
    }
    expect(state.mount.mounted).toBe(AUTO_CEILING);
    // 读者上滚（不在顶部，所以只暂停跟随、不请求更早）。
    dom.set({ scrollTop: 500 });
    state = step(state, { type: "读者上滚", total: 355 }, dom.adapter).state;
    expect(state.followPaused).toBe(true);
    return { dom, state };
  }

  it("窗口跟着总量长：起点不动、最旧那一行留在窗口里、读者零写入", () => {
    const { dom, state } = readerAtCeiling();
    const startBefore = windowStart(355, state.mount.mounted); // 295
    const writesBefore = dom.writes.length;
    const first = step(state, submit({ total: 356, transcriptKey: "m0", readerAtBottom: false }), dom.adapter);
    expect(windowStart(356, first.state.mount.mounted)).toBe(startBefore);
    // 连续两条（回合里的用户消息 + 助手消息）也要各自吸收：内部 if 少了 total
    // 记账的话，第二次就会按「从 355 长到 357」多吸收一条。
    const second = step(first.state, submit({ total: 357, transcriptKey: "m0", readerAtBottom: false }), dom.adapter);
    expect(windowStart(357, second.state.mount.mounted)).toBe(startBefore);
    expect(dom.writes.length).toBe(writesBefore); // 读者没滚，就什么都不要写
  });

  it("贴底读者不受影响：窗口照旧滑动（60 条是滚动可见性的契约）", () => {
    const dom = recorder({ scrollTop: 600 });
    let state = step(initialViewportState(), submit({ total: 355, transcriptKey: "m0" }), dom.adapter).state;
    for (let i = 0; i < 40 && state.mount.growing; i += 1) {
      state = step(state, { type: "空闲切片到点", total: 355 }, dom.adapter).state;
    }
    const out = step(state, submit({ total: 356, transcriptKey: "m0", readerAtBottom: true }), dom.adapter);
    expect(out.state.mount.mounted).toBe(AUTO_CEILING);
    expect(windowStart(356, out.state.mount.mounted)).toBe(296);
  });
});

describe("同转录快照重应用把贴底读者顶走：钉回（早绘修正，2026-10-14）", () => {
  /** 早绘（贴底跳债已花）→ 快照重应用把上方加厚 1200px。 */
  function openedAtBottom() {
    const dom = recorder();
    let state = step(initialViewportState(), submit({ total: 109, transcriptKey: "m0" }), dom.adapter).state;
    // 跳底已写：读者在底部（scrollHeight 1000，clientHeight 400，scrollTop 1000 → 物理上被夹）。
    dom.set({ scrollTop: 600, scrollHeight: 1000 }); // 夹后的贴底（600+400=1000）
    return { dom, state };
  }
  it("贴底位为真时：快照加厚上方内容后把读者钉回底部", () => {
    const { dom, state } = openedAtBottom();
    // 挂载请求落地：total 修正为 169，上方多了折叠条 + 若干行 → scrollHeight +1200，
    // 浏览器把 scrollTop 夹在原地（读者被顶离底部 1200px）。
    dom.set({ scrollHeight: 2200 });
    const out = step(state, submit({ total: 169, transcriptKey: "m0", readerAtBottom: true }), dom.adapter);
    expect(out.state.jump.owing).toBe(false); // 跳债不重花（不是换转录）
    expect(dom.writes.at(-1)).toBe(2200); // 钉回新的底部
  });
  it("真上滚（贴底位已清）时：快照替换不偷走读者的位置", () => {
    const { dom, state } = openedAtBottom();
    const writesBefore = dom.writes.length; // 第一次提交的跳底写入已存在
    dom.set({ scrollHeight: 2200 });
    const out = step(state, submit({ total: 169, transcriptKey: "m0", readerAtBottom: false }), dom.adapter);
    // 无新写入：他正在读的位置就是他的位置。
    expect(dom.writes.length).toBe(writesBefore);
    expect(out.state.jump.owing).toBe(false);
  });
  it("换转录（身份键变了）不享受钉回：跳债规则依旧", () => {
    const dom = recorder({ scrollTop: 300 });
    let state = step(initialViewportState(), submit({ total: 100, transcriptKey: "m0" }), dom.adapter).state;
    dom.set({ scrollTop: 500, scrollHeight: 2000 });
    const out = step(state, submit({ total: 100, transcriptKey: "m1", readerAtBottom: true }), dom.adapter);
    // 换转录走 nextJumpToNewest：读者上滚过（hadContent && !atBottom）→ 不跳、不钉。
    expect(dom.writes.at(-1)).not.toBe(2000);
  });
});

describe("转录身份跨重新解析稳定（2026-10-17）", () => {
  it("同一条会话被重新解析（消息对象全换、key 不变）不重置挂载预算", () => {
    const dom = recorder();
    const key = "tab-1\u0000/home/u/.pi/agent/sessions/a.jsonl";
    let state = step(initialViewportState(), submit({ total: 109, transcriptKey: key }), dom.adapter).state;
    // 读者贴底，空闲切片把预算补到上限（模拟首屏之后的正常补足）。
    dom.set({ scrollTop: 600, scrollHeight: 1000, clientHeight: 400 });
    for (let i = 0; i < 40; i++) {
      state = step(state, { type: "空闲切片到点", total: 109 }, dom.adapter).state;
    }
    expect(state.mount.mounted).toBe(AUTO_CEILING);

    // 挂载快照落地：消息对象是新的一批，但同一条 sessionPath → 预算必须原样。
    const reparse = step(state, submit({ total: 109, transcriptKey: key }), dom.adapter);
    expect(reparse.state.mount.mounted).toBe(AUTO_CEILING);

    // 换另一条会话（path 变了）→ 从一屏重来。
    const switched = step(
      reparse.state,
      submit({ total: 109, transcriptKey: "tab-1\u0000/home/u/.pi/agent/sessions/b.jsonl" }),
      dom.adapter,
    );
    expect(switched.state.mount.mounted).toBe(INITIAL_MOUNT);
  });
});


describe("冷开路径：瞬时离底把 growing 置 false 之后必须能重新起债（2026-10-17 真机回归）", () => {
  const stateWith = (patch: Partial<ViewportState>): ViewportState => ({
    ...initialViewportState(),
    transcriptKey: "tab-1 /s/a.jsonl",
    total: 109,
    mount: { mounted: INITIAL_MOUNT, growing: false },
    ...patch,
  });

  it("贴底读者（followPaused=false）→ 重新 growing，空闲切片才会继续补", () => {
    expect(mountFor(stateWith({}), 109, "tab-1 /s/a.jsonl")).toEqual({
      mounted: INITIAL_MOUNT,
      growing: true,
    });
  });

  it("到了 AUTO_CEILING 就不再空转 idle 循环", () => {
    const state = stateWith({ mount: { mounted: AUTO_CEILING, growing: false } });
    expect(mountFor(state, 300, "tab-1 /s/a.jsonl").growing).toBe(false);
  });

  it("读者上滚（followPaused）时不许重新起债", () => {
    const state = stateWith({ followPaused: true });
    expect(mountFor(state, 109, "tab-1 /s/a.jsonl").growing).toBe(false);
  });
});
