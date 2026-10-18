// pipi-context-guard —— **运行时**回归（不是源码字符串断言）。
//
// 事故链（2026-10-12，激光测量项目会话 01a129ed）：
//   1) 用户在会话树里删掉带 toolCall 的 assistant（`context_edit`），toolResult 留在窗口里；
//   2) 下一次请求因此含"无主 tool 消息" → 守卫走 `stripOrphanToolMessages` 分支 →
//      `await notify(...)`；
//   3) 两个后端（本地 SDK worker、远端 `pi --mode rpc`）的 `ctx.ui.notify` 都是
//      **fire-and-forget、返回 undefined**（上游 types.d.ts 也写 `notify(...): void`），
//      而守卫写的是 `ctx.ui.notify(...).catch(...)` → `TypeError: Cannot read properties
//      of undefined (reading 'catch')`；
//   4) 这个抛出发生在**夹取之前** → pi 捕获后只发一个 extension_error（用户看到红字
//      "模型错误：Cannot read properties of undefined (reading 'catch')"），而
//      before_provider_request 里后面那段 max_tokens 夹取**根本没执行**；
//   5) 于是超预算的请求照原样发出 → 上游 400 (`maximum context length`) 或直接掐断
//      连接（`terminated`，pi 于是"正在重试 2/3"）。
//
// 所以本文件在**真正的 handler**上钉两件事：不许拒绝、夹取必须生效。
import { describe, expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-coding-agent", () => ({
  DEFAULT_COMPACTION_SETTINGS: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
  estimateTokens: (message: unknown) => Math.ceil((JSON.stringify(message ?? "") ?? "").length / 4),
  convertToLlm: (messages: unknown[]) => messages,
  serializeConversation: () => "",
  getAgentDir: () => "/tmp/pi-agent",
}));

import guardExtension, { IMAGE_TOKENS, estimatePayload, estimateTextTokens, outputMargin, pessimisticTokens } from "../extensions/pipi-context-guard";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

/** Minimal ExtensionAPI: only what the guard calls. */
function runGuard(): Handler {
  return runGuardHandlers().get("before_provider_request")![0]!;
}

function runGuardHandlers(): Map<string, Handler[]> {
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on: (name: string, handler: Handler) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerCommand: () => {},
  };
  guardExtension(pi as never);
  return handlers;
}

/** The two shipped backends agree here: notify returns undefined (fire-and-forget).
 *  `src/main/chat-backend/sdk-worker.ts` (local SDK) and upstream rpc-mode.js
 *  (remote/WSL) both post/output and return nothing. */
function fakeCtx(overrides: { notify?: (message: string, type?: string) => unknown } = {}) {
  return {
    model: { provider: "crscu", id: "deepseek-flash", contextWindow: 200_000, reasoning: true },
    ui: { notify: overrides.notify ?? (() => undefined) },
    getContextUsage: () => null,
    sessionManager: {},
    modelRegistry: {},
  };
}

const WINDOW = 200_000;
const REQUESTED = 131_072;

/** A request shaped like the incident: the user deleted the assistant that
 *  promised this tool call (会话树删节点), so the window carries an orphan, and
 *  the prompt is big enough that the budget must come down. */
function incidentPayload(withOrphan: boolean) {
  return {
    max_tokens: REQUESTED,
    messages: withOrphan
      ? [
          { role: "user", content: "字".repeat(100_000) },
          { role: "tool", tool_call_id: "orphan-call-1", content: "工具结果" },
        ]
      : [{ role: "user", content: "字".repeat(100_000) }],
  };
}

