/**
 * abort-message.ts — "the user stopped this turn" is NOT a model error.
 *
 * Evidence (pi 0.85.1, checked in the bundle + a real session file):
 *  - an aborted request is persisted as an assistant message with
 *    `stopReason: "error"`, `errorMessage: "This operation was aborted"` and
 *    EMPTY content (`createAbortedMessage` uses `stopReason: "aborted"` +
 *    "Request was aborted", the provider path normalizes the raw AbortError
 *    into `stopReason: "error"`). So the stop reason alone is not enough.
 *  - the session file
 *    `~/.pi/agent/sessions/--D--crscu-.../2026-08-25T15-21-01-777Z_*.jsonl`
 *    contains exactly that pair (`stopReason: error`, empty content) — i.e. a
 *    perfectly normal "I pressed stop" turn.
 *
 * Rendering that as a red "⚠ 模型错误" tells the user their model failed when in
 * fact nothing failed: they cancelled it. It also made the transcript lie about
 * ordering, because the abort's message only arrives after the next prompt.
 *
 * The trap: "aborted" is ALSO how a broken connection reports itself
 * ("Connection aborted.", ECONNRESET, socket hang up). Those ARE real failures
 * and must stay visible, so connection-shaped text is excluded first.
 */

/** Connection failures phrased with "aborted" — real errors, never a user cancel. */
const CONNECTION_FAILURE_RE =
  /connection\s+(reset|closed|aborted|refused|terminated|error|failed|lost|dropped|timed?\s*out)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|broken\s+pipe|socket\s+hang\s*up|other\s+side\s+closed|ssh_exchange_identification|kex_exchange_identification|Timeout,\s*server|upstream/i;

/**
 * 措辞分两类，因为它们的**证明力不同**：
 *
 *  - `USER_NAMED_CANCEL_RE`：点名叫「用户」。超时/断流不可能产出这种句子 → 任何路径下都成立。
 *  - `GENERIC_ABORT_RE`：通用 abort 措辞。**用户按停止与上游超时用的是同一句** ——
 *    pi 的 `AbortSignal.timeout(15_000)`（bundle 里出现 18 处）抛出的正是
 *    "This operation was aborted"。所以它单独不构成「用户取消」的证据，必须配合
 *    「我们确实请求过中断」或「这是历史快照」，见 `cancellationSource`。
 *    2026-10-13 的真机反例：一条远程会话里两次收尾都是 `stopReason: error` +
 *    "This operation was aborted" + 空内容，而 app 当天一次 abort 都没发过
 *    （`[rpc-send] … abort` 零条）—— 界面当时却写着「已停止（你中断了本轮）」。
 *    见 docs/diagnosis/2026-10-13.md §十二。
 */
const USER_NAMED_CANCEL_RE = /\buser\s+(aborted|cancell?ed)\b|\bcancell?ed\s+by\s+(the\s+)?user\b/i;

const GENERIC_ABORT_RE =
  /^aborted$|^cancell?ed$|\b(this|the)\s+operation\s+was\s+aborted\b|\brequest\s+was\s+aborted\b|\bAbortError\b|\bmessage\s+(was\s+)?cancell?ed\b/i;

/**
 * Text that NAMES a real failure. A fresh stop must never explain these away:
 * the user aborting a turn does not turn "insufficient balance" or a dead
 * socket into a cancellation.
 */
const REAL_FAILURE_RE =
  /insufficient|quota|rate\s*limit|too\s+many\s+requests|unauthor|forbidden|invalid\s+(api\s*)?key|missing\s+(api\s*)?key|expired|finish_reason|(401|403|429|500|502|503|504)|context\s+(window|length)/i;

/** How long an explicit stop keeps justifying "this was my cancel" (2 min). */
export const ABORT_GRACE_MS = 120_000;

/** 这句文案**点名了用户**取消（连接失败与真实失败优先排除）。 */
export function isUserAbortMessage(text: string | undefined | null): boolean {
  if (typeof text !== "string" || !text.trim()) return false;
  const t = text.trim();
  if (CONNECTION_FAILURE_RE.test(t) || REAL_FAILURE_RE.test(t)) return false;
  return USER_NAMED_CANCEL_RE.test(t);
}

/**
 * 这句文案是**通用 abort 措辞**（用户取消与上游超时共用）。它只在配合
 * 「我们请求过中断」或「历史快照」时才被采信 —— 见 `cancellationSource`。
 */
export function isGenericAbortMessage(text: string | undefined | null): boolean {
  if (typeof text !== "string" || !text.trim()) return false;
  const t = text.trim();
  if (CONNECTION_FAILURE_RE.test(t) || REAL_FAILURE_RE.test(t)) return false;
  return GENERIC_ABORT_RE.test(t);
}

