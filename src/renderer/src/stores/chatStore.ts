/**
 * Chat state per RPC tab: messages assembled from pi's RPC event stream
 * (message_start/update/end, tool_execution_*, agent_start/settled), plus
 * the native input-box actions (prompt/steer/abort, terminal fallback).
 *
 * Streaming assembly follows rpc.md: message_update carries deltas keyed by
 * contentIndex; message_end.message is the authoritative snapshot.
 */
import { create } from "zustand";
import { cancellationSource, type CancellationSource } from "../../../shared/abort-message";
import { compactionSummaryOf } from "../../../shared/transcript";
import { useFailureStore } from "./failureStore";
import { projectSubagentLanes, type SubagentLane } from "../../../shared/subagent-lane";
import { projectSubagentNotice, type SubagentNotice } from "../../../shared/subagent-notice";
import { projectBashExecution, parseSkillBlockView, type BashExecutionView, type SkillBlockView } from "../../../shared/session-content";
import { decodePiEvent, streamKeyOf } from "../../../shared/pi-events";
import { isStalePiBundleError } from "../../../shared/stale-pi";
/**
 * 回合级失败留痕：模型/上游把这一轮打断时，红色横幅只活在当前 tab 的 store 里
 * （换 tab、重连、重渲染就没了），用户回头问「刚才那次为什么失败」无从回答。
 * 所以同一条事实也写进失败中心（去重窗口 30s，不会刷屏）。
 *
 * 只记**不是用户按的**那种：`cancellationSource === "user"` 是正常停止，
 * 记成失败就违反了「系统动作不得伪装成用户动作」的同一条精神。
 *
 * 返回记录 id：pi 自己会重试可重试的模型错误（`auto_retry_start`），而失败的
 * `message_end` **先于**重试决定到达，所以这条记录是一句**可能要收回的话**。
 * 重试成功（`auto_retry_end success:true`）时用它撤回 —— 见 ChatTabState.turnFailureId。
 */
function reportTurnFailure(tabId: string, errorText: string | undefined): string | undefined {
  if (!errorText) return undefined;
  if (cancellationSource({ errorMessage: errorText }) === "user") return undefined;
  return useFailureStore.getState().report({
    title: "本轮没有完成（模型/上游错误）",
    cause: errorText,
    target: { tabId },
    // 只留档、不弹浮动条：这条失败**已经**画在对话里（气泡上的错误 + 状态浮层），
    // 再在右下角浮一层会盖住输入区，而且两处说的是同一句话（2026-10-21）。
    quiet: true,
  }).id;
}


/** Bash prints these for EVERY `bash -ic` exec without a pty. They say the
 *  command had no tty, not that anything failed, so they must never be shown
 *  as the reason a tab ended. */
const SHELL_NOISE = /cannot set terminal process group|no job control in this shell/i;

/** pi's closing advice when extensions fail to load. It is advice, never a
 *  cause: pi prints its `Error:` diagnostics FIRST and this hint LAST (see the
 *  EXTENSION_LOAD_FAILURE_HINT block in pi's main.js), so "the last useful
 *  line" surfaced the hint and threw the cause away. A real remote tab went
 *  through this and could only report "start without extensions" — advice for
 *  a machine that cannot start. */
const PI_CLOSING_ADVICE = /^Hint: Start without extensions/i;

/** pi's diagnostic prefix — `reportDiagnostics` prints every failed extension
 *  as `Error: <message>`, naming the file and the clash. */
const PI_ERROR_LINE = /^Error: /;

/** Pick the useful line from a failed pi process's stderr for the exit banner.
 * `bash -i` without a TTY prints job-control noise first; pi's own error (the
 * useful line) comes last. Returns null when there is nothing to show. */
