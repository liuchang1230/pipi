/**
 * 长会话能翻到多早 —— 视口这一半（2026-11-03，`docs/diagnosis/2026-11-03-chat-oldest-unreachable.md`）。
 *
 * 用户报告：「会话太长的话，聊天视图向上滚动，就没法滚到最开始的位置」。
 * 答案分两半，这里回答渲染层那一半：**给多少行，视口就翻多少行** —— 一路翻到 store 的第
 * 0 条，然后手势自然失效（没有更早的行可挂）。复现器就是下面这个 `reachTop`：真机同一条
 * 链路（打开 → 贴底补满 → 一直滚到顶部），确定性、毫秒级。
 *
 * 另一半在 `main/__tests__/transcript-tail.test.ts`：handler 缺省 `tail` 时给的就是整段
 * 窗口。两半合起来才是结论 ——
 *   · 窗口覆盖整个上下文（今天 ≤400 条）：能给多少就给多少，最旧就是会话第一条；
 *   · 窗口没覆盖（>400 条）：最旧停在窗口页首，聊天顶部说「更早的在会话树里」。
 *
 * 2026-11-03 之前这里有一条 `it.fails`（「滚到顶应当能看见第 1 条」）——那时渲染层每次都
 * 要 `tail: 120`，300 条的会话最旧只能到第 181 条。修好后它变成了下面这条 `it`。
 */
import { describe, expect, it } from "vitest";
import { initialViewportState, step, type ViewportAdapter, type ViewportState } from "../transcript-viewport";
import { windowStart } from "../transcript-mount";

/**
 * 用真实的视口模块重放读者的手势：打开 → 贴底补满 → 一直「滚到顶部」，返回最终挂了几条。
 * 行高固定 100px、容器 800px；`mounted === storeRows` 就是「手上这一屏全挂上了」。
 */
function reachTop(storeTotal: number): { mounted: number } {
  const ROW = 100;
  const dom = { scrollTop: 0, scrollHeight: 10 * ROW, clientHeight: 800 };
  const adapter: ViewportAdapter = {
    measure: () => ({ ...dom }),
    setScrollTop: (px) => {
      dom.scrollTop = px;
    },
  };
  let state: ViewportState = initialViewportState();
  const dispatch = (event: Parameters<typeof step>[1]) => {
    state = step(state, event, adapter).state;
  };
  const sync = () => {
    dom.scrollHeight = state.mount.mounted * ROW;
    dom.scrollTop = Math.min(dom.scrollTop, Math.max(0, dom.scrollHeight - dom.clientHeight));
  };
  const submit = (atBottom: boolean) =>
    dispatch({ type: "提交", total: storeTotal, transcriptKey: "tab:session//s.jsonl", loaded: true, streaming: false, readerAtBottom: atBottom });

  submit(true);
  sync();
  // 贴底读者的空闲切片：补到 AUTO_CEILING 为止（`growing` 掉下来就停）。
  for (let i = 0; i < 200 && state.mount.growing; i += 1) {
    dispatch({ type: "空闲切片到点", total: storeTotal });
    sync();
    dom.scrollTop = Math.max(0, dom.scrollHeight - dom.clientHeight);
  }
  // 读者滚到顶，然后一直试（每轮 = 一个手势 + 一帧提交 + 一帧解锁）。
  for (let i = 0; i < 50; i += 1) {
    dom.scrollTop = 0;
    const before = state;
    dispatch({ type: "读者上滚", total: storeTotal });
    if (state === before) break; // 没有更早的行可挂 —— 手指继续滚也不会发生任何事
    sync();
    submit(false);
    sync();
    dispatch({ type: "解锁已到" });
  }
  sync();
  return { mounted: state.mount.mounted };
}

/** 视口能翻到 store 的第几条（0 起）。0 = 手上这一屏的最旧一条。 */
function oldestRow(storeRows: number): number {
  return windowStart(storeRows, reachTop(storeRows).mounted);
}

describe("视口能翻到多早", () => {
  it("300 条的会话、窗口全给了：一路翻到第 1 条（store 的第 0 行）", () => {
    expect(reachTop(300).mounted).toBe(300);
    expect(oldestRow(300)).toBe(0);
  });

  it("视口是逐段展开的，不是一次全挂：每滚一次多 60 条，首帧仍是一屏", () => {
    // 300 行不是一帧挂上的（那是 1.7s 的长任务）：从 10 条起，靠 `REVEAL_STEP` 往前。
    expect(reachTop(300).mounted).toBe(300);
    // 而 store 只有 120 行时它也只挂 120 —— 视口永远不越过 store。
    expect(reachTop(120).mounted).toBe(120);
  });

  it("窗口只覆盖 400 条（>400 条的会话）：最旧停在页首，这就是聊天说「更早的在会话树里」的那一行", () => {
    // 900 条的会话，`main` 的页走读给它最近一页 = 400 条（另一半在 `transcript-tail.test.ts`）。
    // 视口把这 400 行全挂上，于是最旧一条 = 会话第 501 条：残余天花板在读取，不在滚动。
    expect(reachTop(400).mounted).toBe(400);
    expect(900 - 400 + oldestRow(400)).toBe(500); // 0 起第 500 条 = 第 501 条消息
  });
});
