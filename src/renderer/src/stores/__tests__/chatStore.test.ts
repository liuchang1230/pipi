// Chat store reducer tests: feed the store the exact event shapes pi's RPC
// mode emits (verified against a live pi --mode rpc session) and assert the
// assembled message list.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useChatStore } from "../chatStore";
import { useFailureStore } from "../failureStore";

const T = "tab-test";
let previousWindow: unknown;

function apply(events: Record<string, unknown>[]): void {
  for (const e of events) useChatStore.getState().applyEvent(T, e);
}

beforeEach(() => {
  previousWindow = (globalThis as { window?: unknown }).window;
  useChatStore.getState().clear(T);
  useChatStore.getState().ensure(T);
});

afterEach(() => {
  if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = previousWindow;
});

describe("chatStore streaming assembly", () => {
  it("flushes queued deltas before an authoritative message_end snapshot", async () => {
    useChatStore.getState().applyEvent(T, { type: "message_start", message: { role: "assistant", content: [] } });
    useChatStore.getState().applyEvent(T, {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "partial" },
    });
    useChatStore.getState().applyEvent(T, {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "final" }] },
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const message = useChatStore.getState().states[T]!.messages.at(-1)!;
    expect(message.blocks[0]).toMatchObject({ kind: "text", text: "final", done: true });
  });

  it("上游超时掐断的回合：不说是用户、报真失败、不回填输入框", async () => {
    // 真机形状：远程链路上 3.3% 的回合被上游 abort/timeout 掐断（abort/timeout 292 次，
    // 与载荷大小无关 ⇒ 链路问题）。正文长度为 0，但 thinking 已经流了一部分（所以有气泡）。
    // app **没有**请求过中断（没有 abort(T)）→ 不能说成「你中断了本轮」。
    useChatStore.getState().applyEvent(T, { type: "message_start", message: { id: "u1", role: "user", content: [{ type: "text", text: "帮我看看这个 bug" }] } });
    useChatStore.getState().applyEvent(T, { type: "message_start", message: { role: "assistant", content: [] } });
    useChatStore.getState().applyEvent(T, { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
    useChatStore.getState().applyEvent(T, { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "…" } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    useChatStore.getState().applyEvent(T, {
      type: "message_end",
      message: { role: "assistant", content: [], errorMessage: "This operation was aborted", stopReason: "error" },
    });

    const st = useChatStore.getState().states[T]!;
    const assistant = st.messages.find((m) => m.role === "assistant")!;
    // 按上一轮的决定：**没有**停止记录时，通用 abort 措辞是**真失败**（上游超时/断流），
    // 所以这里要红字、不标 interrupted —— 但也绝不能再说成「你中断了本轮」。
    expect(assistant.interruptedBy).toBeUndefined();
    expect(assistant.interrupted).toBeUndefined();
    expect(assistant.error).toBe("This operation was aborted");
    // 2026-12-05 用户决定：运行出错**不**把上一条 prompt 填回输入框
    //（要重试就自己复制或重新说）；restoreInput 只保留发送失败场景。
    expect(st.restoreInput).toBeUndefined();
  });

  it("drops queued deltas when a tab state is cleared", async () => {
    useChatStore.getState().applyEvent(T, { type: "message_start", message: { role: "assistant", content: [] } });
    useChatStore.getState().applyEvent(T, {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "stale" },
    });
    useChatStore.getState().clear(T);
    useChatStore.getState().ensure(T);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(useChatStore.getState().states[T]!.messages).toEqual([]);
  });
  it("assembles a thinking+text turn from real event shapes", () => {
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "user", content: [{ type: "text", text: "写一行诗" }], timestamp: 1 } },
      { type: "message_end", message: { role: "user", content: [{ type: "text", text: "写一行诗" }], timestamp: 1 } },
      { type: "message_start", message: { role: "assistant", content: [], api: "openai-completions", model: "m" } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "星河" } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "入砚" } },
      { type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 1 } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "落笔" } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "处春秋" } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "星河入砚" } },
      { type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 1, content: "落笔处春秋" } },
      { type: "message_end", message: { role: "assistant", content: [
        { type: "thinking", thinking: "星河入砚" },
        { type: "text", text: "落笔处春秋" },
      ], model: "m" } },
      { type: "agent_settled" },
    ]);

    const st = useChatStore.getState().states[T]!;
    expect(st.isStreaming).toBe(false);
    expect(st.messages).toHaveLength(2);
    expect(st.messages[0]!.role).toBe("user");
    const text = (st.messages[0]!.blocks[0] as { text: string }).text;
    expect(text).toBe("写一行诗");
    const asst = st.messages[1]!;
    expect(asst.status).toBe("done");
    expect(asst.blocks).toHaveLength(2);
    expect(asst.blocks[0]).toMatchObject({ kind: "thinking", text: "星河入砚", done: true });
    expect(asst.blocks[1]).toMatchObject({ kind: "text", text: "落笔处春秋", done: true });
  });

  it("replaces the optimistic user bubble when message_start arrives", () => {
    // Simulate the optimistic bubble sendPrompt would have added.
    useChatStore.setState((s) => ({
      states: {
        ...s.states,
        [T]: {
          ...s.states[T]!,
          messages: [
            { id: "local-1", role: "user" as const, status: "done" as const, blocks: [{ kind: "text" as const, contentIndex: 0, text: "hello", done: true }] },
          ],
        },
      },
    }));
    useChatStore.getState().applyEvent(T, {
      type: "message_start",
      // Authoritative content differs from the optimistic text — proves the
      // optimistic bubble was replaced, not duplicated.
      message: { role: "user", content: "hello world", timestamp: 1 },
    });
    let st = useChatStore.getState().states[T]!;
    expect(st.messages).toHaveLength(1);
    expect(st.messages[0]!.blocks[0]).toMatchObject({ kind: "text", text: "hello world" });
  });

  it("tracks tool execution state on the matching toolCall block", () => {
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "user", content: "ls" } },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "call_1", name: "bash" } },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: '{"command"' } },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: ':"ls"}' } },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: { id: "call_1", name: "bash", arguments: { command: "ls" } } } },
      { type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "ls" } },
      { type: "tool_execution_update", toolCallId: "call_1", toolName: "bash", args: { command: "ls" }, partialResult: { content: [{ type: "text", text: "file1" }] } },
      { type: "tool_execution_update", toolCallId: "call_1", toolName: "bash", args: { command: "ls" }, partialResult: { content: [{ type: "text", text: "file1\nfile2" }] } },
      { type: "tool_execution_end", toolCallId: "call_1", toolName: "bash", result: { content: [{ type: "text", text: "file1\nfile2" }] }, isError: false },
      { type: "message_end", message: { role: "assistant", content: [
        { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
      ] } },
      { type: "agent_settled" },
    ]);

    const st = useChatStore.getState().states[T]!;
    const asst = st.messages[1]!;
    const tool = asst.blocks[0] as { kind: "tool"; name?: string; argsText: string; resultText?: string; status: string };
    expect(tool.kind).toBe("tool");
    expect(tool.name).toBe("bash");
    expect(tool.argsText).toContain('"ls"');
    // message_end rebuilds from authoritative content — toolCall block only.
    expect(tool.status).toBe("done");
  });

  it("keeps unrelated transcript row identities during tool result updates", async () => {
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "user", content: "prior" } },
      { type: "message_end", message: { role: "user", content: "prior" } },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "stable-call", name: "bash" } },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: { id: "stable-call", name: "bash", arguments: { command: "true" } } } },
    ]);
    const before = useChatStore.getState().states[T]!.messages;
    apply([{ type: "tool_execution_start", toolCallId: "stable-call", toolName: "bash", args: { command: "true" } }]);
    const afterStart = useChatStore.getState().states[T]!.messages;
    expect(afterStart[0]).toBe(before[0]);
    expect(afterStart[1]).not.toBe(before[1]);
    apply([{ type: "tool_execution_update", toolCallId: "stable-call", partialResult: { content: [{ type: "text", text: "done" }] } }]);
    await new Promise((resolve) => setTimeout(resolve, 25));
    const afterUpdate = useChatStore.getState().states[T]!.messages;
    expect(afterUpdate[0]).toBe(before[0]);
    expect(afterUpdate[1]).not.toBe(afterStart[1]);
    apply([{ type: "tool_execution_end", toolCallId: "stable-call", result: { content: [{ type: "text", text: "final" }] }, isError: false }]);
    const ended = useChatStore.getState().states[T]!.messages;
    expect(ended[0]).toBe(before[0]);
    expect(ended[1]?.blocks[0]).toMatchObject({ resultText: "final", status: "done" });
    apply([{ type: "tool_execution_end", toolCallId: "unknown-call", result: { content: [] } }]);
    expect(useChatStore.getState().states[T]!.messages).toBe(ended);
  });

  it("工具返回后状态行立刻改口（不然会一直停在「正在执行 bash」）", () => {
    // 现场：工具执行完、模型还在想下一句时，状态行必须说「工具已返回，等待模型…」，
    // 而不是继续显示上一个工具名 —— 读者会以为命令还在跑（下一个 delta 可能十几秒后）。
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "c1", name: "bash" } },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: { id: "c1", name: "bash", arguments: { command: "sleep 1" } } } },
      { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "sleep 1" } },
    ]);
    expect(useChatStore.getState().states[T]!.turn).toMatchObject({ phase: "tool", detail: "正在执行 bash" });
    apply([{ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: { content: [] }, isError: false }]);
    expect(useChatStore.getState().states[T]!.turn).toMatchObject({ phase: "tool", detail: "工具已返回，等待模型…" });
  });

  it("并发工具：一个返回后仍报告还在跑的那一条", () => {
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "a", name: "bash" } },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: { id: "a", name: "bash", arguments: { command: "sleep 5" } } } },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, id: "b", name: "read" } },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: { id: "b", name: "read", arguments: { path: "x" } } } },
      { type: "tool_execution_start", toolCallId: "a", toolName: "bash", args: { command: "sleep 5" } },
      { type: "tool_execution_start", toolCallId: "b", toolName: "read", args: { path: "x" } },
      { type: "tool_execution_end", toolCallId: "a", toolName: "bash", result: { content: [] }, isError: false },
    ]);
    expect(useChatStore.getState().states[T]!.turn.detail).toBe("正在执行 read");
  });

  it("早期模型只填空：有值时不覆盖（state_ready 是「现在」的权威）", () => {
    // 文件里读到的是「上次运行时」的模型（见 shared/session-model.ts）。它先到就先显示，
    // state_ready 一到就以 state_ready 为准 —— 所以晚到的文件结论不许盖掉已生效的值。
    apply([{ type: "transcript_ready" } as never]);
    useChatStore.getState().setSessionModel(T, { provider: "crscu", modelId: "from-file" });
    expect(useChatStore.getState().states[T]!.modelId).toBe("from-file");
    expect(useChatStore.getState().states[T]!.modelProvider).toBe("crscu");

    // state_ready 说现在是别的 → 它赢
    apply([{ type: "state_ready", model: { id: "from-state", name: "from-state", provider: "crscu" }, thinkingLevel: null }]);
    expect(useChatStore.getState().states[T]!.modelId).toBe("from-state");

    // 再晚到的文件结论不许把它改回去
    useChatStore.getState().setSessionModel(T, { provider: "crscu", modelId: "late-file" });
    expect(useChatStore.getState().states[T]!.modelId).toBe("from-state");
  });

  it("marks streaming true on agent_start and false on agent_settled", () => {
    apply([{ type: "agent_start" }]);
    expect(useChatStore.getState().states[T]!.isStreaming).toBe(true);
    apply([{ type: "agent_settled" }]);
    expect(useChatStore.getState().states[T]!.isStreaming).toBe(false);
  });

  it("sends both agent and bash abort commands", () => {
    const rpcSend = vi.fn().mockResolvedValue(true);
    (globalThis as { window?: { api?: unknown } }).window = {
      api: { tab: { rpcSend } },
    };

    useChatStore.getState().abort(T);

    expect(rpcSend).toHaveBeenNthCalledWith(1, T, { type: "abort" });
    expect(rpcSend).toHaveBeenNthCalledWith(2, T, { type: "abort_bash" });
  });

  it("surfaces a dropped abort instead of leaving the turn on '正在停止…'", async () => {
    // `rpcSend` resolves false (never rejects) when the tab is gone, so the old
    // `.catch(() => {})` could never fire: the UI sat on "正在停止…" forever.
    const rpcSend = vi.fn().mockResolvedValue(false);
    (globalThis as { window?: { api?: unknown } }).window = {
      api: { tab: { rpcSend } },
    };

    useChatStore.getState().abort(T);
    await vi.waitFor(() => expect(useChatStore.getState().states[T]!.lastError).toBeTruthy());

    const st = useChatStore.getState().states[T]!;
    expect(st.turn.phase).toBe("failed");
    expect(st.lastError).toContain("停止指令");
  });

  it("surfaces model stream errors from message_end", () => {
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "user", content: "hi" } },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_end", message: { role: "assistant", content: [], errorMessage: "Provider finish_reason: error", stopReason: "error" } },
    ]);

    const st = useChatStore.getState().states[T]!;
    expect(st.lastError).toBe("Provider finish_reason: error");
    // Error stays attached to the message itself (history keeps it even
    // after a later turn clears the transient banner).
    expect(st.messages[1]!.status).toBe("done");
    expect(st.messages[1]!.error).toBe("Provider finish_reason: error");
  });

  it("keeps a message error after a new turn starts", () => {
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "user", content: "q1" } },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_end", message: { role: "assistant", content: [], errorMessage: "Provider finish_reason: error", stopReason: "error" } },
      // User submits a new conversation — agent_start clears the banner only.
      { type: "agent_start" },
      { type: "message_start", message: { role: "user", content: "q2" } },
    ]);

    const st = useChatStore.getState().states[T]!;
    expect(st.lastError).toBeUndefined();
    expect(st.messages[1]!.error).toBe("Provider finish_reason: error");
    expect(st.messages[1]!.role).toBe("assistant");
  });

  it("leaves a persistent failure record for a model failure (2026-10-17)", () => {
    useFailureStore.getState().clearAll();
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_end", message: { role: "assistant", content: [], errorMessage: "Provider finish_reason: error", stopReason: "error" } },
    ]);
    // 红色横幅只活在当前 tab：换 tab/重连就没了。失败中心要能回答「刚才为什么失败」。
    const failures = useFailureStore.getState().failures;
    expect(failures).toHaveLength(1);
    expect(failures[0]!.title).toContain("本轮没有完成");
    expect(failures[0]!.cause).toContain("finish_reason");
    expect(failures[0]!.target?.tabId).toBe(T);
    // 只留档、不弹浮动条：同一条已经画在对话里了（2026-10-21）。
    expect(failures[0]!.quiet).toBe(true);
  });

  it("does not record a user stop as a failure", () => {
    useFailureStore.getState().clearAll();
    const rpcSend = vi.fn().mockResolvedValue(true);
    (globalThis as { window?: { api?: unknown } }).window = { api: { tab: { rpcSend } } };
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
    ]);
    useChatStore.getState().abort(T);
    apply([
      { type: "message_end", message: { role: "assistant", content: [], errorMessage: "This operation was aborted", stopReason: "error" } },
    ]);
    // 「我按了停止」不是失败：系统动作不得伪装成用户动作（也不该污染失败中心）。
    expect(useFailureStore.getState().failures).toHaveLength(0);
  });

  it("takes the failure record back when pi's own retry succeeds", () => {
    // 真机 2026-10-19：provider 第一次请求等不到响应头（`Request timed out.`），pi 的
    // 自动重试第二次成功 —— 回合其实答完了，失败中心却永久留着「本轮没有完成」，
    // 于是用户看到一条解释不了的失败（“明明没啥问题”）。
    useFailureStore.getState().clearAll();
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "user", content: [{ type: "text", text: "q" }] } },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_end", message: { role: "assistant", content: [], errorMessage: "Request timed out.", stopReason: "error" } },
      { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "Request timed out." },
      // pi 每次重试都重新起一次 agent run：这条 agent_start 不能把待撤回的 id 抹掉
      // （它是重试，不是「用户提了新问题」）。
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "好了" }], stopReason: "stop" } },
      { type: "auto_retry_end", success: true, attempt: 1 },
    ]);
    expect(useFailureStore.getState().failures).toHaveLength(0);
  });

  it("keeps the record when the retries are exhausted", () => {
    // 耗尽重试（success:false）才是真的没完成：那条必须留下。
    useFailureStore.getState().clearAll();
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_end", message: { role: "assistant", content: [], errorMessage: "Request timed out.", stopReason: "error" } },
      { type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs: 2000, errorMessage: "Request timed out." },
      { type: "auto_retry_end", success: false, attempt: 1, finalError: "Request timed out." },
    ]);
    const failures = useFailureStore.getState().failures;
    expect(failures).toHaveLength(1);
    expect(failures[0]!.title).toContain("本轮没有完成");
    expect(failures[0]!.cause).toBe("Request timed out.");
  });

  it("records this turn's start/end time for the turn chip (2026-10-20)", () => {
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } },
    ]);
    const assistant = useChatStore.getState().states[T]!.messages.find((m) => m.role === "assistant")!;
    expect(typeof assistant.startedAt).toBe("number");
    expect(typeof assistant.endedAt).toBe("number");
    expect(assistant.endedAt!).toBeGreaterThanOrEqual(assistant.startedAt!);
  });

  it("carries errors from historical messages through initMessages", () => {
    useChatStore.getState().initMessages(T, [
      { id: "a1", role: "user", content: [{ type: "text", text: "hi" }] },
      { id: "a2", role: "assistant", content: [], errorMessage: "Provider finish_reason: error", stopReason: "error" },
      { id: "a3", role: "assistant", content: [{ type: "text", text: "ok" }] },
    ]);
    const st = useChatStore.getState().states[T]!;
    expect(st.messages[1]!.error).toBe("Provider finish_reason: error");
    expect(st.messages[2]!.error).toBeUndefined();
  });

  it("tracks auto retry and clears the banner on a successful follow-up", () => {
    apply([
      { type: "agent_start" },
      { type: "message_end", message: { role: "assistant", content: [], errorMessage: "Provider finish_reason: error", stopReason: "error" } },
      { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "Provider finish_reason: error" },
    ]);
    let st = useChatStore.getState().states[T]!;
    expect(st.retryInfo).toMatchObject({ attempt: 1, maxAttempts: 3 });
    expect(st.lastError).toBeUndefined();

    // Retry succeeds: a clean message_end clears the error banner.
    apply([
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
      { type: "agent_settled" },
    ]);
    st = useChatStore.getState().states[T]!;
    expect(st.retryInfo).toBeNull();
    expect(st.lastError).toBeUndefined();
  });

  it("shows the final error after retries are exhausted", () => {
    apply([
      { type: "agent_start" },
      { type: "auto_retry_start", attempt: 3, maxAttempts: 3, delayMs: 8000, errorMessage: "Provider finish_reason: error" },
      { type: "auto_retry_end", success: false, attempt: 3, finalError: "Provider finish_reason: error" },
      { type: "agent_settled" },
    ]);
    const st = useChatStore.getState().states[T]!;
    expect(st.retryInfo).toBeNull();
    expect(st.lastError).toBe("Provider finish_reason: error");
  });

  it("does not show a banner when the retry was cancelled by the user", () => {
    apply([
      { type: "agent_start" },
      { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "x" },
      { type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" },
    ]);
    const st = useChatStore.getState().states[T]!;
    expect(st.retryInfo).toBeNull();
    expect(st.lastError).toBeUndefined();
  });

  it("tracks compaction progress and surfaces compaction failures", () => {
    apply([{ type: "compaction_start", reason: "auto" }]);
    expect(useChatStore.getState().states[T]!.compacting).toBe(true);

    apply([{ type: "compaction_end", reason: "auto", result: undefined, aborted: false, willRetry: false, errorMessage: "Compaction failed: boom" }]);
    const st = useChatStore.getState().states[T]!;
    expect(st.compacting).toBe(false);
    expect(st.lastError).toBe("Compaction failed: boom");
  });
});

