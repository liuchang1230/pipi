// 连点守卫：同一行的重复点击只算一次。现场症状是「点文件夹有时候没反应 /
// 打开后快速收缩」——那正是双击被解释成「展开 + 立即收起」。
import { describe, expect, it } from "vitest";
import { isRepeatedTreeToggle, TREE_TOGGLE_GUARD_MS } from "../tree-toggle";

describe("isRepeatedTreeToggle", () => {
  it("swallows a second click on the same row inside the guard window", () => {
    expect(isRepeatedTreeToggle({ path: "src", at: 1000 }, "src", 1000 + TREE_TOGGLE_GUARD_MS - 1)).toBe(true);
  });

  it("allows a deliberate second toggle after the window", () => {
    expect(isRepeatedTreeToggle({ path: "src", at: 1000 }, "src", 1000 + TREE_TOGGLE_GUARD_MS)).toBe(false);
  });

  it("never swallows a click on a different row", () => {
    expect(isRepeatedTreeToggle({ path: "src", at: 1000 }, "lib", 1001)).toBe(false);
    expect(isRepeatedTreeToggle(null, "src", 1001)).toBe(false);
  });
});