export function pickExitErrorLine(stderr: string | undefined): string | null {
  const lines = (stderr ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  if (lines.length === 0) return null;
  const useful = lines.filter((l) => !SHELL_NOISE.test(l) && !PI_CLOSING_ADVICE.test(l));
  // pi's own diagnostics outrank the "last line" heuristic: when the process
  // died because it could not load something, the cause is the first Error.
  const diagnostic = useful.find((l) => PI_ERROR_LINE.test(l));
  if (diagnostic) return diagnostic;
  return [...useful].reverse()[0] ?? lines[0]!;
}

/** Transport-level death, as opposed to pi itself failing: our own ssh2/ssh.exe
 *  wording first (see Ssh2Transport in main/rpc-session.ts), then openssh's. */
const CONNECTION_LOSS =
  /SSH 连接|connection (reset|closed|timed out|refused|aborted)|ECONNRESET|ETIMEDOUT|EPIPE|broken pipe|socket hang up|kex_exchange_identification|ssh_exchange_identification|Timeout, server/i;

export interface ExitBanner {
  /** "clean" = pi exited on its own; "connection" = the SSH/pipe transport died
   *  under pi and took it along (pi is not at fault); "crash" = pi itself ended
   *  abnormally. */
  kind: "clean" | "connection" | "crash";
  headline: string;
  /** The stderr line worth showing (bounded), or null when there is nothing
   *  informative — job-control noise is not a cause. */
  detail: string | null;
}

/**
 * What to tell the user when a tab's pi is gone.
 *
 * The distinction matters: exit code -1 is SYNTHESIZED by our transport when the
 * ssh2 connection/channel dies (`reportExit(code ?? -1)` in rpc-session.ts), so
 * a dropped SSH flow under a TUN/VPN proxy reads exactly like a crashed pi. It
 * reported "Pi 进程异常退出" for plain network blips, which sent users hunting the
 * wrong problem — the transport's own message must decide.
 */
export function exitBannerText(code: number | undefined, detail: string | null | undefined): ExitBanner {
  if (code === 0) return { kind: "clean", headline: "Pi 已正常退出，会话已保存在服务器上", detail: null };
  const cause = detail && !SHELL_NOISE.test(detail) ? detail.slice(0, 160) : null;
  if (cause && isStalePiBundleError(detail)) {
    // The tab was running the pre-upgrade bundle; its lazy provider chunk is
    // gone after the in-place install. The session is intact — a fresh tab (and
    // the one-shot auto-restart in main) is the fix, not a bug report.
    return {
      kind: "crash",
      headline: "远程 pi 在本次升级前就已启动，旧进程已失效",
      detail: "关闭并重开这个标签即可继续（会话保存在服务器上，不会丢）。若重开仍报同样的错，请在服务器上重装 pi。",
    };
  }
  if (cause && CONNECTION_LOSS.test(cause)) {
    return { kind: "connection", headline: "与服务器的连接已断开（远端 Pi 已随会话结束）", detail: cause };
  }
  return { kind: "crash", headline: `Pi 进程异常退出（code ${code ?? "?"}）`, detail: cause };
}

export type ChatBlock =
  | { kind: "text"; contentIndex: number; text: string; done: boolean }
  | { kind: "thinking"; contentIndex: number; text: string; done: boolean }
  | {
      kind: "tool";
      contentIndex: number;
      toolCallId?: string;
      name?: string;
      argsText: string;
      status: "streaming" | "done";
      resultText?: string;
      isError?: boolean;
      resultDone?: boolean;
      /** `subagent` 调用投影出的子任务泳道（shared/subagent-lane.ts）。
       *  只存显示字段：上游 details 里有每个子会话的完整 messages，
       *  原样留着就是几百 KB 的内存与一次 IPC 放大。 */
      lane?: SubagentLane[];
    };

export interface ChatMessage {
  id: string;
  /**
   * `summary` is pi's compaction summary (see shared/transcript.ts): a context
   * artifact, NOT something the user typed — it is neither a user bubble nor an
   * assistant reply, so it gets its own row and its own renderer.
   * `notice` is a pi-subagents custom message (completion receipt / supervisor
   * request / watchdog warning) projected into one line by
   * shared/subagent-notice.ts — same artifact class: neither typed nor written.
   */
  role: "user" | "assistant" | "summary" | "notice" | "bash" | "skillBlock";
  status: "streaming" | "done";
  blocks: ChatBlock[];
  /** For role "summary": pi's context size before the compaction (header). Only compaction summaries have it. */
  tokensBefore?: number;
  /**
   * Which context artifact a `summary` row carries: compaction (pi's /compact,
   * the default shape) or branch (generated when you navigate the session tree
   * 「带摘要」). Same artifact class — neither was typed by the user — but the
   * header should say which one it is.
   */
  summaryKind?: "compaction" | "branch";
  /** For role "notice": the projected pi-subagents receipt (shared/subagent-notice.ts). */
  notice?: SubagentNotice;
  /** For role "bash": the projected `!` command execution (shared/session-content.ts). */
  bash?: BashExecutionView;
  /** For role "skillBlock": the `<skill>` block parsed from a user message (shared/session-content.ts).
   *  Historical path only: at send time the composer shows the short text and pi echoes the
   *  expanded form — the realtime path keeps the display-safe bubble (pendingUserText). */
  skillBlock?: SkillBlockView;
  /** Model stream error on this message (e.g. "Provider finish_reason: error"). */
  error?: string;
  /**
   * The turn ended because the USER stopped it (not a failure). Rendered as a
   * neutral "已停止" marker: pi reports an abort as `stopReason: "error"` with
   * "This operation was aborted", and showing that as a model error blamed the
   * model for something the user did (see shared/abort-message.ts).
   */
  interrupted?: boolean;
  /**
   * 这一轮是**谁**断的：`"user"`（能证明是用户按了停止）／`"interrupted"`（确实被中断，
   * 但**不能声称是谁** —— 可能按了 Esc，也可能是上游超时）。界面只在 `"user"` 时才说
   * 「你中断了本轮」；其余说中性的「本轮被中断」。见 shared/abort-message.ts。
   */
  interruptedBy?: CancellationSource;
  /**
   * Which turn produced this message. Events are matched by turn instead of
   * "whatever message is last": the aborted turn's final message only arrives
   * AFTER the next prompt was already appended, and positional matching is what
   * put "⚠ 模型错误" underneath a prompt the user had just sent.
   */
  turnSeq?: number;
  /** 这条助手消息开始/结束的墙钟时间（只用于「这一轮花了多久」）。
   *  历史消息没有这两个值 —— pi 的会话条目里有 timestamp，但我们没有把它带过来，
   *  缺失时 chip 只是不显示时长，不编一个数。 */
  startedAt?: number;
  endedAt?: number;
}

type TurnPhase =
  | "booting"
  | "ready"
  | "submitting"
  /** pi's prompt response frame arrived (preflight passed) but no agent event
   *  yet: the turn is pi's now, we are waiting on the model. Distinct from
   *  "submitting" so a stall can be attributed honestly (never accepted vs
   *  accepted-but-silent). */
  | "accepted"
  | "thinking"
  | "streaming"
  | "tool"
  | "retrying"
  | "compacting"
  | "queued"
  | "cancelling"
  /** Terminal: the user stopped this turn. Not an error, not a completion. */
  | "cancelled"
  | "completed"
  | "failed"
  /** The transport died under a remote session and main is re-opening it (see
   *  rpc-session.ts RECONNECT_DELAYS_MS). Not terminal: the tab comes back by
   *  itself, so this must NOT read as an error and must not be in
   *  pendingTurnPhases (state_ready clears it to "ready"). */
  | "reconnecting"
  | "exited";

interface TurnStatus {
  phase: TurnPhase;
  startedAt?: number;
  lastActivityAt?: number;
  completedAt?: number;
  detail?: string;
}

export interface ChatTabState {
  messages: ChatMessage[];
  /** True from Pi's agent_start until authoritative agent_settled. */
  isStreaming: boolean;
  turn: TurnStatus;
  modelName?: string;
  modelId?: string;
  modelProvider?: string;
  thinkingLevel?: string;
  /** 这个模型的「思考」是否有真档位（`false`＝只有开/关，给菜单就是假选择）。 */
  thinkingSelectable?: boolean;
  sessionName?: string | null;
  booted: boolean;
  exited: boolean;
  /** Normal (0) or abnormal exit code from the backend process. */
  exitCode?: number;
  /** Useful stderr line from a failed process (SSH drop, pi crash) — shown in
   *  the exit banner so "远程断了" is distinguishable from "pi 挂了". */
  exitDetail?: string;
  /** Boot progress from the backend (connecting → ready). */
  bootStage?: "connecting" | "starting" | "ready";
  /** History has been fetched at least once (guards ready-signal re-ask). */
  historyLoaded?: boolean;
  /**
   * 这条会话**上下文**一共多少条消息（main 报的 `total`）—— 与 `messages.length`（这次窗口
   * 读到了多少）是两件事。两者之差就是「更早的 N 条这次没读到」，聊天顶部那句「更早的在
   * 会话树里」用的就是它。窗口覆盖整个上下文时两者相等（差为 0，什么都不显示）。
   *
   * 2026-11-03 之前 `total` 只被 `initMessages` 用来算 `keepCount`（保留屏上旧行），
   * 冷开时旧行是空的，于是「知道会话还有 180 条却什么都不说」——`docs/diagnosis/2026-11-03-chat-oldest-unreachable.md`。
   */
  historyTotal?: number;
  lastError?: string;
  pendingUserText?: string;
  /** Command id of the prompt awaiting pi's response frame (the optimistic
   *  turn's identity — see sendPrompt). */
  pendingPromptId?: string;
  /** Display text of a prompt pi REJECTED before it entered the transcript.
   *  ChatView puts it back into the composer instead of dropping the user's
   *  typing on the floor. */
  restoreInput?: string;
  /** Model stream error → pi exponential-backoff retry progress. */
  retryInfo?: { attempt: number; maxAttempts: number; errorMessage: string } | null;
  /**
   * Id of the failure-center record written for THIS turn's model error.
   *
   * pi retries retryable model errors by itself, and the failed `message_end`
   * arrives BEFORE that decision: recording it eagerly meant a turn that pi
   * rescued on attempt 2 still left a permanent 「本轮没有完成」 in the failure
   * center — 2026-10-19 真机就是这么「明明没啥问题」的（`Request timed out.`）。
   * Only `auto_retry_end success:true` takes it back; a retry that ran out of
   * attempts (or no retry at all) keeps the record, because then the turn really
   * did not finish.
   */
  turnFailureId?: string;
  /** Context compaction running (auto/manual). */
  compacting?: boolean;
  /**
   * Why the compaction is taking a while, in the user's terms. `/compact` runs a
   * MODEL CALL over the whole context (one call, minutes on a big session), and
   * pi retries transient failures — none of that was visible, so "正在压缩上下文"
   * sat there looking identical whether it was working or wedged.
   */
  compactionNote?: string;
  /** When this compaction started (drives the elapsed timer in the banner). */
  compactionStartedAt?: number;
  /**
   * When the APP asked pi to compact (the user ran `/compact`).
   *
   * pi reports extension-triggered compactions as `reason: "manual"` too (the
   * context guard calls the same `session.compact()` entry point), so this
   * timestamp is the only way to tell "the user asked" from "the guard decided"
   * in the banner. Self-expiring: a stale request must not relabel a later
   * automatic compaction as manual.
   */
  manualCompactPendingAt?: number;
  /** Current context-window estimate from the last get_session_stats. Shown
   *  WHILE compacting, because "which context am I summarizing" is the honest
   *  explanation for a long-running compaction. */
  contextTokens?: number;
  /** Result of the last completed compaction — the timeline's 「压缩完成」 notice.
   *  `summary` is what pi's own TUI renders after a compaction (and what the
   *  model now sees); dropping it left the chat view unable to say anything but
   *  "compressing", which is why a finished /compact looked stuck. */
  lastCompactionSummary?: {
    /** Context tokens before compaction (pi's `tokensBefore`). */
    before: number;
    /** pi's estimate after compaction; null when pi reported none. */
    after: number | null;
    /** pi's summary text — the thing the model context now starts with. */
    summary?: string;
    reason?: "manual" | "threshold" | "overflow";
    /**
     * Set when pi refused to compact because there was nothing to summarize
     * (`Nothing to compact (session too small)` / `Already compacted`). That is
     * NOT a failure — showing it as a red 「模型错误」 is what made the
     * 2026-10-16 incident's second compaction look broken. `before` carries the
     * context size at that moment (the honest "how big was it").
     */
    skipped?: string;
    /** When it finished (also the notice's identity, for dismissal). */
    at: number;
  };
  /** Monotonic turn counter. A prompt that STARTS a turn increments it; a steer
   *  into the running turn keeps it. Assistant messages are tagged with it so a
   *  late event cannot mutate a newer turn's bubble. */
  turnSeq: number;
  /** When the user pressed stop (any path). The only thing that can justify
   *  reading an error-shaped message as "cancelled". */
  abortRequestedAt?: number;
  /** Which turn the user aborted — its late fallout is attributed to IT. */
  abortedTurnSeq?: number;
  /** The outstanding abort has been accounted for. */
  abortResolved?: boolean;
  /** The assistant message currently streaming: events target it by identity
   *  instead of "whatever is last". */
  liveAssistantId?: string;
  /** This turn ended by user cancellation (terminal, not an error). */
  turnCancelled?: boolean;
  /** Pending steering messages (queue_update; delivered between turns). */
  steeringQueue?: string[];
  /** Pending follow-up messages (queue_update; delivered when agent settles). */
  followUpQueue?: string[];
  /** Queue delivery modes + auto compaction, from get_state. */
  steeringMode?: string;
  followUpMode?: string;
  autoCompactionEnabled?: boolean;
}

interface ChatStore {
  states: Record<string, ChatTabState>;
  ensure: (tabId: string) => void;
  clear: (tabId: string) => void;
  /** Drop state for tabs that no longer exist (main's tabs:update is
   *  authoritative). A closed tab used to keep its full transcript — plus the
   *  rAF-batched delta queue — in memory for the rest of the app's run, so
   *  memory grew with every session the user ever opened. */
  retainTabs: (liveTabIds: Set<string>) => void;
  applyEvent: (tabId: string, event: Record<string, unknown>) => void;
  /**
   * Apply a history snapshot. `tailOf` marks the snapshot as the LAST
   * `messages.length` of `tailOf.total` messages: the already-rendered older
   * history is kept instead of being re-created (and re-parsed, and re-mounted)
   * from scratch — opening a big session then only costs the new tail.
   * Omit `tailOf` for a full snapshot (first open, fork/navigation).
   */
  initMessages: (tabId: string, messages: unknown[], tailOf?: { total: number }, opts?: { afterCompaction?: boolean }) => void;
  /** 早期填充模型（会话文件的 `model_change`，见 shared/session-model.ts）。
   *  **只在还没有值时写**：`state_ready` 是「现在」的权威，晚到的文件结论不许盖掉它。 */
  setSessionModel: (tabId: string, model: { provider?: string; modelId: string }) => void;
  /** 会话级行为的乐观补丁（切档位/排队模式/自动压缩、set_model 成功回执）。
   *  内部走 `state_ready`（缺席即清空），所以补丁未携带的字段由 store 负责携带当前值
   *  ——组件自己拼三元组会把这份隐性知识手抳在调用点（历史教训：ChatPane 曾四处手抳）。
   *  真正的 `get_state` 回执永远是权威，随后盖掉这里的一切。 */
  patchSessionState: (
    tabId: string,
    patch: {
      model?: { name?: string; id?: string; provider?: string } | null;
      thinkingLevel?: string | null;
      steeringMode?: string;
      followUpMode?: string;
      autoCompactionEnabled?: boolean;
    },
  ) => void;
  markHistoryLoading: (tabId: string) => void;
  /** displayText is kept in the chat bubble; message is the private expanded
   * payload sent to Pi (for example @file contents). */
  sendPrompt: (tabId: string, message: string, images?: Array<{ type: "image"; data: string; mimeType: string }>, displayText?: string) => Promise<void>;
  /** 清掉输入框上方那条错误浮层（用户点了「知道了」）。不写造假的成功状态：
   *  `turn` 仍是 failed，真相留在转录里那一行。 */
  clearLastError: (tabId: string) => void;
  /** Read-and-clear the composer restore request (see ChatTabState.restoreInput). */
  consumeRestoreInput: (tabId: string) => string | undefined;
  /** The app is about to send pi a `/compact` RPC: mark the next compaction as
   *  user-triggered (see ChatTabState.manualCompactPendingAt). */
  expectManualCompact: (tabId: string) => void;
  abort: (tabId: string) => void;
  markExited: (tabId: string, info: { code: number; stderr?: string }) => void;
}

const emptyState = (): ChatTabState => ({
  messages: [],
  isStreaming: false,
  turn: { phase: "booting" },
  booted: false,
  exited: false,
  retryInfo: null,
  compacting: false,
  turnSeq: 0,
});

/**
 * Is a user-requested stop still outstanding?
 *
 * While true, assistant messages arriving from pi are the ABORT's fallout, not
 * the new turn's output — they belong to `abortedTurnSeq`. Resolved by
 * `agent_start` (a fresh turn is running, so the abort is over), by the abort's
 * own message_end, and by `agent_settled`.
 */
function abortOutstanding(st: ChatTabState): boolean {
  return st.abortRequestedAt !== undefined && !st.abortResolved;
}

/** The turn a streaming event should be attributed to. */
function eventTurn(st: ChatTabState): number {
  return abortOutstanding(st) && st.abortedTurnSeq !== undefined ? st.abortedTurnSeq : st.turnSeq;
}

let localSeq = 0;

/**
 * A prompt the user sent while an abort was still in flight.
 *
 * Why it cannot be sent immediately: pi's `prompt` with `streamingBehavior:
 * "steer"` only QUEUES the message into the running turn, and a turn that is
 * aborted never drains that queue — pi's `_handlePostAgentRun()` starts with
 * `if (!msg) return false` (no assistant message yet, e.g. the abort landed
 * during thinking), so the continuation that would deliver the queue never
 * happens. The message then sits in pi forever (verified in the real app log:
 * `[rpc-send] abort` … `[rpc-send] prompt -> ok=true` and then nothing at all),
 * while the UI shows "等待" and finally "已停止".
 *
 * pi rejects a NON-steer prompt while it is streaming ("Agent is already
 * processing…"), so the honest sequence is: wait for the abort to land, then send
 * the prompt as a normal turn. That is what this deferral does.
 */
interface DeferredPrompt {
  id: string;
  promptId: string;
  text: string;
  images: unknown;
  displayText: string;
}
const deferredPrompts = new Map<string, DeferredPrompt>();
const deferredTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Upper bound on waiting for the abort to land before sending anyway. */
const DEFER_AFTER_ABORT_MS = 8_000;
/**
 * A prompt pi settled WITHOUT answering used to leave the UI on "等待…" forever
 * (the turn simply stopped, with no reply and no explanation). If pi is idle and
 * still has not acknowledged the prompt after this long, the message was dropped
 * — hand the text back to the composer instead of spinning.
 */
const PROMPT_ACK_DEADLINE_MS = 20_000;
/**
 * pi refuses a prompt while its previous run is still unwinding: `Agent.prompt()`
 * throws "Agent is already processing. Specify streamingBehavior …" while
 * `activeRun` is set, and the run clears it a moment later. That is a TRANSIENT
 * state, not a dead end — a real app log showed the prompt written 6.7s after the
 * abort and still refused ("我先中断，然后输入『太慢了吧』… 也没有回复了"). Re-issue it a
 * few times before admitting failure.
 */
const PROMPT_REFUSAL_RETRY_MS = 400;
const PROMPT_REFUSAL_MAX_RETRIES = 3;
const promptAckTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearPromptAckTimer(tabId: string): void {
  const timer = promptAckTimers.get(tabId);
  if (timer !== undefined) clearTimeout(timer);
  promptAckTimers.delete(tabId);
}

/**
 * pi settled while a prompt of ours was still unacknowledged: start the clock.
 * (An acknowledged prompt clears pendingPromptId, and the deferral case is
 * handled separately — it has not been written to pi yet at all.)
 */
function armPromptAckDeadline(tabId: string): void {
  clearPromptAckTimer(tabId);
  promptAckTimers.set(
    tabId,
    setTimeout(() => {
      promptAckTimers.delete(tabId);
      const cur = useChatStore.getState().states[tabId];
      if (!cur || cur.pendingPromptId === undefined) return;
      if (deferredPrompts.has(tabId)) return;
      rejectPrompt(tabId, "Pi 没有受理这条消息（上一轮停止时可能被丢弃），内容已放回输入框，请重新发送。");
    }, PROMPT_ACK_DEADLINE_MS),
  );
}

/** Turn phases that represent work already in flight (never "reset" to ready
 *  by an unrelated state_ready snapshot). */
const pendingTurnPhases = new Set<TurnPhase>(["submitting", "accepted", "thinking", "streaming", "tool", "cancelling", "compacting"]);

/** Cancel a pending deferral (tab closed / prompt rejected). */
function clearDeferredPrompt(tabId: string): void {
  const timer = deferredTimers.get(tabId);
  if (timer !== undefined) clearTimeout(timer);
  deferredTimers.delete(tabId);
  deferredPrompts.delete(tabId);
}

/**
 * Deliver a prompt that was waiting for an abort to land, as a NORMAL turn.
 * Called the moment the abort resolves (settle / cancelled message / a new
 * agent_start) and by a timer as a backstop.
 */
function flushDeferredPrompt(tabId: string): void {
  const pending = deferredPrompts.get(tabId);
  if (!pending) return;
  clearDeferredPrompt(tabId);
  const timer = deferredTimers.get(tabId);
  if (timer !== undefined) clearTimeout(timer);
  const store = useChatStore.getState();
  const st = store.states[tabId];
  if (!st) return;
  useChatStore.setState((s) => ({
    states: {
      ...s.states,
      [tabId]: {
        ...s.states[tabId]!,
        // The outstanding abort is over: the fallout of the old turn can no
        // longer be mistaken for this turn's events.
        abortResolved: true,
        turn: { phase: "submitting", startedAt: Date.now(), lastActivityAt: Date.now(), detail: "已发送，等待 Pi 开始处理" },
      },
    },
  }));
  rememberPrompt(tabId, pending.promptId, pending.text, pending.images);
  void window.api.tab
    .rpcSend(tabId, { type: "prompt", message: pending.text, images: pending.images, id: pending.promptId })
    .then((sent) => {
      if (!sent) {
        rejectPrompt(tabId, "消息未能发送到 Pi，请重试或切换到终端视图检查连接。");
        return;
      }
      armPromptAckDeadline(tabId);
    });
}

/**
 * pi refused the prompt (or the write never left the app), so the message
 * never entered the transcript: drop the optimistic bubble and hand the text
 * back to the composer. Both facts matter — a 500-word prompt that "vanished"
 * with a spinner is worse than an error, and a bubble that pi never saw lies
 * about the session's actual history.
 */
function rejectPrompt(tabId: string, errorText: string): void {
  clearDeferredPrompt(tabId);
  clearPromptAckTimer(tabId);
  clearPromptRefusal(tabId);
  useChatStore.setState((s) => {
    const cur = s.states[tabId];
    if (!cur) return {};
    const last = cur.messages[cur.messages.length - 1];
    const pending = cur.pendingUserText && cur.pendingUserText.trim() ? cur.pendingUserText : undefined;
    return {
      states: {
        ...s.states,
        [tabId]: {
          ...cur,
          messages: last && last.id.startsWith("local-") ? cur.messages.slice(0, -1) : cur.messages,
          pendingUserText: undefined,
          pendingPromptId: undefined,
          restoreInput: pending,
          lastError: errorText,
          // A refused STEER (running turn) must not relabel that turn: the
          // agent is still working, only the queued message was rejected. The
          // error banner + restored composer carry the news instead.
          turn:
            cur.isStreaming && pendingTurnPhases.has(cur.turn.phase)
              ? cur.turn
              : { phase: "failed", lastActivityAt: Date.now(), detail: errorText },
        },
      },
    };
  });
}

const promptRefusals = new Map<string, { count: number; id: string; message: string; images: unknown }>();

/** Is this refusal pi's "I am not idle yet" (retryable) rather than a real one? */
function isTransientPromptRefusal(message: string): boolean {
  return /already processing|already in progress|compaction in progress|正在处理/i.test(message);
}

function clearPromptRefusal(tabId: string): void {
  promptRefusals.delete(tabId);
}

/** Record the last prompt we wrote, so a refusal can re-issue it. */
function rememberPrompt(tabId: string, id: string, message: string, images: unknown): void {
  promptRefusals.set(tabId, { count: 0, id, message, images });
}

/**
 * Re-issue a prompt pi refused because it was still busy.
 *
 * The retry is sent as a NORMAL prompt (no `streamingBehavior`): the whole reason
 * we were refused is that pi would not take it into the run it was finishing. The
 * prompt id is kept, so the eventual verdict is still correlated exactly once, and
 * the text stays recoverable if every attempt fails.
 */
function retryRefusedPrompt(tabId: string, errorText: string): void {
  const entry = promptRefusals.get(tabId);
  if (!entry || !isTransientPromptRefusal(errorText)) {
    rejectPrompt(tabId, errorText);
    return;
  }
  if (entry.count >= PROMPT_REFUSAL_MAX_RETRIES) {
    rejectPrompt(tabId, `Pi 仍在结束上一轮，这条消息没能送进去：${errorText}（内容已放回输入框）`);
    return;
  }
  entry.count += 1;
  const attempt = entry.count;
  useChatStore.setState((s) => {
    const cur = s.states[tabId];
    if (!cur) return {};
    return {
      states: {
        ...s.states,
        [tabId]: {
          ...cur,
          // A refused STEER must not relabel the turn that is still running —
          // only a turn we are actually waiting on gets the retry wording.
          turn: cur.isStreaming
            ? cur.turn
            : {
                phase: "submitting" as const,
                lastActivityAt: Date.now(),
                detail: `Pi 仍在结束上一轮，正在自动重发（第 ${attempt} 次）…`,
              },
        },
      },
    };
  });
  setTimeout(() => {
    const state = useChatStore.getState().states[tabId];
    const current = promptRefusals.get(tabId);
    // Gone (tab closed) or superseded (the user sent something else): stand down.
    if (!state || !current || state.pendingPromptId !== current.id) return;
    void window.api.tab
      .rpcSend(tabId, { type: "prompt", message: current.message, images: current.images, id: current.id })
      .then((sent) => {
        if (!sent) {
          rejectPrompt(tabId, "消息未能发送到 Pi，请重试或切换到终端视图检查连接。");
          return;
        }
        armPromptAckDeadline(tabId);
      });
  }, PROMPT_REFUSAL_RETRY_MS);
}

// Streaming can produce hundreds of tiny deltas per second. Expose one
// normal `applyEvent` Interface to callers, but coalesce visual-only deltas
// behind this seam and commit them at most once per animation frame. Lifecycle
// events (start/end/errors) remain immediate, so controls never feel delayed.
const pendingStreamEvents = new Map<string, Map<string, Record<string, unknown>>>();
const releasedStreamEvents = new WeakSet<object>();
let streamFrame: number | ReturnType<typeof setTimeout> | null = null;
const scheduleStreamFrame =
  typeof requestAnimationFrame === "function"
    ? (callback: FrameRequestCallback) => requestAnimationFrame(callback)
    : (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 16);

function streamEventKey(raw: Record<string, unknown>): string | null {
  // 排队发生在解码**之前**（WeakSet 认原始帧对象身份），所以这里用解码函数
  // 拿到的键，避免字段名在两处各写一遍。
  const event = decodePiEvent(raw);
  return event ? streamKeyOf(event) : null;
}

function flushQueuedStreamEvents(tabId: string): void {
  const events = pendingStreamEvents.get(tabId);
  if (!events) return;
  pendingStreamEvents.delete(tabId);
  for (const queued of events.values()) {
    releasedStreamEvents.add(queued);
    useChatStore.getState().applyEvent(tabId, queued);
  }
}

function queueStreamEvent(tabId: string, key: string, event: Record<string, unknown>): void {
  let tabEvents = pendingStreamEvents.get(tabId);
  if (!tabEvents) pendingStreamEvents.set(tabId, (tabEvents = new Map()));
  const previous = tabEvents.get(key);
  if (previous?.type === "message_update" && event.type === "message_update") {
    const oldUpdate = previous.assistantMessageEvent as Record<string, unknown>;
    const nextUpdate = event.assistantMessageEvent as Record<string, unknown>;
    // Merge contiguous text/thinking/tool argument deltas so one store update
    // renders an entire frame's worth of model output.
    tabEvents.set(key, {
      ...event,
      assistantMessageEvent: { ...nextUpdate, delta: `${oldUpdate.delta ?? ""}${nextUpdate.delta ?? ""}` },
    });
  } else {
    // A tool partial result is a snapshot: only the newest one matters.
    tabEvents.set(key, event);
  }
  if (streamFrame !== null) return;
  streamFrame = scheduleStreamFrame(() => {
    streamFrame = null;
    const tabIds = [...pendingStreamEvents.keys()];
    for (const id of tabIds) flushQueuedStreamEvents(id);
  });
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        const block = b as { type?: string; text?: string };
        if (block.type === "text" && typeof block.text === "string") return block.text;
        return "";
      })
      .join("");
  }
  return "";
}

