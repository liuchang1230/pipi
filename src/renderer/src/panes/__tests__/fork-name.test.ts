import { describe, expect, it } from "vitest";
import { forkSessionName } from "../fork-name";

const at = new Date(2026, 10, 11, 9, 5);

describe("forkSessionName", () => {
  it("uses the session name when there is one", () => {
    expect(forkSessionName("重构登录", "随便", at)).toBe("重构登录 · 分支 11-11 09:05");
  });
  it("falls back to the first user message, whitespace collapsed and bounded", () => {
    expect(forkSessionName(undefined, "帮我  看看\n这个函数为什么慢，顺便把测试也补上好吗", at)).toBe(
      "帮我 看看 这个函数为什么慢，顺便把测试也补上好… · 分支 11-11 09:05",
    );
  });
  it("does not stack suffixes when forking a fork", () => {
    expect(forkSessionName("重构登录 · 分支 11-10 18:30", "", at)).toBe("重构登录 · 分支 11-11 09:05");
  });
  it("never produces an empty base", () => {
    expect(forkSessionName("", "", at)).toBe("会话 · 分支 11-11 09:05");
  });
});