describe("before_provider_request handler on the real backends", () => {
  it("survives a void-returning notify and still clamps the output budget", async () => {
    const handler = runGuard();
    const payload = incidentPayload(true);

    // A rejected handler here means the clamp below never ran in production.
    await handler({ payload }, fakeCtx());
    // The orphan must be gone (it makes DeepSeek reject the whole request)…
    expect(payload.messages.some((m) => (m as { role?: string }).role === "tool")).toBe(false);
    // …and the output budget must have been recomputed against the window: the
    // clamp's whole contract is pessimistic(prompt) + max_tokens ≤ window − margin.
    expect(payload.max_tokens).toBeLessThan(REQUESTED);
    const pessimistic = pessimisticTokens(estimateTextTokens(JSON.stringify(payload)));
    expect(pessimistic + payload.max_tokens).toBeLessThanOrEqual(WINDOW - outputMargin(WINDOW));
  });

  it("keeps working when notify DOES return a promise (newer pi / TUI frontends)", async () => {
    const handler = runGuard();
    const payload = incidentPayload(true);
    await handler({ payload }, fakeCtx({ notify: () => Promise.resolve() }));
    expect(payload.messages.some((m) => (m as { role?: string }).role === "tool")).toBe(false);
    expect(payload.max_tokens).toBeLessThan(REQUESTED);
  });

  it("does not reject when the frontend's notify itself throws", async () => {
    const handler = runGuard();
    const payload = incidentPayload(true);
    const ctx = fakeCtx({
      notify: () => {
        throw new Error("ui torn down");
      },
    });
    await handler({ payload }, ctx);
    expect(payload.max_tokens).toBeLessThan(REQUESTED);
  });

  it("clamps on the plain path too (no orphan, no notification needed)", async () => {
    const handler = runGuard();
    const payload = incidentPayload(false);
    await handler({ payload }, fakeCtx());
    expect(payload.max_tokens).toBeLessThan(REQUESTED);
  });

  it("silently clamps normal requests, including repeated adjustments", async () => {
    const handler = runGuard();
    const notify = vi.fn();
    const ctx = fakeCtx({ notify });
    for (let i = 0; i < 3; i++) {
      const payload = incidentPayload(false);
      await handler({ payload }, ctx);
      expect(payload.max_tokens).toBeLessThan(REQUESTED);
      const pessimistic = pessimisticTokens(estimateTextTokens(JSON.stringify(payload)));
      expect(pessimistic + payload.max_tokens).toBeLessThanOrEqual(WINDOW - outputMargin(WINDOW));
    }
    expect(notify).not.toHaveBeenCalled();
  });

  it("still warns when the guard cannot recognize the output budget", async () => {
    const handler = runGuard();
    const notify = vi.fn();
    const ctx = fakeCtx({ notify });
    const payload = { messages: [{ role: "user", content: "hi" }] };
    await handler({ payload }, ctx);
    await handler({ payload }, ctx);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("上下文守卫未能生效"), "warning");
  });

  it("never inflates a request whose budget already fits", async () => {
    const handler = runGuard();
    const payload = { max_tokens: 1_024, messages: [{ role: "user", content: "hi" }] };
    await handler({ payload }, fakeCtx());
    expect(payload.max_tokens).toBe(1_024);
  });
});

/**
 * 2026-10-16 事故：**图片 base64 不能按文本计价**，且压缩触发要**双信号**。
 *
 * 远端 49 / deepseek-flash（窗口 1,048,576）实测：用户用 `read` 读了两张 4K 截图，
 * 会话里留下 2.83MB + 4.25MB 的 base64（`type:"image"` 工具结果）。守卫原来的
 * `JSON.stringify(payload)` 把它们按 0.25 token/字符算 → est=1,977,824、pessimistic=2,274,498，
 * 而**真实上下文只有 255,456（24%）**。后果：① 触发线被打穿（2,274,498 × bias 0.63
 * = 1,443,726 ≥ 866,216），24% 就「主动压缩」，压完立刻又压第二次（真实已 40k）→
 * pi 回 "Nothing to compact"；② room 长期为负 → 输出预算被夹到地板。
 *
 * 所以这里钉两件事：图片只按 IMAGE_TOKENS 计价，且压缩必须两个口径都越线。
 */
