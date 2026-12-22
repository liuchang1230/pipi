// tree-edits — 「哪些回合修改了文件」的索引（给分支树的默认视图用）。
// 关键正确性：聚合锚必须是默认视图保留的行（回合所有者）；遍历必须迭代
// （pi 把每条 entry 链在前一条上，递归在 ~3500 层爆栈白屏，见 tree-index.ts）。
import { describe, expect, it } from "vitest";
import { buildTreeFromEntries, type TreeEntry } from "../tree-build";
import { editToolPath, indexTurnEdits } from "../tree-edits";

function entries(...objs: Array<Record<string, unknown>>): TreeEntry[] {
  return objs.map((o) => ({ type: "message", parentId: null, ...o }) as unknown as TreeEntry);
}

/** pi 的 toolCall 块形状（shared/session-page.ts 的投影口径：arguments 字段）。 */
const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({
  type: "toolCall",
  id,
  name,
  arguments: args,
});

/** 一段回合：user 提问 → assistant 发起编辑 → toolResult。calls = [callId, toolName, args]。 */
function turn(
  userId: string,
  assistantId: string,
  resultId: string,
  calls: Array<[string, string, Record<string, unknown>]>,
  opts: { userParent?: string } = {},
): Array<Record<string, unknown>> {
  return [
    { id: userId, parentId: opts.userParent ?? null, message: { role: "user", content: `prompt ${userId}` } },
    {
      id: assistantId,
      parentId: userId,
      message: { role: "assistant", content: calls.map(([id, name, args]) => toolCall(id, name, args)) },
    },
    { id: resultId, parentId: assistantId, message: { role: "toolResult", toolCallId: calls[0]![0] } },
  ];
}

const treeOf = (list: Array<Record<string, unknown>>) => buildTreeFromEntries(entries(...list)).tree;

describe("editToolPath", () => {
  it("reads args.path, then args.filePath, and rejects non-edit tools", () => {
    expect(editToolPath({ name: "edit", args: { path: "a.ts" } })).toEqual({ path: "a.ts" });
    expect(editToolPath({ name: "write_file", args: { filePath: "b.md" } })).toEqual({ path: "b.md" });
    expect(editToolPath({ name: "bash", args: { command: "rm -rf" } })).toBeNull();
    expect(editToolPath(undefined)).toBeNull();
  });
});

describe("indexTurnEdits", () => {
  it("anchors a turn's edits on the user row (the row the default view keeps)", () => {
    const tree = treeOf(
      turn("u1", "a1", "r1", [["tc1", "edit", { path: "src/a.ts" }]]),
    );
    const m = indexTurnEdits(tree);
    expect(m.get("u1")).toEqual({ count: 1, paths: ["src/a.ts"] });
    expect(m.has("a1")).toBe(false);
    expect(m.has("r1")).toBe(false);
  });

  it("counts every edit call and dedupes paths", () => {
    const tree = treeOf(
      turn("u1", "a1", "r1", [
        ["tc1", "edit", { path: "src/a.ts" }],
        ["tc2", "edit", { path: "src/a.ts" }],
        ["tc3", "write_file", { path: "src/b.ts" }],
      ]),
    );
    expect(indexTurnEdits(tree).get("u1")).toEqual({ count: 3, paths: ["src/a.ts", "src/b.ts"] });
  });

  it("walks past plumbing: toolResult chains and textless assistant hops stay in the same turn", () => {
    // user → assistant(toolCall) → toolResult → assistant(toolCall，无正文) → toolResult
    const tree = treeOf([
      ...turn("u1", "a1", "r1", [["tc1", "edit", { path: "a.ts" }]]),
      { id: "a2", parentId: "r1", message: { role: "assistant", content: [toolCall("tc2", "edit", { path: "b.ts" })] } },
      { id: "r2", parentId: "a2", message: { role: "toolResult", toolCallId: "tc2" } },
    ]);
    const m = indexTurnEdits(tree);
    expect(m.get("u1")).toEqual({ count: 2, paths: ["a.ts", "b.ts"] });
  });

  it("keeps sibling branches separate", () => {
    const tree = treeOf([
      ...turn("u1", "a1", "r1", [["tc1", "edit", { path: "a.ts" }]]),
      ...turn("u2", "a2", "r2", [["tc2", "edit", { path: "b.ts" }]], { userParent: "r1" }),
    ]);
    const m = indexTurnEdits(tree);
    expect(m.get("u1")).toEqual({ count: 1, paths: ["a.ts"] });
    expect(m.get("u2")).toEqual({ count: 1, paths: ["b.ts"] });
  });

  it("counts an edit whose path is missing, without inventing a path", () => {
    const tree = treeOf(turn("u1", "a1", "r1", [["tc1", "edit", {}]]));
    expect(indexTurnEdits(tree).get("u1")).toEqual({ count: 1, paths: [] });
  });

  it("anchors an orphan edit (no turn owner above) on its own assistant row", () => {
    const tree = treeOf([
      { id: "a1", parentId: null, message: { role: "assistant", content: [toolCall("tc1", "edit", { path: "a.ts" })] } },
    ]);
    const m = indexTurnEdits(tree);
    expect(m.get("a1")).toEqual({ count: 1, paths: ["a.ts"] });
  });

  it("ignores non-edit tools and plain replies", () => {
    const tree = treeOf([
      ...turn("u1", "a1", "r1", [["tc1", "bash", { command: "ls" }]]),
      { id: "a2", parentId: "r1", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
    ]);
    expect(indexTurnEdits(tree).size).toBe(0);
  });

  it("never recurses: a 20000-deep session chain must not blow the stack", () => {
    const list: Array<Record<string, unknown>> = [];
    const DEPTH = 20_000;
    for (let i = 0; i < DEPTH; i += 1) {
      list.push({ id: `u${i}`, parentId: i === 0 ? null : `r${i - 1}`, message: { role: "user", content: `q${i}` } });
      list.push({
        id: `a${i}`,
        parentId: `u${i}`,
        message: { role: "assistant", content: [toolCall(`tc${i}`, "edit", { path: `f${i}.ts` })] },
      });
      list.push({ id: `r${i}`, parentId: `a${i}`, message: { role: "toolResult", toolCallId: `tc${i}` } });
    }
    const m = indexTurnEdits(treeOf(list));
    expect(m.size).toBe(DEPTH);
    expect(m.get("u0")!.paths).toEqual(["f0.ts"]);
  });
});