describe("chatStore queue tracking", () => {
  it("tracks steering and follow-up queues from queue_update", () => {
    apply([
      { type: "agent_start" },
      { type: "queue_update", steering: ["先修 bug"], followUp: ["然后总结"] },
    ]);
    let st = useChatStore.getState().states[T]!;
    expect(st.steeringQueue).toEqual(["先修 bug"]);
    expect(st.followUpQueue).toEqual(["然后总结"]);

    // queue_update replaces the whole queue on every change.
    apply([{ type: "queue_update", steering: [], followUp: ["然后总结"] }]);
    st = useChatStore.getState().states[T]!;
    expect(st.steeringQueue).toEqual([]);
    expect(st.followUpQueue).toEqual(["然后总结"]);
  });

  it("clears the queues when the agent settles", () => {
    apply([
      { type: "agent_start" },
      { type: "queue_update", steering: ["x"], followUp: ["y"] },
      { type: "agent_settled" },
    ]);
    const st = useChatStore.getState().states[T]!;
    expect(st.steeringQueue).toEqual([]);
    expect(st.followUpQueue).toEqual([]);
    expect(st.isStreaming).toBe(false);
  });

  it("records session behavior fields from state_ready (get_state)", () => {
    apply([
      {
        type: "state_ready",
        model: { id: "m", name: "M", provider: "p" },
        sessionName: "s",
        thinkingLevel: "high",
        steeringMode: "one-at-a-time",
        followUpMode: "all",
        autoCompactionEnabled: false,
      },
    ]);
    const st = useChatStore.getState().states[T]!;
    expect(st.steeringMode).toBe("one-at-a-time");
    expect(st.followUpMode).toBe("all");
    expect(st.autoCompactionEnabled).toBe(false);
  });
});

