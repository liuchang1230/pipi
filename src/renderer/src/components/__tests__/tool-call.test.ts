/**
 * tool-call —— 「一次工具调用给人看什么」的唯一决定处（架构评审候选 #1）。
 *
 * 它修的是一个真实的不一致：同一份知识（工具名 → 参数里哪个键是路径 / 正文）有四个 owner，
 * 而且拼法不同 —— `write` 带 `file_path` 时工具卡显示路径、回合 chip 却不计这个文件
 * （chip 只认 `path ?? filePath`，卡片认 `file_path ?? path`），于是「这一轮改了 2 个文件」
 * 在两个地方说法不同。ADR 0029 声称两者永不打架，那边共享了 `diffStat`，没共享路径口径。
 */
import { describe, expect, it } from "vitest";
import { countContentLines, projectToolCall, toolPathOf } from "../tool-call";
import { summarizeTool } from "../tool-summary";

const NL = String.fromCharCode(10);
const args = (value: Record<string, unknown>) => JSON.stringify(value);

describe("路径归一：三种拼法一个答案", () => {
  it("path / filePath / file_path 都认", () => {
    expect(toolPathOf({ path: "a.ts" })).toBe("a.ts");
    expect(toolPathOf({ filePath: "b.ts" })).toBe("b.ts");
    expect(toolPathOf({ file_path: "c.ts" })).toBe("c.ts");
  });

  it("同时出现时顺序固定（path 优先），且写回 args.path", () => {
    const p = projectToolCall({
      name: "write",
      argsText: args({ path: "a.ts", filePath: "b.ts", file_path: "c.ts", content: "x" }),
    });
    expect(p.path).toBe("a.ts");
    expect(p.args?.path).toBe("a.ts");
  });

  it("只有 file_path 时也归一化进 args.path（下游只认一个键）", () => {
    const p = projectToolCall({ name: "write", argsText: args({ file_path: "src/x.ts", content: "a" + NL + "b" }) });
    expect(p.path).toBe("src/x.ts");
    expect(p.args?.path).toBe("src/x.ts");
    // 这条就是修前「卡片有路径、chip 不计」的那个洞。
    expect(p.change).toEqual({
      path: "src/x.ts",
      add: 2,
      del: 0,
      diff: "--- a/src/x.ts" + NL + "+++ b/src/x.ts" + NL + "+a" + NL + "+b",
    });
  });

  it("没有路径 / 不是字符串 → null（不是空串）", () => {
    expect(toolPathOf({})).toBeNull();
    expect(toolPathOf({ path: "   " })).toBeNull();
    expect(toolPathOf({ path: 42 })).toBeNull();
    expect(toolPathOf(null)).toBeNull();
  });
});

describe("不完整就返回 null，不猜", () => {
  it("流式写到一半的 args（坏 JSON）：解析与预览都是 null，摘要仍可用", () => {
    const p = projectToolCall({ name: "write", argsText: '{"path":"src/a.ts","content":"half', resultText: "" });
    expect(p.args).toBeNull();
    expect(p.path).toBeNull();
    expect(p.change).toBeNull();
    expect(p.preview).toBeNull();
    expect(p.summary).not.toBeNull();
  });

  it("edit 的坏 entries 只留可用对（不受信输入在边界归一）", () => {
    const p = projectToolCall({
      name: "edit",
      argsText: args({ path: "a.ts", edits: [{ newText: "only-new" }, { oldText: "x", newText: "y" }] }),
    });
    expect(p.change?.add).toBe(1);
    expect(p.change?.del).toBe(1);
    expect(p.preview?.kind).toBe("edit-diff");
  });
});

describe("预览：一具互斥的 preview 取代三个 boolean", () => {
  it("bash → shell（command / cwd / timeout）", () => {
    const p = projectToolCall({
      name: "bash",
      argsText: args({ command: "ls -la", cwd: "/tmp", timeout: 5000 }),
      resultText: "a.txt",
    });
    expect(p.preview).toEqual({ kind: "shell", command: "ls -la", cwd: "/tmp", timeout: 5000 });
  });

  it("edit → edit-diff（参数就能算，不必等结果）", () => {
    const p = projectToolCall({ name: "edit", argsText: args({ path: "a.ts", edits: [{ oldText: "a", newText: "b" }] }) });
    expect(p.preview?.kind).toBe("edit-diff");
  });

  it("apply_patch → patch-diff，且没有单文件 change（一个补丁可以改多个文件）", () => {
    const patch = ["--- a/a.ts", "+++ b/a.ts", "@@ -1 +1 @@", "-x", "+y"].join(NL);
    const p = projectToolCall({ name: "apply_patch", argsText: args({ patch }), resultText: patch });
    expect(p.preview?.kind).toBe("patch-diff");
    expect(p.change).toBeNull();
  });

  it("write → write 预览（空内容也算：那是一份真文件）", () => {
    const p = projectToolCall({ name: "write", argsText: args({ path: "a.ts", content: "" }) });
    expect(p.preview).toEqual({ kind: "write", path: "a.ts", content: "" });
    expect(countContentLines("")).toBe(0);
  });

  it("read / grep 之类没有专用预览 → null（渲染退回原始 args）", () => {
    const p = projectToolCall({ name: "read", argsText: args({ path: "a.ts" }), resultText: "1  const a = 1" });
    expect(p.preview).toBeNull();
    expect(p.summary?.object).toBe("a.ts");
  });
});

describe("结果的显示形态", () => {
  it("JSON 结果格式化，非 JSON 不动", () => {
    expect(projectToolCall({ name: "x", argsText: "{}", resultText: '{"a":1}' }).prettyResult).toBe('{' + NL + '  "a": 1' + NL + '}');
    expect(projectToolCall({ name: "x", argsText: "{}", resultText: "plain text" }).prettyResult).toBeNull();
    // 坏 JSON 不许抛（结果也是不受信数据）。
    expect(projectToolCall({ name: "x", argsText: "{}", resultText: '{"a":' }).prettyResult).toBeNull();
  });

  it("summary 与 summarizeTool 逐值一致（同一个实现，两个入口）", () => {
    const cases: Array<[string, string, string, boolean]> = [
      ["bash", args({ command: "echo hi" }), "hi", false],
      ["bash", args({ command: "false" }), "Command exited with code 1", true],
      ["edit", args({ path: "a.ts", edits: [{ oldText: "a", newText: "b" }] }), "", false],
      ["write", args({ file_path: "a.ts", content: "x" }), "", false],
      ["read", args({ path: "a.ts" }), "1  a", false],
      ["grep", args({ pattern: "needle" }), "a.ts:1: needle", false],
    ];
    for (const [name, argsText, resultText, isError] of cases) {
      expect(projectToolCall({ name, argsText, resultText, isError }).summary).toEqual(
        summarizeTool(name, argsText, resultText, isError),
      );
    }
  });
});