export interface CancelledTurnInput {
  /** pi's `stopReason` on the assistant message. */
  stopReason?: string | undefined;
  /** pi's `errorMessage` on the assistant message. */
  errorMessage?: string | undefined;
  /** Character count of the message content (empty = nothing was produced). */
  contentLength?: number | undefined;
  /** When the user pressed stop for this tab (undefined = they never did). */
  abortRequestedAt?: number | undefined;
  now?: number | undefined;
  /**
   * 这是**历史快照**（重开一条会话时逐条重建）而不是当下这一轮。
   * 历史里没有时间戳可依，所以通用 abort 措辞只能给中性的「被中断」：
   * 既不能甩给模型（红字「模型错误」正是 abort-message.ts 当初要消灭的东西），
   * 也不能声称是用户按的。
   */
  historical?: boolean | undefined;
}

/**
 * Was this assistant message the user's own cancellation rather than a failure?
 *
 * Three independent yes-paths, in decreasing strength:
 *  1. pi marked it `aborted` — authoritative.
 *  2. the error text is cancellation wording (and not a connection failure).
 *  3. we KNOW the user pressed stop moments ago and the message produced no
 *     content at all: whatever text it carries is the abort's fallout (the raw
 *     provider error can be anything, e.g. "The operation was aborted", or a
 *     stream error raised while the socket was being torn down). Nothing was
 *     answered, so reporting a model failure would be wrong.
 *
 * Path 3 needs the empty content guard: a turn that produced output and THEN
 * failed is a real failure even if the user happened to press stop.
 */
export type CancellationSource = "user" | "interrupted";

/**
 * 这一轮为什么没有产出：`"user"`（能证明是用户取消）/ `"interrupted"`（确实被中断，但
 * **不能声称是谁**）/ `null`（不是取消 —— 按失败渲染）。判据按证明力从强到弱：
 *
 *  1. 文案**点名**用户 → user；
 *  2. pi 自己标了 `stopReason: "aborted"`（Esc / 扩展 / 我们的停止都走这条）→ 我们记录过
 *     停止就归用户，否则只给中性的 interrupted；
 *  3. 通用 abort 措辞：历史快照 → interrupted（无从判断，但不甩锅）；当下这一轮 →
 *     **只有我们确实请求过停止**（时间窗内 + 内容为空 + 文案不是连接/真实失败）才归用户，
 *     否则 `null` —— 上游超时/断流就该按失败显示，这正是 2026-10-13 那次误报的修法。
 */
export function cancellationSource(input: CancelledTurnInput): CancellationSource | null {
  // 1) 文案**点名**了用户：超时/断流不可能产出这种句子 → 任何路径下都成立。
  if (isUserAbortMessage(input.errorMessage)) return "user";
  // 2) pi 自己标了 aborted（Esc / 扩展 / 我们的停止都走这条）：记过停止就归用户，
  //    否则只给中性的「被中断」—— 不声称是谁。
  if (input.stopReason === "aborted") {
    return input.abortRequestedAt !== undefined ? "user" : "interrupted";
  }

  // 3) 我们确实请求过停止：空内容 + 文案不是**具名失败** → 这一轮就是那次停止的余波，
  //    provider 抛什么文本都算（2026-08 的教训：按钮按下去后底下的报错可以是任意文案）。
  if (input.abortRequestedAt !== undefined) {
    if ((input.contentLength ?? 0) > 0) return null;
    const text = (input.errorMessage ?? "").trim();
    if (text && (CONNECTION_FAILURE_RE.test(text) || REAL_FAILURE_RE.test(text))) return null;
    const now = input.now ?? Date.now();
    const age = now - input.abortRequestedAt;
    return age >= 0 && age <= ABORT_GRACE_MS ? "user" : null;
  }

  // 4) **没有**请求过停止：只有通用 abort 措辞还能说明「这不是模型失败」。历史快照给中性的
  //    判定（不能甩给模型，也不能声称是用户）；当下这一轮就是上游超时/断流，按失败显示。
  //    这一步就是 2026-10-13 那次误报的修法：pi 的 15s 超时抛的正是同一句文案。
  if (!isGenericAbortMessage(input.errorMessage)) return null;
  return input.historical ? "interrupted" : null;
}

/** 兼容入口：任何非 `null` 的判定都算「这一轮不是失败」。 */
export function isCancelledTurnMessage(input: CancelledTurnInput): boolean {
  return cancellationSource(input) !== null;
}