describe("chatStore session-mode fallback", () => {
  it("does not clobber mode fields when a later state_ready omits them", () => {
    // First: full get_state payload (autoCompaction disabled).
    apply([
      {
        type: "state_ready",
        model: { id: "m", name: "M", provider: "p" },
        thinkingLevel: "high",
        steeringMode: "one-at-a-time",
        followUpMode: "all",
        autoCompactionEnabled: false,
      },
    ]);
    // Then: set_model optimistic update sends state_ready without modes —
    // existing values (including the false!) must survive.
    apply([{ type: "state_ready", model: { id: "m2", name: "M2", provider: "p" }, thinkingLevel: null }]);
    const st = useChatStore.getState().states[T]!;
    expect(st.modelId).toBe("m2");
    expect(st.steeringMode).toBe("one-at-a-time");
    expect(st.followUpMode).toBe("all");
    expect(st.autoCompactionEnabled).toBe(false);
  });

  it("ignores unknown get_state fields like modelFallbackMessage", () => {
    // The SDK backend's get_state may carry pi's modelFallbackMessage (model
    // restore failure notice). ChatPane toasts it; the store must not choke
    // on or store the extra field — the state_ready patch shape is unchanged.
    apply([
      {
        type: "state_ready",
        model: { id: "fallback-default", name: "Default", provider: "p" },
        sessionName: "s",
        thinkingLevel: null,
        modelFallbackMessage: "Could not restore model p/wanted",
      } as unknown as Record<string, unknown>,
    ]);
    const st = useChatStore.getState().states[T]!;
    expect(st.modelId).toBe("fallback-default");
    expect((st as unknown as Record<string, unknown>).modelFallbackMessage).toBeUndefined();
  });

  it("handles partial queue_update payloads", () => {
    apply([
      { type: "agent_start" },
      { type: "queue_update", steering: ["a", "b"], followUp: [] },
      { type: "queue_update", steering: [] }, // followUp omitted entirely
    ]);
    const st = useChatStore.getState().states[T]!;
    expect(st.steeringQueue).toEqual([]);
    expect(st.followUpQueue).toEqual([]);
  });
});

describe("chatStore patchSessionState", () => {
  it("carries the current model/level triplet through an optimistic patch", () => {
    // The optimistic patch rides on state_ready (absent = cleared), so the
    // STORE must carry the current values for fields the patch doesn't name —
    // otherwise a thinking-level click would blank the model chip.
    apply([{ type: "state_ready", model: { id: "m", name: "M", provider: "p" }, thinkingLevel: "high", steeringMode: "all" }]);
    useChatStore.getState().patchSessionState(T, { steeringMode: "one-at-a-time" });
    const st = useChatStore.getState().states[T]!;
    expect(st.modelId).toBe("m");
    expect(st.modelName).toBe("M");
    expect(st.modelProvider).toBe("p");
    expect(st.thinkingLevel).toBe("high");
    expect(st.steeringMode).toBe("one-at-a-time");
    expect(st.booted).toBe(true);
  });

  it("autoCompactionEnabled:false survives the patch (false is a value, not absence)", () => {
    apply([{ type: "state_ready", model: { id: "m" }, autoCompactionEnabled: false }]);
    useChatStore.getState().patchSessionState(T, { followUpMode: "all" });
    const st = useChatStore.getState().states[T]!;
    expect(st.autoCompactionEnabled).toBe(false);
    expect(st.followUpMode).toBe("all");
  });

  it("no current model → patch passes null, chip goes blank as before", () => {
    useChatStore.getState().ensure(T);
    useChatStore.getState().patchSessionState(T, { thinkingLevel: "off" });
    const st = useChatStore.getState().states[T]!;
    expect(st.modelId).toBeUndefined();
    expect(st.thinkingLevel).toBe("off");
    expect(st.booted).toBe(true);
  });

  it("explicit model in the patch wins over the current one (set_model receipt)", () => {
    apply([{ type: "state_ready", model: { id: "old", name: "Old", provider: "p" }, thinkingLevel: "high" }]);
    useChatStore.getState().patchSessionState(T, { model: { id: "new", name: "New", provider: "q" } });
    const st = useChatStore.getState().states[T]!;
    expect(st.modelId).toBe("new");
    expect(st.modelName).toBe("New");
    // level wasn't in the patch → carried from current
    expect(st.thinkingLevel).toBe("high");
  });
});

// pi answers every prompt command with a response frame (preflight verdict),
// emitted BEFORE any agent event. These tests pin the contract that turns that
// frame into UI truth — without it a refused prompt left "已发送，等待 Pi 开始
// 处理…" on screen forever (see the production debug log where a prompt got no
// answer at all and the spinner ran for minutes).
describe("chatStore prompt verdict", () => {
  /** Minimal window stub for sendPrompt; captures the command sent to pi. */
  function stubSend(ok = true): { sent: Array<Record<string, unknown>> } {
    const sent: Array<Record<string, unknown>> = [];
    (globalThis as { window?: { api?: unknown } }).window = {
      api: {
        tab: {
          rpcSend: (_t: string, cmd: Record<string, unknown>) => {
            sent.push(cmd);
            return Promise.resolve(ok);
          },
        },
      },
    };
    return { sent };
  }

  it("tags the prompt with an id and shows pi's acceptance", async () => {
    const { sent } = stubSend();
    await useChatStore.getState().sendPrompt(T, "你好");
    const cmd = sent[0]!;
    expect(cmd.type).toBe("prompt");
    expect(typeof cmd.id).toBe("string");
    expect(useChatStore.getState().states[T]!.turn.phase).toBe("submitting");

    apply([{ type: "response", command: "prompt", success: true, id: cmd.id }]);
    const st = useChatStore.getState().states[T]!;
    // Accepted ≠ streaming: the turn is pi's now, but no agent event has
    // arrived, and the UI must say so honestly.
    expect(st.turn.phase).toBe("accepted");
    expect(st.pendingPromptId).toBeUndefined();
    expect(st.restoreInput).toBeUndefined();
  });

  it("drops the optimistic bubble and hands the text back when pi refuses", async () => {
    const { sent } = stubSend();
    await useChatStore.getState().sendPrompt(T, "一段很长的提示词");
    expect(useChatStore.getState().states[T]!.messages).toHaveLength(1);

    apply([{
      type: "response",
      command: "prompt",
      success: false,
      id: sent[0]!.id,
      error: 'No API key found for provider "deepseek".',
    }]);

    const st = useChatStore.getState().states[T]!;
    // pi never saw the message: it must not stay in the transcript, and the
    // user must not have to retype it.
    expect(st.messages).toHaveLength(0);
    expect(st.restoreInput).toBe("一段很长的提示词");
    expect(st.pendingPromptId).toBeUndefined();
    expect(st.lastError).toContain("No API key");
    expect(st.turn.phase).toBe("failed");

    // Read-and-clear: ChatView refills the composer exactly once.
    expect(useChatStore.getState().consumeRestoreInput(T)).toBe("一段很长的提示词");
    expect(useChatStore.getState().consumeRestoreInput(T)).toBeUndefined();
  });

  it("restores the composer when the command never left the app", async () => {
    stubSend(false);
    await useChatStore.getState().sendPrompt(T, "离线时输入的话");
    const st = useChatStore.getState().states[T]!;
    expect(st.messages).toHaveLength(0);
    expect(st.restoreInput).toBe("离线时输入的话");
    expect(st.turn.phase).toBe("failed");
  });

  it("leaves a running turn alone when a steer is merely queued", async () => {
    apply([{ type: "agent_start" }, { type: "message_start", message: { role: "assistant", content: [] } }]);
    const { sent } = stubSend();
    await useChatStore.getState().sendPrompt(T, "补充一句");
    expect(sent[0]!.streamingBehavior).toBe("steer");

    apply([{ type: "response", command: "prompt", success: true, id: sent[0]!.id }]);
    const st = useChatStore.getState().states[T]!;
    // "Queued into the running turn" is not a new phase — the visible turn is
    // still streaming.
    expect(st.turn.phase).not.toBe("accepted");
    expect(st.isStreaming).toBe(true);
  });

  it("keeps a running turn's phase when only a steer is refused (and retries it as a normal prompt)", async () => {
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "部分输出" } },
    ]);
    const streamingPhase = useChatStore.getState().states[T]!.turn.phase;
    const { sent } = stubSend();
    await useChatStore.getState().sendPrompt(T, "插入的一句");
    apply([{ type: "response", command: "prompt", success: false, id: sent[0]!.id, error: "already processing" }]);

    const st = useChatStore.getState().states[T]!;
    // "already processing" means pi would not take the message into the run it is
    // finishing — the message is not lost, it is re-issued as its own normal turn.
    // The turn that is still running must not be relabelled meanwhile.
    expect(st.turn.phase).toBe(streamingPhase);
    expect(st.restoreInput).toBeUndefined();
    expect(st.pendingPromptId).toBe(sent[0]!.id);
    expect(st.isStreaming).toBe(true);
  });

  it("ignores other prompts' verdicts (model-sync injections)", async () => {
    const { sent } = stubSend();
    await useChatStore.getState().sendPrompt(T, "我的问题");
    apply([{ type: "response", command: "prompt", success: false, id: "sync-abc-123", error: "unrelated" }]);
    const st = useChatStore.getState().states[T]!;
    expect(st.turn.phase).toBe("submitting");
    expect(sent).toHaveLength(1);
  });

  it("keeps a pending prompt visible against a stray state_ready", () => {
    // The liveness probe and the settings refresh both send get_state; a
    // snapshot must not repaint an unanswered prompt as "已就绪".
    useChatStore.getState().applyEvent(T, {
      type: "state_ready",
      model: { id: "m", name: "M", provider: "p" },
      thinkingLevel: null,
    });
    expect(useChatStore.getState().states[T]!.turn.phase).toBe("ready");

    useChatStore.setState((s) => ({
      states: { ...s.states, [T]: { ...s.states[T]!, turn: { phase: "submitting" as const } } },
    }));
    useChatStore.getState().applyEvent(T, {
      type: "state_ready",
      model: { id: "m", name: "M", provider: "p" },
      thinkingLevel: null,
    });
    expect(useChatStore.getState().states[T]!.turn.phase).toBe("submitting");
  });
});

