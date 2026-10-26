// 流式吐字的两个纯逻辑（stream-pace.ts）：
//  - paceAdvance：显示游标怎么走（匀速 / 追平 / 不倒退）；
//  - splitStablePrefix：哪一段已经「写完」，可以交给 Markdown 去解析。
// 目标（用户 2026-10-20 的「不够丝滑」）：provider 一次吐一大块时，屏幕上也要
// 像打字机一样连续滑出，而不是整块蹦。
import { describe, expect, it } from "vitest";
import { DEFAULT_PACE, paceAdvance, splitStablePrefix, type PaceState } from "../stream-pace";

const start = (shown = 0, at = 0): PaceState => ({ shown, at });

describe("paceAdvance", () => {
  it("任意一帧都在前进（不会卡住不动），且不取整（小数累积）", () => {
    const next = paceAdvance(start(0, 0), 500, 1);
    expect(next.shown).toBeGreaterThan(0);
    // 240Hz 屏幕上一帧 4ms：单个 delta 也要推进一点点，而不是 round 成 0
    expect(paceAdvance(start(0, 0), 500, 4).shown).toBeGreaterThan(0);
  });

  it("小块按基速走：积压 100 字时 100ms 约 11 字（≈111 cps）", () => {
    // 速率 = max(80, 100 / 0.9s ≈ 111)，10% 容差
    const after = paceAdvance(start(0, 0), 100, 100);
    expect(after.shown).toBeGreaterThan(9);
    expect(after.shown).toBeLessThanOrEqual(13);
  });

  it("大块快进：积压超过阈值时按 catch-up 速率追，但不超过上限", () => {
    // 积压 5000 字：catch-up 速率 = 5000 / 0.35s ≈ 14285 cps → 被 max 1000 cps 夹住
    const after = paceAdvance(start(0, 0), 5000, 100);
    expect(after.shown).toBeLessThanOrEqual(100); // 1000 cps × 0.1s
    expect(after.shown).toBeGreaterThan(40); // 明显快于基速
  });

  it("积压小于 1 字时也单调推进到结束", () => {
    let state: PaceState = { shown: 9.6, at: 0 };
    for (let t = 16; t <= 200; t += 16) state = paceAdvance(state, 10, t);
    expect(state.shown).toBe(10);
  });

  it("只增不减，且不超过全文长度", () => {
    let state = start(0, 0);
    for (let t = 0; t <= 600; t += 7) {
      state = paceAdvance(state, 40, t);
      expect(state.shown).toBeLessThanOrEqual(40);
    }
    expect(state.shown).toBe(40);
    // 全文反而变短（文本被替换）：游标被夹回去，但不会变成负数
    const shrunk = paceAdvance(state, 10, 600);
    expect(shrunk.shown).toBe(10);
  });

  it("已追平或 dt<=0：原样返回（调用方据此停掉 rAF，别空转）", () => {
    const done = start(120, 500);
    expect(paceAdvance(done, 120, 600)).toBe(done);
    const stalled = start(10, 500);
    expect(paceAdvance(stalled, 500, 500)).toBe(stalled);
  });
});

describe("splitStablePrefix", () => {
  it("还没有空行：整段都算尾巴（首段就这样逐字出现）", () => {
    const text = "正在写第一段，还没有空行";
    expect(splitStablePrefix(text)).toEqual({ stable: "", tail: text });
  });

  it("遇到空行：空行之前是稳定前缀（空行本身被吃掉，不渲染成空块）", () => {
    const { stable, tail } = splitStablePrefix("第一段。\n\n第二段正在写");
    expect(stable).toBe("第一段。");
    expect(tail).toBe("第二段正在写");
  });

  it("多个空行：取最后一个（尽量多给 Markdown）", () => {
    const { stable, tail } = splitStablePrefix("A\n\nB\n\nC");
    expect(stable).toBe("A\n\nB");
    expect(tail).toBe("C");
  });

  it("未闭合的代码围栏里不切：半截代码块交给 Markdown 会跳动", () => {
    const text = "看这段：\n\n```ts\nconst a = 1;\n\nconst b = 2;\n";
    // 围栏未闭合 → 里层那个空行不能当边界，只能停在围栏之前
    expect(splitStablePrefix(text)).toEqual({ stable: "看这段：", tail: "```ts\nconst a = 1;\n\nconst b = 2;\n" });
  });

  it("围栏闭合后可以照常切", () => {
    const text = "```ts\nconst a = 1;\n```\n\n下一段";
    const { stable, tail } = splitStablePrefix(text);
    expect(stable).toBe("```ts\nconst a = 1;\n```");
    expect(tail).toBe("下一段");
  });

  it("空串：两边都空", () => {
    expect(splitStablePrefix("")).toEqual({ stable: "", tail: "" });
  });
});
