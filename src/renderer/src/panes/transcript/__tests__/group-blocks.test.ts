// 工具调用分组的纯逻辑：哪几张属于同一段、头部说什么、什么时候可以默认收起。
// 这里钉住的是「聚合不能改变信息」：段只影响阅读顺序，不丢块、不合并失败。
import { describe, expect, it } from "vitest";
import { partitionBlocks, runStartsCollapsed, toolRunSummary, type RunItem } from "../group-blocks";
import type { ChatBlock } from "../../../stores/chatStore";

const tool = (over: Partial<Extract<ChatBlock, { kind: "tool" }>> = {}): Extract<ChatBlock, { kind: "tool" }> => ({
  kind: "tool",
  contentIndex: 0,
  name: "bash",
  argsText: JSON.stringify({ command: "npm test" }),
  status: "done",
  resultText: "ok",
  isError: false,
  resultDone: true,
  ...over,
});

const edit = (path: string): Extract<ChatBlock, { kind: "tool" }> =>
  tool({ name: "edit", argsText: JSON.stringify({ path, oldText: "a", newText: "b" }), resultText: "" });

const text = (): ChatBlock => ({ kind: "text", contentIndex: 0, text: "说明", done: true });

describe("partitionBlocks", () => {
  it("groups only consecutive tool blocks and keeps every block", () => {
    const parts = partitionBlocks([tool(), tool(), text(), edit("a.ts")]);
    expect(parts.map((p) => (p.kind === "run" ? `run:${p.items.length}` : `block:${p.block.kind}`))).toEqual([
      "run:2",
      "block:text",
      "run:1",
    ]);
  });

  it("keeps original block indexes as keys (stable across re-renders)", () => {
    const parts = partitionBlocks([text(), tool(), tool()]);
    const run = parts[1];
    expect(run.kind).toBe("run");
    if (run.kind !== "run") return;
    expect(run.items.map((item) => item.key)).toEqual([1, 2]);
    expect(run.key).toBe(1);
  });

  it("returns no empty run for text-only or empty messages", () => {
    expect(partitionBlocks([])).toEqual([]);
    expect(partitionBlocks([text(), text()]).every((p) => p.kind === "block")).toBe(true);
  });
});

describe("toolRunSummary", () => {
  const items = (...blocks: Array<Extract<ChatBlock, { kind: "tool" }>>): RunItem[] =>
    blocks.map((block, key) => ({ block, key }));

  it("says how many calls and how many files changed", () => {
    expect(toolRunSummary(items(tool(), edit("a.ts"), edit("b.ts")))).toBe("3 次工具调用 · 2 个文件改动");
  });

  it("names failures separately", () => {
    expect(toolRunSummary(items(tool(), tool({ isError: true })))).toBe("2 次工具调用 · 1 次失败");
  });

  it("stays a single sentence for one call", () => {
    expect(toolRunSummary(items(tool()))).toBe("1 次工具调用");
  });
});

describe("runStartsCollapsed", () => {
  const items = (count: number, over: Partial<Extract<ChatBlock, { kind: "tool" }>> = {}): RunItem[] =>
    Array.from({ length: count }, (_, key) => ({ block: tool(over), key }));

  it("collapses a finished, successful, long run", () => {
    expect(runStartsCollapsed(items(4), false)).toBe(true);
  });

  it("never collapses the turn that is still running", () => {
    expect(runStartsCollapsed(items(4), true)).toBe(false);
    expect(runStartsCollapsed(items(4), undefined)).toBe(true);
  });

  it("keeps a failed run open so the error is visible", () => {
    expect(runStartsCollapsed(items(4, { isError: true }), false)).toBe(false);
  });

  it("does not collapse short runs (the header would be pure noise)", () => {
    expect(runStartsCollapsed(items(3), false)).toBe(false);
  });

  it("keeps a run with an unfinished call open", () => {
    const open: RunItem[] = [...items(3), { block: tool({ status: "streaming" }), key: 9 }];
    expect(runStartsCollapsed(open, false)).toBe(false);
  });
});