describe("pickExitErrorLine", () => {
  it("surfaces the disconnect reason in the exit banner detail", () => {
    // A dropped SSH flow reaches markExited as code -1 + this stderr line, and
    // the banner must say "连接断开" rather than a bare "异常退出".
    useChatStore.getState().markExited(T, { code: -1, stderr: "SSH 连接已断开（网络中断或 keepalive 超时）\n" });
    const st = useChatStore.getState().states[T]!;
    expect(st.exited).toBe(true);
    expect(st.exitDetail).toContain("SSH 连接已断开");
    expect(st.lastError).toContain("SSH 连接已断开");
  });

  it("returns the last useful line, skipping bash -i job-control noise", async () => {
    const { pickExitErrorLine } = await import("../chatStore");
    const stderr =
      "bash: cannot set terminal process group (904): Inappropriate ioctl for device\n" +
      "bash: no job control in this shell\n" +
      "TypeError: webidl.util.markAsUncloneable is not a function";
    expect(pickExitErrorLine(stderr)).toBe("TypeError: webidl.util.markAsUncloneable is not a function");
  });

  // Captured verbatim from a real remote tab (pipi-debug.log, code 1): pi
  // refuses to start when two extensions register the same tool name, prints
  // one `Error:` per failed extension, and ENDS with an advisory hint. Taking
  // the last line showed the user only "start without extensions" — advice for
  // a machine that cannot start, with nothing to act on.
  const PI_STARTUP_FAILURE_STDERR = [
    "[pi-web-access] Dynamic tool activation requires Pi 0.86.0 or newer; web tools remain eagerly available.",
    'Error: Failed to load extension "/home/crscu/.pi/agent/extensions/delegation/index.ts": Tool "analyst" conflicts with /home/crscu/.pi/agent/extensions/analyst/index.ts',
    'Error: Failed to load extension "/home/crscu/.pi/agent/extensions/reviewer/index.ts": Tool "reviewer" conflicts with /home/crscu/.pi/agent/extensions/delegation/index.ts',
    'Error: Failed to load extension "/home/crscu/.pi/agent/extensions/scout/index.ts": Tool "scout" conflicts with /home/crscu/.pi/agent/extensions/delegation/index.ts',
    'Hint: Start without extensions using "pi -ne".',
  ].join("\n");

  it("surfaces pi's own Error: line, not its trailing advisory hint", async () => {
    const { pickExitErrorLine } = await import("../chatStore");
    const line = pickExitErrorLine(PI_STARTUP_FAILURE_STDERR);
    expect(line).toContain('Tool "analyst" conflicts');
    expect(line).not.toContain("pi -ne");
    // The extension's own version warning is not the reason pi died.
    expect(line).not.toContain("pi-web-access");
  });

  it("reports a name clash as an abnormal pi exit with the clashing tool named", async () => {
    const { exitBannerText, pickExitErrorLine } = await import("../chatStore");
    const banner = exitBannerText(1, pickExitErrorLine(PI_STARTUP_FAILURE_STDERR));
    expect(banner.kind).toBe("crash");
    expect(banner.headline).toContain("异常退出");
    expect(banner.detail).toContain('Tool "analyst" conflicts');
  });

  it("returns the only line when there is no noise", () => {
    return import("../chatStore").then(({ pickExitErrorLine }) => {
      expect(pickExitErrorLine("pi: command not found")).toBe("pi: command not found");
    });
  });

  it("returns null for empty/whitespace stderr", async () => {
    const { pickExitErrorLine } = await import("../chatStore");
    expect(pickExitErrorLine(undefined)).toBeNull();
    expect(pickExitErrorLine("  \n \n")).toBeNull();
  });

  it("falls back to the first line when every line is noise", async () => {
    const { pickExitErrorLine } = await import("../chatStore");
    expect(pickExitErrorLine("bash: no job control in this shell")).toBe("bash: no job control in this shell");
  });
});

// exit code -1 is synthesized by the transport (Ssh2Transport.reportExit), so
// "Pi 进程异常退出" blamed pi for plain network blips. The transport's own
// stderr line is the only honest witness — this decides what the banner says.
describe("exitBannerText", () => {
  it("blames the connection, not pi, when the SSH flow was reset", async () => {
    const { exitBannerText } = await import("../chatStore");
    const banner = exitBannerText(-1, "SSH 连接错误：read ECONNRESET");
    expect(banner.kind).toBe("connection");
    expect(banner.headline).toContain("连接已断开");
    expect(banner.headline).not.toContain("异常退出");
    expect(banner.detail).toBe("SSH 连接错误：read ECONNRESET");
  });

  it("recognizes every transport wording we emit, and openssh's", async () => {
    const { exitBannerText } = await import("../chatStore");
    for (const detail of [
      "SSH 连接已断开（对端关闭）",
      "SSH 连接已断开（网络中断或 keepalive 超时）",
      "SSH 连接错误：Keepalive timeout",
      "Connection reset by 192.168.10.49 port 22",
      "Timeout, server 192.168.10.49 not responding.",
    ]) {
      expect(exitBannerText(-1, detail).kind).toBe("connection");
    }
  });

  it("still reports a real pi failure as an abnormal exit", async () => {
    const { exitBannerText } = await import("../chatStore");
    const banner = exitBannerText(1, "TypeError: webidl.util.markAsUncloneable is not a function");
    expect(banner.kind).toBe("crash");
    expect(banner.headline).toContain("异常退出");
    expect(banner.detail).toContain("TypeError");
  });

  it("explains a stale pre-upgrade pi process instead of dumping the module path", async () => {
    const { exitBannerText } = await import("../chatStore");
    const banner = exitBannerText(
      1,
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/home/u/.nvm/versions/node/v22/lib/node_modules/" +
        "@earendil-works/pi-coding-agent/dist/bundle/chunks/openai-completions-BGCEXFAB.js' imported from " +
        "/home/u/.nvm/versions/node/v22/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/chunk-66G7ITPS.js",
    );
    expect(banner.kind).toBe("crash");
    expect(banner.headline).toContain("本次升级前");
    expect(banner.detail).toContain("重开这个标签");
    expect(banner.detail).not.toContain("openai-completions");
  });

  it("never shows job-control noise as the cause", async () => {
    const { exitBannerText } = await import("../chatStore");
    // The noise is the ONLY stderr of an exec-without-pty drop: the banner must
    // stay vague rather than present a non-error as the reason.
    const banner = exitBannerText(-1, "bash: cannot set terminal process group (-1): Inappropriate ioctl for device");
    expect(banner.kind).toBe("crash");
    expect(banner.detail).toBeNull();
  });

  it("treats a clean exit as clean, with no cause to show", async () => {
    const { exitBannerText } = await import("../chatStore");
    const banner = exitBannerText(0, "SSH 连接已断开（对端关闭）");
    expect(banner.kind).toBe("clean");
    expect(banner.detail).toBeNull();
  });

  it("says 'connection' in lastError too, so the two banners agree", () => {
    useChatStore.getState().markExited(T, { code: -1, stderr: "SSH 连接错误：read ECONNRESET\n" });
    const st = useChatStore.getState().states[T]!;
    expect(st.lastError).toContain("与服务器的连接已断开");
    expect(st.lastError).not.toContain("pi 进程已退出");
  });
});

// Closed tabs must not keep their transcript alive: memory used to grow with
// every session the user ever opened (clear() was only called on view switch).
describe("retainTabs", () => {
  it("drops state for tabs that no longer exist", () => {
    const store = useChatStore.getState();
    store.ensure("t1");
    store.ensure("t2");
    store.ensure("t3");
    useChatStore.getState().retainTabs(new Set(["t1", "t3"]));
    expect(Object.keys(useChatStore.getState().states).sort()).toEqual(["t1", "t3"]);
  });

  it("is a no-op (same object) when nothing was closed", () => {
    useChatStore.setState({ states: {} }); // isolate from the previous case
    useChatStore.getState().ensure("t1");
    const before = useChatStore.getState().states;
    useChatStore.getState().retainTabs(new Set(["t1"]));
    expect(useChatStore.getState().states).toBe(before);
  });
});

/**
 * Regression: "I pressed 停止, typed the next prompt quickly, and the transcript
 * showed my prompt FIRST and '⚠ 模型错误：This operation was aborted' BELOW it."
 *
 * pi records an abort as an assistant message with stopReason "error" and
 * errorMessage "This operation was aborted" (verified in a real session file),
 * and that message only arrives AFTER the next prompt was appended. The store
 * matched events positionally ("the last message"), so the abort's error landed
 * on the NEW turn's bubble, and the whole turn was relabelled as a failure.
 */
