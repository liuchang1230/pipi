// 会话内容形状投影（shared/session-content.ts）+ chatStore 两条路径：
// bashExecution（`!命令`）与 `<skill>` 块与终端显示对齐——终端有专用渲染
// （BashExecutionComponent / SkillInvocationMessageComponent），聊天页此前
// 整类丢弃（切回聊天视图命令记录消失）/ 重开时显示完整 XML。
import { describe, it, expect, beforeEach } from "vitest";
import { useChatStore } from "../chatStore";
import { projectBashExecution, parseSkillBlockView } from "../../../../shared/session-content";

const T = "tab-content";

beforeEach(() => {
  useChatStore.getState().clear(T);
  useChatStore.getState().ensure(T);
});

describe("projectBashExecution", () => {
  it("projects command, exit code, output and flags", () => {
    const view = projectBashExecution({
      role: "bashExecution",
      command: "npm test",
      output: "2332 passed",
      exitCode: 0,
      truncated: false,
    })!;
    expect(view).toMatchObject({ command: "npm test", output: "2332 passed", exitCode: 0, cancelled: false });
  });

  it("keeps cancelled/truncated/fullOutputPath and bounds the output", () => {
    const view = projectBashExecution({
      command: "cargo build",
      output: "x".repeat(9000),
      exitCode: 101,
      cancelled: true,
      truncated: true,
      fullOutputPath: "/tmp/out.log",
    })!;
    expect(view.cancelled).toBe(true);
    expect(view.truncated).toBe(true);
    expect(view.fullOutputPath).toBe("/tmp/out.log");
    expect(view.output!.length).toBeLessThanOrEqual(4000);
  });

  it("returns null without a command (old/hand-edited files)", () => {
    expect(projectBashExecution({ output: "x" })).toBeNull();
    expect(projectBashExecution({ command: "" })).toBeNull();
  });
});

describe("parseSkillBlockView", () => {
  const block =
    '<skill name="brave-search" location="~/.pi/agent/skills">\nsearch the web\n</skill>\n\n查一下最新版本';

  it("parses name, location, content and the trailing user message", () => {
    const view = parseSkillBlockView(block)!;
    expect(view).toEqual({
      name: "brave-search",
      location: "~/.pi/agent/skills",
      content: "search the web",
      userMessage: "查一下最新版本",
    });
  });

  it("returns null for ordinary prompts and partial matches", () => {
    expect(parseSkillBlockView("帮我看看这个 bug")).toBeNull();
    expect(parseSkillBlockView('<skill name="x">no closing')).toBeNull();
    // 不在消息开头的 `<skill>` 是正文的一部分（pi 的正则同样锚定开头）。
    expect(parseSkillBlockView("先看这个\n<skill name=\"x\" location=\"y\">\nz\n</skill>")).toBeNull();
  });
});

describe("chatStore bashExecution paths", () => {
  it("history initMessages carries the command card in order", () => {
    useChatStore.getState().initMessages(T, [
      { id: "u1", role: "user", content: [{ type: "text", text: "跑下测试" }] },
      { id: "b1", role: "bashExecution", command: "npm test", output: "all green", exitCode: 0 },
      { id: "a1", role: "assistant", content: [{ type: "text", text: "全绿" }] },
    ]);
    const st = useChatStore.getState().states[T]!;
    expect(st.messages.map((m) => m.role)).toEqual(["user", "bash", "assistant"]);
    expect(st.messages[1]!.bash).toMatchObject({ command: "npm test", exitCode: 0 });
  });

  it("live message_start appends the command card", () => {
    useChatStore.getState().applyEvent(T, {
      type: "message_start",
      message: { role: "bashExecution", command: "git status", output: "clean", exitCode: 0 },
    });
    const st = useChatStore.getState().states[T]!;
    expect(st.messages).toHaveLength(1);
    expect(st.messages[0]!.role).toBe("bash");
    expect(st.messages[0]!.bash!.command).toBe("git status");
  });

  it("drops malformed bash messages (no command)", () => {
    useChatStore.getState().applyEvent(T, { type: "message_start", message: { role: "bashExecution", output: "x" } });
    expect(useChatStore.getState().states[T]!.messages).toHaveLength(0);
  });
});

describe("chatStore skill block (history path)", () => {
  it("renders a historical skill invocation as a collapsible block, not an XML wall", () => {
    const expanded = '<skill name="brave-search" location="skills">\nsearch\n</skill>\n\n查一下';
    useChatStore.getState().initMessages(T, [
      { id: "s1", role: "user", content: [{ type: "text", text: expanded }] },
    ]);
    const st = useChatStore.getState().states[T]!;
    expect(st.messages).toHaveLength(1);
    expect(st.messages[0]!.role).toBe("skillBlock");
    expect(st.messages[0]!.skillBlock).toMatchObject({ name: "brave-search", userMessage: "查一下" });
    // XML 不出现在气泡文本里。
    expect(JSON.stringify(st.messages[0]!.blocks)).not.toContain("<skill");
  });

  it("keeps ordinary user messages as bubbles", () => {
    useChatStore.getState().initMessages(T, [
      { id: "u1", role: "user", content: [{ type: "text", text: "普通问题" }] },
    ]);
    expect(useChatStore.getState().states[T]!.messages[0]!.role).toBe("user");
  });
});
