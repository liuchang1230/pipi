// 一轮的「改了哪些文件、多少行」（turn-files.ts）：纯派生，输入就是工具块的显示字段。
// 口径必须与工具卡自己的 diffStat 一致——否则 chip 与展开卡片会互相矛盾。
import { describe, expect, it } from "vitest";
import { countLines, splitFileDiffs, turnChanges } from "../turn-files";

const edit = (path: string, pairs: Array<{ oldText: string; newText: string }>) => ({
  name: "edit",
  argsText: JSON.stringify({ path, edits: pairs }),
});

describe("countLines", () => {
  it("尾部换行不算一行", () => {
    expect(countLines("a\nb\n")).toBe(2);
    expect(countLines("a\nb")).toBe(2);
    expect(countLines("")).toBe(0);
    expect(countLines("\n")).toBe(1);
  });
});

describe("splitFileDiffs", () => {
  it("diff --git 分节", () => {
    const diff = [
      "diff --git a/a.ts b/a.ts",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/b.ts b/b.ts",
      "@@ -1 +1,2 @@",
      "+x",
      "+y",
    ].join("\n");
    expect(splitFileDiffs(diff).map((s) => s.path)).toEqual(["a.ts", "b.ts"]);
  });

  it("只有 ---/+++ 的合成 diff 退到 +++ 取路径", () => {
    const diff = ["--- a/x.ts", "+++ b/x.ts", "@@ -1,1 +1,1 @@", "-a", "+b"].join("\n");
    expect(splitFileDiffs(diff)).toHaveLength(1);
    expect(splitFileDiffs(diff)[0]!.path).toBe("x.ts");
  });
});

describe("turnChanges", () => {
  it("edit：按 oldText/newText 行数计 +/−", () => {
    const stats = turnChanges([edit("src/a.ts", [{ oldText: "a\nb", newText: "a\nb\nc" }])]);
    expect(stats).toMatchObject({ files: [{ path: "src/a.ts", add: 3, del: 2 }], add: 3, del: 2 });
    expect(stats.files[0]!.diff).toContain("+c");
    expect(stats.add - stats.del).toBe(1);
  });

  it("write：整份内容算新增，删除记 0（不知道旧内容，不猜）", () => {
    const stats = turnChanges([
      { name: "write", argsText: JSON.stringify({ path: "new.ts", content: "l1\nl2\n" }) },
    ]);
    expect(stats.files).toMatchObject([{ path: "new.ts", add: 2, del: 0 }]);
    expect(stats.files[0]!.diff).toContain("+l1");
  });

  it("apply_patch：从 patch 里按文件切分", () => {
    const patch = [
      "diff --git a/a.ts b/a.ts",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/b.ts b/b.ts",
      "@@ -0,0 +1,2 @@",
      "+x",
      "+y",
    ].join("\n");
    const stats = turnChanges([{ name: "apply_patch", argsText: JSON.stringify({ patch }) }]);
    expect(stats.files).toMatchObject([
      { path: "a.ts", add: 1, del: 1 },
      { path: "b.ts", add: 2, del: 0 },
    ]);
    expect(stats).toMatchObject({ add: 3, del: 1 });
  });

  it("write 的三种路径拼法都算（path / filePath / file_path）", () => {
    // 改前这个 chip 只认 path / filePath：`write` 带 `file_path` 时工具卡有路径、chip
    // 不计这个文件，于是「改了 2 个文件」在卡片与 chip 上说法不同。
    for (const key of ["path", "filePath", "file_path"]) {
      const stats = turnChanges([
        { name: "write", argsText: JSON.stringify({ [key]: "src/x.ts", content: "a" + String.fromCharCode(10) + "b" }) },
      ]);
      expect(stats.files.map((f) => f.path)).toEqual(["src/x.ts"]);
      expect(stats.add).toBe(2);
    }
  });

  it("edit 带 file_path 也算（同一个归一化点）", () => {
    const stats = turnChanges([
      { name: "edit", argsText: JSON.stringify({ file_path: "src/y.ts", edits: [{ oldText: "a", newText: "a" + String.fromCharCode(10) + "b" }] }) },
    ]);
    expect(stats.files.map((f) => f.path)).toEqual(["src/y.ts"]);
    // a → a+b：新增两行（a 与 b 都被算作 +）、删除一行（旧的 a）—— 与 diffStat 同口径。
    expect({ add: stats.add, del: stats.del }).toEqual({ add: 2, del: 1 });
  });

  it("同一文件多次改动合并成一行", () => {
    const stats = turnChanges([
      edit("a.ts", [{ oldText: "x", newText: "y" }]),
      edit("a.ts", [{ oldText: "p\nq", newText: "p\nq\nr" }]),
      { name: "write", argsText: JSON.stringify({ path: "a.ts", content: "z" }) },
    ]);
    expect(stats.files).toMatchObject([{ path: "a.ts", add: 1 + 3 + 1, del: 1 + 2 }]);
    // 三次改动的 diff 拼接在一起（展开 chip 时一次看全）
    expect((stats.files[0]!.diff ?? "").match(/\+\+\+ b\/a\.ts/g)).toHaveLength(3);
  });

  it("失败的工具不算（没落到磁盘上就不是「改了」）", () => {
    const failed = { ...edit("a.ts", [{ oldText: "x", newText: "y" }]), isError: true };
    const stats = turnChanges([failed]);
    expect(stats.files).toEqual([]);
    expect(stats).toMatchObject({ add: 0, del: 0 });
  });

  it("bash / 无路径 / 坏 JSON / 空 edits 一律不计", () => {
    expect(turnChanges([{ name: "bash", argsText: JSON.stringify({ command: "ls" }) }]).files).toEqual([]);
    expect(turnChanges([{ name: "edit", argsText: "{oops" }]).files).toEqual([]);
    expect(turnChanges([{ name: "edit", argsText: JSON.stringify({ edits: [{ oldText: "a", newText: "b" }] }) }]).files).toEqual([]);
    expect(turnChanges([{ name: "edit", argsText: JSON.stringify({ path: "a.ts", edits: [] }) }]).files).toEqual([]);
  });

  it("空的 oldText 被拒（pi 也不会应用），不计删除", () => {
    const stats = turnChanges([edit("a.ts", [{ oldText: "", newText: "x\ny" }])]);
    expect(stats.files).toEqual([]);
  });
});