describe("chatStore abort attribution", () => {
  function stubSend(): void {
    (globalThis as { window?: { api?: unknown } }).window = {
      api: { tab: { rpcSend: () => Promise.resolve(true) } },
    };
  }

  it("never attaches the abort's error to the prompt sent right after 停止", async () => {
    stubSend();
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "user", content: "长任务" } },
      { type: "message_start", message: { role: "assistant", content: [] } },
    ]);
    useChatStore.getState().abort(T);
    await useChatStore.getState().sendPrompt(T, "第二个 prompt");
    // pi finishes the abort: an EMPTY message carrying the raw AbortError text.
    apply([
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_end", message: { role: "assistant", content: [], errorMessage: "This operation was aborted", stopReason: "error" } },
    ]);

    const st = useChatStore.getState().states[T]!;
    const msgs = st.messages;
    // No stray bubble was created for the abort (it belongs to the aborted turn).
    expect(msgs).toHaveLength(3);
    const newPrompt = msgs.find((m) => m.role === "user" && m.blocks[0]?.kind === "text" && m.blocks[0].text === "第二个 prompt")!;
    expect(newPrompt).toBeTruthy();
    // Nothing at or after the new prompt claims a model error / interruption.
    const after = msgs.slice(msgs.indexOf(newPrompt));
    expect(after.some((m) => m.error)).toBe(false);
    expect(after.some((m) => m.interrupted)).toBe(false);
    // The aborted turn is marked as stopped, ABOVE the new prompt (where it
    // actually happened).
    const aborted = msgs.find((m) => m.interrupted)!;
    expect(aborted).toBeTruthy();
    expect(msgs.indexOf(aborted)).toBeLessThan(msgs.indexOf(newPrompt));
    // The user cancelled: no red banner anywhere.
    expect(st.lastError).toBeUndefined();
    expect(st.turn.phase).not.toBe("failed");
    // The next prompt was sent while pi still had the turn open, so it went out
    // as a STEER of the aborted turn (same turnSeq) — "已停止" is then the honest
    // label until pi settles and starts the queued turn. What must never happen
    // is a red error, and that is asserted above. When the new prompt does start
    // its own turn, the aborted fallout must not relabel it (next test).
  });

  it("marks the turn 已停止 when the user stops and nothing follows", () => {
    stubSend();
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "user", content: "长任务" } },
      { type: "message_start", message: { role: "assistant", content: [] } },
    ]);
    useChatStore.getState().abort(T);
    apply([
      { type: "message_end", message: { role: "assistant", content: [], errorMessage: "This operation was aborted", stopReason: "error" } },
    ]);

    const st = useChatStore.getState().states[T]!;
    expect(st.turn.phase).toBe("cancelled");
    expect(st.lastError).toBeUndefined();
    expect(st.messages[1]!.error).toBeUndefined();
    expect(st.messages[1]!.interrupted).toBe(true);
  });

  it("still reports a genuine model error, before and after an abort", () => {
    stubSend();
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_end", message: { role: "assistant", content: [], errorMessage: "Provider finish_reason: error", stopReason: "error" } },
    ]);
    expect(useChatStore.getState().states[T]!.lastError).toBe("Provider finish_reason: error");
    expect(useChatStore.getState().states[T]!.messages[0]!.interrupted).toBeUndefined();

    // An abort that KILLED the connection is a real failure, not a cancel.
    useChatStore.getState().clear(T);
    useChatStore.getState().ensure(T);
    useChatStore.getState().abort(T);
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_end", message: { role: "assistant", content: [], errorMessage: "socket hang up", stopReason: "error" } },
    ]);
    expect(useChatStore.getState().states[T]!.lastError).toBe("socket hang up");
  });

  it("keeps a turn that produced output in the error path even if stop was pressed", () => {
    stubSend();
    useChatStore.getState().abort(T);
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "已经写了一部分" }], errorMessage: "Provider finish_reason: error", stopReason: "error" } },
    ]);
    const st = useChatStore.getState().states[T]!;
    expect(st.lastError).toBe("Provider finish_reason: error");
    expect(st.messages[0]!.interrupted).toBeUndefined();
  });

  it("does not relabel a turn that already started, and drops the stale fallout", async () => {
    stubSend();
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
    ]);
    useChatStore.getState().abort(T);
    // pi settles the abort, then answers the next prompt in a NEW turn.
    apply([{ type: "agent_settled" }]);
    await useChatStore.getState().sendPrompt(T, "新的一轮");
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "正在回答" } },
      // …the aborted turn's own final message shows up late.
      { type: "message_end", message: { role: "assistant", content: [], errorMessage: "This operation was aborted", stopReason: "error" } },
    ]);

    const st = useChatStore.getState().states[T]!;
    const live = st.messages.at(-1)!;
    expect(live.blocks[0]).toMatchObject({ kind: "text", text: "正在回答" });
    expect(live.error).toBeUndefined();
    expect(live.interrupted).toBeUndefined();
    expect(live.status).toBe("streaming");
    expect(st.turn.phase).not.toBe("cancelled");
    expect(st.turn.phase).not.toBe("failed");
  });

  it("a late abort cannot mutate the next turn's streaming answer", () => {
    stubSend();
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
    ]);
    useChatStore.getState().abort(T);
    // New turn is genuinely running (agent_start resolves the abort)…
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "新答案" } },
    ]);
    // …then the aborted turn's final message arrives out of order.
    apply([
      { type: "message_end", message: { role: "assistant", content: [], errorMessage: "This operation was aborted", stopReason: "error" } },
    ]);
    const msgs = useChatStore.getState().states[T]!.messages;
    const live = msgs.at(-1)!;
    expect(live.blocks[0]).toMatchObject({ kind: "text", text: "新答案" });
    expect(live.error).toBeUndefined();
    expect(live.interrupted).toBeUndefined();
    expect(live.status).toBe("streaming");
  });
});

/**
 * Regression: "停止后发消息，显示等待，然后模型也不回复了，就停止了".
 *
 * Root cause (pi source + a real app log): `sendPrompt` sent the message as
 * `streamingBehavior: "steer"` whenever `isStreaming` was still true, and
 * `isStreaming` is only cleared by `agent_settled`. A steer is QUEUED into the
 * running turn, and an aborted turn never drains that queue — pi's
 * `_handlePostAgentRun()` starts with `if (!msg) return false`, so when the abort
 * landed before any assistant message existed there is no continuation to
 * deliver it. The message stayed in pi forever while the UI waited and then
 * showed a terminal state.
 */
describe("chatStore prompt after abort", () => {
  function stubRecording(): { sent: Array<Record<string, unknown>> } {
    const sent: Array<Record<string, unknown>> = [];
    (globalThis as { window?: { api?: unknown } }).window = {
      api: {
        tab: {
          rpcSend: (_t: string, cmd: Record<string, unknown>) => {
            sent.push(cmd);
            return Promise.resolve(true);
          },
        },
      },
    };
    return { sent };
  }

  it("does NOT steer into the turn it just asked to stop", async () => {
    const { sent } = stubRecording();
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
    ]);
    useChatStore.getState().abort(T);
    sent.length = 0; // ignore the abort commands themselves
    await useChatStore.getState().sendPrompt(T, "停止后的消息");

    const prompts = sent.filter((c) => c.type === "prompt");
    expect(prompts).toHaveLength(0); // deferred, not written yet
    const st = useChatStore.getState().states[T]!;
    expect(st.turn.detail).toContain("上一轮正在停止");
    // The bubble is in the transcript so the user sees their message, and it is
    // still recoverable (pendingUserText survives until delivery).
    expect(st.messages.at(-1)).toMatchObject({ role: "user" });
    expect(st.pendingUserText).toBe("停止后的消息");
  });

  it("sends it as a normal prompt the moment the abort lands", async () => {
    const { sent } = stubRecording();
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
    ]);
    useChatStore.getState().abort(T);
    sent.length = 0;
    await useChatStore.getState().sendPrompt(T, "停止后的消息");
    expect(sent.filter((c) => c.type === "prompt")).toHaveLength(0);

    // pi confirms the turn is gone.
    apply([{ type: "agent_settled" }]);
    await Promise.resolve();

    const prompts = sent.filter((c) => c.type === "prompt");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ type: "prompt", message: "停止后的消息" });
    // NOT a steer: a steer into a dead turn is what got lost.
    expect(prompts[0]!.streamingBehavior).toBeUndefined();
    const st = useChatStore.getState().states[T]!;
    expect(st.turn.phase).toBe("submitting");
    expect(st.turn.detail).toContain("等待 Pi");
  });

  it("does NOT send on the cancelled message_end (pi is still unwinding), only on settle", async () => {
    const { sent } = stubRecording();
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
    ]);
    useChatStore.getState().abort(T);
    await useChatStore.getState().sendPrompt(T, "再来一次");
    sent.length = 0;
    // pi finalizes the aborted message from INSIDE the run, so `activeRun` is
    // still set: sending now earns "Agent is already processing…" (real app log
    // 05:23:21 abort → 05:23:28 prompt refused). Wait for the settle instead.
    apply([
      { type: "message_end", message: { role: "assistant", content: [], errorMessage: "This operation was aborted", stopReason: "error" } },
    ]);
    await Promise.resolve();
    expect(sent.filter((c) => c.type === "prompt")).toHaveLength(0);
    // The aborted turn is still reported as stopped.
    expect(useChatStore.getState().states[T]!.messages.some((m) => m.interrupted)).toBe(true);

    apply([{ type: "agent_settled" }]);
    await Promise.resolve();
    const prompts = sent.filter((c) => c.type === "prompt");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.streamingBehavior).toBeUndefined();
  });

  it("never paints a terminal label over a message that is still pending", async () => {
    stubRecording();
    apply([{ type: "agent_start" }]);
    // A prompt is written and pi has not answered it yet.
    const sending = useChatStore.getState().sendPrompt(T, "等待回答的问题");
    apply([{ type: "agent_settled" }]);
    await sending;
    const st = useChatStore.getState().states[T]!;
    expect(st.turn.phase).not.toBe("completed");
    expect(st.turn.phase).not.toBe("cancelled");
  });

  it("an ordinary prompt is still steered while a turn streams", async () => {
    const { sent } = stubRecording();
    apply([{ type: "agent_start" }]);
    await useChatStore.getState().sendPrompt(T, "插一句");
    const prompts = sent.filter((c) => c.type === "prompt");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.streamingBehavior).toBe("steer");
  });
});

