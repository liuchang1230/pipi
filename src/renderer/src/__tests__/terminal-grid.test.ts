// splitCjkRuns / terminalGridExtra —— 终端网格对齐的纯逻辑部分。
import { describe, expect, it } from "vitest";
import { splitCjkRuns, needsTerminalGrid } from "../terminal-grid";

describe("needsTerminalGrid", () => {
  it("含框线制表符的文本需要网格", () => {
    expect(needsTerminalGrid("    │               │")).toBe(true);
    expect(needsTerminalGrid("┌───────┬───────┐")).toBe(true);
  });
  it("普通代码与中文文本不需要", () => {
    expect(needsTerminalGrid("const x = 1; // 中文注释")).toBe(false);
    expect(needsTerminalGrid("")).toBe(false);
  });
});

describe("splitCjkRuns", () => {
  it("交替切段：普通文本与 CJK 连续段", () => {
    const runs = splitCjkRuns("ab融合cd、ef");
    expect(runs).toEqual([
      { text: "ab", cjk: false },
      { text: "融合", cjk: true },
      { text: "cd", cjk: false },
      { text: "、", cjk: true },
      { text: "ef", cjk: false },
    ]);
  });

  it("全角括号/标点算 CJK（宽字符）", () => {
    const runs = splitCjkRuns("a（b）c");
    expect(runs.map((r) => r.cjk)).toEqual([false, true, false, true, false]);
  });

  it("开头/结尾就是 CJK 也成立", () => {
    expect(splitCjkRuns("激光A")).toEqual([
      { text: "激光", cjk: true },
      { text: "A", cjk: false },
    ]);
    expect(splitCjkRuns("A激光")).toEqual([
      { text: "A", cjk: false },
      { text: "激光", cjk: true },
    ]);
  });

  it("纯 ASCII / 纯 CJK 各成一段", () => {
    expect(splitCjkRuns("abc")).toEqual([{ text: "abc", cjk: false }]);
    expect(splitCjkRuns("激光")).toEqual([{ text: "激光", cjk: true }]);
    expect(splitCjkRuns("")).toEqual([]);
  });

  it("run 拼回等于原文（不丢字）", () => {
    const text = "A 激光（含中文）与 ─┬─ 混合 ┘";
    expect(splitCjkRuns(text).map((r) => r.text).join("")).toBe(text);
  });
});
