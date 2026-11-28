/**
 * error-banner.ts —— 输入框上方那条**浮层**错误横幅什么时候才有资格出现。
 *
 * 一起真实投诉（2026-11-06）：同一段 400 错误既渲染在转录里那一轮（`chat-msg-error`，
 * 紧挨着出事的那句话），又被钉在输入框上方一条半透明横幅里 —— 重复、而且固定着挡视线。
 *
 * 第一性原理：**一个错误只出现在它能被理解的地方**。失败的那一轮在流里有自己的一行，
 * 那行已经带着原文、上下文与位置；浮层再挂一遍提供不了任何新信息，只会盖住读者正在看
 * 的字。浮层真正有资格出现的，是**转录里没有对应那一行**的失败：
 *   发送被拒（回调路径）、连接断开（传输层）、重试耗尽（agent 还没产出消息）、
 *   压缩失败（不是一条消息）。
 *
 * 纯函数：判定只有一条 —— 同一段 `lastError` 是否已经作为某条消息的 `error` 出现过。
 */
export function shouldFloatError(
  lastError: string | undefined,
  messages: ReadonlyArray<{ error?: string }>,
): boolean {
  if (!lastError) return false;
  return !messages.some((message) => message.error !== undefined && message.error === lastError);
}
