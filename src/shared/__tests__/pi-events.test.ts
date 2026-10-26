// pi 线协议的解码（shared/pi-events.ts）：字段类型、未知帧、流式合并键。
// 这一层的意义是「字段名与容错只在一处」——所以测试也钉在这三件事上。
import { describe, expect, it } from "vitest";
import { decodePiEvent, streamKeyOf } from "../pi-events";

describe("decodePiEvent · 宽容解码", () => {
  it("字段类型不对就当它不存在（缺失 ≠ 出错）", () => {
    const ev = decodePiEvent({ type: "auto_retry_start", attempt: "3", maxAttempts: 5, delayMs: Number.NaN });
    expect(ev).toEqual({ type: "auto_retry_start", maxAttempts: 5 });
  });

  it("保真：布尔 false 与数字 0 不能被当成缺失", () => {
    expect(decodePiEvent({ type: "auto_retry_end", success: false })).toEqual({ type: "auto_retry_end", success: false });
    expect(decodePiEvent({ type: "compaction_start", reason: "manual" })).toEqual({ type: "compaction_start", reason: "manual" });
    expect(decodePiEvent({ type: "rpc_reconnecting", delayMs: 0 })).toEqual({ type: "rpc_reconnecting", delayMs: 0 });
  });

  it("thinkingLevel 的显式 null 保留（null 与「没这个字段」语义不同）", () => {
    expect(decodePiEvent({ type: "state_ready", thinkingLevel: null, model: { id: "m1" } })).toEqual({
      type: "state_ready",
      thinkingLevel: null,
      sessionName: null,
      model: { id: "m1" },
    });
  });

  it("queue_update 只留字符串项", () => {
    expect(decodePiEvent({ type: "queue_update", steering: ["a", 1, null, "b"], followUp: "x" })).toEqual({
      type: "queue_update",
      steering: ["a", "b"],
    });
  });

  it("message_update 原样带上 assistantMessageEvent（形状归 pi）", () => {
    const stream = { type: "text_delta", contentIndex: 0, delta: "你好" };
    const ev = decodePiEvent({ type: "message_update", message: { role: "assistant" }, assistantMessageEvent: stream });
    expect(ev).toEqual({ type: "message_update", message: { role: "assistant" }, assistantMessageEvent: stream });
  });

  it("tool_execution_*：同一个变体覆盖 start/update/end，载荷只收对象", () => {
    expect(decodePiEvent({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } })).toEqual({
      type: "tool_execution_start",
      toolCallId: "t1",
      toolName: "bash",
      args: { command: "ls" },
    });
    // result 是字符串/数组时丢掉（调用方本来就按对象用）
    expect(decodePiEvent({ type: "tool_execution_end", toolCallId: "t1", result: "oops", isError: true })).toEqual({
      type: "tool_execution_end",
      toolCallId: "t1",
      isError: true,
    });
  });

  it("compaction_end：result 不是对象就不带", () => {
    expect(decodePiEvent({ type: "compaction_end", aborted: true, result: 42 })).toEqual({
      type: "compaction_end",
      aborted: true,
    });
  });
});

describe("decodePiEvent · 未知帧", () => {
  it("未知 type / 没有 type / 不是对象 → null（老客户端不崩、也不假装处理了）", () => {
    expect(decodePiEvent({ type: "brand_new_event", x: 1 })).toBeNull();
    expect(decodePiEvent({ x: 1 })).toBeNull();
    expect(decodePiEvent(null)).toBeNull();
    expect(decodePiEvent("agent_start")).toBeNull();
    expect(decodePiEvent({ type: 42 })).toBeNull();
  });

  it("生命周期事件不带载荷", () => {
    expect(decodePiEvent({ type: "agent_start", extra: 1 })).toEqual({ type: "agent_start" });
    expect(decodePiEvent({ type: "agent_settled" })).toEqual({ type: "agent_settled" });
  });
});

describe("streamKeyOf · 一个 rAF 内合并哪些增量", () => {
  it("文本/思考/工具参数增量按 contentIndex 分键", () => {
    expect(streamKeyOf({ type: "message_update", assistantMessageEvent: { type: "text_delta" } })).toBe("message:text_delta:0");
    expect(streamKeyOf({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 2 } })).toBe(
      "message:thinking_delta:2",
    );
    expect(streamKeyOf({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1 } })).toBe(
      "message:toolcall_delta:1",
    );
  });

  it("工具部分结果是快照：只按 toolCallId 合并", () => {
    expect(streamKeyOf({ type: "tool_execution_update", toolCallId: "t9" })).toBe("tool:t9");
    expect(streamKeyOf({ type: "tool_execution_update" })).toBeNull();
  });

  it("非增量事件不参与合并（它们是顺序屏障）", () => {
    expect(streamKeyOf({ type: "message_end" })).toBeNull();
    expect(streamKeyOf({ type: "agent_settled" })).toBeNull();
    expect(streamKeyOf({ type: "message_update", assistantMessageEvent: { type: "text_start" } })).toBeNull();
  });
});