/** Restore the authored @mention view from an expanded prompt: pi (and this
 * workbench) embed attached files as `<file name/path="…">…content…</file>`.
 * The chat history must not render that content — collapse it back to `@path`. */
function collapseFileAttachments(text: string): string {
  const collapsed = text.replace(/<file (?:name|path)="([^"]+)">[\s\S]*?<\/file>/g, (_, path: string) => {
    const isAbsolute = /^\//.test(path) || /^[A-Za-z]:[\\/]/.test(path);
    return `@${isAbsolute ? (path.split("/").pop() ?? path) : path}`;
  });
  return collapsed.replace(/\[已附加图片：([^\]]+)\]/g, (_, path: string) => `@${path}`);
}

/** Does this text look like a git/unified diff already? */
function isDiffish(text: string): boolean {
  return text.startsWith("diff --git") || /^[+-]{3} \S/m.test(text) || /^@@ -\d+,\d+ \+\d+,\d+ @@/m.test(text);
}

/**
 * Best display text for a tool result: pi's edit tool puts the real diff in
 * `result.details` (patch is standard unified, diff is a line-number format).
 * Prefer those so tool cards and file aggregation see actual changes.
 */
function resultTextOf(res: { content?: unknown; details?: { diff?: unknown; patch?: unknown } } | undefined): string {
  if (!res) return "";
  const text = textOf(res.content);
  const patch = res.details?.patch;
  const diff = res.details?.diff;
  if (typeof patch === "string" && patch.trim() && !isDiffish(text)) return patch;
  if (typeof diff === "string" && diff.trim() && !isDiffish(text)) return diff;
  return text;
}

/** Character count of a pi message content (empty content ⇒ nothing produced). */
/** The visible text of one of OUR chat bubbles (not a raw pi content block). */
function bubbleText(message: ChatMessage): string {
  return message.blocks.map((block) => (block.kind === "text" ? block.text : "")).join("");
}

function contentLengthOf(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const raw of content) {
    const b = raw as { type?: string; text?: string; thinking?: string; name?: string };
    n += (b.text ?? b.thinking ?? "").length;
    // A tool call IS produced output: the turn did something before it died.
    if (b.type === "toolCall") n += 1;
  }
  return n;
}

/** Convert a pi AgentMessage content array into ChatBlocks (assistant side). */
function blocksFromContent(content: unknown): ChatBlock[] {
  if (typeof content === "string") {
    return [{ kind: "text", contentIndex: 0, text: content, done: true }];
  }
  if (!Array.isArray(content)) return [];
  const blocks: ChatBlock[] = [];
  content.forEach((raw, i) => {
    const b = raw as { type?: string; text?: string; thinking?: string; name?: string; id?: string; arguments?: unknown };
    if (b.type === "text") {
      blocks.push({ kind: "text", contentIndex: i, text: b.text ?? "", done: true });
    } else if (b.type === "thinking") {
      blocks.push({ kind: "thinking", contentIndex: i, text: b.thinking ?? "", done: true });
    } else if (b.type === "toolCall") {
      blocks.push({
        kind: "tool",
        contentIndex: i,
        toolCallId: b.id,
        name: b.name,
        argsText: b.arguments ? JSON.stringify(b.arguments, null, 2) : "",
        status: "done",
        // Historical tool calls are complete; without a toolResult they show
        // as finished with no output rather than an endless running pulse.
        resultDone: true,
      });
    }
  });
  return blocks;
}

interface ToolResultLike {
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  content?: unknown;
  details?: { diff?: unknown };
}

/** Attach historical toolResult messages to their toolCall blocks. */
function attachToolResults(messages: ChatMessage[], toolResults: ToolResultLike[]): void {
  for (const tr of toolResults) {
    if (!tr.toolCallId) continue;
    for (let i = messages.length - 1; i >= 0; i--) {
      const target = messages[i]!.blocks.find((b) => b.kind === "tool" && b.toolCallId === tr.toolCallId);
      if (target && target.kind === "tool") {
        target.resultText = resultTextOf(tr);
        target.isError = tr.isError;
        target.resultDone = true;
        target.status = "done";
        break;
      }
    }
  }
}

