import { describe, expect, it } from "vitest";
import { initialViewportState, step, type ViewportAdapter, type ViewportMeasurement, type ViewportState } from "../transcript-viewport";

/** 「输入一个对话后，页面停在/跳回之前的对话位置」——发送必须恢复跟随。 */
function dom(initial: ViewportMeasurement) {
  const m = { ...initial };
  const writes: number[] = [];
  const adapter: ViewportAdapter = {
    measure: () => ({ ...m }),
    setScrollTop: (px) => {
      writes.push(px);
      m.scrollTop = Math.min(px, m.scrollHeight - m.clientHeight);
    },
  };
  return { m, writes, adapter };
}

const submit = (total: number, streaming = false) =>
  ({ type: "提交", total, transcriptKey: "tab\0s.jsonl", loaded: true, streaming, readerAtBottom: true }) as const;

function openedAtBottom(d: ReturnType<typeof dom>): ViewportState {
  let s = initialViewportState();
  s = step(s, submit(60), d.adapter).state;
  s = step(s, { type: "补钉到点" }, d.adapter).state;
  return s;
}

describe("读者发送", () => {
  it("贴底时触摸板往上蹭了几像素（跟随被暂停）后发送：回到底部并继续跟随", () => {
    const d = dom({ scrollTop: 0, scrollHeight: 20_000, clientHeight: 500 });
    let s = openedAtBottom(d);
    // 真机日志的形状：「读者上滚 paused false->true」时离底 0–13px。
    d.m.scrollTop -= 4;
    s = step(s, { type: "读者上滚", total: 60 }, d.adapter).state;
    expect(s.followPaused).toBe(true);

    s = step(s, { type: "读者发送" }, d.adapter).state;
    expect(s.followPaused).toBe(false);
    expect(d.writes.at(-1)).toBe(20_000);

    // 新的用户气泡 + 流式回答长在下面：每一次提交都必须跟上。
    d.m.scrollHeight = 20_400;
    s = step(s, submit(62, true), d.adapter).state;
    expect(d.m.scrollHeight - d.m.scrollTop - d.m.clientHeight).toBeLessThanOrEqual(1);
    d.m.scrollHeight = 21_300;
    s = step(s, submit(62, true), d.adapter).state;
    expect(d.m.scrollHeight - d.m.scrollTop - d.m.clientHeight).toBeLessThanOrEqual(1);
  });

  it("上滚读历史很远之后发送：同样回到底部（发送就是要看最新）", () => {
    const d = dom({ scrollTop: 0, scrollHeight: 20_000, clientHeight: 500 });
    let s = openedAtBottom(d);
    d.m.scrollTop = 6_000;
    s = step(s, { type: "读者上滚", total: 60 }, d.adapter).state;
    s = step(s, { type: "滚动已到" }, d.adapter).state;
    expect(s.followPaused).toBe(true);
    s = step(s, { type: "读者发送" }, d.adapter).state;
    d.m.scrollHeight = 20_300;
    step(s, submit(61, true), d.adapter);
    expect(d.m.scrollHeight - d.m.scrollTop - d.m.clientHeight).toBeLessThanOrEqual(1);
  });

  it("发送后读者再上滚：照旧暂停（发送不锁死跟随）", () => {
    const d = dom({ scrollTop: 0, scrollHeight: 20_000, clientHeight: 500 });
    let s = openedAtBottom(d);
    s = step(s, { type: "读者发送" }, d.adapter).state;
    d.m.scrollTop -= 300;
    s = step(s, { type: "读者上滚", total: 60 }, d.adapter).state;
    expect(s.followPaused).toBe(true);
  });
});
