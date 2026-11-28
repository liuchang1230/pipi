/**
 * 输入框 ↑/↓ 回溯历史提问（终端 / Claude Code 的手感）。
 *
 * 历史 = 本会话转录里的 user 消息（新的在后），所以重开的历史会话同样能回溯。
 * 规则只有三条，全是为了不抢正常编辑：
 *   1. 只有输入框为空、或正显示一条**未改动**的回溯内容时，↑/↓ 才被接管；
 *      用户一旦改了字，↑/↓ 回到「光标上下移动」。
 *   2. ↑ 只在光标位于第一行时接管、↓ 只在最后一行时接管（多行回溯内容里照常移动光标）。
 *   3. ↓ 越过最新一条 = 回到空输入框。
 */

export interface RecallState {
  /** 正在显示倒数第几条（0 = 最新）；null = 没在回溯。 */
  index: number | null;
  /** 回溯写进输入框的原文；输入框内容 ≠ 它就说明用户改过了。 */
  shown: string | null;
}

export const RECALL_IDLE: RecallState = { index: null, shown: null };

/** 去掉连续重复（同一句连发几次只占一格），保留顺序（旧 → 新）。 */
export function recallEntries(userTexts: readonly string[]): string[] {
  const out: string[] = [];
  for (const t of userTexts) {
    const s = t.trim();
    if (!s) continue;
    if (out[out.length - 1] !== s) out.push(s);
  }
  return out;
}

/**
 * 按一下 ↑ / ↓ 之后的结果；返回 null = 不接管（让 textarea 自己处理）。
 * `caret` / `value` 是按键时输入框的状态。
 */
export function recallStep(
  entries: readonly string[],
  state: RecallState,
  dir: "up" | "down",
  value: string,
  caret: number,
): { state: RecallState; text: string } | null {
  if (entries.length === 0) return null;
  const recalling = state.index !== null && state.shown === value;
  if (!recalling && value !== "") return null;
  if (recalling) {
    if (dir === "up" && value.lastIndexOf("\n", caret - 1) !== -1) return null; // 不在第一行
    if (dir === "down" && value.indexOf("\n", caret) !== -1) return null; // 不在最后一行
  }
  const cur = recalling ? state.index! : -1;
  if (dir === "up") {
    const next = Math.min(cur + 1, entries.length - 1);
    if (next === cur) return null; // 已经是最早一条
    const text = entries[entries.length - 1 - next];
    return { state: { index: next, shown: text }, text };
  }
  if (!recalling) return null;
  const next = cur - 1;
  if (next < 0) return { state: RECALL_IDLE, text: "" };
  const text = entries[entries.length - 1 - next];
  return { state: { index: next, shown: text }, text };
}