function messageOf(raw: unknown): { id?: string; role?: string; content?: unknown; summary?: unknown; tokensBefore?: number; customType?: unknown; display?: unknown; details?: unknown } | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as { id?: string; role?: string; content?: unknown; summary?: unknown; tokensBefore?: number; customType?: unknown; display?: unknown; details?: unknown };
  return m;
}

/**
 * 压缩事件的留痕（渲染层 → 主进程日志）。压缩是「上下文守卫」「pi 自己的阈值」与
 * 「用户手动 /compact」三条路共用的动作，却只有手动那条会留下 `[rpc-send] compact`
 * —— 另外两条今天完全不可见。诊断绝不影响会话，所以失败一律吞掉（单测里没有 window）。
 */
function logCompaction(line: string): void {
  try {
    window.api.debug.log(`[compaction] ${line}`, "info");
  } catch {
    /* 没有 window（单测）或 preload 缺失：诊断不是会话的一部分 */
  }
}

/** 我们自己发出的 /compact 请求多久之内算数（见 manualCompactPendingAt）。 */
const MANUAL_COMPACT_TTL_MS = 15_000;

/**
 * pi 说的这两句话不是失败，而是「没东西可总结」：
 *   - `Nothing to compact (session too small)`：会话投影 < keepRecentTokens（切点落在开头）；
 *   - `Already compacted`：上一次压缩之后没有新内容。
 * 返回给用户看的中文说明，不是错误就是 `undefined`。
 */
function emptyCompactionReason(errorMessage: unknown): string | undefined {
  if (typeof errorMessage !== "string") return undefined;
  if (/Already compacted/i.test(errorMessage)) return "刚刚压缩过，之后没有新内容";
  if (/Nothing to compact/i.test(errorMessage)) return "可摘的早期对话还没超过 keepRecentTokens";
  return undefined;
}

/** 诊断留痕（[stop-btn]）：「agent 在回复但停止按钮消失」的排查日志。
 *  按钮 = isStreaming 的纯渲染，所以每个写点/异常点都要留一条：
 *  settled 时若还有 streaming 气泡（message_end 未落地或被丢弃），气泡会永远「在动」
 *  而按钮已消失 —— 这是「消息在动但没有按钮」最可能的机制。 */
function logStopBtn(line: string): void {
  try {
    window.api.debug.log(`[stop-btn] ${line}`, "info");
  } catch {
    /* 没有 window（单测）：诊断不影响会话 */
  }
}

