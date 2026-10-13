import { describe, expect, it } from "vitest";
import { ABORT_GRACE_MS, cancellationSource, isCancelledTurnMessage, isGenericAbortMessage, isUserAbortMessage } from "../abort-message";

describe("isUserAbortMessage", () => {
  it("recognizes wording that NAMES the user", () => {
    expect(isUserAbortMessage("AbortError: The user aborted a request.")).toBe(true);
    expect(isUserAbortMessage("cancelled by user")).toBe(true);
    expect(isUserAbortMessage("user aborted")).toBe(true);
    // "Retry cancelled" is handled where the retry itself is tracked (it means
    // the retry loop stopped, not that the turn was cancelled) — kept out of
    // this narrow matcher so it cannot swallow an unrelated "…cancelled" error.
    expect(isUserAbortMessage("Retry cancelled")).toBe(false);
  });

  it("does NOT treat generic abort wording as proof that the user did it", () => {
    // 2026-10-13 真机反例：一条远程会话里两次收尾都是
    // `stopReason: error` + "This operation was aborted" + 空内容，而 app 当天
    // **一次 abort 都没发过**；pi 的 `AbortSignal.timeout(15_000)` 抛的就是这句。
    // 所以这句只能算「通用 abort 措辞」，不能单独证明是用户取消。
    expect(isGenericAbortMessage("This operation was aborted")).toBe(true);
    expect(isGenericAbortMessage("Request was aborted")).toBe(true);
    expect(isGenericAbortMessage("aborted")).toBe(true);
    expect(isUserAbortMessage("This operation was aborted")).toBe(false);
    expect(isUserAbortMessage("Request was aborted")).toBe(false);
    expect(isUserAbortMessage("aborted")).toBe(false);
  });

  it("does NOT swallow connection failures that merely say aborted", () => {
    // The trap: these are real failures and must stay visible.
    expect(isUserAbortMessage("Connection aborted.")).toBe(false);
    expect(isUserAbortMessage("socket hang up")).toBe(false);
    expect(isUserAbortMessage("read ECONNRESET")).toBe(false);
    expect(isUserAbortMessage("Timeout, server 1.2.3.4 not responding.")).toBe(false);
    expect(isUserAbortMessage("connection reset by peer")).toBe(false);
  });

  it("is false for empty/undefined and for ordinary model errors", () => {
    expect(isUserAbortMessage(undefined)).toBe(false);
    expect(isUserAbortMessage("")).toBe(false);
    expect(isUserAbortMessage("   ")).toBe(false);
    expect(isUserAbortMessage("Provider finish_reason: error")).toBe(false);
    expect(isUserAbortMessage("insufficient balance")).toBe(false);
  });
});

describe("isCancelledTurnMessage", () => {
  it("trusts pi's own abort marker", () => {
    expect(isCancelledTurnMessage({ stopReason: "aborted" })).toBe(true);
  });

  it("does not claim the user stopped a turn when nothing recorded a stop", () => {
    // 回归守卫（2026-10-13 的误报）：pi 自己的 15s 超时把请求 abort 掉时，文案与
    // 「用户按了停止」**逐字相同**。没有 abortRequestedAt 就不能归给用户 ——
    // 这一轮要按失败显示（上游超时/断流），而不是「■ 已停止（你中断了本轮）」。
    expect(isCancelledTurnMessage({ stopReason: "error", errorMessage: "This operation was aborted", contentLength: 0 })).toBe(false);
    expect(cancellationSource({ stopReason: "error", errorMessage: "This operation was aborted", contentLength: 0 })).toBeNull();
  });

  it("gives a NEUTRAL verdict for the same text in a history snapshot", () => {
    // 重开一条会话时没有时间戳可依：既不能甩给模型（红字「模型错误」正是本模块要消灭的），
    // 也不能声称是用户按的 —— 中性的「被中断」，且不归因。
    expect(cancellationSource({ stopReason: "error", errorMessage: "This operation was aborted", historical: true })).toBe("interrupted");
    expect(cancellationSource({ stopReason: "aborted", historical: true })).toBe("interrupted");
  });

  it("still attributes our own recorded stop (the original fix)", () => {
    const now = 1_000_000;
    expect(cancellationSource({ stopReason: "aborted", abortRequestedAt: now - 3_000, now })).toBe("user");
    expect(cancellationSource({ stopReason: "error", errorMessage: "This operation was aborted", contentLength: 0, abortRequestedAt: now - 3_000, now })).toBe("user");
  });

  it("treats an empty message as cancelled when we know the user pressed stop", () => {
    const now = 1_000_000;
    expect(
      isCancelledTurnMessage({
        stopReason: "error",
        errorMessage: "some opaque provider text",
        contentLength: 0,
        abortRequestedAt: now - 5_000,
        now,
      }),
    ).toBe(true);
  });

  it("still reports a real failure when output was produced before it", () => {
    const now = 1_000_000;
    expect(
      isCancelledTurnMessage({
        stopReason: "error",
        errorMessage: "Provider finish_reason: error",
        contentLength: 120,
        abortRequestedAt: now - 5_000,
        now,
      }),
    ).toBe(false);
  });

  it("does not use a stale stop request to explain a later failure", () => {
    const now = 1_000_000;
    expect(
      isCancelledTurnMessage({
        stopReason: "error",
        errorMessage: "insufficient balance",
        contentLength: 0,
        abortRequestedAt: now - (ABORT_GRACE_MS + 1),
        now,
      }),
    ).toBe(false);
  });

  it("a fresh stop cannot explain away a NAMED failure", () => {
    const now = 1_000_000;
    const stale = { contentLength: 0, abortRequestedAt: now - 1_000, now };
    for (const text of ["socket hang up", "insufficient balance", "429 Too Many Requests", "invalid api key", "Provider finish_reason: error"]) {
      expect(isCancelledTurnMessage({ stopReason: "error", errorMessage: text, ...stale }), text).toBe(false);
    }
    // Opaque teardown text with nothing produced is still our abort.
    expect(isCancelledTurnMessage({ stopReason: "error", errorMessage: "undici: body stream", ...stale })).toBe(true);
    expect(isCancelledTurnMessage({ stopReason: "error", errorMessage: "", ...stale })).toBe(true);
  });

  it("never calls a connection failure a cancellation", () => {
    expect(
      isCancelledTurnMessage({ stopReason: "error", errorMessage: "socket hang up", contentLength: 0 }),
    ).toBe(false);
  });

  it("without any abort signal, an unexplained error stays an error", () => {
    expect(isCancelledTurnMessage({ stopReason: "error", errorMessage: "boom", contentLength: 0 })).toBe(false);
  });
});
