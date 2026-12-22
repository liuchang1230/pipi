import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MessageView } from "../panes/transcript/messages";
import type { ChatMessage } from "../stores/chatStore";

function renderThinking(text: string, done = true) {
  const message: ChatMessage = {
    id: "thinking-fixture", role: "assistant", status: done ? "done" : "streaming",
    blocks: [{ kind: "thinking", contentIndex: 0, text, done }],
  };
  return renderToStaticMarkup(createElement(MessageView, { message }));
}

describe("thinking block visibility matches terminal", () => {
  it.each(["", " \n\t"])("hides finished thinking with no visible text: %j", (text) => {
    expect(renderThinking(text)).not.toContain('class="chat-thinking"');
  });
  it("hides an empty streaming placeholder", () => {
    expect(renderThinking("", false)).not.toContain('class="chat-thinking"');
  });
  it("keeps nonempty finished thinking", () => {
    expect(renderThinking("实际思考内容")).toContain("思考过程 · 6 字");
  });
  it("shows thinking once streaming text arrives", () => {
    expect(renderThinking("正在分析", false)).toContain("思考中…");
  });
});
