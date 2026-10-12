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

import guardExtension, { estimateTextTokens, outputMargin, pessimisticTokens } from "../extensions/pipi-context-guard";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

/** Minimal ExtensionAPI: only what the guard calls. */
function runGuard() {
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
  return handlers.get("before_provider_request")![0]!;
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

  it("never inflates a request whose budget already fits", async () => {
    const handler = runGuard();
    const payload = { max_tokens: 1_024, messages: [{ role: "user", content: "hi" }] };
    await handler({ payload }, fakeCtx());
    expect(payload.max_tokens).toBe(1_024);
  });
});