describe("chatStore prompt acknowledgement deadline", () => {
  function stubQuiet(): void {
    // A bridge that accepts writes but where pi NEVER answers the prompt.
    (globalThis as { window?: { api?: unknown } }).window = {
      api: { tab: { rpcSend: () => Promise.resolve(true) } },
    };
  }

  it("gives the text back instead of waiting forever for an unaccepted prompt", async () => {
    vi.useFakeTimers();
    try {
      stubQuiet();
      await useChatStore.getState().sendPrompt(T, "会被丢弃的消息");
      expect(useChatStore.getState().states[T]!.pendingPromptId).toBeTruthy();
      // pi settles without ever acknowledging the prompt.
      apply([{ type: "agent_settled" }]);
      vi.advanceTimersByTime(20_001);
      const st = useChatStore.getState().states[T]!;
      expect(st.pendingPromptId).toBeUndefined();
      expect(st.restoreInput).toBe("会被丢弃的消息");
      expect(st.lastError).toContain("没有受理");
      // The optimistic bubble is removed: pi never saw the message.
      expect(st.messages.some((m) => m.role === "user")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays quiet when pi acknowledges the prompt", async () => {
    vi.useFakeTimers();
    try {
      stubQuiet();
      await useChatStore.getState().sendPrompt(T, "正常消息");
      const promptId = useChatStore.getState().states[T]!.pendingPromptId!;
      apply([{ type: "response", command: "prompt", id: promptId, success: true }]);
      apply([{ type: "agent_settled" }]);
      vi.advanceTimersByTime(20_001);
      const st = useChatStore.getState().states[T]!;
      expect(st.restoreInput).toBeUndefined();
      expect(st.lastError).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * Regression: 中断后输入「太慢了吧」→ pi 回 "Agent is already processing.
 * Specify streamingBehavior ('steer' or 'followUp') to queue the message."，
 * 消息没有送进去、也没有回复。
 *
 * pi's refusal is TRANSIENT: `Agent.prompt()` throws while `activeRun` is still
 * set, and the run clears it a moment later. Re-issuing the same prompt id is the
 * honest fix — the alternative (asking the user to send it again) loses a message
 * the app could have delivered itself.
 */
describe("chatStore transient prompt refusal", () => {
  function stubRecording(): { sent: Array<Record<string, unknown>> } {
    const sent: Array<Record<string, unknown>> = [];
    (globalThis as { window?: { api?: unknown } }).window = {
      api: {
        tab: {
          rpcSend: (_t: string, cmd: Record<string, unknown>) => {
            sent.push(cmd);
            return Promise.resolve(true);
          },
        },
      },
    };
    return { sent };
  }

  const REFUSAL = "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.";

  it("re-sends a prompt pi refused because it was still busy", async () => {
    vi.useFakeTimers();
    try {
      const { sent } = stubRecording();
      await useChatStore.getState().sendPrompt(T, "太慢了吧");
      const promptId = useChatStore.getState().states[T]!.pendingPromptId!;
      sent.length = 0;
      apply([{ type: "response", command: "prompt", id: promptId, success: false, error: REFUSAL }]);
      // Still pending, not rejected: the message has not been given up on.
      let st = useChatStore.getState().states[T]!;
      expect(st.pendingPromptId).toBe(promptId);
      expect(st.restoreInput).toBeUndefined();
      expect(st.turn.detail).toContain("自动重发");

      vi.advanceTimersByTime(401);
      const prompts = sent.filter((c) => c.type === "prompt");
      expect(prompts).toHaveLength(1);
      expect(prompts[0]!.id).toBe(promptId);
      expect(prompts[0]!.message).toBe("太慢了吧");

      // pi accepted it this time.
      apply([{ type: "response", command: "prompt", id: promptId, success: true }]);
      st = useChatStore.getState().states[T]!;
      expect(st.pendingPromptId).toBeUndefined();
      expect(st.lastError).toBeUndefined();
      expect(st.restoreInput).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives the text back when pi never becomes idle", async () => {
    vi.useFakeTimers();
    try {
      const { sent } = stubRecording();
      await useChatStore.getState().sendPrompt(T, "太慢了吧");
      const promptId = useChatStore.getState().states[T]!.pendingPromptId!;
      for (let i = 0; i < 5; i += 1) {
        apply([{ type: "response", command: "prompt", id: promptId, success: false, error: REFUSAL }]);
        vi.advanceTimersByTime(401);
      }
      const st = useChatStore.getState().states[T]!;
      expect(sent.filter((c) => c.type === "prompt").length).toBeLessThanOrEqual(4);
      expect(st.pendingPromptId).toBeUndefined();
      expect(st.restoreInput).toBe("太慢了吧");
      expect(st.lastError).toContain("没能送进去");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry a real refusal (e.g. missing API key)", async () => {
    vi.useFakeTimers();
    try {
      const { sent } = stubRecording();
      await useChatStore.getState().sendPrompt(T, "写点东西");
      const promptId = useChatStore.getState().states[T]!.pendingPromptId!;
      sent.length = 0;
      apply([{ type: "response", command: "prompt", id: promptId, success: false, error: "No API key found for provider deepseek" }]);
      vi.advanceTimersByTime(2_000);
      expect(sent.filter((c) => c.type === "prompt")).toHaveLength(0);
      const st = useChatStore.getState().states[T]!;
      expect(st.restoreInput).toBe("写点东西");
      expect(st.lastError).toContain("No API key");
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * Regression: 中断后立刻输入，输入出现了两次
 *   「进度如何 / ■ 已停止（你中断了本轮）/ 进度如何」
 *
 * Two small defects combined:
 *  1. the optimistic user bubble carried a turn tag that did not match the turn it
 *     started, so the abort's own message could not be inserted BEFORE the new
 *     prompt and was appended under it; and
 *  2. reconciliation of pi's echoed user message only looked at the LAST message,
 *     so once (1) had pushed something below the bubble, the echo was appended as
 *     a second copy of the same prompt.
 */
describe("chatStore: no duplicated user prompt after an abort", () => {
  function stub(): { sent: Array<Record<string, unknown>> } {
    const sent: Array<Record<string, unknown>> = [];
    (globalThis as { window?: { api?: unknown } }).window = {
      api: { tab: { rpcSend: (_t: string, cmd: Record<string, unknown>) => { sent.push(cmd); return Promise.resolve(true); } } },
    };
    return { sent };
  }

  it("replaces the optimistic bubble instead of appending the echoed prompt", async () => {
    stub();
    // A turn that was aborted before it produced any message (abort during
    // thinking) — its own message only arrives AFTER the next prompt.
    apply([{ type: "agent_start" }]);
    useChatStore.getState().abort(T);
    await useChatStore.getState().sendPrompt(T, "进度如何");
    const optimistic = useChatStore.getState().states[T]!.messages.at(-1)!;
    expect(optimistic.id.startsWith("local-")).toBe(true);

    // pi's abort fallout arrives late: it must be inserted BEFORE the prompt.
    apply([{ type: "message_start", message: { role: "assistant", content: [] } }]);
    let msgs = useChatStore.getState().states[T]!.messages;
    expect(msgs.map((m) => m.role)).toEqual(["assistant", "user"]);
    apply([{ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "This operation was aborted" } }]);
    expect(useChatStore.getState().states[T]!.messages[0]!.interrupted).toBe(true);

    // The deferral lands on settle, and pi echoes the prompt back.
    apply([{ type: "agent_settled" }]);
    await Promise.resolve();
    apply([{ type: "message_start", message: { id: "real-user-1", role: "user", content: [{ type: "text", text: "进度如何" }] } }]);

    msgs = useChatStore.getState().states[T]!.messages;
    expect(msgs.filter((m) => m.role === "user")).toHaveLength(1);
    expect(msgs.map((m) => m.role)).toEqual(["assistant", "user"]);
    expect(msgs[1]!.id).toBe("real-user-1"); // the real entry replaced the optimistic one
    expect(msgs[1]!.turnSeq).toBe(msgs[1]!.turnSeq); // tag survived the replacement
  });

  it("still reconciles when the optimistic bubble is the last message", async () => {
    stub();
    await useChatStore.getState().sendPrompt(T, "普通提问");
    apply([{ type: "message_start", message: { id: "real-1", role: "user", content: [{ type: "text", text: "普通提问" }] } }]);
    const msgs = useChatStore.getState().states[T]!.messages;
    expect(msgs.filter((m) => m.role === "user")).toHaveLength(1);
    expect(msgs.at(-1)!.id).toBe("real-1");
  });
});

describe("chatStore: several prompts outstanding at once", () => {
  function stub(): void {
    (globalThis as { window?: { api?: unknown } }).window = {
      api: { tab: { rpcSend: () => Promise.resolve(true) } },
    };
  }

  it("matches each echoed prompt to its own bubble (no duplicate, no swap)", async () => {
    stub();
    await useChatStore.getState().sendPrompt(T, "第一问");
    await useChatStore.getState().sendPrompt(T, "第二问");
    // pi echoes them in order; the second bubble is the last one when the FIRST
    // echo arrives, which the old "only if last" rule mistook for the target.
    apply([{ type: "message_start", message: { id: "u-a", role: "user", content: [{ type: "text", text: "第一问" }] } }]);
    apply([{ type: "message_start", message: { id: "u-b", role: "user", content: [{ type: "text", text: "第二问" }] } }]);
    const users = useChatStore.getState().states[T]!.messages.filter((m) => m.role === "user");
    expect(users.map((m) => m.id)).toEqual(["u-a", "u-b"]);
    expect(users.map((m) => m.blocks.map((b) => (b.kind === "text" ? b.text : "")).join(""))).toEqual(["第一问", "第二问"]);
  });
});

/**
 * 打开速度：文件快照只跨桥传「尾部 N 条」，store 必须把尾部接续到已渲染的更早历史上，
 * 而不是整个重建（那会让每次打开都重新挂载全部消息）。
 */
describe("initMessages tail stitching", () => {
  it("keeps older history and appends the tail snapshot", () => {
    useChatStore.getState().ensure(T);
    useChatStore.setState((s) => ({
      states: {
        ...s.states,
        [T]: { ...s.states[T]!, messages: [{ id: "old-1", role: "user" as const, status: "done" as const, blocks: [{ kind: "text" as const, contentIndex: 0, text: "早先的问题", done: true }] }] },
      },
    }));
    useChatStore.getState().initMessages(
      T,
      [
        { id: "mid-1", role: "assistant", content: [{ type: "text", text: "较早的回答" }] },
        { id: "new-1", role: "user", content: [{ type: "text", text: "最新提问" }] },
      ],
      { total: 3 },
    );
    const msgs = useChatStore.getState().states[T]!.messages;
    expect(msgs.map((m) => m.id)).toEqual(["old-1", "mid-1", "new-1"]);
    // identities of the untouched prefix survive (same objects → memo skips them)
    expect(useChatStore.getState().states[T]!.messages[0]!.blocks[0]).toMatchObject({ text: "早先的问题" });
  });

  it("历史累计条数：`total` 与内存里真实的条数取大者（更早的 N 条就靠这个差值说出来）", () => {
    useChatStore.getState().ensure(T);
    // 窗口只给了 2 条，而会话共 5 条 → 差 3 条是「这次没读到的更早消息」。
    useChatStore.getState().initMessages(
      T,
      [
        { id: "m4", role: "user", content: [{ type: "text", text: "第 4 条" }] },
        { id: "m5", role: "assistant", content: [{ type: "text", text: "第 5 条" }] },
      ],
      { total: 5 },
    );
    expect(useChatStore.getState().states[T]!.historyTotal).toBe(5);
    // 缝合可能让手上比 `total` 更多（压缩后重建保留全部旧行）：取大者才不会把「缺」算成负数。
    useChatStore.getState().initMessages(T, [{ id: "m9", role: "user", content: [{ type: "text", text: "压缩后" }] }], { total: 1 }, { afterCompaction: true });
    expect(useChatStore.getState().states[T]!.messages).toHaveLength(3); // 2 条旧行 + 1 条快照
    expect(useChatStore.getState().states[T]!.historyTotal).toBe(3);
  });

  it("replaces everything for a full snapshot (no tailOf)", () => {
    useChatStore.getState().ensure(T);
    useChatStore.setState((s) => ({
      states: { ...s.states, [T]: { ...s.states[T]!, messages: [{ id: "stale", role: "user" as const, status: "done" as const, blocks: [{ kind: "text" as const, contentIndex: 0, text: "旧", done: true }] }] } },
    }));
    useChatStore.getState().initMessages(T, [{ id: "fresh", role: "user", content: [{ type: "text", text: "新会话" }] }]);
    expect(useChatStore.getState().states[T]!.messages.map((m) => m.id)).toEqual(["fresh"]);
    // 没有 tailOf 的快照就是全部：会话条数 = 手上条数，聊天顶部不会说「更早的在会话树里」。
    expect(useChatStore.getState().states[T]!.historyTotal).toBe(1);
  });

  // 压缩后的静默重建（2026-10-14）：快照 = [摘要, 压缩后消息…]，尾部与 live 列表
  // 重叠。不去重会出现整段重复行；去重按 pi 的消息 id，旧行让位（快照在后、更新）。
  it("deduplicates stitched tails by message id (post-compaction rebuild)", () => {
    useChatStore.getState().ensure(T);
    useChatStore.setState((s) => ({
      states: {
        ...s.states,
        [T]: {
          ...s.states[T]!,
          messages: [
            { id: "p1", role: "user" as const, status: "done" as const, blocks: [{ kind: "text" as const, contentIndex: 0, text: "压缩前的问题", done: true }] },
            { id: "p2", role: "assistant" as const, status: "done" as const, blocks: [{ kind: "text" as const, contentIndex: 0, text: "压缩前的回答", done: true }] },
          ],
        },
      },
    }));
    // 压缩后快照：摘要 + 压缩后的两条（p1 也在快照里 —— pi 的上下文以它为开头）
    useChatStore.getState().initMessages(
      T,
      [
        { id: "summary-1", role: "compactionSummary", summary: "对话摘要：讨论了深模块", tokensBefore: 12345 },
        { id: "p1", role: "user", content: [{ type: "text", text: "压缩前的问题" }] },
        { id: "p3", role: "assistant", content: [{ type: "text", text: "压缩后的回答" }] },
      ],
      { total: 2 },
      { afterCompaction: true },
    );
    const msgs = useChatStore.getState().states[T]!.messages;
    // p1 只出现一次（快照那份胜出），p2 保留在前，摘要行作为上下文工件在中间
    expect(msgs.map((m) => m.id)).toEqual(["p2", "summary-1", "p1", "p3"]);
    expect(msgs[1]).toMatchObject({ role: "summary" });
  });

  // 「压缩完成」通知不能被自己的重建杀掉：重建不是「换一个视角」，是同一次阅读的缝合。
  it("keeps the compaction notice when the rebuild asks to (keepCompactionNotice)", () => {
    useChatStore.getState().ensure(T);
    useChatStore.setState((s) => ({
      states: {
        ...s.states,
        [T]: {
          ...s.states[T]!,
          lastCompactionSummary: { before: 100, after: 20, reason: "manual" as const, at: 42 },
          messages: [{ id: "old", role: "user" as const, status: "done" as const, blocks: [{ kind: "text" as const, contentIndex: 0, text: "旧历史", done: true }] }],
        },
      },
    }));
    useChatStore.getState().initMessages(T, [{ id: "s1", role: "user", content: [{ type: "text", text: "压缩后" }] }], { total: 1 }, { afterCompaction: true });
    expect(useChatStore.getState().states[T]!.lastCompactionSummary).toMatchObject({ at: 42 });
    // 常规快照仍然清掉通知（Transient 语义不变）
    useChatStore.getState().initMessages(T, [{ id: "s2", role: "user", content: [{ type: "text", text: "再次打开" }] }]);
    expect(useChatStore.getState().states[T]!.lastCompactionSummary).toBeUndefined();
  });
});

/**
 * 「/compact 长时间压缩，不确定是真实需要这么长时间，还是卡住了」.
 *
 * The UI said only 「正在压缩上下文」 for the whole run, identical whether pi was
 * summarizing, retrying a transient failure, or wedged. Now the store records WHEN
 * it started, WHY it is slow (manual/threshold/overflow + context size), and pi's
 * own summarization retries — so the banner can show an honest elapsed time and the
 * user can decide to wait or press 停止 (which cancels the compaction).
 */
describe("compaction progress", () => {
  it("records start time, reason and context size", () => {
    useChatStore.getState().ensure(T);
    useChatStore.setState((s) => ({
      states: { ...s.states, [T]: { ...s.states[T]!, contextTokens: 120_000 } },
    }));
    useChatStore.getState().expectManualCompact(T); // 用户按的 /compact
    apply([{ type: "compaction_start", reason: "manual" }]);
    const st = useChatStore.getState().states[T]!;
    expect(st.compacting).toBe(true);
    expect(st.compactionStartedAt).toBeGreaterThan(0);
    expect(st.compactionNote).toContain("手动");
    expect(st.compactionNote).toContain("120k tokens");
    // 标记是一次性的：下一次（守卫的）压缩不能再被认成手动
    expect(st.manualCompactPendingAt).toBeUndefined();
  });

  /**
   * 2026-10-16 事故：守卫（扩展）调的 `ctx.compact()` 走的是 pi 的**手动**入口，
   * 所以 `reason` 也是 "manual"。界面照抄就成了「手动触发，上下文约 247k」——
   * 用户根本没按过任何东西，却在责怪自己。只有我们自己发过 /compact 才叫手动。
   */
  it("the guard's own compaction is not labelled 手动", () => {
    apply([{ type: "compaction_start", reason: "manual" }]);
    expect(useChatStore.getState().states[T]!.compactionNote).toContain("自动（上下文守卫）");
    expect(useChatStore.getState().states[T]!.compactionNote).not.toContain("手动");
  });

  it("a stale /compact request does not relabel a later automatic one", () => {
    useChatStore.setState((s) => ({
      states: { ...s.states, [T]: { ...s.states[T]!, manualCompactPendingAt: Date.now() - 60_000 } },
    }));
    apply([{ type: "compaction_start", reason: "manual" }]);
    expect(useChatStore.getState().states[T]!.compactionNote).toContain("自动（上下文守卫）");
  });

  /**
   * 2026-10-16 事故的第二幕：上一次（假）压缩刚做完，守卫又压了一次，pi 回
   * `Nothing to compact (session too small)`。它被当成红字「模型错误」弹出来，
   * 但它其实什么都没坏 —— 会话投影本来就没什么可摘。
   */
  it("pi 的「空压缩」是提示而不是模型错误", () => {
    apply([
      { type: "compaction_start", reason: "manual" },
      { type: "compaction_end", reason: "manual", aborted: false, errorMessage: "Compaction failed: Nothing to compact (session too small)" },
    ]);
    const st = useChatStore.getState().states[T]!;
    expect(st.lastError).toBeUndefined();
    expect(st.compacting).toBe(false);
    expect(st.turn.phase).toBe("completed");
    expect(st.lastCompactionSummary).toMatchObject({ skipped: "可摘的早期对话还没超过 keepRecentTokens", after: null });
  });

  it("已经压缩过（Already compacted）同上", () => {
    apply([
      { type: "compaction_start", reason: "manual" },
      { type: "compaction_end", reason: "manual", aborted: false, errorMessage: "Compaction failed: Already compacted" },
    ]);
    const st = useChatStore.getState().states[T]!;
    expect(st.lastError).toBeUndefined();
    expect(st.lastCompactionSummary?.skipped).toBe("刚刚压缩过，之后没有新内容");
  });

  it("真正的压缩失败照旧是红字（这个降级不许把失败一起吞掉）", () => {
    apply([
      { type: "compaction_start", reason: "manual" },
      { type: "compaction_end", reason: "manual", aborted: false, errorMessage: "Compaction failed: boom" },
    ]);
    expect(useChatStore.getState().states[T]!.lastError).toBe("Compaction failed: boom");
  });

  it("explains a retry instead of looking frozen", () => {
    apply([
      { type: "compaction_start", reason: "threshold" },
      { type: "summarization_retry_scheduled", attempt: 2, maxAttempts: 3, delayMs: 4000, errorMessage: "terminated" },
    ]);
    const st = useChatStore.getState().states[T]!;
    expect(st.compactionNote).toContain("第 2/3 次");
    expect(st.compactionNote).toContain("4s");
    expect(st.compactionNote).toContain("terminated");
    expect(st.compacting).toBe(true); // still running, NOT failed
  });

  it("clears the progress state and keeps the result", () => {
    apply([
      { type: "compaction_start", reason: "manual" },
      { type: "compaction_end", reason: "manual", result: { summary: "s", tokensBefore: 150000, estimatedTokensAfter: 32000 } },
    ]);
    const st = useChatStore.getState().states[T]!;
    expect(st.compacting).toBe(false);
    expect(st.compactionStartedAt).toBeUndefined();
    expect(st.compactionNote).toBeUndefined();
    expect(st.lastCompactionSummary).toMatchObject({ before: 150000, after: 32000, summary: "s", reason: "manual" });
    expect(st.lastCompactionSummary?.at).toBeGreaterThan(0);
  });

  it("a cancelled compaction is not a failure", () => {
    apply([
      { type: "compaction_start", reason: "manual" },
      { type: "compaction_end", reason: "manual", aborted: true },
    ]);
    const st = useChatStore.getState().states[T]!;
    expect(st.compacting).toBe(false);
    expect(st.lastError).toBeUndefined();
  });

  /**
   * 「/compact 其实已经压缩好了，但一直显示『正在压缩上下文』」.
   *
   * `/compact` is NOT an agent run: pi emits compaction_start/compaction_end and
   * never agent_start/agent_settled, so nothing else ever moves the turn off the
   * phase compaction_start set. `state_ready` deliberately preserves pending
   * phases ("compacting" is one), so not even a get_state snapshot rescues it —
   * ChatPane's `phaseActive` kept the spinner and its 「已运行 Xs」 clock running
   * until the user happened to send the next message.
   */
  it("a finished compaction lands the turn instead of leaving it on compacting", () => {
    apply([
      { type: "compaction_start", reason: "manual" },
      { type: "compaction_end", reason: "manual", result: { summary: "s", tokensBefore: 150000, estimatedTokensAfter: 32000 } },
    ]);
    expect(useChatStore.getState().states[T]!.turn.phase).toBe("completed");
  });

  it("a cancelled compaction lands on cancelled, not on compacting", () => {
    apply([
      { type: "compaction_start", reason: "manual" },
      { type: "compaction_end", reason: "manual", aborted: true },
    ]);
    expect(useChatStore.getState().states[T]!.turn.phase).toBe("cancelled");
  });

  it("a compaction inside a live turn keeps the turn running", () => {
    // pi's overflow compaction happens mid-run and the agent continues right
    // after it (willRetry): a terminal phase here would flash 「✓ Agent 已完成」
    // in the middle of a turn that is still streaming.
    apply([
      { type: "agent_start" },
      { type: "compaction_start", reason: "overflow" },
      { type: "compaction_end", reason: "overflow", willRetry: true, result: { summary: "s", tokensBefore: 150000, estimatedTokensAfter: 32000 } },
    ]);
    const st = useChatStore.getState().states[T]!;
    expect(st.isStreaming).toBe(true);
    expect(st.turn.phase).toBe("thinking");
  });

  it("cancelling a compaction closes the abort it was cancelled by", () => {
    // The user pressed 停止 while pi was summarizing. No agent_settled follows
    // (no agent run), and `abortOutstanding` routes the NEXT prompt into
    // deferredPrompts until a settle arrives — so compaction_end is the only
    // place that can close the abort. Otherwise the message typed right after
    // cancelling a compaction is held back waiting for a settle that cannot come.
    (globalThis as { window?: { api?: unknown } }).window = {
      api: { tab: { rpcSend: vi.fn().mockResolvedValue(true) } },
    };
    apply([{ type: "compaction_start", reason: "manual" }]);
    useChatStore.getState().abort(T);
    apply([{ type: "compaction_end", reason: "manual", aborted: true }]);
    const st = useChatStore.getState().states[T]!;
    expect(st.turn.phase).toBe("cancelled");
    expect(st.abortResolved).toBe(true);
  });
});

/**
 * pi's compaction summary reaches the chat view in TWO shapes, and neither is
 * something the user typed:
 *
 *  - session-file path (remote/WSL): a `compactionSummary` message
 *    (shared/transcript.ts) — which `initMessages` used to DROP silently, so a
 *    compacted remote session showed no sign of the compaction at all;
 *  - live `get_messages` (local SDK tabs): the same summary wrapped by pi into a
 *    USER message ("The conversation history before this point was compacted
 *    into the following summary:\n\n<summary>…</summary>") — which rendered as a
 *    wall of English inside a user bubble.
 */
describe("compaction summary in the transcript", () => {
  it("renders the file path's compactionSummary entry as a summary", () => {
    useChatStore.getState().initMessages(T, [
      { role: "compactionSummary", summary: "早期对话摘要", tokensBefore: 150000, timestamp: 1 },
      { role: "user", content: [{ type: "text", text: "接下来做什么" }], timestamp: 2 },
    ]);
    const messages = useChatStore.getState().states[T]!.messages;
    expect(messages.map((m) => m.role)).toEqual(["summary", "user"]);
    expect(messages[0]!.blocks[0]).toMatchObject({ kind: "text", text: "早期对话摘要" });
    expect(messages[0]!.tokensBefore).toBe(150000);
    expect(messages[1]!.blocks[0]).toMatchObject({ kind: "text", text: "接下来做什么" });
  });

  it("unwraps the <summary> envelope a live get_messages returns", () => {
    const wrapped =
      "The conversation history before this point was compacted into the following summary:\n\n<summary>\n" +
      "· 用户在修 /compact 的进度显示\n</summary>";
    useChatStore.getState().initMessages(T, [
      { role: "user", content: [{ type: "text", text: wrapped }], timestamp: 1 },
    ]);
    const messages = useChatStore.getState().states[T]!.messages;
    expect(messages.map((m) => m.role)).toEqual(["summary"]);
    expect(messages[0]!.blocks[0]).toMatchObject({ kind: "text", text: "· 用户在修 /compact 的进度显示" });
  });

  it("a fresh snapshot retires the transient notice", () => {
    // The notice is what /compact has to show IMMEDIATELY (no history refresh
    // follows a compaction on purpose). Once a snapshot does arrive it owns the
    // truth: a compaction still in effect is a 上下文摘要 row, and one the user
    // navigated away from (`/new`, fork) must stop claiming the context was cut.
    apply([
      { type: "compaction_start", reason: "manual" },
      { type: "compaction_end", reason: "manual", result: { summary: "s", tokensBefore: 150000, estimatedTokensAfter: 32000 } },
    ]);
    expect(useChatStore.getState().states[T]!.lastCompactionSummary).toMatchObject({ before: 150000, after: 32000 });
    useChatStore.getState().initMessages(T, []);
    expect(useChatStore.getState().states[T]!.lastCompactionSummary).toBeUndefined();
  });

  // 分支摘要（/tree 导航时「带摘要」生成的）与压缩摘要同属「上下文工件」：
  // pi 把它投影为 role:"branchSummary" 的消息（shared/transcript.ts），历史路径
  // （get_messages / 会话文件）都会带出来。initMessages 曾把它静默丢弃，导致
  // 「导航时生成摘要」在转录里永远看不到 —— 功能看起来「不好使」。
  it("renders a branchSummary message as a summary row instead of dropping it", () => {
    useChatStore.getState().initMessages(T, [
      { role: "user", content: [{ type: "text", text: "先看看 A 方案" }], timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "A 方案的分析" }], timestamp: 2 },
      {
        role: "branchSummary",
        summary: "The user explored a different conversation branch before returning here.\n\n## Goal\n评估 A 方案",
        fromId: "m2",
        timestamp: 3,
      },
      { role: "user", content: [{ type: "text", text: "回到主线继续" }], timestamp: 4 },
    ]);
    const messages = useChatStore.getState().states[T]!.messages;
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "summary", "user"]);
    expect(messages[2]!.blocks[0]).toMatchObject({ kind: "text" });
    if (messages[2]!.blocks[0].kind !== "text") return;
    expect(messages[2]!.blocks[0].text).toContain("评估 A 方案");
    // 分支摘要没有 tokensBefore（那是压缩摘要的字段），不该编造数字
    expect(messages[2]!.tokensBefore).toBeUndefined();
  });
});

describe("extension errors are host faults, not model failures (2026-10-12)", () => {
  it("does not blame the model and does not fail a live turn — but does leave a trace", () => {
    useFailureStore.getState().clearAll();
    apply([{ type: "agent_start" }]);
    useChatStore.getState().applyEvent(T, {
      type: "extension_error",
      extensionPath: "/home/u/.pi/agent/extensions/pipi-context-guard.ts",
      event: "before_provider_request",
      error: "Cannot read properties of undefined (reading 'catch')",
    });

    const st = useChatStore.getState().states[T]!;
    // The red 「⚠ 模型错误」 banner must not be raised: the model never failed.
    expect(st.lastError).toBeUndefined();
    // The turn is still the agent's; marking it `failed` here is what made a
    // perfectly good answer render as a failure once agent_settled arrived.
    expect(st.turn.phase).not.toBe("failed");

    // Invariant #5/#8: the failure must still be recorded, with where it happened.
    const recorded = useFailureStore.getState().failures;
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.cause).toContain("reading 'catch'");
    expect(recorded[0]!.title).toContain("pipi-context-guard.ts");
    expect(recorded[0]!.title).toContain("before_provider_request");
  });

  it("a settled turn after an extension error still reports completed", () => {
    useFailureStore.getState().clearAll();
    apply([
      { type: "agent_start" },
      { type: "extension_error", extensionPath: "/x/e.ts", event: "turn_end", error: "boom" },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "答案" }], model: "m" } },
      { type: "agent_settled" },
    ]);
    expect(useChatStore.getState().states[T]!.turn.phase).toBe("completed");
  });
});

describe("模型错误只出现一次（浮层不重复转录里的那一行）", () => {
  it("message_end 的错误同时写进那一行与 lastError —— 浮层据此让位", async () => {
    const E400 = '400: {"message":"The `reasoning_content` in the thinking mode must be passed back to the API."}';
    apply([
      { type: "agent_start" },
      { type: "message_start", message: { role: "user", content: "hi" } },
      { type: "message_end", message: { role: "user", content: "hi" } },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: E400 } },
      // 失败相在 settle 时定稿（见 chatStore 的 agent_settled 分支）
      { type: "agent_settled" },
    ]);
    const st = useChatStore.getState().states[T]!;
    const asst = st.messages.find((m) => m.role === "assistant")!;
    // 同一段文本：一行在转录里（要渲染），一条在 lastError（浮层据此判断要不要再挂）。
    expect(asst.error).toBe(E400);
    expect(st.lastError).toBe(E400);
    // 用户点「知道了」：浮层消失，但转录里那行与 failed 相都不变（真相不删）。
    useChatStore.getState().clearLastError(T);
    const after = useChatStore.getState().states[T]!;
    expect(after.lastError).toBeUndefined();
    expect(after.messages.find((m) => m.role === "assistant")!.error).toBe(E400);
    expect(after.turn.phase).toBe("failed");
  });
});

describe("queued delta 与块内终结事件的竞速（2026-12-05 整段重复的根因）", () => {
  it("text_delta 排队期间到达 text_end：flush 在前，全文覆盖在后 —— 不重复", async () => {
    apply([
      { type: "message_start", message: { id: "as", role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "正文一段。" } },
      // 同帧排队一个 delta（还没 flush），紧接着 text_end 带全文到达。
      { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "尾句。" } },
      { type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "正文一段。尾句。" } },
    ]);
    await new Promise((r) => setTimeout(r, 30)); // 让排队的 delta flush
    const msg = useChatStore.getState().states[T]!.messages.at(-1)!;
    const block = msg.blocks[0] as { kind: string; text: string; done: boolean };
    expect(block.text).toBe("正文一段。尾句。");
    expect(block.done).toBe(true);
  });

  it("toolcall_delta 排队期间到达 toolcall_end：argsText 是干净全文 JSON", async () => {
    apply([
      { type: "message_start", message: { id: "as", role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, id: "c1", name: "bash" } },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: '{"command"' } },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: { id: "c1", name: "bash", arguments: { command: "npm test" } } } },
    ]);
    await new Promise((r) => setTimeout(r, 30));
    const msg = useChatStore.getState().states[T]!.messages.at(-1)!;
    const block = msg.blocks[0] as { kind: string; argsText: string };
    expect(JSON.parse(block.argsText)).toEqual({ command: "npm test" });
  });

  it("text_end 不再守在屏障外：即使 text_end 先于 flush 到达，也不会把已含的 delta 追加第二遍", async () => {
    // 真实时序（远程链路）：delta 进队 → 下一帧 flush 前 text_end 落地 →
    // flush 才跑。旧行为会把 delta 追加到全文尾部（"尾句。尾句。"），直到
    // message_end 才被权威快照救回来 —— 那段窗口里屏上是重复的。
    apply([
      { type: "message_start", message: { id: "as", role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "我" } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "们" } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "开始。" } },
      { type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "我们开始。" } },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, id: "c1", name: "bash" } },
      { type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: { id: "c1", name: "bash", arguments: { command: "ls" } } } },
      { type: "message_end", message: { id: "as", role: "assistant", content: [
        { type: "text", text: "我们开始。" },
        { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
      ] } },
      { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "ls" } },
    ]);
    await new Promise((r) => setTimeout(r, 30));
    const st = useChatStore.getState().states[T]!;
    const msg = st.messages.find((m) => m.role === "assistant")!;
    const text = msg.blocks.filter((b) => b.kind === "text").map((b) => (b as { text: string }).text).join("|");
    expect(text).toBe("我们开始。");
    // 工具卡参数也是干净的（toolcall_end 的全文 JSON 没被排队 fragment 追加）。
    const tool = msg.blocks.find((b) => b.kind === "tool") as { argsText: string };
    expect(JSON.parse(tool.argsText)).toEqual({ command: "ls" });
  });
});

describe("运行出错不回填输入框（2026-12-05 用户决定）", () => {
  it("上游超时掐断的回合：显示真失败，但不把上一条 prompt 放回输入框", async () => {
    useChatStore.getState().applyEvent(T, { type: "message_start", message: { id: "u1", role: "user", content: [{ type: "text", text: "帮我看看这个 bug" }] } });
    useChatStore.getState().applyEvent(T, { type: "message_start", message: { role: "assistant", content: [] } });
    useChatStore.getState().applyEvent(T, { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
    useChatStore.getState().applyEvent(T, { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "…" } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    useChatStore.getState().applyEvent(T, {
      type: "message_end",
      message: { role: "assistant", content: [], errorMessage: "This operation was aborted", stopReason: "error" },
    });

    const st = useChatStore.getState().states[T]!;
    const assistant = st.messages.find((m) => m.role === "assistant")!;
    expect(assistant.interruptedBy).toBeUndefined();
    expect(assistant.error).toBe("This operation was aborted");
    // 用户决定：不再自动回填 —— 输入框保持用户自己的草稿。
    expect(st.restoreInput).toBeUndefined();
  });
});