export const useChatStore = create<ChatStore>()((set, get) => ({
  states: {},

  ensure: (tabId) => {
    if (!get().states[tabId]) {
      set((s) => ({ states: { ...s.states, [tabId]: emptyState() } }));
    }
  },

  clear: (tabId) => {
    // A closed/switched session must never receive a stale rAF-batched delta.
    pendingStreamEvents.delete(tabId);
    clearDeferredPrompt(tabId);
    clearPromptAckTimer(tabId);
    clearPromptRefusal(tabId);
    set((s) => {
      const states = { ...s.states };
      delete states[tabId];
      return { states };
    });
  },

  retainTabs: (liveTabIds) => {
    // Cheap no-op in the common case (nothing closed) so the subscription
    // does not re-render every chat on each tab-list update.
    const dropped = Object.keys(get().states).filter((id) => !liveTabIds.has(id));
    if (dropped.length === 0) return;
    for (const id of dropped) {
      const st = get().states[id];
      logStopBtn(`retainTabs DROPPED tab=${id} wasStreaming=${st?.isStreaming ?? "-"} msgs=${st?.messages.length ?? 0}`);
      pendingStreamEvents.delete(id);
      clearDeferredPrompt(id);
      clearPromptAckTimer(id);
      clearPromptRefusal(id);
    }
    set((s) => {
      const states = { ...s.states };
      for (const id of dropped) delete states[id];
      return { states };
    });
  },

  markExited: (tabId, { code, stderr }) => {
    get().ensure(tabId);
    logStopBtn(`exited tab=${tabId} code=${code} wasStreaming=${get().states[tabId]?.isStreaming ?? "-"}`);
    const detail = pickExitErrorLine(stderr);
    const banner = exitBannerText(code, detail);
    set((s) => ({
      states: {
        ...s.states,
        [tabId]: {
          ...s.states[tabId]!,
          isStreaming: false,
          exited: true,
          // Kept separately from lastError so the exit banner can say WHY
          // (a dropped SSH flow reads very differently from a crashed pi).
          exitDetail: detail ?? undefined,
          // Same classification as the exited bar: an app-killed transport must
          // not be reported as pi crashing here either.
          lastError: banner.kind === "connection"
            ? `与服务器的连接已断开${banner.detail ? `：${banner.detail}` : ""}`
            : code === 0
              ? `pi 进程已退出 (code 0)`
              : `pi 进程已退出 (code ${code})${banner.detail ? `：${banner.detail}` : ""}`,
          exitCode: code,
          turn: { phase: "exited", lastActivityAt: Date.now(), detail: `进程退出（code ${code}）${detail ? ` · ${detail}` : ""}` },
        },
      },
    }));
  },

  setSessionModel: (tabId, model) => {
    const st = get().states[tabId];
    if (!st) return;
    // 已经有值（state_ready 先到了，或用户刚切过模型）→ 不动。文件给的是「上次运行时」，
    // 它只配填空，不配纠正。
    if (st.modelId || st.modelProvider) return;
    set((s) => {
      const cur = s.states[tabId];
      if (!cur || cur.modelId || cur.modelProvider) return {};
      return {
        states: {
          ...s.states,
          [tabId]: {
            ...cur,
            modelProvider: model.provider,
            modelId: model.modelId,
            // 名字留空：芯片按 id 显示（`modelLabel` 认 id 优先），tooltip 里有 provider/id。
            modelName: model.modelId,
          },
        },
      };
    });
  },
  patchSessionState: (tabId, patch) => {
    const st = get().states[tabId];
    if (!st) return;
    get().applyEvent(tabId, {
      type: "state_ready",
      // 未携带 model/thinkingLevel 时携带当前值：state_ready 对缺席字段的态度是
      // 「清空」，不带就等于抹掉用户正在看的模型/档位。
      model:
        patch.model !== undefined
          ? patch.model
          : st.modelId
            ? { id: st.modelId, name: st.modelName, provider: st.modelProvider }
            : null,
      sessionName: st.sessionName ?? null,
      thinkingLevel: patch.thinkingLevel !== undefined ? patch.thinkingLevel : (st.thinkingLevel ?? null),
      // 模式字段只在补丁明说时才写：applyEvent 对缺席的处理本来就是「沿用」，
      // false 是合法值（自动压缩可以关），不能用真值判断吞掉。
      ...(patch.steeringMode !== undefined ? { steeringMode: patch.steeringMode } : {}),
      ...(patch.followUpMode !== undefined ? { followUpMode: patch.followUpMode } : {}),
      ...(patch.autoCompactionEnabled !== undefined ? { autoCompactionEnabled: patch.autoCompactionEnabled } : {}),
    });
  },
  clearLastError: (tabId) =>
    set((s) => {
      const cur = s.states[tabId];
      if (!cur?.lastError) return {};
      return { states: { ...s.states, [tabId]: { ...cur, lastError: undefined } } };
    }),
  initMessages: (tabId, messages, tailOf, opts) => {
    get().ensure(tabId);
    // A tail snapshot keeps the history the user is already looking at: the
    // transcript before it is untouched (same identities → same mounted rows).
    const keepCount = tailOf ? Math.max(0, tailOf.total - messages.length) : 0;
    const previous = tailOf ? get().states[tabId]?.messages ?? [] : [];
    const chatMessages: ChatMessage[] = [];
    const toolResults: ToolResultLike[] = [];
    for (const raw of messages) {
      const m = messageOf(raw);
      if (!m) continue;
      // A compaction summary is a context artifact, never a bubble the user or
      // the model wrote: pi inlines it as a user message in the live context
      // (`get_messages` on a local tab) and as a `compactionSummary` message on
      // the file path. Rendering the first as a user bubble and DROPPING the
      // second are both wrong for the same reason (see shared/transcript.ts).
      // A branch summary (created when you navigate the session tree with
      // 「自动摘要」/自定义提示词) is the same kind of CONTEXT artifact — pi
      // projects it as role:"branchSummary" (shared/transcript.ts) and both
      // history paths carry it (get_messages on a local tab, the file path on
      // remote/WSL). It used to be DROPPED here, so "generate a summary"
      // navigation never showed anything in the transcript.
      const branchSummary =
        m.role === "branchSummary" && typeof m.summary === "string" && m.summary.trim().length > 0 ? m.summary : undefined;
      const summary =
        branchSummary !== undefined
          ? branchSummary
          : m.role === "compactionSummary"
            ? compactionSummaryOf(m.role, typeof m.summary === "string" ? m.summary : "")
            : m.role === "user"
              ? compactionSummaryOf(m.role, textOf(m.content))
              : undefined;
      if (summary !== undefined) {
        chatMessages.push({
          id: m.id ?? `hist-${chatMessages.length}`,
          role: "summary",
          status: "done",
          blocks: [{ kind: "text", contentIndex: 0, text: summary, done: true }],
          tokensBefore: typeof m.tokensBefore === "number" ? m.tokensBefore : undefined,
          summaryKind: branchSummary !== undefined ? "branch" : undefined,
        });
        continue;
      }
      if (m.role === "user") {
        const text = collapseFileAttachments(textOf(m.content));
        // 终端对 `<skill name="…">…</skill>` 形态的 user 消息显示折叠的 skill
        // 块（parseSkillBlock，agent-session.js:63）而不是整段 XML。发送时输入框
        // 里只有短命令，重开后若还显示完整 XML 就是同一条内容两种样子。
        const skillBlock = parseSkillBlockView(textOf(m.content));
        if (skillBlock) {
          chatMessages.push({
            id: m.id ?? `hist-${chatMessages.length}`,
            role: "skillBlock",
            status: "done",
            blocks: [],
            skillBlock,
          });
          continue;
        }
        chatMessages.push({
          id: m.id ?? `hist-${chatMessages.length}`,
          role: "user",
          status: "done",
          blocks: [{ kind: "text", contentIndex: 0, text, done: true }],
        });
      } else if (m.role === "assistant") {
        const raw = m as { errorMessage?: string; stopReason?: string };
        // Reopening a session must not resurrect an abort as a model error: the
        // persisted pair is `stopReason: "error"` + "This operation was aborted"
        // (see shared/abort-message.ts). `historical: true`：历史里没有时间戳可依，
        // 所以那条只能给**中性**判定 —— 既不甩给模型，也不声称是用户按的。
        const interruptedSource = cancellationSource({
          stopReason: raw.stopReason,
          errorMessage: raw.errorMessage,
          contentLength: contentLengthOf(m.content),
          historical: true,
        });
        const cancelled = interruptedSource !== null;
        const error = cancelled ? undefined : raw.errorMessage || raw.stopReason === "error" ? (raw.errorMessage ?? "模型返回错误") : undefined;
        chatMessages.push({
          id: m.id ?? `hist-${chatMessages.length}`,
          role: "assistant",
          status: "done",
          blocks: blocksFromContent(m.content),
          error,
          interrupted: cancelled || undefined,
          interruptedBy: interruptedSource ?? undefined,
        });
      } else if (m.role === "toolResult") {
        toolResults.push(m as ToolResultLike);
      } else if (m.role === "bashExecution") {
        // 终端的 `!命令` 行（BashExecutionComponent）：折叠卡，命令 + 退出码 +
        // 输出预览。pi 以 message entry 持久化（agent-session.js recordBashResult），
        // 聊天页此前整类丢弃 —— 切回聊天视图后命令记录凭空消失。
        const bash = projectBashExecution((m as unknown as Record<string, unknown>) ?? {});
        if (bash) {
          chatMessages.push({
            id: m.id ?? `hist-${chatMessages.length}`,
            role: "bash",
            status: "done",
            blocks: [],
            bash,
          });
        }
      } else if (m.role === "custom") {
        // pi-subagents 的回执/请求/告警（终端里的 `[subagent] …` 块）。门槛与
        // pi 的交互模式一致：display 为真才进聊天（interactive-mode.js:2841）。
        // 不认识的 customType 投影返回 null，保持「不显示」的现状。
        if (!m.display) continue;
        const notice = projectSubagentNotice(
          typeof m.customType === "string" ? m.customType : undefined,
          m.content,
          m.details,
        );
        if (notice) {
          chatMessages.push({
            id: m.id ?? `hist-${chatMessages.length}`,
            role: "notice",
            status: "done",
            blocks: [],
            notice,
          });
        }
      }
    }
    attachToolResults(chatMessages, toolResults);
    // 缝合去重：尾部快照（压缩后重建 / 文件 tail）的末尾与旧列表重叠（同一条消息、
    // 同一个 pi id）。不去重的话压缩重建会出现整段重复行。同 id 的旧行让位
    // （快照在后：它的 blocks/status 是权威）。
    const snapshotIds = new Set(chatMessages.map((m) => m.id).filter(Boolean));
    // 压缩后重建（afterCompaction）：保留**全部**旧行，只靠去重剔除快照覆盖的部分。
    // 不能用下面的 keepCount 算术 —— 它把摘要行与压缩后新增行也算成「快照已覆盖的
    // 旧行」，kept 窗口会少算恰好那么多条，最后几条压缩前消息会被丢掉
    // （off-by-summary）。快照里没有而旧列表里有的 = 被压缩掉的历史，正是要保的。
    const keepAll = opts?.afterCompaction && tailOf ? previous.length : 0;
    const kept = keepAll > 0 ? previous.slice(0, keepAll).filter((m) => !snapshotIds.has(m.id)) : keepCount > 0 ? previous.slice(0, keepCount).filter((m) => !snapshotIds.has(m.id)) : [];
    const merged = kept.length > 0 ? [...kept, ...chatMessages] : chatMessages;
    set((s) => ({
      states: {
        ...s.states,
        [tabId]: {
          ...s.states[tabId]!,
          messages: merged,
          booted: true,
          historyLoaded: true,
          historyTotal: Math.max(tailOf?.total ?? 0, merged.length),
          // 会话真实条数：`tailOf.total` 是 main 报的上下文长度（窗口没闭合时就是 pi 的
          // messageCount），缝合可能让手上条数更多（压缩后重建 / 尾部刷新保留了旧行），
          // 取大者才是「这条会话说得出多少条」。
          // The 「压缩完成」 notice is TRANSIENT: it exists only until a fresh
          // snapshot arrives (mount / switch back from the terminal view / `/new`
          // / fork / navigation). From then on the snapshot is authoritative —
          // a compaction still in effect shows up as its own 上下文摘要 row, and
          // one the user navigated away from (or `/new` dropped) must NOT keep
          // claiming the context was compacted.
          // EXCEPTION: the post-compaction silent rebuild is not a "fresh look":
          // it is the same reading session stitching the pre-compaction history
          // in front of the snapshot. Killing the notice 2.5s after it appeared
          // (by the rebuild it scheduled) read as the notice flashing — keep it.
          lastCompactionSummary: opts?.afterCompaction ? s.states[tabId]?.lastCompactionSummary : undefined,
          // A history reload must not clear live output that arrived after
          // the request was sent. The ChatView request generation decides
          // whether this snapshot is still current before calling here.
          isStreaming: s.states[tabId]!.isStreaming,
        },
      },
    }));
  },

  markHistoryLoading: (tabId) => {
    get().ensure(tabId);
    set((s) => ({
      states: { ...s.states, [tabId]: { ...s.states[tabId]!, historyLoaded: false } },
    }));
  },

  applyEvent: (tabId, rawEvent) => {
    const streamKey = streamEventKey(rawEvent);
    if (streamKey && !releasedStreamEvents.has(rawEvent)) {
      queueStreamEvent(tabId, streamKey, rawEvent);
      return;
    }
    if (releasedStreamEvents.has(rawEvent)) releasedStreamEvents.delete(rawEvent);
    // 线协议解码只在这里发生一次（shared/pi-events.ts）：未知帧返回 null，
    // 与「switch 落空」等价；已知帧的字段类型从此由判别联合给出，下面每个
    // `if (type === "…")` 都会把它窄化成对应变体。
    const event = decodePiEvent(rawEvent);
    if (!event) return;
    // **块内终结事件也是排序屏障**（2026-12-05 用户报告「运行命令上方整段文字
    // 重复、命令结束后又恢复」的根因）：queued 的 text_delta 与同帧到达的
    // text_end 全文竞速 —— text_end 先落地（t.text = 全文），rAF flush 再把
    // 队列里的 delta 追加到**已经完整的文本尾部**，同一段话就在屏上出现两遍；
    // 直到 message_end 用权威快照覆盖才“恢复正确”。OpenAI-completions 的
    // text_end/toolcall_end 在 provider 流结束时才发，恰好和最后一帧 delta
    // 挤在同一窗口；远程链路的 IPC 抖动把这个窗口拉长到肉眼可见。先 flush
    // 再应用终结事件，线上顺序就与真实顺序一致：delta 先追加、终结事件用
    // 全文覆盖 —— 追加的那份永远被权威文本吃掉，不再露出。
    if (event.type === "message_update") {
      const sub = event.assistantMessageEvent?.type;
      if (
        sub === "text_start" || sub === "text_end" ||
        sub === "thinking_start" || sub === "thinking_end" ||
        sub === "toolcall_start" || sub === "toolcall_end"
      ) {
        flushQueuedStreamEvents(tabId);
      }
    }
    // Authoritative/lifecycle events are ordering barriers. Commit every
    // preceding visual delta before they replace a final snapshot, finish a
    // tool, advance to another assistant message, or settle the agent.
    if (
      event.type === "message_end" ||
      event.type === "agent_settled" ||
      event.type === "tool_execution_end" ||
      (event.type === "message_start" && (event.message as { role?: string } | undefined)?.role === "assistant")
    ) {
      flushQueuedStreamEvents(tabId);
    }
    get().ensure(tabId);
    const st = get().states[tabId]!;
    const type = event.type;

    const patch = (p: Partial<ChatTabState>) =>
      set((s) => ({ states: { ...s.states, [tabId]: { ...s.states[tabId]!, ...p } } }));

    const patchMessages = (fn: (msgs: ChatMessage[]) => ChatMessage[]) =>
      set((s) => ({
        states: { ...s.states, [tabId]: { ...s.states[tabId]!, messages: fn(s.states[tabId]!.messages) } },
      }));

    if (type === "rpc_reconnecting") {
      // Main lost the SSH transport and is re-opening the SAME tab: pi is gone,
      // so whatever turn was running is over — say that instead of leaving
      // "正在回复…" spinning on a pane nothing will ever answer.
      logStopBtn(`rpc_reconnecting tab=${tabId} wasStreaming=${st.isStreaming}`);
      // decodePiEvent 已经把「类型不对」的字段丢掉，这里只剩「缺省值」。
      const attempt = event.attempt ?? 1;
      const maxAttempts = event.maxAttempts ?? 5;
      const seconds = Math.max(1, Math.round((event.delayMs ?? 0) / 1000));
      const cause = typeof event.detail === "string" && event.detail.trim() ? `（${event.detail.trim().slice(0, 80)}）` : "";
      // A stale-bundle reseat (shared/stale-pi.ts) is not a dropped connection:
      // the server is fine, the old pi process is just out of date.
      const upgrade = event.reason === "upgrade";
      patch({
        isStreaming: false,
        lastError: undefined,
        // The transcript on screen is from before the drop, but the session file
        // on the server is canonical (pi may have flushed more of the dead turn
        // than we saw). Force the next state_ready — the reconnected pi's own
        // boot frame — to re-read it.
        historyLoaded: false,
        turn: {
          phase: "reconnecting",
          lastActivityAt: Date.now(),
          detail: upgrade
            ? `远程 pi 已在磁盘上更新，正在用新版本重开此会话（第 ${attempt}/${maxAttempts} 次，${seconds}s 后）`
            : `与服务器的连接已断开${cause}，正在自动重连（第 ${attempt}/${maxAttempts} 次，${seconds}s 后）`,
        },
      });
      return;
    }
    if (type === "app_phase") {
      const phase = event.phase;
      if (phase === "connecting" || phase === "starting" || phase === "ready") {
        patch({ bootStage: phase });
      }
      return;
    }
    if (type === "state_ready") {
      const model = (event.model ?? null) as { name?: string; id?: string; provider?: string } | null;
      patch({
        modelName: model?.name ?? model?.id,
        modelId: model?.id,
        modelProvider: model?.provider,
        thinkingLevel: (event.thinkingLevel as string | null | undefined) ?? undefined,
        // 乐观更新（切档位）不带这个字段 → 沿用上一次的判定。
        thinkingSelectable: (event.thinkingSelectable as boolean | undefined) ?? st.thinkingSelectable,
        sessionName: (event.sessionName as string | null) ?? undefined,
        steeringMode: (event.steeringMode as string | undefined) ?? st.steeringMode,
        followUpMode: (event.followUpMode as string | undefined) ?? st.followUpMode,
        autoCompactionEnabled: (event.autoCompactionEnabled as boolean | undefined) ?? st.autoCompactionEnabled,
        booted: true,
        bootStage: "ready",
        // A pending prompt (written, not yet answered by pi) is in-flight
        // work even though isStreaming is still false: a stray get_state —
        // the settings refresh, the liveness probe — must not paint it as
        // "已就绪" and hide that the message is still unanswered.
        turn: st.isStreaming || pendingTurnPhases.has(st.turn.phase) ? st.turn : { phase: "ready", lastActivityAt: Date.now() },
      });
      return;
    }
    if (type === "agent_start") {
      flushDeferredPrompt(tabId);
      logStopBtn(`agent_start tab=${tabId}`);
      patch({
        isStreaming: true,
        lastError: undefined,
        // NOTE: `turnFailureId` is intentionally NOT cleared here. pi restarts the
        // agent for every retry attempt, so `agent_start` also fires between the
        // failed attempt and the successful one — clearing here would throw away
        // the withdrawal the retry is about to earn (see sendPrompt, which is the
        // honest "new turn" boundary).
        // A fresh turn is running: whatever the previous abort was, it is over.
        abortResolved: true,
        turnCancelled: false,
        liveAssistantId: undefined,
        turn: { phase: "thinking", startedAt: Date.now(), lastActivityAt: Date.now() },
      });
      return;
    }
    if (type === "agent_settled") {
      // A settle can belong to the turn the user just rejected, while the next
      // message is still queued or still waiting for pi's verdict. Painting a
      // terminal label ("✓ Agent 已完成" / "■ 已停止") over a message that has not
      // been answered yet is the lie that made "模型不回复" look like a normal end.
      const awaitingSend = deferredPrompts.has(tabId) || st.pendingPromptId !== undefined;
      {
        const live = st.messages.filter((m) => m.role === "assistant" && m.status === "streaming").length;
        logStopBtn(`settled tab=${tabId} liveStreamingMsgs=${live} liveId=${st.liveAssistantId ?? "-"} turn=${st.turn.phase} awaitingSend=${awaitingSend}`);
      }
      patch({
        isStreaming: false,
        retryInfo: null,
        compacting: false,
        steeringQueue: [],
        followUpQueue: [],
        pendingUserText: awaitingSend ? st.pendingUserText : undefined,
        abortResolved: true,
        liveAssistantId: undefined,
        turn: awaitingSend
          ? pendingTurnPhases.has(st.turn.phase)
            ? st.turn
            : { phase: "queued" as const, lastActivityAt: Date.now(), detail: "上一轮已结束，消息待发送" }
          : st.turnCancelled
            ? { phase: "cancelled" as const, lastActivityAt: Date.now(), detail: "已停止" }
            : st.lastError || st.turn.phase === "failed"
              ? { phase: "failed", lastActivityAt: Date.now(), detail: st.turn.detail ?? st.lastError }
              : { phase: "completed", completedAt: Date.now(), lastActivityAt: Date.now() },
      });
      flushDeferredPrompt(tabId);
      // Settled with our prompt still unacknowledged and no deferral waiting:
      // give pi a moment, then admit the message was dropped rather than showing
      // "等待" forever (the "停止后发消息，模型不回复" report).
      if (!deferredPrompts.has(tabId) && st.pendingPromptId !== undefined) armPromptAckDeadline(tabId);
      return;
    }
    if (type === "queue_update") {
      const steering = Array.isArray(event.steering) ? (event.steering as string[]) : st.steeringQueue ?? [];
      const followUp = Array.isArray(event.followUp) ? (event.followUp as string[]) : st.followUpQueue ?? [];
      patch({
        steeringQueue: steering,
        followUpQueue: followUp,
        // A queue is secondary information: don't hide visible output/tool
        // activity behind a generic "queued" status.
        turn: !st.isStreaming && (steering.length || followUp.length)
          ? { phase: "queued", lastActivityAt: Date.now(), detail: `已排队 ${steering.length + followUp.length} 条消息` }
          : st.turn,
      });
      return;
    }
    if (type === "auto_retry_start") {
      const attempt = event.attempt as number | undefined;
      const maxAttempts = event.maxAttempts as number | undefined;
      const errorMessage = (event.errorMessage as string | undefined) ?? "Unknown error";
      patch({
        retryInfo:
          attempt !== undefined && maxAttempts !== undefined
            ? { attempt, maxAttempts, errorMessage }
            : null,
        // Not a final error yet — pi is retrying with backoff.
        lastError: undefined,
        turn: { phase: "retrying", lastActivityAt: Date.now(), detail: `第 ${attempt ?? "?"}/${maxAttempts ?? "?"} 次重试` },
      });
      return;
    }
    if (type === "auto_retry_end") {
      // success=false after exhausting retries: surface the final error.
      // "Retry cancelled" is the user aborting — keep the banner silent.
      const finalError = event.finalError;
      const cancelled = finalError === "Retry cancelled";
      if (!cancelled && event.success === false) reportTurnFailure(tabId, finalError);
      // 重试成功 = 这一轮其实答完了：把重试前那条「本轮没有完成」撤掉。留下它等于
      // 用一次**已被 pi 自己救回来**的失败去回答「刚才为什么失败」，而用户看到的
      // 是一次正常完成的回合（2026-10-19 的 `Request timed out.`）。
      // 只撤成功的那种：耗尽重试的（success:false）必须留着。
      const recovered = !cancelled && event.success === true ? st.turnFailureId : undefined;
      if (recovered) useFailureStore.getState().dismiss(recovered);
      patch({
        retryInfo: null,
        lastError: !cancelled && event.success === false && finalError ? finalError : undefined,
        turnFailureId: undefined,
      });
      return;
    }
    if (type === "compaction_start") {
      // pi 对「用户 /compact」与「扩展调 ctx.compact()」用的是**同一个入口**
      // （`session.compact()` → `reason: "manual"`），所以只有我们自己记下的
      // `manualCompactPendingAt` 才能区分二者。过期（>15s）就不认，否则一次没跑起来的
      // /compact 会把之后守卫的自动压缩标成手动。
      const fromApp =
        st.manualCompactPendingAt !== undefined && Date.now() - st.manualCompactPendingAt < MANUAL_COMPACT_TTL_MS;
      const reason =
        event.reason === "manual"
          ? fromApp
            ? "手动"
            : "自动（上下文守卫）"
          : event.reason === "overflow"
            ? "上下文溢出"
            : "接近上限";
      // 留痕：界面能看到「压缩完成」，但看不到**谁触发**、before/after 多少、窗口信念是多少。
      // 少了这行，事后只能去翻会话文件反推（2026-10-13 就是这么干的）。
      logCompaction(`start tab=${tabId} reason=${String(event.reason ?? "?")} note=${reason} contextTokens=${st.contextTokens ?? "?"}`);
      const tokens = st.contextTokens;
      patch({
        compacting: true,
        manualCompactPendingAt: undefined,
        lastError: undefined,
        compactionStartedAt: Date.now(),
        compactionNote: `${reason}触发${typeof tokens === "number" && tokens > 0 ? `，上下文约 ${Math.round(tokens / 1000)}k tokens` : ""}：pi 正在调用模型把早期对话总结成摘要`,
        turn: { phase: "compacting", lastActivityAt: Date.now(), detail: "正在压缩上下文" },
      });
      return;
    }
    if (type === "summarization_retry_scheduled") {
      const { attempt, maxAttempts, delayMs } = event;
      patch({
        compactionNote: `摘要生成失败，正在重试（第 ${attempt ?? "?"}/${maxAttempts ?? "?"} 次${delayMs ? `，${Math.round(delayMs / 1000)}s 后` : ""}）：${String(event.errorMessage ?? "").slice(0, 120)}`,
        turn: st.turn.phase === "compacting" ? { phase: "compacting", lastActivityAt: Date.now(), detail: "压缩重试中" } : st.turn,
      });
      return;
    }
    if (type === "summarization_retry_finished") {
      patch({ compactionNote: st.turn.phase === "compacting" ? "正在继续生成摘要（重试成功）" : st.compactionNote });
      return;
    }
    if (type === "compaction_end") {
      const result = event.result as
        | { tokensBefore?: number; estimatedTokensAfter?: number; summary?: string }
        | null
        | undefined;
      // 「空的压缩」不是故障：pi 在会话投影本来就没什么可摘时直接回
      // `Nothing to compact (session too small)`（紧接着一次压缩就会是
      // `Already compacted`）。它是 no-op，不该弹成红字「模型错误」；
      // 2026-10-16 那次 IT 就是被守卫的**假**触发推到这里的。
      const skipped = emptyCompactionReason(event.errorMessage);
      const failed = !!(!skipped && event.errorMessage && !event.aborted);
      const aborted = !!event.aborted;
      const reason = event.reason === "manual" || event.reason === "threshold" || event.reason === "overflow" ? event.reason : undefined;
      logCompaction(
        `end tab=${tabId} reason=${reason ?? "?"} before=${result?.tokensBefore ?? "?"} after=${result?.estimatedTokensAfter ?? "?"} failed=${failed} aborted=${aborted}${skipped ? ` skipped=${skipped}` : ""}${event.errorMessage ? ` error=${String(event.errorMessage).slice(0, 80)}` : ""}`,
      );
      patch({
        compacting: false,
        compactionNote: undefined,
        compactionStartedAt: undefined,
        lastCompactionSummary:
          skipped
            ? { before: st.contextTokens ?? 0, after: null, reason, skipped, at: Date.now() }
            : !failed && result && typeof result.tokensBefore === "number"
              ? {
                  before: result.tokensBefore,
                  after: result.estimatedTokensAfter ?? null,
                  summary: typeof result.summary === "string" && result.summary.length > 0 ? result.summary : undefined,
                  reason,
                  at: Date.now(),
                }
              : st.lastCompactionSummary,
        // Failed compaction is the terminal state for this turn.
        lastError: failed ? (event.errorMessage as string) : undefined,
        abortResolved: aborted ? true : st.abortResolved,
        turn: failed
          ? { phase: "failed", lastActivityAt: Date.now(), detail: event.errorMessage as string }
          : aborted
            // The user's 停止 landed on the compaction. Nothing will settle
            // afterwards (no agent run), and `abortOutstanding` gates the NEXT
            // prompt into `deferredPrompts` until a settle arrives — so the abort
            // has to be closed HERE, or the message typed right after cancelling a
            // compaction waits for a settle that can never come.
            ? { phase: "cancelled", lastActivityAt: Date.now(), detail: "已取消压缩" }
            : skipped
              // pi 拒绝了这次压缩：什么都没发生，回合正常收束（不是 failed），
              // 也不走 isStreaming 分支 —— 它根本不是一次 agent 运行。
              ? { phase: "completed", completedAt: Date.now(), lastActivityAt: Date.now(), detail: "上下文无需压缩" }
              : st.isStreaming
              // Auto-compaction happens INSIDE a live run (overflow) and the agent
              // continues right after it: the turn is still pi's, so a terminal
              // phase here would flash 「✓ Agent 已完成」 mid-turn.
              ? { phase: "thinking", lastActivityAt: Date.now(), detail: "摘要已生成，继续本轮" }
              // `/compact` is not an agent run — no agent_settled follows to move
              // the phase, and `state_ready` preserves pending phases (compacting
              // is one), so compaction_end is the ONLY exit. Leaving `st.turn`
              // here is what left the status bar spinning 「正在压缩上下文…」 after
              // the compaction had already finished.
              : { phase: "completed", completedAt: Date.now(), lastActivityAt: Date.now(), detail: "上下文已压缩" },
      });
      return;
    }
    if (type === "response") {
      // pi's verdict on a prompt command. Its response frame is emitted the
      // moment preflight passes (pi rpc-mode.js `case "prompt"` →
      // preflightResult), i.e. BEFORE agent_start / any message event — so it
      // is the only signal that separates "pi is thinking" from "pi never took
      // this message". Ignoring it is what left the UI on "已发送，等待 Pi 开始
      // 处理…" forever when pi refused (no API key / already processing /
      // compaction in flight) or when the response never came at all.
      if (event.command !== "prompt") return;
      const respId = typeof event.id === "string" ? event.id : undefined;
      // Only the composer's own turn is tracked here: main injects other
      // prompts (model-sync) that must not touch the visible turn.
      if (!st.pendingPromptId || respId !== st.pendingPromptId) return;
      if (event.success === false) {
        const reason = typeof event.error === "string" && event.error ? event.error : "Pi 拒绝了这条消息";
        clearPromptAckTimer(tabId);
        retryRefusedPrompt(tabId, reason);
        return;
      }
      clearPromptAckTimer(tabId);
      clearPromptRefusal(tabId);
      patch({
        pendingPromptId: undefined,
        restoreInput: undefined,
        // A steer ack only means "queued into the running turn" — that turn's
        // phase (streaming/tool) is still the truth, so leave it alone.
        turn: st.isStreaming
          ? st.turn
          : { phase: "accepted", startedAt: st.turn.startedAt ?? Date.now(), lastActivityAt: Date.now() },
      });
      return;
    }
    if (type === "message_start") {
      const m = messageOf(event.message);
      if (!m) return;
      if (m.role === "bashExecution") {
        // `!命令` 的实时回显（recordBashResult 在流式中会入队，agent_end 后
        // flush 成 message entry —— 这里直接按终态渲染，输出不再逐字更新）。
        const bash = projectBashExecution((m as unknown as Record<string, unknown>) ?? {});
        if (!bash) return;
        patchMessages((msgs) => [...msgs, { id: m.id ?? `bash-${localSeq++}`, role: "bash", status: "done" as const, blocks: [], bash }]);
        return;
      }
      if (m.role === "custom") {
        // pi-subagents 的完成回执/supervisor 请求/watchdog 告警。pi 在空闲时把
        // custom 消息以 message_start+message_end 成对发出（agent-session.js
        // _appendCustomMessage），门槛同样是 display 为真。
        if (!m.display) return;
        const notice = projectSubagentNotice(
          typeof m.customType === "string" ? m.customType : undefined,
          m.content,
          m.details,
        );
        if (!notice) return;
        patchMessages((msgs) => [...msgs, { id: m.id ?? `notice-${localSeq++}`, role: "notice", status: "done" as const, blocks: [], notice }]);
        return;
      }
      if (m.role === "user") {
        // The optimistic bubble already shows the authored @path form. When
        // pi echoes the full expanded prompt back, keep the display version
        // instead of letting the file contents leak into the transcript.
        // The echo's OWN text is the only key that can tell two outstanding
        // prompts apart: `pendingUserText` always describes the newest one, so
        // matching on it swapped the two bubbles.
        const echoText = collapseFileAttachments(textOf(m.content));
        const pendingDisplay = st.pendingUserText && st.pendingUserText.trim() ? st.pendingUserText : echoText;
        patchMessages((msgs) => {
          // Replace the optimistic bubble with the real entry — WHEREVER it is,
          // matched by ITS OWN text first. Requiring it to be the last message was
          // half of the duplicated prompt: an abort's fallout can be inserted
          // before it, and pi's echo was then appended as a second copy.
          let optimistic = -1;
          let fallback = -1;
          for (let i = msgs.length - 1; i >= 0; i -= 1) {
            const x = msgs[i]!;
            if (x.role !== "user" || !x.id.startsWith("local-")) continue;
            if (fallback < 0) fallback = i;
            if (bubbleText(x) === echoText) {
              optimistic = i;
              break;
            }
          }
          if (optimistic < 0) optimistic = fallback;
          const source = optimistic >= 0 ? msgs[optimistic] : undefined;
          const real: ChatMessage = {
            id: m.id ?? (source ? source.id : `msg-${localSeq++}`),
            role: "user",
            status: "done",
            // WHICH text to show:
            //  - no bubble to inherit from → the pending display text (or the echo);
            //  - a bubble we authored most recently (its text IS pendingUserText) →
            //    the display-safe form, so an @mention's expanded file contents
            //    never leak into the transcript;
            //  - an earlier outstanding bubble → keep ITS text (the two-prompt case);
            //  - a foreign/unknown bubble (no pending prompt at all) → pi's echo is
            //    authoritative.
            blocks: [
              {
                kind: "text",
                contentIndex: 0,
                text: !source
                  ? pendingDisplay
                  : st.pendingUserText && st.pendingUserText.trim()
                    ? bubbleText(source) === st.pendingUserText.trim()
                      ? st.pendingUserText
                      : bubbleText(source)
                    : echoText,
                done: true,
              },
            ],
            turnSeq: source ? source.turnSeq : st.turnSeq,
          };
          if (source) {
            const next = msgs.slice();
            next[optimistic] = real;
            return next;
          }
          return [...msgs, real];
        });
      } else if (m.role === "assistant") {
        const blocks = blocksFromContent(m.content);
        const id = m.id ?? `msg-${localSeq++}`;
        // An abort's own message (empty, arriving after the user already sent
        // the next prompt) must not masquerade as that new turn's output: tag it
        // with the aborted turn and insert it BEFORE the new prompt, so the
        // transcript reads "…aborted turn / 已停止 / next prompt" instead of
        // putting the fallout underneath the prompt.
        const aborting = abortOutstanding(st);
        const owner = eventTurn(st);
        patchMessages((msgs) => {
          if (aborting && msgs.some((x) => x.role === "assistant" && x.turnSeq === owner && x.status === "streaming")) {
            // The aborted turn already has its streaming bubble: the abort's
            // message is that one, and message_end will finalize it in place.
            return msgs;
          }
          const entry: ChatMessage = { id, role: "assistant", status: "streaming", blocks, turnSeq: owner, startedAt: Date.now() };
          if (aborting) {
            const firstNew = msgs.findIndex((x) => x.turnSeq === st.turnSeq);
            if (firstNew >= 0) return [...msgs.slice(0, firstNew), entry, ...msgs.slice(firstNew)];
          }
          return [...msgs, entry];
        });
        patch(aborting ? {} : { liveAssistantId: id });
      }
      return;
    }
    if (type === "message_end") {
      const m = messageOf(event.message);
      if (!m || m.role !== "assistant") return;
      // Model stream errors (e.g. "Provider finish_reason: error") ride on
      // the finished assistant message. Attach to the message so the error
      // stays visible in history (a later successful retry emits another
      // message_end without errorMessage and clears the transient banner).
      const errMsg = (m as { errorMessage?: string; stopReason?: string }).errorMessage;
      const stopReason = (m as { stopReason?: string }).stopReason;
      // A user-requested stop is not a model failure. pi records an abort as
      // `stopReason: "error"` + "This operation was aborted" (verified in a real
      // session file), so without this check pressing 停止 painted a red
      // "⚠ 模型错误" over a turn the user had cancelled on purpose.
      // 实时路径有 `abortRequestedAt` 可依，所以能判准：我们**没**请求过停止时，
      // 「This operation was aborted」这种通用措辞是**上游超时/断流**（pi 的
      // `AbortSignal.timeout(15_000)` 抛的就是它），必须按失败显示 —— 不能再说成
      // 「你中断了本轮」。真机反例见 docs/diagnosis/2026-10-13.md §十二。
      const interruptedSource = cancellationSource({
        stopReason,
        errorMessage: errMsg,
        contentLength: contentLengthOf(m.content),
        abortRequestedAt: st.abortRequestedAt,
      });
      const cancelled = interruptedSource !== null;
      const error = cancelled ? undefined : errMsg || stopReason === "error" ? (errMsg ?? "模型返回错误") : undefined;
      // 失败中心留痕（用户按停止的那种不算：`reportTurnFailure` 自己判定）。
      // 记下 id：pi 若紧接着重试并成功，`auto_retry_end` 要能撤回这一条。
      const failureId = error ? reportTurnFailure(tabId, error) : undefined;
      const blocks = blocksFromContent(m.content);
      // Attribute the event to the turn that produced it, never to "whatever is
      // last": the aborted turn's message arrives AFTER the next prompt, so a
      // positional match attached its error to the NEW bubble.
      // A cancelled message ALWAYS belongs to the aborted turn — never to the
      // current one, even after the abort was resolved and a new answer is
      // streaming (that is the "error under my new prompt" bug in its last form).
      const owner = cancelled && st.abortedTurnSeq !== undefined ? st.abortedTurnSeq : eventTurn(st);
      let applied = false;
      patchMessages((msgs) => {
        const target = msgs.findIndex(
          (x) => x.role === "assistant" && x.status === "streaming" && (x.turnSeq === owner || x.id === st.liveAssistantId),
        );
        if (target < 0) return msgs;
        applied = true;
        return [
          ...msgs.slice(0, target),
          {
            ...msgs[target]!,
            status: "done" as const,
            blocks: blocks.length ? blocks : msgs[target]!.blocks,
            endedAt: Date.now(),
            error,
            interrupted: cancelled ? true : msgs[target]!.interrupted,
            interruptedBy: interruptedSource ?? msgs[target]!.interruptedBy,
          },
          // Everything after the target stays put: the aborted turn's bubble
          // keeps its place ABOVE the prompt the user sent next.
          ...msgs.slice(target + 1),
        ];
      });
      // A stale event that matched nothing is DROPPED: it belongs to a turn that
      // is already gone, and touching the newest bubble is exactly the bug.
      if (!applied) {
        logStopBtn(`message_end DROPPED tab=${tabId} owner=${owner} stopReason=${stopReason ?? "-"} liveId=${st.liveAssistantId ?? "-"} turnSeq=${st.turnSeq} streamingMsgs=${st.messages.filter((m) => m.role === "assistant" && m.status === "streaming").length}`);
        return;
      }
      // NOTE: a cancelled message_end is NOT proof that pi is idle — pi emits it
      // from inside the run (before `activeRun` is cleared), so flushing a
      // deferred prompt here gets it refused with "Agent is already processing".
      // The settle event (pi's `finally`) is the first honest "now you may send".
      // Was this the fallout of an abort the user already moved on from? Then
      // the turn STATUS belongs to the new turn (it is running/queued), and only
      // the message marker may change. Relabelling the current turn "已停止"
      // would be a second lie in the same place.
      const stale = cancelled && owner !== st.turnSeq;
      // 上游把这一轮掐断（`interruptedSource === "interrupted"` ⇒ **不是**用户按的，也不是
      // Esc）：这一轮什么都没产出。把上一条 prompt 放回输入框，让「重试」只是一次回车 ——
      // 不自动重发（那会偷偷花 token），也不把原因改写成「你中断了」。
      // 依据：远程链路上实测 3.3% 的回合这样死掉（abort/timeout 292 次），且**与载荷大小无关**
      // （分档失败率 3.2/2.2/3.5/3.3%），即链路问题、不是窗口或载荷问题。
      // 见 docs/diagnosis/2026-10-13.md §十四。
      // 条件不是「判成了 interrupted」，而是**「这一轮什么都没产出、又不是用户按的」**：
      // 上游超时/断流按上一轮的决定要显示成真失败（`interruptedSource === null` + `error`），
      // 而那种回合同样需要能一键重试 —— 挂在 `"interrupted"` 上就会漏掉最常见的那种。
      // 2026-12-05 用户决定：**运行出错不再把上一条提问自动填回输入框**。
      // 原行为（上游超时/断流且本轮零产出时回填，用 `producedNothing` 判定）
      // 已删 —— 要重试就自己从历史里复制，或者直接重新说。restoreInput 只
      // 保留两处**发送失败**场景（pi 拒收 / 断线时正在发送的那条），因为那
      // 两种情况下文本还没进过对话，不回填就真的丢了。
      patch({
        lastError: error,
        liveAssistantId: undefined,
        // A retry-success may withdraw this exact record (see turnFailureId).
        ...(failureId ? { turnFailureId: failureId } : {}),
        ...(cancelled ? { abortResolved: true } : {}),
        ...(cancelled && !stale
          ? {
              turnCancelled: true,
              turn: { phase: "cancelled" as const, lastActivityAt: Date.now(), detail: "已停止" },
            }
          : {}),
      });
      return;
    }
    if (type === "message_update") {
      const ev = (event.assistantMessageEvent ?? {}) as {
        type?: string;
        contentIndex?: number;
        delta?: string;
        content?: string;
        id?: string;
        name?: string;
        toolCall?: { id?: string; name?: string; arguments?: unknown };
      };
      patchMessages((msgs) => {
        // Same attribution rule as message_end: the turn that owns this event,
        // by identity when we know the live message.
        const ownerIds = abortOutstanding(st) ? st.abortedTurnSeq : st.turnSeq;
        const idx =
          st.liveAssistantId !== undefined
            ? msgs.findIndex((x) => x.id === st.liveAssistantId && x.role === "assistant")
            : msgs.findIndex((x) => x.role === "assistant" && x.status === "streaming" && x.turnSeq === ownerIds);
        if (idx < 0 || msgs[idx]!.role !== "assistant" || msgs[idx]!.status !== "streaming") return msgs;
        const msg = msgs[idx]!;
        const ci = ev.contentIndex ?? 0;
        const blocks = msg.blocks.map((b) => ({ ...b }));
        let block = blocks.find((b) => b.contentIndex === ci) as (typeof blocks)[number] | undefined;

        const ensureBlock = (kind: "text" | "thinking" | "tool") => {
          if (!block) {
            block =
              kind === "tool"
                ? ({ kind, contentIndex: ci, toolCallId: ev.id, name: ev.name, argsText: "", status: "streaming" } as ChatBlock)
                : ({ kind, contentIndex: ci, text: "", done: false } as ChatBlock);
            blocks.push(block);
          } else if (block.kind !== kind) {
            const replacement: ChatBlock =
              kind === "tool"
                ? { kind, contentIndex: ci, toolCallId: ev.id, name: ev.name, argsText: "", status: "streaming" }
                : { kind, contentIndex: ci, text: "", done: false };
            const i = blocks.indexOf(block);
            blocks[i] = replacement;
            block = replacement;
          }
          return block;
        };

        switch (ev.type) {
          case "text_start":
            // First visible text proves the model is responding; distinguish it
            // from the opaque pre-response thinking interval.
            patch({ turn: { phase: "streaming", lastActivityAt: Date.now(), detail: "正在回复" } });
            ensureBlock("text");
            (block as { kind: "text"; done: boolean }).done = false;
            break;
          case "text_delta":
            patch({ turn: { phase: "streaming", lastActivityAt: Date.now(), detail: "正在回复" } });
            ensureBlock("text");
            (block as { kind: "text"; text: string }).text += ev.delta ?? "";
            break;
          case "text_end":
            ensureBlock("text");
            {
              const t = block as { kind: "text"; text: string; done: boolean };
              if (typeof ev.content === "string") t.text = ev.content;
              t.done = true;
            }
            break;
          case "thinking_start":
            patch({ turn: { phase: "thinking", lastActivityAt: Date.now(), detail: "正在思考" } });
            ensureBlock("thinking");
            (block as { kind: "thinking"; done: boolean }).done = false;
            break;
          case "thinking_delta":
            ensureBlock("thinking");
            (block as { kind: "thinking"; text: string }).text += ev.delta ?? "";
            break;
          case "thinking_end":
            ensureBlock("thinking");
            {
              const t = block as { kind: "thinking"; text: string; done: boolean };
              if (typeof ev.content === "string") t.text = ev.content;
              t.done = true;
            }
            break;
          case "toolcall_start":
            patch({ turn: { phase: "tool", lastActivityAt: Date.now(), detail: "正在准备工具调用" } });
            ensureBlock("tool");
            {
              const t = block as { kind: "tool"; toolCallId?: string; name?: string };
              if (ev.id) t.toolCallId = ev.id;
              if (ev.name) t.name = ev.name;
            }
            break;
          case "toolcall_delta":
            ensureBlock("tool");
            (block as { kind: "tool"; argsText: string }).argsText += ev.delta ?? "";
            break;
          case "toolcall_end":
            ensureBlock("tool");
            {
              const t = block as { kind: "tool"; toolCallId?: string; name?: string; argsText: string; status: string };
              if (ev.toolCall) {
                if (ev.toolCall.id) t.toolCallId = ev.toolCall.id;
                if (ev.toolCall.name) t.name = ev.toolCall.name;
                if (ev.toolCall.arguments) t.argsText = JSON.stringify(ev.toolCall.arguments, null, 2);
              }
              t.status = "streaming";
            }
            break;
          default:
            return msgs;
        }
        return [...msgs.slice(0, idx), { ...msg, blocks }];
      });
      return;
    }
    if (type === "tool_execution_start" || type === "tool_execution_update" || type === "tool_execution_end") {
      if (type === "tool_execution_start") {
        patch({
          turn: {
            phase: "tool",
            lastActivityAt: Date.now(),
            detail: typeof event.toolName === "string" ? `正在执行 ${event.toolName}` : "正在执行工具",
          },
        });
      }
      const toolCallId = event.toolCallId as string | undefined;
      if (!toolCallId) return;
      patchMessages((msgs) => {
        for (let i = msgs.length - 1; i >= 0; i--) {
          const message = msgs[i]!;
          const blockIndex = message.blocks.findIndex((b) => b.kind === "tool" && b.toolCallId === toolCallId);
          if (blockIndex < 0) continue;
          const blocks = message.blocks.slice();
          const target = { ...blocks[blockIndex]! } as Extract<ChatBlock, { kind: "tool" }>;
          blocks[blockIndex] = target;
          const updated = { ...message, blocks };
          if (type === "tool_execution_start") {
            const args = event.args as Record<string, unknown> | undefined;
            target.status = "streaming";
            if (event.toolName) target.name = event.toolName as string;
            if (args && Object.keys(args).length > 0) target.argsText = JSON.stringify(args, null, 2);
            target.resultText = "";
            target.resultDone = false;
            target.lane = undefined;
          } else if (type === "tool_execution_update") {
            const pr = event.partialResult as { content?: unknown; details?: { diff?: unknown } } | undefined;
            target.resultText = pr ? resultTextOf(pr) : target.resultText;
            // 子代理调用：流式快照里就有 progress[]，投影后立刻上屏（失败/不认识的
            // 形状返回 null，界面保持通用工具卡）。
            if (target.name === "subagent" && pr?.details !== undefined) {
              const lane = projectSubagentLanes(pr.details);
              if (lane) target.lane = lane;
            }
          } else {
            const res = event.result as { content?: unknown; details?: { diff?: unknown } } | undefined;
            if (res) target.resultText = resultTextOf(res);
            if (target.name === "subagent" && res?.details !== undefined) {
              const lane = projectSubagentLanes(res.details);
              if (lane) target.lane = lane;
            }
            target.isError = !!event.isError;
            target.resultDone = true;
            target.status = "done";
          }
          return [...msgs.slice(0, i), updated, ...msgs.slice(i + 1)];
        }
        return msgs;
      });
      // 工具返回后模型还要想一会儿才出下一个事件。改前这里**不更新** turn，于是状态行
      // 一直停在「正在执行 bash」，直到下一个 text/thinking delta 才跳（实测能停十几秒），
      // 读者会以为命令还在跑。并发工具时报告仍在跑的那一条，否则说「等模型」。
      if (type === "tool_execution_end") {
        let runningName: string | undefined;
        for (const message of useChatStore.getState().states[tabId]?.messages ?? []) {
          for (const b of message.blocks) {
            if (b.kind === "tool" && b.status === "streaming") {
              runningName = b.name ?? runningName;
              break;
            }
          }
          if (runningName) break;
        }
        patch({
          turn: {
            phase: "tool",
            lastActivityAt: Date.now(),
            detail: runningName ? `正在执行 ${runningName}` : "工具已返回，等待模型…",
          },
        });
      }
      return;
    }
    if (type === "extension_error") {
      // An extension error is a HOST-side fault: one of the shipped/user
      // extensions threw inside a hook. The model never failed, so this must
      // NOT become `lastError` (the red 「⚠ 模型错误」 banner) and must NOT put the
      // turn in `failed` — `agent_settled` reads both, so a benign host fault
      // used to paint a perfectly good answer as a failed model call, and the
      // next user message looked like a retry of a dead turn.
      //
      // What it must do is leave a trace where failures belong (invariants #5/#8):
      // the failure center, with WHERE it came from. 2026-10-12: the context
      // guard's `ctx.ui.notify(...).catch(...)` threw on BOTH backends (notify
      // returns void) and the only visible symptom was a red, unactionable
      // 「模型错误」 that blamed the wrong component.
      const where = [
        typeof event.extensionPath === "string" ? event.extensionPath.split(/[/\\]/).pop() : undefined,
        typeof event.event === "string" ? event.event : undefined,
      ].filter(Boolean).join(" @ ");
      const detail = typeof event.error === "string" ? event.error : "扩展错误";
      useFailureStore.getState().report({
        title: where ? `扩展执行出错（${where}）` : "扩展执行出错",
        cause: detail,
        target: { tabId },
      });
      return;
    }
    // Ignore: response frames for other commands (handled in ChatView or by
    // rpcRequest) / turn_start / turn_end / auto_retry_* / agent_end /
    // bash_execution_update / summarization_retry_*
  },

  consumeRestoreInput: (tabId) => {
    const pending = get().states[tabId]?.restoreInput;
    if (pending === undefined) return undefined;
    set((s) => ({
      states: { ...s.states, [tabId]: { ...s.states[tabId]!, restoreInput: undefined } },
    }));
    return pending;
  },

  sendPrompt: async (tabId, message, images, displayText = message) => {
    get().ensure(tabId);
    const st = get().states[tabId]!;
    if (st.exited) return;
    // A reconnect is in flight: the transport under this tab is dead, so a
    // prompt written now would vanish. Refuse it WITH the reason (the generic
    // "send failed" came too late and blamed the wrong thing) and put the
    // draft back — but keep the "正在自动重连" phase instead of letting
    // rejectPrompt relabel the turn "failed".
    if (st.turn.phase === "reconnecting") {
      set((s) => {
        const cur = s.states[tabId];
        if (!cur) return {};
        return {
          states: {
            ...s.states,
            [tabId]: { ...cur, lastError: "连接已断开，正在自动重连（无需手动操作），请稍候再发送。", restoreInput: displayText },
          },
        };
      });
      return;
    }
    const id = `local-${++localSeq}`;
    // pi answers every prompt command with a response frame carrying this id:
    // success = preflight passed (the turn starts), failure = pi refused the
    // prompt (no API key, already processing, compaction running…). Without
    // matching on this id a rejected prompt left the UI at "已发送" forever.
    const promptId = `prompt-${id}`;
    // The visible user bubble deliberately differs from the private prompt
    // payload when @mentions expanded a file. Pi will echo the payload in its
    // message_start event, so pendingUserText keeps reconciliation on the
    // display-safe version as well.
    // Steering into a turn the user just asked to stop is what made the message
    // vanish: pi queues a steer into the running turn, and an aborted turn never
    // drains that queue (see deferredPrompts above). Defer it instead.
    const stopping = abortOutstanding(st);
    if (stopping && deferredPrompts.has(tabId)) {
      // An earlier prompt is already waiting: send it now so both are delivered
      // in the order the user typed them.
      flushDeferredPrompt(tabId);
    }
    const steer = st.isStreaming && !stopping;
    const nextTurnSeq = steer ? st.turnSeq : st.turnSeq + 1;
    set((s) => ({
      states: {
        ...s.states,
        [tabId]: {
          ...s.states[tabId]!,
          pendingUserText: displayText,
          pendingPromptId: promptId,
          restoreInput: undefined,
          // A steer joins the running turn; a new prompt starts a new one. The
          // tag is what keeps a late event from the previous (aborted) turn from
          // landing on this prompt's answer.
          turnSeq: nextTurnSeq,
          turnCancelled: false,
          liveAssistantId: undefined,
          // A real new turn ends the previous turn's retry lifetime: a failure
          // recorded then can no longer be withdrawn by anything pi does now.
          // (A steer joins the running turn, so it must not clear it either.)
          ...(steer ? {} : { turnFailureId: undefined }),
          // A steer joins a turn that is already running: "已发送，等待 Pi 开始
          // 处理…" would be a lie (pi is mid-stream), and the queue banner
          // (queue_update) is the honest feedback for it.
          turn: stopping
            ? { phase: "submitting", startedAt: Date.now(), lastActivityAt: Date.now(), detail: "上一轮正在停止，随后自动发送这条消息" }
            : st.isStreaming
              ? st.turn
              : { phase: "submitting", startedAt: Date.now(), lastActivityAt: Date.now(), detail: "已发送，等待 Pi 开始处理" },
          messages: [
            ...s.states[tabId]!.messages,
            {
              id,
              role: "user",
              status: "done",
              blocks: [{ kind: "text", contentIndex: 0, text: displayText, done: true }],
              // MUST equal the turn this prompt starts (nextTurnSeq). With the
              // old `st.isStreaming ? ... : ...` expression the bubble of a
              // prompt sent while an abort was outstanding got a tag that did
              // not match, so the abort's own message could not be inserted
              // before it and was appended underneath — and the user saw their
              // prompt twice after pi echoed it ("进度如何 … ■ 已停止 … 进度如何").
              turnSeq: nextTurnSeq,
            },
          ],
        },
      },
    }));
    if (stopping) {
      // Hold it until pi confirms the turn is gone, then send it as a normal
      // turn. The timeout is a backstop: if the abort never lands we send anyway
      // (pi either accepts it or tells us why, and rejectPrompt hands the text
      // back to the composer instead of losing it).
      deferredPrompts.set(tabId, { id, promptId, text: message, images, displayText });
      const timer = deferredTimers.get(tabId);
      if (timer !== undefined) clearTimeout(timer);
      deferredTimers.set(tabId, setTimeout(() => flushDeferredPrompt(tabId), DEFER_AFTER_ABORT_MS));
      return;
    }
    const cmd: Record<string, unknown> = steer
      ? { type: "prompt", message, images, streamingBehavior: "steer" }
      : { type: "prompt", message, images };
    rememberPrompt(tabId, promptId, message, images);
    const sent = await window.api.tab.rpcSend(tabId, { ...cmd, id: promptId });
    if (!sent) {
      rejectPrompt(tabId, "消息未能发送到 Pi，请重试或切换到终端视图检查连接。");
      return;
    }
    // pi answers a prompt immediately (preflight, no model call). If that answer
    // never comes the message was not accepted — say so instead of waiting.
    armPromptAckDeadline(tabId);
  },

  /** The app is about to send pi a `/compact` RPC: mark the next compaction as
   *  user-triggered (see ChatTabState.manualCompactPendingAt). */
  expectManualCompact: (tabId) => {
    get().ensure(tabId);
    set((s) => ({
      states: { ...s.states, [tabId]: { ...s.states[tabId]!, manualCompactPendingAt: Date.now() } },
    }));
  },

  abort: (tabId) => {
    get().ensure(tabId);
    set((s) => ({
      states: {
        ...s.states,
        [tabId]: {
          ...s.states[tabId]!,
          turn: { phase: "cancelling", lastActivityAt: Date.now(), detail: "正在停止…" },
          // Remember that THIS stop was ours: it is what lets a later
          // error-shaped message from pi be read as "cancelled", and it tells us
          // which turn that fallout belongs to.
          abortRequestedAt: Date.now(),
          abortedTurnSeq: s.states[tabId]!.turnSeq,
          abortResolved: false,
          turnCancelled: true,
        },
      },
    }));
    // `rpcSend` RESOLVES false when the tab/session is gone — it never rejects,
    // so the old `.catch(() => {})` was dead code and a failed abort left the UI
    // stuck on "正在停止…" with no explanation (docs/robustness-plan.md E4).
    // Both commands still go out together (Escape aborts the active turn, and
    // the active bash command when no turn is running); the RPC path has
    // separate commands, so mirror the cancellation rather than sending a
    // terminal Escape byte to a headless process.
    void (async () => {
      const [agentSent, bashSent] = await Promise.all([
        window.api.tab.rpcSend(tabId, { type: "abort" }),
        window.api.tab.rpcSend(tabId, { type: "abort_bash" }),
      ]);
      if (agentSent || bashSent) return;
      set((s) => ({
        states: {
          ...s.states,
          [tabId]: {
            ...s.states[tabId]!,
            turn: { phase: "failed", lastActivityAt: Date.now(), detail: "停止失败：会话已断开" },
            lastError: "未能发送停止指令：会话已断开，请重新连接后再试。",
          },
        },
      }));
    })();
  },
}));
