/**
 * retry-message.ts — the copy for pi's automatic model retry.
 *
 * pi retries a *retryable* provider error (overloaded / rate limit / server
 * error / a transport drop) with exponential backoff, emitting
 * `auto_retry_start { attempt, maxAttempts, errorMessage }`. Our banner used to
 * render that as 「模型错误：terminated — 正在重试 2/3（退避等待）」:
 *
 *   - 「模型错误」blames the model (and the user's configuration) for what is
 *     almost always a transient network/upstream hiccup;
 *   - the raw transport word ("terminated", "socket hang up") is the only thing
 *     on screen, so there is nothing to act on;
 *   - it says nothing about whether the user should do anything (they should not).
 *
 * The banner is *informative*, not an error: `lastError` owns real failures.
 * Keep the technical wording, but demote it to a reason and lead with what is
 * happening and what it means for the user.
 */

export interface RetryBannerInput {
  attempt: number;
  maxAttempts: number;
  errorMessage: string;
}

/** Human-facing retry copy. Pure so the wording can be pinned by a test. */
export function retryBannerText(info: RetryBannerInput): string {
  const reason = info.errorMessage.trim() === "" ? "网络或上游服务暂时不可用" : info.errorMessage;
  return `模型连接中断（${reason}），正在自动重试 ${info.attempt}/${info.maxAttempts}（退避等待）…无需操作`;
}