describe("图片请求体与压缩触发（2026-10-16 事故的回归）", () => {
  const WINDOW_1M = 1_048_576;

  /** 事故当时那种请求：带两张 4K 截图（base64 合计 ~7MB，pi 的 image 块形状）。 */
  function imagePayload() {
    const blob = "A".repeat(4_251_384);
    return {
      max_tokens: 128_000,
      messages: [
        { role: "user", content: [{ type: "text", text: "看看这两张图" }] },
        {
          role: "tool",
          tool_call_id: "call-1",
          content: [
            { type: "text", text: "Read image file [image/png]" },
            { type: "image", mimeType: "image/png", data: blob },
            { type: "image", mimeType: "image/png", data: "A".repeat(2_829_984) },
          ],
        },
      ],
    };
  }

  /** 压缩那条路要的 ctx：窗口/占用可调，`isIdle` 可控，并记录 compact 被没被调用。 */
  function chatCtx(overrides: { tokens: number; idle?: boolean; projectionText?: string }) {
    const compact = vi.fn();
    const ctx = {
      model: { provider: "deepseek", id: "deepseek-flash", contextWindow: WINDOW_1M, reasoning: true },
      ui: { notify: () => undefined },
      isIdle: () => overrides.idle ?? true,
      compact,
      getContextUsage: () => ({ contextWindow: WINDOW_1M, tokens: overrides.tokens }),
      sessionManager: {
        buildSessionProjection: () => ({
          entries: [
            {
              sourceEntry: { id: "e1", type: "message" },
              messages: [{ role: "user", content: overrides.projectionText ?? "字".repeat(40_000) }],
            },
          ],
        }),
      },
      modelRegistry: {},
    };
    return { ctx, compact };
  }

  it("文字块照旧、图片只按 IMAGE_TOKENS 计（不再把 base64 当文本）", () => {
    const { tokens, images } = estimatePayload(imagePayload());
    expect(images).toBe(2);
    // 真实上下文量级的文本 + 两张图片的固定成本；绝不含 7MB base64 的 0.25 token/字符
    expect(tokens).toBeLessThan(5_000);
    expect(tokens).toBeGreaterThanOrEqual(2 * IMAGE_TOKENS);
  });

  it("图片把估算吹起来，但诚实口径只有 24%：不压缩", async () => {
    const handlers = runGuardHandlers();
    // 先让 before_provider_request 把 lastPromptTokens 写成那张图的虚高估算（事故现场）
    await handlers.get("before_provider_request")![0]!({ payload: imagePayload() }, chatCtx({ tokens: 255_456 }).ctx);
    const { ctx, compact } = chatCtx({ tokens: 255_456 });
    await handlers.get("agent_end")![0]!({}, ctx);
    expect(compact).not.toHaveBeenCalled();
  });

  it("诚实口径也越过触发线时才压缩", async () => {
    const handlers = runGuardHandlers();
    await handlers.get("before_provider_request")![0]!({ payload: imagePayload() }, chatCtx({ tokens: 900_000 }).ctx);
    // 投影必须大过 keepRecentTokens（20k），否则走的是「无内容可压」的跳过分支
    const { ctx, compact } = chatCtx({ tokens: 900_000, projectionText: "字".repeat(120_000) });
    await handlers.get("agent_end")![0]!({}, ctx);
    expect(compact).toHaveBeenCalledTimes(1);
  });

  it("agent 还在跑（非空闲）时绝不压缩：compact() 会 abort 掉正在跑的回答", async () => {
    const handlers = runGuardHandlers();
    await handlers.get("before_provider_request")![0]!({ payload: imagePayload() }, chatCtx({ tokens: 900_000 }).ctx);
    // turn_end 早到（agent 还要继续下一轮）→ 必须让给 agent_end
    const turnEnd = chatCtx({ tokens: 900_000, idle: false });
    await handlers.get("turn_end")![0]!({}, turnEnd.ctx);
    expect(turnEnd.compact).not.toHaveBeenCalled();
  });
});
