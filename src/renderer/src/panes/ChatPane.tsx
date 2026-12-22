import { useLayoutStore } from "../stores/layoutStore";
import { resolvedRightWidth } from "./layout-columns";
import { hasModalScope } from "../components/modal-scope";
import { createComposerSubmission } from "./composer-submission";
import { ContextUsageRing, ComposerAction, composerIsRunning } from "../components/ComposerControls";
/**
 * ChatPane: native chat view for RPC-backed pi tabs.
 *
 * Renders messages assembled from pi's RPC event stream (chatStore) with a
 * real <textarea> input box — mouse click-to-position, drag-selection and
 * direct deletion are native browser behavior. A "终端视图" button falls
 * back to the full TUI (same tab id) for anything that needs it.
 */
import { attachmentContext, MAX_ATTACHMENTS, MAX_TEXT_CHARS, readComposerAttachment, type ComposerAttachment } from "../composer-attachments";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import Markdown from "../Markdown";
import { useChatStore, exitBannerText, type ChatBlock, type ChatMessage } from "../stores/chatStore";
import { useTabsStore } from "../stores/tabsStore";
import { useTasksStore, useTask } from "../stores/tasksStore";
import { shouldFloatError } from "./error-banner";
import { useUiStore } from "../stores/uiStore";
import {
  actionVerb,
  packageDriftActionTitle,
  packageDriftText,
  packageSyncResultText,
  updateActionLabel,
  updateActionTitle,
  updateBannerText,
  updateProgressText,
  updateResultText,
} from "../pi-drift-text";
import { piDriftAction } from "../../../shared/pi-drift";
import { decodeBackendState } from "../../../shared/backend-state";
import { Suspense, lazy } from "react";
// 会话树对话框（1982 行 + 图谱计算）：只在打开时解析。它在 ChatPane 里条件
// 渲染（treeOpen && <TreeDialog/>），lazy + Suspense(null) 不改任何行为。
const TreeDialog = lazy(() => import("../dialogs/TreeDialog").then((m) => ({ default: m.TreeDialog })));
import { UiDialog, handleFireAndForget, type UiRequest } from "../dialogs/UiDialog";
import {
  QuestionnaireDialog,
  buildFlushResponse,
  buildFlushSteps,
  extractSentinelLabel,
  parseQuestionsFromArgs,
  walkerTitleStarts,
  type QAnswer,
  type QQuestion,
} from "../dialogs/QuestionnaireDialog";
import { CHAT_MARKDOWN_MAX_CHARS, MessageView, fmtTokens } from "./transcript/messages";
import { useEdgeFade } from "./edge-fade";
import { RECALL_IDLE, recallEntries, recallStep, type RecallState } from "./prompt-recall";
import { forkSessionName } from "./fork-name";
import { docksPrompt } from "../dialogs/tree-dock";
import { treeNavPending } from "../stores/treeNavStore";
import { SlashMenu } from "../components/SlashMenu";
import { SkillChips } from "../components/SkillChips";
import { ExtensionStatusChips, ExtensionUiZone } from "../components/ExtensionUiZone";
import { useExtensionUi } from "../stores/extensionUiStore";
import { editorTextAction, titleOf } from "../stores/extension-ui-view";
import { FileMentionMenu } from "../components/FileMentionMenu";
import { Icon } from "../components/Icon";
import { fileMentionPaths, fileMentionTokenAt, filterFileMentions, replaceFileMention, type FileMention } from "../file-mentions";
import { modelSyncAppliesTo, waitForModelSyncCommand } from "../model-sync";
import { modelLabel, modelTooltip } from "../model-label";
import { projectLabelForTab } from "../project-label";
import { createHistoryGate } from "./history-gate";
import { IDLE_TIMEOUT_MS, windowStart } from "./transcript-mount";
import { AT_BOTTOM_SLACK_PX, initialViewportState, mountFor, step, type ViewportAdapter, type ViewportEvent, type ViewportState } from "./transcript-viewport";
import {
  HISTORY_TASK_LABEL,
  HISTORY_TASK_POLICY,
  deriveTranscriptWait,
  historyTaskKey,
} from "./chat-transcript-wait";
import { isInternalProbeId } from "../../../shared/transcript";
import { retryBannerText } from "../../../shared/retry-message";

/**
 * 视口诊断（[viewport]）：谁动了 `scrollTop`。
 *
 * 「发送后页面上跳、而且停住」这类报告，只看界面分不清是**我们写了 scrollTop**、
 * 还是**内容高度变了**。这个分支里唯一会写滚动位置的地方就是 `setScrollTop` ——
 * 把它与 `followPaused` 的翻转记进 pipi-debug.log，用户复现一次就能定性。
 * 量级：每次真实滚动/翻转一行，短。
 */
function logViewport(line: string): void {
  try {
    window.api.debug.log(`[viewport] ${line}`, "info");
  } catch {
    /* 单测/无 window：诊断不影响会话 */
  }
}


/** "65" → "1m 5s" (running-time display). */
function fmtElapsed(s: number): string {
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}


/** Await `p`, or resolve `null` if it takes longer than `ms` (and map a
 *  rejection to `null`). The timer is cleared whenever the race settles, so a
 *  fast path leaks nothing — a bare `Promise.race` with `setTimeout` would keep
 *  one pending timer per call for the whole `ms` window. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([p.catch(() => null), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** Quiet-turn threshold before the read-only liveness probe runs (5s tick).
 *  A healthy turn emits events continuously (streaming/tool progress), so 60s
 *  of total silence means either a wedged pi or a dead pipe — but the probe,
 *  not the silence, decides. */
const NO_RESPONSE_PROBE_MS = 60000;
/** A live pi answers get_session_stats in ~100ms even over SSH; 12s of nothing
 *  means the command (or the whole pipe) is gone. */
const PROBE_TIMEOUT_MS = 12000;
/** Budget for ONE transcript (`get_messages`) round trip. This is NOT a
 *  liveness timeout — the probe above owns liveness. Measured on a slow remote
 *  (36-server, multi-MB session, ssh2 + pi's serial command loop): 17–45s. The
 *  old 15s budget therefore ALWAYS expired, and `rpcRequest` removes its
 *  listener on timeout — so the arriving transcript was discarded while
 *  `historyLoaded` stayed false, and every later `get_state` re-fired the whole
 *  multi-MB download (three overlapped at once in the log): the link saturated
 *  (“连接非常卡”) and the main process stalled parsing JSON (“未响应”), with the
 *  `[mem]` peaks to match (rss 631MB at 08:26:21, inside a get_messages window).
 *  120s ≈ 2.7× the worst measured round trip. */
const HISTORY_REQUEST_TIMEOUT_MS = 120_000;
/** Budget for the FILE attempt (`session:transcript-from-file`). The read is
 *  bounded on the main side, but a wedged SFTP lease would otherwise leave the
 *  single-flight gate claimed forever — so the caller bounds it too and falls
 *  back to RPC. */
const TRANSCRIPT_FILE_TIMEOUT_MS = 60_000;
/**
 * 聊天**不再**向文件路要「多少条」：一次打开的窗口就是这一次能读到的历史。
 *
 * 这里以前写死 `tail: 120`（`TRANSCRIPT_WINDOW_MESSAGES`），于是远端 / WSL 会话的聊天永远
 * 只有这次上下文最后 120 条 —— 300 条的会话里最旧只能翻到第 181 条，再滚就不动了，而
 * 折叠条同时归零，读者也看不出上面还有东西（2026-11-03 反馈，
 * `docs/diagnosis/2026-11-03-chat-oldest-unreachable.md`）。切那一刀是**分页之前**的残留：
 * 当时主进程解析整份文件再 `slice(-120)`，如今读的边界早就是「页」（ADR 0012：≥120 条 /
 * 一页 ≤400 条 / ≤6MB）。本机真会话实测放开只多 0.3–0.5MB、+2ms 的 JSON，换回 161 条历史；
 * 渲染成本不受影响 —— 挂载预算照旧只挂一屏。
 */

import {
  commandTokenAt,
  fetchCommands,
  filterCommands,
  invalidateCommands,
  replaceCommandToken,
  type SessionCommand,
} from "../commands";

/** 压缩完成后延迟多久做本地重建（给「压缩完成」横幅留一拍）。 */
const COMPACTION_REBUILD_DELAY_MS = 2_500;

/** 聊天页通知条：app 更新 + 目标机 pi 对齐 + 内置扩展更新。与全局 UpdateBanner 读同一
 * uiStore（对齐成功/关闭在任意一处生效，两处同步消失）。 */
function ChatNotices() {
  const appUpdateInfo = useUiStore((s) => s.appUpdateInfo);
  const updateInfo = useUiStore((s) => s.updateInfo);
  const updateResult = useUiStore((s) => s.updateResult);
  const piAligning = useUiStore((s) => s.piAligning);
  const packageDrift = useUiStore((s) => s.packageDrift);
  const packageResult = useUiStore((s) => s.packageResult);
  const packagesSyncing = useUiStore((s) => s.packagesSyncing);
  const extNotice = useUiStore((s) => s.extNotice);
  if (!appUpdateInfo && !updateInfo && !extNotice && !updateResult && !packageDrift && !packageResult) return null;
  return (
    <div className="chat-notices">
      {appUpdateInfo && (
        <div className="chat-notice update">
          <span className="chat-notice-text" title={appUpdateInfo.notes || undefined}>
            pipi 有新版本：{appUpdateInfo.current} → {appUpdateInfo.latest} — 下载后运行安装包即可覆盖升级
          </span>
          <button
            className="btn btn-primary chat-notice-btn"
            onClick={async () => {
              if (!appUpdateInfo.downloadUrl || !(await window.api.appUpdate.download(appUpdateInfo.downloadUrl))) {
                useUiStore.getState().showToast("无法打开 GitHub 下载页，请稍后重试", "err");
              }
            }}
          >下载更新</button>
          <button className="chat-notice-close" onClick={() => useUiStore.getState().setAppUpdateInfo(null)} title="关闭">×</button>
        </div>
      )}
      {extNotice && (
        <div className="chat-notice">
          <span className="chat-notice-text">
            内置扩展已更新：{extNotice.files.join("、")} — 新开的会话将使用新版本
          </span>
          <button className="chat-notice-close" onClick={() => useUiStore.getState().setExtNotice(null)} title="关闭">×</button>
        </div>
      )}
      {updateResult ? (
        <div className={`chat-notice update${updateResult.ok ? " ok" : " err"}`}>
          <span className="chat-notice-text">
            {updateResultText(updateResult)}
          </span>
          <button className="chat-notice-close" onClick={() => useUiStore.getState().setUpdateResult(null)} title="关闭">×</button>
        </div>
      ) : updateInfo ? (
        <div className="chat-notice update">
          <span className="chat-notice-text">
            {piAligning
              ? updateProgressText(updateInfo.drift)
              : updateBannerText(updateInfo)}
          </span>
          <button
            className="btn btn-primary chat-notice-btn"
            disabled={piAligning}
            title={updateActionTitle(updateInfo.drift)}
            onClick={() => void useUiStore.getState().runPiAlign()}
          >
            {piAligning ? `${actionVerb(piDriftAction(updateInfo.drift))}中…` : updateActionLabel(updateInfo.drift)}
          </button>
          <button className="chat-notice-close" onClick={() => useUiStore.getState().setUpdateInfo(null)} title="关闭">×</button>
        </div>
      ) : null}
      {packageResult ? (
        <div className={`chat-notice update${packageResult.ok ? " ok" : " err"}`}>
          <span className="chat-notice-text">{packageSyncResultText(packageResult)}</span>
          <button className="chat-notice-close" onClick={() => useUiStore.getState().setPackageResult(null)} title="关闭">×</button>
        </div>
      ) : packageDrift ? (
        <div className="chat-notice update">
          <span className="chat-notice-text">
            {packagesSyncing ? "正在同步扩展包…" : packageDriftText(packageDrift)}
          </span>
          <button
            className="btn btn-primary chat-notice-btn"
            disabled={packagesSyncing}
            title={packageDriftActionTitle(packageDrift)}
            onClick={() => void useUiStore.getState().syncTargetPackages()}
          >
            {packagesSyncing ? "同步中…" : "同步扩展包"}
          </button>
          <button className="chat-notice-close" onClick={() => useUiStore.getState().setPackageDrift(null)} title="关闭">×</button>
        </div>
      ) : null}
    </div>
  );
}

// Windowed chat history: rendering hundreds of messages through
// react-markdown + highlight.js freezes the UI for seconds. How many of the
// newest messages are mounted, and when the rest arrive, is decided in
// transcript-mount.ts (挂载预算) — 60 messages mounted in one pass was a
// measured 349–390ms long task on the click that opens a session.

// --- Stream-isolated timeline ----------------------------------------------
// This module owns the only high-frequency `messages` subscription. Its
// Interface is intentionally small: callers provide a tab id, while message
// windowing, scroll anchoring, and status rendering stay local. Token updates
// therefore never re-render the header, menus, or editable textarea.
const HIDDEN_TIMELINE = {
  messages: [] as ChatMessage[],
  isStreaming: false,
  booted: false,
  bootStage: undefined as "connecting" | "starting" | "ready" | undefined,
  compacting: false,
  compactionNote: undefined as string | undefined,
  compactionStartedAt: undefined as number | undefined,
  lastCompactionSummary: undefined as
    | { before: number; after: number | null; summary?: string; reason?: "manual" | "threshold" | "overflow"; skipped?: string; at: number }
    | undefined,
  retryInfo: null,
  steeringQueue: [] as string[],
  followUpQueue: [] as string[],
  lastError: undefined as string | undefined,
  historyLoaded: false,
  /** 会话**上下文**一共多少条（main 报的 `total`；不是 `messages.length`）。 */
  historyTotal: undefined as number | undefined,
  exited: false,
};

const ChatTimeline = memo(function ChatTimeline({
  tabId,
  bootTimedOut,
  bootTimeoutDetail,
  onRetryHistory,
  onRebuildAfterCompaction,
  onOpenTree,
  sendEpoch,
}: {
  tabId: string;
  /** 读者每发一条消息加一（ChatView 的发送路径）：视口据此恢复跟随并跳底。 */
  sendEpoch: number;
  bootTimedOut: boolean;
  bootTimeoutDetail?: string | null;
  /** Re-request the transcript (the task's own retry is preferred when registered). */
  onRetryHistory: () => void;
  /** 压缩完成后的静默重建（ChatView 的 afterCompaction 路）。 */
  onRebuildAfterCompaction: () => void;
  /** 窗口之外的历史去哪看：会话树（同一个文件、同一个页引擎、成熟的分段「加载更早」）。 */
  onOpenTree: () => void;
}) {
  const previewOverlap = useLayoutStore(resolvedRightWidth);
  const timeline = useChatStore(useShallow((s) => {
    const st = s.states[tabId];
    // Zustand selectors must return a stable snapshot while the async session
    // boot is still creating its state. Fresh `[]` fallbacks make React see a
    // different store snapshot on every read, which can cause a render loop
    // and a blank chat page before `ensure(tabId)` runs.
    if (!st) return HIDDEN_TIMELINE;
    return {
      messages: st.messages,
      isStreaming: st.isStreaming,
      booted: st.booted,
      bootStage: st.bootStage,
      compacting: !!st.compacting,
      compactionNote: st.compactionNote,
      compactionStartedAt: st.compactionStartedAt,
      lastCompactionSummary: st.lastCompactionSummary,
      retryInfo: st.retryInfo ?? null,
      steeringQueue: st.steeringQueue ?? HIDDEN_TIMELINE.steeringQueue,
      followUpQueue: st.followUpQueue ?? HIDDEN_TIMELINE.followUpQueue,
      lastError: st.lastError,
      historyLoaded: !!st.historyLoaded,
      historyTotal: st.historyTotal,
      exited: !!st.exited,
    };
  }));
  const { messages, isStreaming } = timeline;
  /**
   * What the transcript area shows while there is nothing to read yet. All of
   * it is decided in chat-transcript-wait.ts (pure + unit-tested): the boot
   * line, the still-downloading line with its own elapsed clock, the terminal
   * failure with a retry, and the empty-session hint. Deriving it here from the
   * live task (not a local flag) is what keeps "loading" and "cleared" from
   * drifting apart — the drift that used to drop the boot line onto a blank
   * area while the transcript was still crossing the link.
   */
  const historyTask = useTask(historyTaskKey(tabId));
  const [, tickWait] = useState(0);
  const wait = deriveTranscriptWait({
    booted: timeline.booted,
    bootStage: timeline.bootStage,
    bootTimedOut,
    exited: timeline.exited,
    messageCount: messages.length,
    historyLoaded: timeline.historyLoaded,
    historyPhase: historyTask?.phase,
    historyStartedAt: historyTask?.startedAt,
    historyError: historyTask?.error,
    historyDetail: historyTask?.detail,
  });
  const waitingForTranscript = wait.kind === "history" || wait.kind === "history-failed";
  useEffect(() => {
    // A frozen 「已等待 12s」 is the same lie as a frozen spinner: tick it while
    // the wait lasts (the task's own sweep only fires at the phase boundaries).
    if (!waitingForTranscript) return;
    const timer = setInterval(() => tickWait((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [waitingForTranscript]);
  const retryWait = historyTask?.retry ?? onRetryHistory;
  // --- 转录视口（Transcript Viewport）接线 -------------------------------------
  //
  // 这个 pane 不再自己判断「读者在哪、挂几行、什么时候读布局」——那是
  // `transcript-viewport.ts` 的 module（契约见其文件头）。这里只剩三件事：
  //   ① 把 adapter 接到真实的滚动容器；② 每次提交后派发事件；③ 执行效果。
  //
  // 状态住一个 ref：转移会**经过 adapter 读写 DOM**，所以不能放进 setState 的 updater
  // （React 可能调用它两次，那时读就变成了两次）。`bumpViewport` 只负责让「挂了几行」
  // 这类状态变化触发重渲染；无变化的转移身份稳定，所以「派发 → 重渲染 → 再派发」
  // 不会自激（这正是 module 契约第 8 条要保证的事）。
  const scrollRef = useRef<HTMLDivElement>(null);
  /*
   * 滚动边界淡出：只淡**上沿**。下沿贴着输入框（`.chat-input-wrap` 紧跟本容器），
   * 在那里淡出会把读者正在读的最后一行压暗；顶部的硬裁切才是真正让人以为
   * 「上面被挡住了」的那一条（借鉴 percho 的同款取舍）。
   * 只写 data-*，不 setState、不改 scrollTop —— 不动 transcript-viewport 的所有权。
   */
  useEdgeFade(scrollRef, "top", wait.kind);
  const [layoutEpoch, bumpLayoutEpoch] = useReducer((n: number) => n + 1, 0);
  const onLayoutChange = useCallback(() => bumpLayoutEpoch(), []);
  const rebuildPinRef = useRef(false);
  const viewportRef = useRef<ViewportState>(initialViewportState());
  /**
   * 转录身份：**跨「同一条会话被重新解析」稳定**。以前用 `messages[0]`（对象身份），
   * 早期文件窗口与挂载快照各自重建消息对象 → 视口把同一会话读成「换了会话」，
   * 挂载预算 60→10→60（真机实测 ~580ms 空闲切片浪费）。
   * tabId 保证不同标签不串，sessionPath 保证同一标签换会话（fork/new/切会话）能被认出；
   * sessionPath 从无到有只发生一次（首次落盘），重置一次预算，可接受。
   */
  const transcriptKey = useTabsStore((s) => {
    const tab = s.tabs.find((t) => t.id === tabId);
    return `${tabId}\u0000${tab?.sessionPath ?? ""}`;
  });
  const [, bumpViewport] = useReducer((n: number) => n + 1, 0);
  const pendingFramesRef = useRef<Set<number>>(new Set());
  const viewportAdapter = useMemo<ViewportAdapter>(
    () => ({
      // 唯一的布局读入口：返回数字快照（读完即定值，后续字段访问不再碰 DOM）。
      measure: () => {
        const el = scrollRef.current;
        return { scrollTop: el?.scrollTop ?? 0, scrollHeight: el?.scrollHeight ?? 0, clientHeight: el?.clientHeight ?? 0 };
      },
      setScrollTop: (px) => {
        const el = scrollRef.current;
        if (!el) return;
        const from = el.scrollTop;
        el.scrollTop = px;
        if (Math.round(px) !== Math.round(from)) {
          logViewport(`setScrollTop ${Math.round(from)} -> ${Math.round(px)} sh=${el.scrollHeight} ch=${el.clientHeight}`);
        }
      },
    }),
    [],
  );
  /**
   * 派发一次事件：转移 + 执行效果。效果只有「过一帧再把这个事件派回来」——
   * module 不拥有定时器（同 `history-gate.ts` 的「no timers」），`rAF` 由这里提供。
   */
  const dispatchViewport = useCallback(
    (event: ViewportEvent): void => {
      const pausedBefore = viewportRef.current.followPaused;
      const out = step(viewportRef.current, event, viewportAdapter);
      const changed = out.state !== viewportRef.current;
      viewportRef.current = out.state;
      if (out.state.followPaused !== pausedBefore) {
        const m = viewportAdapter.measure();
        logViewport(
          `${event.type} paused ${pausedBefore}->${out.state.followPaused} st=${Math.round(m.scrollTop)} sh=${m.scrollHeight} ch=${m.clientHeight} total=${"total" in event ? event.total : "-"}`,
        );
      }
      for (const effect of out.effects) {
        const next: ViewportEvent = effect.type === "请求补钉" ? { type: "补钉到点" } : { type: "解锁已到" };
        const frame = requestAnimationFrame(() => {
          pendingFramesRef.current.delete(frame);
          dispatchViewport(next);
        });
        pendingFramesRef.current.add(frame);
      }
      if (changed) bumpViewport();
    },
    [viewportAdapter],
  );
  useEffect(
    () => () => {
      for (const frame of pendingFramesRef.current) cancelAnimationFrame(frame);
      pendingFramesRef.current.clear();
    },
    [],
  );

  /**
   * 尾部锚定的窗口：`slice` 的下标由 module 的状态决定（`windowStart` 是挂载条数到
   * 下标唯一的转换点 —— `slice(-0)` 曾经把「挂 0 条」变成「挂全部」）。
   * 为什么不用按行高估算的双向窗口：见 `transcript-mount.ts` 的文件头。
   */
  const viewport = viewportRef.current;
  // render 期只问「纯」的那一半：预算不需要测量，而它必须与这一帧的 messages 同时就位
  // （否则首次提交渲染的是空容器，跳底量到空高度 —— 契约第 9 条）。
  const renderedMount = mountFor(viewport, messages.length, transcriptKey);
  const mountedCount = renderedMount.mounted;
  const visibleMessages = useMemo(
    () => messages.slice(windowStart(messages.length, mountedCount)),
    [messages, mountedCount],
  );
  const hiddenCount = messages.length - visibleMessages.length;
  /**
   * 这次窗口**没读到**的更早消息条数 = 会话真实条数 − 手上有的条数。
   * 只有在窗口没覆盖整个上下文时才是正数（长会话、或压缩边界在窗口外），今天它意味着
   * 「文件的更早部分还在一页之外，聊天这条路读不到」。
   */
  const missingEarlier = Math.max(0, (timeline.historyTotal ?? messages.length) - messages.length);

  /**
   * 每次提交后派发一次：快照落地 / 流式追加 / 换会话都在 module 里分流。
   *
   * deps 是**事实**而不是版本号：挂载条数变了必须重派（「加载更早」的补偿靠它落地），
   * 但补钉那一帧只改 `repin`，不会让这个 effect 再跑 —— 否则流式期间会自激。
   */
  // 发送 → 回到底部、恢复跟随（transcript-viewport 的「读者发送」）。排在「提交」
  // 之前：同一次提交里先把意图改成「看最新」，提交再按跟随去钉新长出来的内容。
  const lastSendEpochRef = useRef(sendEpoch);
  useLayoutEffect(() => {
    if (sendEpoch === lastSendEpochRef.current) return;
    lastSendEpochRef.current = sendEpoch;
    rebuildPinRef.current = false;
    dispatchViewport({ type: "读者发送" });
  }, [sendEpoch, dispatchViewport]);

  useLayoutEffect(() => {
    if (rebuildPinRef.current) {
      rebuildPinRef.current = false;
      if (!viewportRef.current.followPaused) {
        viewportAdapter.setScrollTop(viewportAdapter.measure().scrollHeight);
      }
    }
    dispatchViewport({
      type: "提交",
      total: messages.length,
      transcriptKey,
      loaded: timeline.historyLoaded,
      streaming: isStreaming,
      // 「读者想读最新」就是视口自己的意图位（`followPaused` 只由真实上滚/离底滚动置位）。
      // pane 不再自己算一遍几何：那条重复规则把一个子像素夹取值（钉到 7690、
      // 实测 st=7209.9995）读成「读者走了」，跟随就永久停摆。
      readerAtBottom: !viewportRef.current.followPaused,
    });
  }, [messages, timeline.historyLoaded, isStreaming, mountedCount, layoutEpoch, transcriptKey, dispatchViewport]);

  /**
   * 一个空闲切片补一次，直到补完。module 决定「还补不补、补几条、读者是否还在底部」，
   * 这里只把回调排上（并读它给的 `growing` 决定要不要再排）。
   */
  useEffect(() => {
    if (!renderedMount.growing) return;
    const idle = window.requestIdleCallback;
    if (!idle) return; // 调度是锦上添花：没有它，窗口就停在首屏
    const handle = idle(() => dispatchViewport({ type: "空闲切片到点", total: messages.length }), {
      timeout: IDLE_TIMEOUT_MS,
    });
    return () => window.cancelIdleCallback?.(handle);
  }, [mountedCount, renderedMount.growing, messages.length, dispatchViewport]);

  /**
   * Compaction's own clock, started from pi's compaction_start. The generic turn
   * clock resets on phase changes and cannot answer "how long has this been
   * summarizing?" — which is exactly the question behind 「不确定是真实需要这么长
   * 时间，还是卡住了」.
   */
  const [compactionElapsed, setCompactionElapsed] = useState(0);
  useEffect(() => {
    const startedAt = timeline.compactionStartedAt;
    if (!startedAt) {
      setCompactionElapsed(0);
      return;
    }
    const tick = () => setCompactionElapsed(Math.max(0, Math.round((Date.now() - startedAt) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [timeline.compactionStartedAt]);

  /**
   * 压缩后的本地重建：压缩完成时，live 流里压缩前的消息还在，但**下一次**
   * get_messages 快照会变成「摘要 + 压缩后消息」，转录会比刚才短一大截。
   * 与其等下一次快照把窗口突然缩短，不如在读者还不知道的时候把完整历史重建
   * 出来：本地合并去重后，「还有 N 条」折叠行替代数倍增高，读者位置不动。
   *
   * 延迟 2.5s：给「压缩完成」横幅留一拍，也让随后的 turn 尾部事件先落完。
   * 只在贴底时主动拉（不惊动正在上滚读历史的读者）；重建走 ChatView 的
   * requestHistory（RPC 优先：压缩后文件可能还没刷盘，pi 的 live state 才权威）。
   */
  useEffect(() => {
    const doneAt = timeline.lastCompactionSummary?.at;
    if (!doneAt) return;
    // 流式中不重建（auto 压缩发生在回合中途）：正在流的气泡由增量事件维护，
    // 中途换快照会打断它；而且 live 列表本来就还握着压缩前的历史 —— 不重建
    // 恰恰是零抖动的选择，下次显式刷新时自然换成压缩后形状。
    if (isStreaming) return;
    const timer = setTimeout(() => {
      if (!scrollRef.current) return;
      const m = viewportAdapter.measure();
      if (m.scrollHeight - m.scrollTop - m.clientHeight >= AT_BOTTOM_SLACK_PX) return;
      rebuildPinRef.current = true;
      onRebuildAfterCompaction();
    }, COMPACTION_REBUILD_DELAY_MS);
    return () => clearTimeout(timer);
    // onRebuildAfterCompaction 是 ChatView 传入的稳定回调（见下方定义处）；
    // effect 只挂在「哪次压缩完成」上，不随渲染重排。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeline.lastCompactionSummary?.at, isStreaming]);

  /**
   * The 「压缩完成」 notice. `/compact` used to end in silence: the progress
   * banner was cleared, nothing was said about the outcome, and (before the
   * store fix) the status bar still claimed to be compressing. The notice
   * reports the outcome AND pi's summary — the same thing pi's own TUI renders
   * after a compaction — so "it finished" is verifiable instead of inferred.
   *
   * Dismissal is keyed by the compaction's timestamp (a set, not a single flag:
   * one notice per compaction, per tab).
   */
  const compaction = timeline.lastCompactionSummary;
  const [openSummaryAt, setOpenSummaryAt] = useState<number | null>(null);
  const [dismissedAt, setDismissedAt] = useState<readonly number[]>([]);

  const revealOlder = () => {
    // 意图交给 module：它自己判断「锁着 / 已没有更早」并捕获锚点。
    dispatchViewport({ type: "请求更早", total: messages.length });
  };

  /**
   * 这条错误是不是**已经在转录里**了？模型的失败会在那一轮的消息里渲染成
   * `chat-msg-error`（同一段 `eventMessage`，见 chatStore 的 message_end），所以浮层再挂
   * 一遍就是纯重复 —— 而且它半透明地钉在输入框上方，会盖住读者正在看的那几行。
   *
   * 判据用「全量 messages」而不是挂载窗口：读者上滚时那行可能不在窗口里，但它在流里，
   * 浮层仍然没有资格出现（它提供不了一行之外的任何信息）。
   */
  const floatError = useMemo(
    () => shouldFloatError(timeline.lastError, timeline.messages),
    [timeline.lastError, timeline.messages],
  );

  return (
    <div className="chat-pane-transcript" style={{ "--chat-preview-overlap": `${previewOverlap}px` } as React.CSSProperties}>
      {/* 上滚手势先暂停跟随；滚动完成由视口判断是否回到底部。 */}
      <div
        className="chat-scroll edge-fade"
        ref={scrollRef}
        onScroll={() => dispatchViewport({ type: "滚动已到" })}
        onWheel={(e) => {
          if (e.deltaY < 0) {
            rebuildPinRef.current = false;
            dispatchViewport({ type: "读者上滚", total: messages.length });
          }
        }}
      >
      {wait.kind === "boot-connecting" || wait.kind === "boot-starting" ? (
        <div className="chat-placeholder">{wait.text}</div>
      ) : null}
      {wait.kind === "history" && (
        <div className="chat-placeholder chat-wait">
          <div>{wait.text}</div>
          {wait.retry && <button className="chat-btn" onClick={retryWait}>重试</button>}
        </div>
      )}
      {wait.kind === "boot-timeout" && (
        <div className="chat-error-banner">
          {wait.text}
          {bootTimeoutDetail && <div className="chat-error-detail">远程输出：{bootTimeoutDetail}</div>}
        </div>
      )}
      {wait.kind === "history-failed" && (
        <div className="chat-error-banner">
          <div>{wait.text}</div>
          {wait.detail && <div className="chat-error-detail">原因：{wait.detail}</div>}
          {wait.hint && <div className="chat-error-detail">建议：{wait.hint}</div>}
          <button className="chat-btn" onClick={retryWait}>重新读取</button>
        </div>
      )}
      <div className="chat-transcript-body">
        {/* Growth in flight is not "collapsed history": showing the count tick
            down (50 → 44 → … → 0) reads as the UI twitching. The bar is for the
            reader's NEXT action, so it appears once the window has settled. */}
        {hiddenCount > 0 && !renderedMount.growing && <div className="chat-load-older" onClick={revealOlder}>↑ 更早的消息已折叠（还有 {hiddenCount} 条）— 点击或滚动到顶部加载</div>}
        {/* 手上这一屏已经全部挂上、而会话本身还有更早的消息：说一句真话，并把读者送到
            会话树 —— 那里是同一个会话文件、同一个页引擎「加载更早」。不在这里再长一套
            向后翻页：一个文件浏览器，一个实时尾巴。 */}
        {hiddenCount === 0 && !renderedMount.growing && missingEarlier > 0 && (
          <div className="chat-load-older" onClick={onOpenTree} title="会话树按页读同一个会话文件，可以一直翻到开头">
            ↑ 这次打开读到最近 {messages.length} 条（会话共 {timeline.historyTotal} 条）— 更早的在会话树里
          </div>
        )}
        {visibleMessages.map((message) => <MessageView key={message.id} message={message} onLayoutChange={onLayoutChange} turnActive={isStreaming} />)}
      </div>
      <div className="chat-scroll-end" />
      </div>
      {/**
        * 空会话（pi 已就绪、历史已到、确实没有消息）：中置一张构造稿字标。
        * 它绝对定位在 `.chat-pane-transcript` 上、`pointer-events: none`，
        * 输入框与滚动区都不动 —— 空态变好看，不换任何布局前提。
        * 有横幅（失败/退出/不响应）时不显示：那些情境下「开始对话」的邀请是错的话。
        */}
      {/* 空会话：一行真话就够（「输入问题开始对话…」）。构造稿字标已退役 ——
          它不回答读者此刻的任何问题，而这一行正是他需要的唯一一句话。 */}
      {wait.kind === "empty" && !timeline.lastError && !timeline.exited && (
        <div className="chat-placeholder">{wait.text}</div>
      )}
      {/**
        * 状态浮层（ChatStatusOverlays）：压缩中 / 压缩完成 / 重试 / 排队 / 错误。
        * 它们渲染在滚动容器的**兄弟定位层**里，不参与消息流的布局 —— 出现/消失
        * 改的是 overlay 自身的几何，不改 scrollHeight，也不随内容滚走，因此
        * 不会把贴底的读者顶走（探针 scripts/diagnose-compaction-shake.mjs
        * 的 D 判据钉住这一点：压缩期间 distBottom 不得 >60px）。
        */}
      <ChatStatusOverlays
        compacting={timeline.compacting}
        compactionElapsed={compactionElapsed}
        compactionNote={timeline.compactionNote}
        retryInfo={timeline.retryInfo}
        compaction={compaction && !dismissedAt.includes(compaction.at) ? compaction : undefined}
        summaryOpen={openSummaryAt === (compaction?.at ?? null)}
        onToggleSummary={() => setOpenSummaryAt((cur) => (cur === (compaction?.at ?? null) ? null : compaction?.at ?? null))}
        onDismissCompaction={() => setDismissedAt((cur) => [...cur, compaction!.at])}
        steeringQueue={timeline.steeringQueue}
        followUpQueue={timeline.followUpQueue}
        lastError={floatError ? timeline.lastError : undefined}
        onDismissError={() => useChatStore.getState().clearLastError(tabId)}
      />
    </div>
  );
});

/**
 * 聊天状态浮层：压缩进度、压缩完成、重试、排队、错误 —— 所有会突然出现/消失的
 * 横幅都住这里。定位：absolute 钉在 .chat-pane-transcript（滚动容器的兄弟定位层），
 * **不在消息流里**：以前这些横幅渲染在消息之后，出现时把内容顶起（实测
 * 压缩横幅 91px、完成切换时再跳 26–40px），消失时内容塌回 —— 读者正在看的
 * 字就上下抖动（docs/diagnosis/2026-10-13.md §九）。
 */
function ChatStatusOverlays(props: {
  compacting: boolean;
  compactionElapsed: number;
  compactionNote?: string;
  retryInfo: { attempt: number; maxAttempts: number; errorMessage: string } | null;
  compaction: NonNullable<typeof HIDDEN_TIMELINE.lastCompactionSummary> | undefined;
  summaryOpen: boolean;
  onToggleSummary: () => void;
  onDismissCompaction: () => void;
  steeringQueue: string[];
  followUpQueue: string[];
  lastError?: string;
  onDismissError: () => void;
}) {
  const hasAny =
    props.compacting ||
    props.retryInfo !== null ||
    (props.compaction && true) ||
    props.steeringQueue.length > 0 ||
    props.followUpQueue.length > 0 ||
    !!props.lastError;
  if (!hasAny) return null;
  return (
    <div className="chat-status-overlays">
      <div className="chat-status-overlays-stack">
        {props.compacting && (
          <div className="chat-retry-banner">
            正在压缩上下文（compaction）…已 {fmtElapsed(props.compactionElapsed)}s
            {props.compactionNote ? <div className="chat-error-detail">{props.compactionNote}</div> : null}
            <div className="chat-error-detail">
              这一步是 pi 用模型把早期对话总结成摘要（一次模型调用，上下文越大越久）。需要中止就点「停止」，压缩会被取消。
            </div>
          </div>
        )}
        {props.retryInfo && <div className="chat-retry-banner">{retryBannerText(props.retryInfo)}</div>}
        {props.compaction && (
          <div className="chat-compaction-done">
            <div className="chat-compaction-done-head">
              <span>
                {/* pi 拒绝的「空压缩」（没有可摘内容）不是故障：按普通提示说清楚，
                    不再当红字模型错误弹（见 chatStore 的 `skipped`）。 */}
                {props.compaction.skipped ? (
                  `· 上下文无需压缩（约 ${fmtTokens(props.compaction.before)} tokens）：${props.compaction.skipped}`
                ) : (
                  <>✓ 上下文已压缩：{fmtTokens(props.compaction.before)}{props.compaction.after !== null ? ` → ${fmtTokens(props.compaction.after)}` : ""} tokens</>
                )}
                {props.compaction.skipped ? "" : props.compaction.reason === "overflow" ? "（上下文溢出触发）" : props.compaction.reason === "threshold" ? "（接近上限触发）" : ""}
              </span>
              {props.compaction.summary ? (
                <button className="chat-btn" onClick={props.onToggleSummary}>
                  {props.summaryOpen ? "收起摘要" : "查看摘要"}
                </button>
              ) : null}
              <button className="chat-btn" onClick={props.onDismissCompaction}>
                知道了
              </button>
            </div>
            {props.summaryOpen && props.compaction.summary ? (
              <div className="chat-compaction-done-body">
                {/* pi 生成的摘要原文：模型接下来的上下文就以它为开头 */}
                <Markdown
                  content={props.compaction.summary}
                  plainCode={props.compaction.summary.length > CHAT_MARKDOWN_MAX_CHARS}
                  disableStrikeThrough
                />
              </div>
            ) : null}
          </div>
        )}
        {props.steeringQueue.length > 0 && <div className="chat-queue-banner">⏳ 排队（当前回合后发送）：{props.steeringQueue.join(" · ")}</div>}
        {props.followUpQueue.length > 0 && <div className="chat-queue-banner">⏳ 排队（agent 完成后发送）：{props.followUpQueue.join(" · ")}</div>}
        {/**
          * 一个错误只出现在它能被理解的地方：**失败的那一轮在转录里有自己的一行**
          * （`chat-msg-error`，同一段文本，见 messages.tsx）—— 同一段错误不再重复挂在
          * 输入框上方（用户 2026-11-06：重复 + 半透明遮挡）。
          * 这里只剩「转录里没有对应那一行」的失败：发送被拒、连接断开、重试耗尽、
          * 压缩失败。加「知道了」是因为它们没有别的关闭方式。
          */}
        {props.lastError && (
          <div className="chat-error-banner">
            {props.lastError}
            <button className="chat-btn" onClick={props.onDismissError}>知道了</button>
          </div>
        )}
      </div>
    </div>
  );
}

// --- Main view --------------------------------------------------------------

/**
 * Find the currently-running ask_user_question tool call in the tab's chat
 * stream and parse its full question set. Used to recognize the walker's
 * first dialog and open the full questionnaire instead of tiny per-question
 * dialogs.
 */
function findRunningAskUserQuestion(tabId: string): QQuestion[] | null {
  const st = useChatStore.getState().states[tabId];
  if (!st) return null;
  for (let mi = st.messages.length - 1; mi >= 0; mi--) {
    const msg = st.messages[mi];
    if (!msg || msg.role !== "assistant") continue;
    for (const b of msg.blocks) {
      if (b.kind === "tool" && b.name === "ask_user_question" && b.status === "streaming") {
        const qs = parseQuestionsFromArgs(b.argsText);
        if (qs && qs.length > 0) return qs;
      }
    }
  }
  return null;
}

export const ChatView = memo(function ChatView({ tabId, active = true }: { tabId: string; active?: boolean }) {
  const state = useChatStore(useShallow((s) => {
    const st = s.states[tabId];
    if (!st) return undefined;
    // Deliberately omit `messages`: ChatTimeline owns that high-frequency
    // surface, leaving this editor/control module stable during token flow.
    return {
      isStreaming: st.isStreaming,
      exited: st.exited,
      exitCode: st.exitCode,
      exitDetail: st.exitDetail,
      booted: st.booted,
      modelName: st.modelName,
      modelId: st.modelId,
      modelProvider: st.modelProvider,
      thinkingLevel: st.thinkingLevel,
      thinkingSelectable: st.thinkingSelectable,
      sessionName: st.sessionName,
      lastError: st.lastError,
      restoreInput: st.restoreInput,
      retryInfo: st.retryInfo,
      compacting: st.compacting,
      steeringQueue: st.steeringQueue,
      followUpQueue: st.followUpQueue,
      steeringMode: st.steeringMode,
      followUpMode: st.followUpMode,
      autoCompactionEnabled: st.autoCompactionEnabled,
      turn: st.turn,
    };
  }));
  const activeTab = useTabsStore((s) => s.activeTab);
  const submissionRef = useRef(createComposerSubmission());
  const [input, setInputState] = useState("");
  /** Mirror of `input` for callbacks registered once (extension_ui_request):
   *  an extension's set_editor_text arrives long after the commit that opened
   *  the frame, so reading the state variable inside that closure would test a
   *  stale draft. */
  const inputRef = useRef("");
  const setInput = useCallback((value: React.SetStateAction<string>) => {
    const next = typeof value === "function" ? value(inputRef.current) : value;
    submissionRef.current.edited();
    inputRef.current = next;
    setInputState(next);
  }, []);
  useEffect(() => {
    submissionRef.current.activate();
    return () => submissionRef.current.dispose();
  }, []);
  /** ↑/↓ 回溯历史提问的游标（panes/prompt-recall.ts）。 */
  const recallRef = useRef<RecallState>(RECALL_IDLE);
  /** fork / clone / new 成功后置位：下一次 get_state 带回的新会话文件要同步给标签页记录。 */
  const sessionSwitchPendingRef = useRef(false);
  /** 发送计数（传给 ChatTimeline：发送 = 回到底部、恢复跟随）。 */
  const [sendEpoch, bumpSendEpoch] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    inputRef.current = input;
  }, [input]);
  /** Text an extension wanted to put in the composer while a draft was there.
   *  Kept as a one-click hint instead of overwriting what the user typed. */
  const [pendingEditorText, setPendingEditorText] = useState<string | null>(null);
  /** pi's extension UI surface for this tab (title / status / widgets), mirrored
   *  from main. Attached by the tab list, not by this mount. */
  const extensionSurface = useExtensionUi(tabId);
  const extensionTitle = titleOf(extensionSurface);
  const [uiReq, setUiReq] = useState<UiRequest | null>(null);
  /**
   * 停在会话树操作栏里的那条提问（而不是叠加层）。2026-10-16：扩展在
   * `session_before_tree` 里弹的「Restore Options」以前是整屏叠加层，既把会话树
   * 挤成两层窗口，又**吃掉**后面树上的点击（实测那个像素上站的是
   * dialog-overlay）。现在导航等待期间到达的对话框直接画进树窗口的操作栏，
   * 落点规则见 dialogs/tree-dock.ts（窗口一关就回到叠加层，问题不会丢）。
   */
  const [dockedPromptId, setDockedPromptId] = useState<string | null>(null);
  // Full multi-question UI for ask_user_question (parity with the TUI): the
  // first walker dialog is held unanswered while the user fills the
  // questionnaire; submit/cancel then answers the walker's dialogs in order.
  const [questionnaire, setQuestionnaire] = useState<{
    questions: QQuestion[];
    firstReq: UiRequest;
    sentinelLabel?: string;
  } | null>(null);
  const [questionnaireSubmitting, setQuestionnaireSubmitting] = useState(false);
  const questionnaireRef = useRef<{
    questions: QQuestion[];
    firstReq: UiRequest;
    sentinelLabel?: string;
  } | null>(null);
  const flushRef = useRef<{
    steps: Array<{ qi: number; kind: "select" | "multi" | "custom" }>;
    nextIndex: number;
    questions: QQuestion[];
    answers: Record<number, QAnswer>;
  } | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  /** 一个「⋯」菜单装本会话的全部低频开关（思考级别 / 排队 / 自动压缩）。 */
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [modelView, setModelView] = useState<"providers" | "models">("providers");
  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);
  // Click-away dismiss for the header dropdowns (模型/思考/会话): opening one
  // and clicking anywhere else — transcript, 分支, tree — must close it instead
  // of leaving it hanging. pointerdown (capture) fires before the buttons' own
  // click handlers, so re-clicking a button to toggle still works: only clicks
  // outside the header menu container close the menus. Escape closes them too.
  const headerMenusRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (headerMenusRef.current?.contains(e.target as Node)) return;
      setModelMenuOpen(false);
      setSessionMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setModelMenuOpen(false);
        setSessionMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);
  const [treeOpen, setTreeOpen] = useState(false);
  const [bootTimedOut, setBootTimedOut] = useState(false);
  const [bootTimeoutDetail, setBootTimeoutDetail] = useState<string | null>(null);
  // Connection-death banner (see the probe effect below): set only when a
  // read-only probe proves pi is NOT answering, never on mere quiet.
  const [unresponsive, setUnresponsive] = useState<{ silentMs: number; detail?: string | null } | null>(null);
  const unresponsiveRef = useRef(false);
  const probeInFlightRef = useRef(false);
  const lastEventAtRef = useRef(Date.now());
  const [completionVisible, setCompletionVisible] = useState(false);
  const completionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [stats, setStats] = useState<{ tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }; cost?: number; context?: { tokens?: number | null; percent?: number | null; contextWindow?: number } } | null>(null);
  const [modelList, setModelList] = useState<Array<{ id: string; name?: string; provider?: string }>>([]);
  const [thinkingLevels, setThinkingLevels] = useState<string[]>([]);
  // Session commands (get_commands): slash popup + skill chips + ext badge.
  const [commands, setCommands] = useState<SessionCommand[]>([]);
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashQuery, setSlashQuery] = useState("");
  const [slashIndex, setSlashIndex] = useState(0);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionFiles, setMentionFiles] = useState<FileMention[]>([]);
  const [mentionsLoading, setMentionsLoading] = useState(false);
  const [attachingFiles, setAttachingFiles] = useState(false);
  const [pendingAttachments, setPendingAttachments] = useState<ComposerAttachment[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mentionRequestRef = useRef(0);
  const mentionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attachingFilesRef = useRef(false);
  const taRef = useRef<HTMLTextAreaElement>(null);
  /** Double-fire guard: Enter/button double-hits within 300ms are slips. */
  const lastSendAtRef = useRef(0);
  const [switchBusy, setSwitchBusy] = useState(false);
  // Only the latest history request may replace the timeline. This prevents a
  // delayed mount-time response from erasing a newer prompt or live stream.
  const historyRequestSeq = useRef(0);
  const historyLoadedRef = useRef(false);
  // Single-flight for the transcript download (see history-gate.ts): the
  // mount effect, the `state_ready` branch and branch navigation used to
  // overlap three multi-MB `get_messages` on one link. `requestHistoryRef`
  // lets the settle path re-run without depending on its own identity.
  const historyGateRef = useRef(createHistoryGate());
  const requestHistoryRef = useRef<(opts?: { preferRpc?: boolean; force?: boolean; afterCompaction?: boolean }) => void>(() => {});
  /**
   * 合并期间到来的**强制**触发（内容变了：重连 / fork / new / clone / 导航）。它与
   * `state_ready`、挂载这类「合并型」触发的区别在于：后者想要的快照，**正在飞的那次请求
   * 已经带着了**（主进程自己的 handler 里就 `await` 了 pi 的 `get_state`），再读一遍是白读 ——
   * 真机实测：远端一次读取 5.5s，白读一次就是 5.5s（`docs/diagnosis/2026-10-13.md` §十）。
   */
  const forcedRerunRef = useRef(false);
  // Fresh view of `active` for the event-subscription effect: that effect must
  // run ONCE per mount (re-subscribing and re-downloading history on every tab
  // ACTIVATION made big remote sessions stall the UI on each switch), but its
  // mount-time steeringMode check still needs the current value.
  const activeRef = useRef(active);
  activeRef.current = active;
  // 同一条理由（事件订阅只挂一次、闭包会陈旧）：扩展提问到达时要知道「树窗口开着
  // 吗、它在等导航吗」，这两个值在 ui 帧处理闭包里只能是 ref。
  const treeOpenRef = useRef(treeOpen);
  treeOpenRef.current = treeOpen;
  const dockedPromptIdRef = useRef(dockedPromptId);
  dockedPromptIdRef.current = dockedPromptId;
  // Dedupes the one-shot modelFallbackMessage toast per ChatPane mount so a
  // boot handshake + mount-time get_state (or a later manual refresh) don't
  // repeat it.
  const seenModelFallbackRef = useRef(false);

  // Auto-focus the input when this chat becomes the visible tab (new tab via
  // "+" or switching back). Without it, typing right after clicking "+"
  // goes nowhere — the focus is still on the button.
  // Also refocus when the window regains OS focus (mirrors TerminalView): a
  // blur/refocus cycle must hand the keyboard back to the chat input.
  // `wasActive` latches only AFTER a focus attempt, so a failed mount-time
  // focus (tabs:update arriving before tabs:active, dialog stealing focus)
  // can retry on the next activation instead of being skipped forever.
  const wasActive = useRef(false);
  useEffect(() => {
    if (activeTab !== tabId) {
      wasActive.current = false;
      return;
    }
    const focusInput = () => {
      const ta = taRef.current;
      if (!ta || ta.disabled || hasModalScope()) return;
      ta.focus();
      wasActive.current = true;
    };
    let timer: ReturnType<typeof setTimeout> | null = null;
    let retryFrame: number | null = null;
    if (!wasActive.current) {
      // Slight delay so the textarea exists after a fresh mount; retry once
      // on the next frame if the focus didn't take.
      timer = setTimeout(() => {
        focusInput();
        if (!wasActive.current) retryFrame = requestAnimationFrame(focusInput);
      }, 30);
    }
    window.addEventListener("focus", focusInput);
    return () => {
      if (timer) clearTimeout(timer);
      if (retryFrame !== null) cancelAnimationFrame(retryFrame);
      window.removeEventListener("focus", focusInput);
    };
  }, [activeTab, tabId]);

  /** `opts.preferRpc`: use the RPC path even for a remote/WSL tab. Set by the
   *  EXPLICIT refresh paths (fork / branch navigation / new / clone), which
   *  immediately follow a state change: pi's LIVE state is authoritative there,
   *  while the file can still be behind it (an unflushed navigation is a
   *  documented divergence — see tree-from-file.ts). These paths are rare and
   *  user-initiated, so paying the RPC transfer is the correct trade; the
   *  ambient mount/retry path uses the file instead. */
  const requestHistory = useCallback((opts?: { preferRpc?: boolean; force?: boolean; afterCompaction?: boolean }) => {
    // Coalesce, never stack: a trigger arriving while a payload is in flight
    // is recorded by the gate instead of opening a PARALLEL multi-MB download on
    // the same link. Whether that recorded trigger still needs a second read is
    // decided in `finally` below — see `force`.
    if (!historyGateRef.current.begin()) {
      // `force` = the trigger changed WHAT the history is, so a payload already in
      // flight cannot satisfy it. Mount / `state_ready` do NOT: the in-flight
      // request already carries a snapshot from after pi booted (main awaits
      // `get_state` inside that same call).
      if (opts?.force) forcedRerunRef.current = true;
      return;
    }
    const seq = ++historyRequestSeq.current;
    historyLoadedRef.current = false;
    useChatStore.getState().markHistoryLoading(tabId);
    // The wait is a TASK, not a boolean (invariants #2): the transcript is the
    // slow half of opening a session (file-first over SFTP/SSH), and while it
    // is in flight the transcript area must say so — the boot placeholder used
    // to vanish the moment pi answered `state_ready`, leaving a blank area that
    // read as "卡住了". The task also makes the wait BOUNDED: T1 turns it into
    // "已等待 Ns · 重试", and the terminal phase plus `settle(error)` below is
    // the honest end for a download that never arrives.
    const taskKey = historyTaskKey(tabId);
    // 压缩后的静默重建不是一次「读取」：转录已在屏上，历史管线的等待/失败横幅
    // （「正在读取会话历史…」）对它都是噪声 —— 失败就安静放弃（下一次快照
    // 兜底，只是折叠行少一些）。beginTask=false 跳过整个任务登记。
    const beginTask = !opts?.afterCompaction;
    if (beginTask) {
      useTasksStore.getState().begin(taskKey, {
        label: HISTORY_TASK_LABEL,
        policy: HISTORY_TASK_POLICY,
        // Required: the coalesced re-run path below starts a new attempt while
        // the previous attempt's task is still `running`.
        restart: true,
        retry: () => requestHistoryRef.current({ preferRpc: true }),
      });
    }
    let applied = false;

    const apply = (messages: unknown[] | undefined, tailOf?: { total: number }) => {
      if (seq !== historyRequestSeq.current || !messages) return;
      applied = true;
      historyLoadedRef.current = true;
      useChatStore.getState().initMessages(tabId, messages, tailOf);
    };

    void (async () => {
      // 压缩后的重建**必须走 RPC**：刚压缩完的会话文件可能还没刷盘（文件路会
      // 拿到压缩前的旧尾），而 pi 的 live state 此刻已经是「摘要 + 压缩后消息」。
      // 快照带 tailOf：initMessages 把旧历史缝在前面（merged = kept + snapshot），
      // 转录不缩短 —— 压缩后多出来的体积变成一条「还有 N 条」折叠行。
      if (opts?.afterCompaction) {
        const response = await window.api.tab.rpcRequest(tabId, { type: "get_messages" }, HISTORY_REQUEST_TIMEOUT_MS);
        if (!response.success) return;
        const msgs = (response.data as { messages?: unknown[] } | undefined)?.messages;
        // total 取重建前旧列表的长度：kept = total - messages.length 条旧消息
        // 会被缝在快照前面（重叠部分由 initMessages 的 id 去重吃掉）—— 这正是
        // 「完整历史」的形状（压缩前 live 消息 + 压缩摘要 + 压缩后消息）。
        const total = Math.max(msgs?.length ?? 0, useChatStore.getState().states[tabId]?.messages.length ?? 0);
        // keepCompactionNotice → afterCompaction：这次重建是「压缩完成」通知自己
        // 安排的，不能反过来把它杀掉（否则通知出现 2.5s 就消失，像闪烁）；
        // afterCompaction 同时让 store 保留全部旧行、只靠 id 去重缝快照
        // （keepCount 算术会把摘要行算进去，丢掉末尾几条压缩前消息）。
        if (msgs) {
          useChatStore.getState().initMessages(tabId, msgs, { total }, { afterCompaction: true });
          applied = true;
          historyLoadedRef.current = true;
        }
        return;
      }
      if (!opts?.preferRpc) {
        // File first: it carries the multi-MB history over SFTP/UNC instead of
        // the `pi --mode rpc` command loop, which is serial and behind a
        // stdout-backpressure gate — a big `get_messages` made `prompt`/
        // `get_state` queue, so the agent looked stuck (measured 17–45s round
        // trips). Main scopes this to remote/WSL, verifies the file's message
        // count against pi's own `get_state` count, and answers `ok: false` for
        // anything it cannot serve — that is NOT an error, it is the cue to
        // fall through to RPC, so a pi format change degrades to "slow but
        // correct" rather than blank or stale chat.
        // Ask for the TAIL of the transcript: the older history is already on
        // screen (or arrives with the next full snapshot), so crossing the
        // bridge with 600+ messages only added open latency. `total` lets the
        // store stitch the tail onto what is rendered.
        // 不传 `tail`：一次打开的窗口（页引擎读到的那一段）就是这一次的历史。
        // 要「更多」只有一条路 —— 多读一页，而那需要一个新的请求形状（今天没有）。
        const file = await withTimeout(window.api.session.transcriptFromFile(tabId), TRANSCRIPT_FILE_TIMEOUT_MS);
        if (seq !== historyRequestSeq.current) return;
        // 本机这条路会回「local tab」拒绝，但**顺手带回了早期模型**（一次 64KB 本地读）。
        if (file?.model) useChatStore.getState().setSessionModel(tabId, file.model);
        if (file?.ok) {
          apply(file.messages, { total: file.total });
          return;
        }
      }
      const response = await window.api.tab.rpcRequest(tabId, { type: "get_messages" }, HISTORY_REQUEST_TIMEOUT_MS);
      if (!response.success) return;
      apply((response.data as { messages?: unknown[] } | undefined)?.messages);
    })()
      .catch(() => {
        /* both paths resolve rather than reject; belt-and-braces */
      })
      .finally(() => {
        // Free the slot on EVERY outcome — including a timeout — before any
        // early return, or one lost payload would wedge history forever.
        const rerun = historyGateRef.current.settle();
        const forced = forcedRerunRef.current;
        forcedRerunRef.current = false;
        if (seq !== historyRequestSeq.current) return; // a newer request owns the state
        // A recorded trigger re-runs ONCE — but only if it still needs something the
        // settled request did not deliver:
        //   · `!applied`：这次什么也没拿到（超时 / 两条路都没消息）→ 必须重试；
        //   · `forced`：飞行途中内容变了（重连 / fork / new / clone / 导航），
        //     已落地的快照可能属于旧分支 → 必须重读。
        // 其余情况（挂载 / `state_ready` 在飞时又触发）**不重跑**：那正是远端白读一次
        // 5.5s 的来源。触发都是事件驱动、从不是定时器，所以一轮最多省掉这一次下载。
        if (rerun && (forced || !applied)) {
          requestHistoryRef.current(opts);
          return;
        }
        // Both paths are exhausted (the file attempt is bounded, and so is the
        // RPC one). Nothing will arrive on its own: the wait must end in a
        // visible failure with a retry, never as an eternal 正在读取 line.
        if (beginTask) {
          useTasksStore.getState().settle(taskKey, applied ? undefined : { error: new Error("pi 未返回会话历史（get_messages 无响应）") });
        }
      });
  }, [tabId]);
  requestHistoryRef.current = requestHistory;

  /** 压缩完成后的静默重建：走 afterCompaction 路（RPC + tailOf 缝合，无任务/失败横幅）。
   *  稳定回调：ChatTimeline 的重建 effect 只挂在「哪次压缩完成」上，不因它重排。 */
  const rebuildAfterCompaction = useCallback(() => {
    requestHistoryRef.current({ preferRpc: true, afterCompaction: true });
  }, []);

  // --- ask_user_question full-questionnaire plumbing -----------------------
  // The rpiv extension's RPC walker emits one select/input dialog per
  // question with no back navigation. We hold the FIRST dialog unanswered,
  // show QuestionnaireDialog built from the tool call args, then answer the
  // walker's sequential dialogs from the collected answers on submit.
  const respondToUi = (req: UiRequest, payload: Record<string, unknown>) => {
    void window.api.rpcUiResponse(tabId, { id: req.id, ...payload });
  };
  const closeQuestionnaire = () => {
    flushRef.current = null;
    questionnaireRef.current = null;
    setQuestionnaireSubmitting(false);
    setQuestionnaire(null);
  };
  /** Answer one walker dialog from the flush plan. False = dialog not ours. */
  const tryFlushStep = (req: UiRequest, flush: NonNullable<typeof flushRef.current>): boolean => {
    const step = flush.steps[flush.nextIndex];
    if (!step) return false;
    const q = flush.questions[step.qi];
    if (!q || !walkerTitleStarts(req.title, q)) return false;
    const payload = buildFlushResponse(step, flush.answers[step.qi]!, req.options ?? []);
    if (payload === null) return false;
    respondToUi(req, payload);
    flush.nextIndex++;
    if (flush.nextIndex >= flush.steps.length) closeQuestionnaire();
    return true;
  };
  /** Open the full questionnaire when the walker's first dialog arrives. */
  const tryOpenQuestionnaire = (req: UiRequest): boolean => {
    if (req.method !== "select" && req.method !== "input") return false;
    const questions = findRunningAskUserQuestion(tabId);
    if (!questions) return false;
    if (!walkerTitleStarts(req.title, questions[0]!)) return false;
    questionnaireRef.current = {
      questions,
      firstReq: req,
      // The walker's sentinel label follows the host locale — mirror it in
      // the custom-answer row instead of hardcoding English.
      sentinelLabel: extractSentinelLabel(req.options),
    };
    setQuestionnaire(questionnaireRef.current);
    return true;
  };
  const handleQuestionnaireSubmit = (answers: Record<number, QAnswer>) => {
    const open = questionnaireRef.current;
    if (!open) return;
    // Re-entry guard: a held Enter + button click in the same tick must not
    // rebuild the flush plan mid-flush (answers would mis-map to dialogs).
    if (flushRef.current) return;
    const steps = buildFlushSteps(open.questions, answers);
    if (steps.length === 0) {
      closeQuestionnaire();
      return;
    }
    setQuestionnaireSubmitting(true);
    flushRef.current = { steps, nextIndex: 0, questions: open.questions, answers };
    // Answer the held first dialog now; subsequent dialogs arrive via offUi.
    if (!tryFlushStep(open.firstReq, flushRef.current)) {
      // Practically unreachable (title already matched at open; the walker
      // always sends options). Abort honestly — surfacing it as a normal
      // dialog could let a later dialog re-open a misaligned questionnaire.
      respondToUi(open.firstReq, { cancelled: true });
      closeQuestionnaire();
    }
  };
  const handleQuestionnaireCancel = () => {
    const open = questionnaireRef.current;
    if (!open) return;
    // Dismissing any dialog cancels the whole walker (mirrors Esc in the TUI).
    respondToUi(open.firstReq, { cancelled: true });
    closeQuestionnaire();
  };

  useEffect(() => {
    useChatStore.getState().ensure(tabId);
    const offEvent = window.api.onRpcEvent(tabId, (event) => {
      // Liveness clock: ANY frame from pi (event, response, delta) proves the
      // pipe is alive, so it also clears the connection-death banner.
      lastEventAtRef.current = Date.now();
      if (unresponsiveRef.current) flagUnresponsive(null);
      // Responses to MAIN's internal probes (the transcript provider's
      // get_state and its `get_entries {since}` tip probe) are not this
      // component's requests. Letting one reach the `state_ready` branch below
      // would re-enter requestHistory → probe → … (a self-feeding loop), so
      // they are dropped here (shared isInternalProbeId).
      if (isInternalProbeId(event.id)) return;
      if (event.type === "rpc_unresponsive") {
        // Main's post-boot silence watchdog: a command was written and not a
        // single byte came back — the pipe is gone (silently dropped SSH flow,
        // wedged remote process). Definitive, unlike a merely quiet turn.
        flagUnresponsive({
          silentMs: typeof event.silentMs === "number" ? event.silentMs : 0,
          detail: ((event.stderr as string | undefined) ?? "").trim() || null,
        });
        return;
      }
      if (event.type === "rpc_no_output") {
        // Main's zero-output watchdog: the remote produced no bytes at all
        // (auth hang / .bashrc block / pi missing) — same conclusion as the
        // 30s boot timer, but definitive and earlier.
        const st = useChatStore.getState().states[tabId];
        if (!st?.booted && !st?.exited) {
          setBootTimedOut(true);
          setBootTimeoutDetail(((event as { stderr?: string }).stderr ?? "").trim() || null);
        }
        return;
      }
      if (event.type === "response" && event.command === "get_available_models") {
        const data = event.data as { models?: Array<{ id: string; name?: string; provider?: string }> } | undefined;
        if (data?.models) setModelList(data.models);
        return;
      }
      if (event.type === "response" && event.command === "get_available_thinking_levels") {
        const data = event.data as { levels?: string[] } | undefined;
        if (data?.levels) setThinkingLevels(data.levels);
        return;
      }
      if (event.type === "response" && event.command === "set_model") {
        // Model changes invalidate the thinking-level cache: the available
        // levels belong to the selected model, not the provider.
        setThinkingLevels([]);
        if (event.success === false) {
          // Backend refused the switch ("No API key for p/m" from pi's auth
          // check, "Model not found" from a stale menu cache, …). The menu is
          // already closed at this point — without surfacing this the header
          // keeps the old model and the switch silently no-ops (the classic
          // "切了但没换" report). Do NOT optimistically patch or re-query:
          // get_state would just confirm the unchanged old model.
          const errText = typeof event.error === "string" && event.error ? event.error : "未知错误";
          useUiStore.getState().showToast(`切换模型失败：${errText}`, "err");
          return;
        }
        // The response data IS the full Model object (not wrapped in .model).
        const model = event.data as { name?: string; id?: string; provider?: string } | null;
        if (model?.id) {
          useChatStore.getState().patchSessionState(tabId, { model });
        }
        void window.api.tab.rpcSend(tabId, { type: "get_state" });
        return;
      }
      if (event.type === "response" && event.command === "get_state") {
        // fork / clone / new 之后的第一次 get_state：pi 已在另一个会话文件上，让标签页
        // 记录跟过去（侧栏的「当前打开」高亮、标题监听、重开都读它）。
        const switchedTo = (event.data as { sessionFile?: unknown } | undefined)?.sessionFile;
        if (sessionSwitchPendingRef.current && typeof switchedTo === "string" && switchedTo) {
          sessionSwitchPendingRef.current = false;
          void window.api.tab.sessionSwitched(tabId, switchedTo);
        }
        // Wire shape owner: shared/backend-state.ts（ADR 0028 后半刀）。
        // 同一分支服务两个后端：RPC/pi 原生只报 4 字段，SDK worker 报全量。
        const data = decodeBackendState(event.data);
        // 准入谓词照旧：decode 产出的缺席字段不参与判断（RPC 帧天生无
        // steeringMode 等），与旧行内断言的字段集合一致。
        if (data && (data.model || data.thinkingLevel || data.steeringMode || data.followUpMode || data.autoCompactionEnabled !== undefined)) {
          // SDK backend only: pi failed to restore the session's model
          // (e.g. its provider lost auth) and fell back to the default —
          // the TUI prints a banner for this, the chat view used to show
          // nothing, so users saw "different models" across views.
          if (data.modelFallbackMessage && !seenModelFallbackRef.current) {
            seenModelFallbackRef.current = true;
            useUiStore.getState().showToast(`模型恢复失败：${data.modelFallbackMessage}`, "err");
          }
          useChatStore.getState().patchSessionState(tabId, {
            model: data.model ?? null,
            thinkingLevel: data.thinkingLevel ?? null,
            ...(data.steeringMode !== undefined ? { steeringMode: data.steeringMode } : {}),
            ...(data.followUpMode !== undefined ? { followUpMode: data.followUpMode } : {}),
            ...(data.autoCompactionEnabled !== undefined ? { autoCompactionEnabled: data.autoCompactionEnabled } : {}),
          });
          // Session is ready — fetch history. The SDK backend can answer the
          // mount-time get_messages BEFORE the tab is registered in the
          // worker (first open takes ~1.5s), so re-ask on the authoritative
          // ready signal. Guarded so a manual get_state (settings change)
          // doesn't churn history repeatedly.
          const cur = useChatStore.getState().states[tabId];
          if (!cur?.historyLoaded) {
            requestHistory();
            void window.api.tab.rpcSend(tabId, { type: "get_session_stats" });
          }
        }
        return;
      }
      // Main → renderer: the session FILE window is read AND RESOLVED (remote/WSL,
      // transcript handler). Arrives while pi is still booting (get_state measured
      // 7–9.5s vs the file read 2.9s on the same remote): paint the parsed messages
      // NOW, zero extra download. The main process re-checks against pi's live count
      // in the SAME request: on a mismatch it answers `ok:false` and the request's
      // own fallback reads `get_messages` — there is no second notice (a
      // `transcript_recheck` used to exist here and cost one extra 1.28 MB read for
      // the identical 108-message window; see docs/diagnosis/2026-11-04-read-budget.md).
      if (event.type === "transcript_ready") {
        const payload = event as { total?: number; messages?: unknown[]; model?: { provider?: string; modelId: string } | null };
        // 模型先填（它和「历史到没到」无关）：文件里最后一条 model_change 就是答案，
        // 不必等 pi 启动完的 get_state（远端实测 4.58s 的「模型 ▾」）。
        if (payload.model) useChatStore.getState().setSessionModel(tabId, payload.model);
        const st = useChatStore.getState().states[tabId];
        if (!payload.total || !payload.messages?.length || st?.historyLoaded || st?.exited) return;
        // If a mount-time request is already in flight it is waiting inside this very
        // handler (on get_state) and will deliver the same window with verification.
        // Painting here anyway is still correct (same data, verified later) and is
        // what saves the boot wait — so do NOT bail on isInFlight; only avoid a
        // PARALLEL DOWNLOAD, which this path never opens (no IPC read at all).
        window.api.debug.log(`ChatPane(${tabId}) transcript_ready: painting file window early (total=${payload.total})`, "info");
        useChatStore.getState().initMessages(tabId, payload.messages, { total: payload.total });
        return;
      }
      if (event.type === "response" && event.command === "get_session_stats") {
        const data = event.data as { tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }; cost?: number; contextUsage?: { tokens?: number | null; percent?: number | null; contextWindow?: number } } | undefined;
        if (data) {
          setStats({ tokens: data.tokens, cost: data.cost, context: data.contextUsage });
          // The store keeps the number too: the compaction banner explains a long
          // wait with it ("上下文约 120k tokens").
          const tokens = data.contextUsage?.tokens;
          if (typeof tokens === "number") {
            useChatStore.setState((s2) => {
              const cur = s2.states[tabId];
              if (!cur) return {};
              return { states: { ...s2.states, [tabId]: { ...cur, contextTokens: tokens } } };
            });
          }
        }
        return;
      }
      if (event.type === "response" && event.command === "fork") {
        const data = event.data as { text?: string; cancelled?: boolean } | undefined;
        // 失败 / 被扩展拦截都要说出来：以前会话树窗口在发出请求时就报了「已创建新分支」，
        // 这里又只看成功分支 —— 失败时用户看到的是成功提示、而会话没有任何变化。
        if ((event as { success?: boolean }).success === false) {
          const err = (event as { error?: string }).error;
          useUiStore.getState().showToast(`创建分支失败${err ? `：${err}` : ""}`, "err");
          return;
        }
        if (data?.cancelled) {
          useUiStore.getState().showToast("创建分支被扩展拦截，仍在原会话", "err");
          return;
        }
        if (data) {
          // pi 已经切到新会话文件（内容 = 被选中那条用户消息之前的历史）。
          // 按用户选定的行为（2026-11-11）：与 pi 终端 /fork 一致，把那条消息的原文放进
          // 输入框让他改完再发；以前是自动原样重发。
          // requestHistory (NOT a bare get_messages): the transcript is only
          // ever applied via `initMessages`, so a bare send opened a multi-MB
          // RPC transfer whose payload was dropped — and left the chat stuck on
          // the OLD branch. This is the rule already documented for `onNavigated`.
          const before = useChatStore.getState().states[tabId];
          const firstUser = before?.messages.find((m) => m.role === "user");
          const firstText = firstUser?.blocks[0]?.kind === "text" ? firstUser.blocks[0].text : "";
          const branchName = forkSessionName(before?.sessionName, firstText, new Date());
          // 新旧会话分得清：新会话自动命名「原名 · 分支 MM-DD HH:mm」（侧栏另有「分支」角标，
          // 读的是 pi 写在会话头里的 parentSession）。原会话一个字节都不动。
          void window.api.tab.rpcSend(tabId, { type: "set_session_name", name: branchName });
          requestHistory({ preferRpc: true, force: true });
          sessionSwitchPendingRef.current = true;
          void window.api.tab.rpcSend(tabId, { type: "get_state" });
          const text = typeof data.text === "string" ? data.text : "";
          // 草稿读 ref（不是 updater 里的 prev）：提示要在同一拍说清「放没放进去」。
          const placed = !!text.trim() && !inputRef.current.trim();
          if (placed) {
            setInput(text);
            requestAnimationFrame(() => {
              const editor = taRef.current;
              if (editor) {
                editor.focus();
                editor.setSelectionRange(editor.value.length, editor.value.length);
              }
              grow();
            });
          }
          useUiStore.getState().showToast(
            `已切到新分支「${branchName}」，原会话保留不变${text.trim() ? (placed ? "；那条消息已放进输入框，改完再发" : "；输入框里有草稿，原文未放入") : ""}`,
            "ok",
          );
        }
        return;
      }
      if (event.type === "state_ready" && event.reconnected === true) {
        // Main's boot handshake (rpc-session.ts probeState) carrying the
        // reconnect flag: a dropped SSH transport was just re-opened under this
        // SAME tab, so the transcript on screen is the one we had BEFORE the
        // drop while the session file on the server is canonical (pi may have
        // flushed more of the dead turn than we saw). Re-read it, then fall
        // through so the store still gets this frame's model/booted/phase.
        // `force`：掉线前那次请求就算落地了，它的快照也早于这次重连。
        requestHistory({ force: true });
        void window.api.tab.rpcSend(tabId, { type: "get_session_stats" });
      }
      if (event.type === "agent_settled") {
        // Refresh stats after a turn completes.
        void window.api.tab.rpcSend(tabId, { type: "get_session_stats" });
        useChatStore.getState().applyEvent(tabId, event);
        nudgeSessionTitle();
        return;
      }
      useChatStore.getState().applyEvent(tabId, event);
    });
    const offExit = window.api.onRpcExit(tabId, (info) => useChatStore.getState().markExited(tabId, info));
    const offUi = window.api.onRpcUiRequest(tabId, (raw) => {
      const req = raw as unknown as UiRequest;
      const consumed = handleFireAndForget(req, (text) => {
        // An extension's set_editor_text must never destroy a draft the user is
        // typing: fill only an EMPTY composer (the same contract
        // chatStore.restoreInput follows); otherwise keep the draft and leave a
        // clickable hint so the text is not silently thrown away.
        const action = editorTextAction(inputRef.current, text);
        if (!action) return;
        if (action.kind === "hint") {
          setPendingEditorText(action.text);
          return;
        }
        setPendingEditorText(null);
        setInput(action.text);
        // Grow AFTER the commit: the textarea is sized by measurement, so
        // growing now would measure the previous draft and clip a multi-line
        // fill until the user's next keystroke.
        requestAnimationFrame(() => {
          grow();
          taRef.current?.focus();
        });
      });
      if (!consumed) {
        // While flushing answers back, every incoming dialog belongs to the
        // walker — answer it from the flush plan. An unexpected dialog shape
        // aborts the walker honestly (mismatch is essentially impossible;
        // answering out of order would corrupt the question mapping).
        const flush = flushRef.current;
        if (flush) {
          if (tryFlushStep(req, flush)) return;
          respondToUi(req, { cancelled: true });
          closeQuestionnaire();
          return;
        }
        // First walker dialog → open the full questionnaire instead.
        if (!questionnaireRef.current && tryOpenQuestionnaire(req)) return;
        // 会话树在等导航 → 提问停靠到那扇窗的操作栏里（不另开窗口，也不吃掉
        // 后面树上的点击）。窗口关掉后这条规则自然为 false，叠加层接手。
        // 这个值从 store **同步**读：用 props/state 会晚一帧，卡在那一帧上的提问
        // 就画到了叠加层（实测改主意换目标时第二条 Restore Options 就是这样丢的）。
        const docked = docksPrompt({
          treeOpen: treeOpenRef.current,
          navigating: treeNavPending(tabId),
          dockedId: dockedPromptIdRef.current,
          reqId: req.id,
          method: req.method,
        });
        setDockedPromptId(docked ? req.id : null);
        setUiReq(req);
      }
    });

    // Boot history when this tab is first shown. The main process already
    // requests get_state during session creation and forwards it. Re-ask for
    // history UNCONDITIONALLY on mount: with the SDK backend the get_messages
    // response can arrive before this subscription exists (worker is ~50ms vs
    // RPC's ~1.9s), so booted=true from state_ready must not suppress it.
    const st2 = useChatStore.getState().states[tabId];
    // Unconditional within THIS mount: hidden tabs also need history ready for
    // when they're shown, and a remount (terminal view → chat view) must
    // re-read a session that advanced while the chat was unmounted. Not on
    // every `active` flip though — `active` is deliberately NOT a dependency
    // of this effect: a huge remote session's get_messages payload (multi-MB)
    // was re-downloaded and re-parsed on every tab switch, which is what made
    // switching tabs to a long session hang. Mount-time/live events keep the
    // transcript current; explicit paths (new_session/fork/clone/navigate,
    // app_phase ready) re-request history on their own.
    requestHistory();
    void window.api.tab.rpcSend(tabId, { type: "get_session_stats" });
    // Session behavior fields (steeringMode/…) ride on get_state; the boot
    // handshake may have raced the subscription, so re-ask when missing.
    //
    // `booting` at mount = this renderer never saw the boot frame. Main emits
    // `state_ready` exactly once (rpc-session probeState), so a renderer that is
    // born AFTER pi booted — a reload, dev HMR, crash recovery — used to keep
    // 「正在启动 Pi…」 above the composer forever, on every tab, hidden ones
    // included (diagnose-boot-status.mjs --reload: 15s+ with the transcript
    // already on screen). Ask once per tab; the response path below turns it
    // into `state_ready`. A send that fails means the process is gone: the exit
    // event went to the previous renderer, so recover it from tab:list.
    const missedBoot = st2.turn.phase === "booting";
    if (missedBoot || (activeRef.current && st2.steeringMode === undefined)) {
      void window.api.tab.rpcSend(tabId, { type: "get_state" }).then(async (ok) => {
        if (ok || !missedBoot) return;
        const tab = (await window.api.tab.list()).find((t) => t.id === tabId);
        if (tab?.exit && useChatStore.getState().states[tabId]?.turn.phase === "booting") {
          useChatStore.getState().markExited(tabId, tab.exit);
        }
      });
    }
    return () => {
      offEvent();
      offExit();
      offUi();
    };
  }, [tabId, requestHistory]);

  // Session commands for the slash popup / skill chips / extension badge.
  // Per-tab cache in commands.ts; get_commands is static per session.
  useEffect(() => {
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // One delayed retry when the read failed. On a cold remote host get_commands
    // takes 10-21s and can miss the 20s budget; before this, that left the slash
    // popup and the skill chips silently showing built-ins only for the whole
    // session (the failure was never surfaced anywhere).
    const load = (force: boolean): void => {
      void fetchCommands(tabId, force).then((r) => {
        if (cancelled) return;
        if (r.error) {
          window.api.debug.log(
            `[commands] tab ${tabId}: get_commands 读取失败（${r.error}）—— 扩展/skill 命令暂不可见`,
            "warn",
          );
          if (!force) {
            retry = setTimeout(() => load(true), 1500);
            return;
          }
        }
        setCommands(r.commands);
      });
    };
    load(false);
    return () => {
      cancelled = true;
      if (retry !== undefined) clearTimeout(retry);
    };
  }, [tabId]);

  // NOTE: there used to be an effect here that sent a bare
  // `rpcSend(get_messages)` when the active tab had no messages. It was removed
  // because nothing consumed its response: `chatStore.applyEvent` has no
  // `get_messages` branch (history is applied only by `initMessages`, reached
  // via `requestHistory`'s own request id), and main has no side effect on that
  // response (session linkage comes from `get_state` — see pty.ts:1568).
  // So it opened an UNGATED, UN-COALESCED multi-MB transfer on the serial RPC
  // command loop whose payload was discarded, re-firing on every remount while
  // history happened to be empty (the bare `SEND get_messages` every ~30s in
  // pipi-debug.log). History is owned by `requestHistory`: gated, file-first,
  // and retried on `state_ready`.

  // Model config hot-sync: the ModelConfigDialog bumps modelConfigSavedAt
  // (with a target payload) after saving ~/.pi/agent/models.json (locally or
  // via SFTP). Running pi processes never re-read those files on their own
  // (even pi's /reload doesn't refresh the model registry), so this invokes
  // the shipped pipi-model-sync extension command — ctx.modelRegistry.refresh()
  // inside the live session. The prompt is gated on get_commands (an unknown
  // slash command would leak into the transcript as a user message); the
  // prompt's own response frame is the completion signal (extension commands
  // never start an agent run, so there is no agent_settled to await).
  // After completion the two header caches are dropped and re-fetched.
  const modelConfigSavedAt = useUiStore((s) => s.modelConfigSavedAt);
  const modelConfigTarget = useUiStore((s) => s.modelConfigTarget);
  const seenModelSaveRef = useRef(modelConfigSavedAt);
  useEffect(() => {
    if (modelConfigSavedAt === seenModelSaveRef.current) return;
    seenModelSaveRef.current = modelConfigSavedAt;
    const target = modelConfigTarget;
    const tab = useTabsStore.getState().tabs.find((t) => t.id === tabId);
    // Scope the sync to tabs the save actually applies to (pure predicate in
    // model-sync.ts: local saves reach SDK + local-rpc chat tabs; remote/WSL
    // saves reach tabs on exactly that profile).
    if (!modelSyncAppliesTo(target, tab)) return;
    // Listener + fallback timer live in the effect scope so cleanup reaps
    // both even when the save supersedes an in-flight handshake.
    let cancelled = false;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let offResp: (() => void) | null = null;
    const settle = () => {
      if (cancelled) return;
      cancelled = true;
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = null;
      offResp?.();
      offResp = null;
      setModelList([]);
      setThinkingLevels([]);
      void window.api.tab.rpcSend(tabId, { type: "get_available_models" });
    };
    void (async () => {
      try {
        // Does this session know the shipped extension command?
        // Extension binding is deliberately deferred for SDK tabs. A save can
        // therefore race the first get_commands response and see no
        // pipi-model-sync yet. Probe a few times instead of permanently
        // abandoning the hot-sync (old pi versions still get a bounded wait).
        const probe = await waitForModelSyncCommand(
          () => window.api.tab.rpcRequest(tabId, { type: "get_commands" }, 10000),
          () => cancelled,
        );
        if (!probe) return;
        const { response: cmds, known } = probe;
        if (!cmds.success) {
          // Used to be completely silent: this probe times out on hosts that
          // answer get_commands in 10-21s, the config is then never pushed, and
          // the tab keeps a stale model with nothing in the log to explain it.
          window.api.debug.log(
            `[commands] tab ${tabId}: get_commands 失败（${cmds.error ?? "无响应"}）—— 未调用 pipi-model-sync`,
            "warn",
          );
          return;
        }
        if (!known) {
          window.api.debug.log(
            `[model-sync] tab ${tabId}: 三次探测后仍未发现 pipi-model-sync，模型配置未热同步；需检查扩展加载或重启标签页`,
            "warn",
          );
          return;
        }
        // Invoke it. The prompt response arrives the moment the extension
        // handler finishes; keep the menu cache dirty until then.
        const reqId = `sync-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        offResp = window.api.onRpcEvent(tabId, (event) => {
          if (event.type !== "response" || event.id !== reqId) return;
          // Success OR an explicit error response both mean the command
          // dispatch has finished — refresh the menu either way.
          settle();
        });
        const sent = await window.api.tab.rpcSend(tabId, { type: "prompt", message: "/pipi-model-sync", expandPromptTemplates: true, id: reqId });
        if (cancelled) return;
        if (!sent) {
          // Session gone — drop the listener quietly.
          cancelled = true;
          offResp?.();
          offResp = null;
          return;
        }
        // No response within the window: treat as settled anyway so a long
        // turn can't leave the menu stale — a fresh get_available_models is
        // harmless against the same snapshot.
        settleTimer = setTimeout(settle, 15000);
      } catch {
        /* rpcRequest can only resolve; this path is belt-and-braces */
      }
    })();
    return () => {
      cancelled = true;
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = null;
      offResp?.();
      offResp = null;
    };
  }, [modelConfigSavedAt, modelConfigTarget, tabId]);

  useEffect(() => {
    // credentials, …), stop the spinner after 30s and point at the fallback.
    const timer = setTimeout(() => {
      const st = useChatStore.getState().states[tabId];
      if (!st?.booted && !st?.exited) setBootTimedOut(true);
    }, 30000);
    return () => clearTimeout(timer);
  }, [tabId]);

  useEffect(() => () => {
    if (completionTimer.current) clearTimeout(completionTimer.current);
  }, []);

  useEffect(() => {
    if (state?.turn.phase !== "completed") return;
    setCompletionVisible(true);
    if (completionTimer.current) clearTimeout(completionTimer.current);
    completionTimer.current = setTimeout(() => setCompletionVisible(false), 2500);
  }, [state?.turn.phase]);

  const isStreaming = !!state?.isStreaming;
  const exited = !!state?.exited;
  // 目标机的 pi 明确不在 / 跑不起来时，这件事由上方通知条说（它是唯一带动作的
  // 那个面）；下面再来一条「Pi 进程异常退出 · bash: pi: command not found」只是
  // 把同一件事说第二遍（实测反馈「上面有，下面也有，很乱」）。`drifted-*` 不在
  // 此列：那种目标上的 pi 是能跑的，会话真的崩了就是另一件事。
  const piUnusable = useUiStore((s) => {
    const info = s.updateInfo;
    if (!info || info.targetTabId !== tabId) return false;
    return info.drift.state === "absent" || info.drift.state === "unrunnable";
  });

  // Reconnect and continue the same session: close the dead tab and spawn a
  // fresh backend (same remote profile / session file). Pi sessions live on
  // disk, so resuming is cheap — the process itself cannot be revived.
  const resumeSession = async () => {
    if (switchBusy) return;
    setSwitchBusy(true);
    try {
      const tabsState = useTabsStore.getState();
      const tab = tabsState.tabs.find((t) => t.id === tabId);
      const info = await window.api.remote.getInfo(tabId);
      const cwd = tabsState.cwd || ".";
      await window.api.tab.close(tabId);
      useChatStore.getState().clear(tabId);
      let id: string;
      if ((info as { isWsl?: boolean } | null)?.isWsl) {
        const w = info as { host: string; path?: string };
        id = await window.api.tab.create({ cwd, sessionPath: tab?.sessionPath, wsl: { distro: w.host, path: w.path } });
      } else if (info) {
        id = await window.api.tab.create({
          cwd,
          sessionPath: tab?.sessionPath,
          remote: {
            host: info.host,
            user: info.user,
            port: info.port,
            path: info.path,
            password: info.password,
            startPi: info.startPi,
            agentDir: (info as { agentDir?: string }).agentDir,
          },
        });
      } else {
        id = await window.api.tab.create({ cwd, sessionPath: tab?.sessionPath, continueRecent: tab?.sessionPath ? undefined : true });
      }
      useTabsStore.getState().selectTab(id);
    } catch (e) {
      useUiStore.getState().showToast(`重新连接失败: ${e instanceof Error ? e.message : String(e)}`, "err");
    } finally {
      setSwitchBusy(false);
    }
  };
  const phase = state?.turn.phase ?? "booting";
  // "Where does this session run" — read from the tab record (remote/WSL tabs
  // keep the project in remoteDir: their cwd is the local app directory).
  const project = useTabsStore(
    useShallow((s) => {
      const label = projectLabelForTab(s.tabs.find((t) => t.id === tabId));
      return label ? { short: label.short, full: label.full } : null;
    }),
  );
  const phaseLabel: Record<string, string> = {
    booting: "正在启动 Pi…",
    ready: "已就绪",
    // `detail` wins when set: a message held back until the previous turn
    // finishes stopping must SAY so, not claim it was already sent.
    submitting: state?.turn.detail ?? "已发送，等待 Pi 开始处理…",
    accepted: "Pi 已受理，等待模型响应…",
    // `detail` 优先：同一相里也有需要说清的话（「工具已返回，等待模型…」
    // 「摘要已生成，继续本轮」）—— 改前这些 detail 被写进 turn 却没人显示。
    thinking: state?.turn.detail ?? "正在思考…",
    streaming: "正在回复…",
    tool: state?.turn.detail ?? "正在执行工具…",
    retrying: "模型暂时不可用，正在重试…",
    compacting: "正在压缩上下文…",
    queued: state?.turn.detail ?? "消息已排队",
    cancelling: "正在停止…",
    cancelled: "■ 已停止",
    completed: state?.turn.detail ?? "✓ Agent 已完成",
    failed: state?.turn.detail ?? "本轮出现错误",
    // Auto-reconnect (rpc-session.ts): the tab re-opens itself, so this line
    // carries the attempt count and the backoff instead of a dead banner.
    reconnecting: state?.turn.detail ?? "连接已断开，正在自动重连…",
    exited: "Pi 已退出",
  };
  const phaseActive = !["ready", "completed", "failed", "exited", "cancelled"].includes(phase);

  // Live elapsed clock while the agent is working — the "已运行 Xs" on the
  // banner makes a long think/tool run obviously alive instead of hung.
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!phaseActive) {
      setElapsed(0);
      return;
    }
    const t = setInterval(() => setElapsed((n) => n + 1), 1000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phaseActive, phase]);

  /** Set/clear the connection-death banner (ref keeps the event handler cheap). */
  const flagUnresponsive = (value: { silentMs: number; detail?: string | null } | null) => {
    unresponsiveRef.current = !!value;
    setUnresponsive(value);
  };

  /**
   * Remote/WSL tab titles follow the session LIST, and that list is lazily
   * refreshed (12s cache + 4s poll) and its labels come from background
   * hydration — so a brand-new session's name can take ~20s to reach the tab
   * while the sidebar already shows it. One targeted listRemote call right
   * after a turn settles prioritizes that project's hydration (main marks the
   * cache priority 2), which runs emitRemoteSessionsUpdated → the tab title
   * sync, within a second or two. Local tabs are not nudged: their titles come
   * from the session-file watcher, which is immediate.
   */
  const titleNudgeRef = useRef<{ initial: string; attempts: number } | null>(null);
  const nudgeSessionTitle = () => {
    const tab = useTabsStore.getState().tabs.find((t) => t.id === tabId);
    if (!tab || (!tab.isRemote && !tab.isWsl)) return;
    const seen = (titleNudgeRef.current ??= { initial: tab.title, attempts: 0 });
    // Stop as soon as a real title replaced the placeholder (project/folder
    // name) the tab was born with, and never poll in a loop.
    if (tab.title !== seen.initial || seen.attempts >= 3) return;
    seen.attempts += 1;
    void window.api.session.listRemote(tabId, tab.remoteDir || tab.cwd).catch(() => {});
  };

  // Connection watchdog. Two failures look identical in the UI while a turn is
  // running and both end in "已发送，等待 Pi 开始处理…" forever:
  //   1. the transport died (SSH flow silently dropped, remote process wedged)
  //      yet no exit ever reaches us;
  //   2. pi is alive but stuck inside prompt preflight (waiting on the provider
  //      or an extension hook) and will never emit a single event.
  // A silent turn alone proves nothing — a long tool run is legitimately quiet —
  // so the verdict comes from a read-only probe: only an UNANSWERED probe
  // declares the connection dead. get_session_stats is the cheap command that
  // cannot disturb the turn (unlike get_state, which refreshes UI state).
  useEffect(() => {
    if (!phaseActive) return;
    let cancelled = false;
    const tick = setInterval(() => {
      if (probeInFlightRef.current || unresponsiveRef.current || exited) return;
      const silentMs = Date.now() - lastEventAtRef.current;
      if (silentMs < NO_RESPONSE_PROBE_MS) return;
      probeInFlightRef.current = true;
      void window.api.tab
        .rpcRequest(tabId, { type: "get_session_stats" }, PROBE_TIMEOUT_MS)
        .then((res) => {
          probeInFlightRef.current = false;
          if (cancelled) return;
          // Answered → pi is alive, just quiet. Any event also bumps the clock.
          if (res.success) return;
          flagUnresponsive({ silentMs: Date.now() - lastEventAtRef.current, detail: null });
        })
        .catch(() => {
          probeInFlightRef.current = false;
        });
    }, 5000);
    return () => {
      cancelled = true;
      clearInterval(tick);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phaseActive, tabId, exited]);

  // pi refused the prompt before it entered the transcript: hand the text back
  // to the composer. Losing a long prompt behind a spinner is the failure mode
  // users report as "发了没反应".
  const restoreInput = state?.restoreInput;
  useEffect(() => {
    if (!restoreInput) return;
    const text = useChatStore.getState().consumeRestoreInput(tabId);
    if (!text) return;
    setInput((prev) => (prev.trim() ? prev : text));
    requestAnimationFrame(() => taRef.current?.focus());
  }, [restoreInput, tabId]);

  const grow = () => {
    const ta = taRef.current;
    if (!ta) return;
    // ① 高度补上 border-box 的边框（0.5px × 2）：`scrollHeight` 不含边框而
    //    `clientHeight` 含，直接设 `height = scrollHeight` 会留下一个永久的 1px
    //    「溢出」→ 9px 滚动条卡在输入框右侧不消失（用户报告的「灰色竖块」）。
    // ② 再加 2px 余量：高度恰好等于内容时，行高的亚像素舍入会让浏览器把内容
    //    判成溢出 1px，滚动条一来一回闪（实测偶数行必现，+2px 后 1–5 行全绿）。
    ta.style.height = "auto";
    const borderExtra = ta.offsetHeight - ta.clientHeight;
    ta.style.height = `${Math.min(Math.max(ta.scrollHeight + borderExtra + 2, 40), 180)}px`;
  };

  const executeBuiltinSlash = async (text: string, commit: () => void): Promise<boolean> => {
    const m = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!m) return false;
    const name = m[1];
    const args = (m[2] ?? "").trim();
    switch (name) {
      case "new": {
        const res = await window.api.tab.rpcRequest(tabId, { type: "new_session" }, 20000);
        if (!res.success) {
          useUiStore.getState().showToast(res.error ?? "新会话失败", "err");
          return true;
        }
        // requestHistory, not a bare get_messages: a bare send's payload is
        // dropped, so the new (empty) session's transcript would never replace
        // the old one. preferRpc: this follows a state change, so pi's LIVE
        // state is authoritative (the file may not have the new session yet).
        // force: 会话身份变了，飞行途中那次请求的快照属于旧会话。
        requestHistory({ preferRpc: true, force: true });
        sessionSwitchPendingRef.current = true;
        void window.api.tab.rpcSend(tabId, { type: "get_state" });
        void window.api.tab.rpcSend(tabId, { type: "get_session_stats" });
        commit();
        return true;
      }
      case "compact": {
        // Mark it BEFORE the RPC goes out: pi emits compaction_start on the tick
        // it accepts the command, and `reason` is "manual" for BOTH a user
        // /compact and the guard's own ctx.compact() — this flag is the only way
        // the banner can say which one it was (see manualCompactPendingAt).
        useChatStore.getState().expectManualCompact(tabId);
        // A dropped compact used to look identical to a successful one: the
        // boolean rpcSend returns was ignored and the turn just never compacted.
        const sent = await window.api.tab.rpcSend(tabId, { type: "compact" });
        if (sent) commit();
        else useUiStore.getState().showToast("压缩失败：会话已断开", "err");
        return true;
      }
      case "tree":
        commit();
        setTreeOpen(true);
        return true;
      case "model":
        commit();
        setSessionMenuOpen(false);
        setModelMenuOpen(true);
        setModelView("providers");
        if (modelList.length === 0) void window.api.tab.rpcSend(tabId, { type: "get_available_models" });
        return true;
      case "name": {
        if (!args) return false; // no args → caller inserts the template
        if (/^<.+>$/.test(args)) {
          useUiStore.getState().showToast("请把 <会话名> 替换成实际名称", "err");
          return true;
        }
        const res = await window.api.tab.rpcRequest(tabId, { type: "set_session_name", name: args }, 15000);
        if (!res.success) {
          useUiStore.getState().showToast(res.error ?? "设置会话名失败", "err");
          return true;
        }
        void window.api.tab.rpcSend(tabId, { type: "get_state" });
        commit();
        return true;
      }
      case "session": {
        commit();
        void window.api.tab.rpcSend(tabId, { type: "get_session_stats" });
        const st = useChatStore.getState().states[tabId];
        const bits = [st?.sessionName || "未命名会话", st?.modelName || "未选模型", st?.thinkingLevel || "thinking:-"];
        useUiStore.getState().showToast(bits.join(" · "), "ok");
        return true;
      }
      case "clone": {
        const res = await window.api.tab.rpcRequest(tabId, { type: "clone" }, 20000);
        const cancelled = (res.data as { cancelled?: boolean } | undefined)?.cancelled === true;
        if (!res.success) {
          useUiStore.getState().showToast(res.error ?? "克隆会话失败", "err");
          return true;
        }
        if (cancelled) {
          useUiStore.getState().showToast("克隆被扩展拦截", "err");
          return true;
        }
        // force: 会话身份变了（同 `new`）。Clone switches the active branch to the new session: reload history
        // and session state from the new session file. requestHistory, not a
        // bare get_messages — the latter's payload is dropped. preferRpc: the
        // file cannot be trusted to hold the new session yet.
        requestHistory({ preferRpc: true, force: true });
        sessionSwitchPendingRef.current = true;
        void window.api.tab.rpcSend(tabId, { type: "get_state" });
        void window.api.tab.rpcSend(tabId, { type: "get_session_stats" });
        commit();
        useUiStore.getState().showToast("已克隆到新会话", "ok");
        return true;
      }
      case "copy": {
        const st = useChatStore.getState().states[tabId];
        const lastAssistant = [...(st?.messages ?? [])].reverse().find((m) => m.role === "assistant");
        const text = lastAssistant?.blocks
          .filter((b) => b.kind === "text")
          .map((b) => b.text)
          .join("\n\n")
          .trim();
        if (!text) {
          useUiStore.getState().showToast("没有可复制的助手消息", "err");
          return true;
        }
        try {
          await navigator.clipboard.writeText(text);
          commit();
          useUiStore.getState().showToast("已复制上一条助手消息", "ok");
        } catch {
          useUiStore.getState().showToast("复制失败", "err");
        }
        return true;
      }
      case "fork":
        commit();
        setTreeOpen(true);
        useUiStore.getState().showToast("在会话树中选择一条用户消息后可创建新分支", "ok");
        return true;
      case "settings":
        commit();
        useUiStore.getState().openAppDialog("model-config");
        return true;
      case "export": {
        // RPC/SDK both support export_html; default path = session dir + name.
        const st = useChatStore.getState().states[tabId];
        const base = st?.sessionName || st?.modelName || "session";
        const safe = base.replace(/[^\w\u4e00-\u9fa5-]+/g, "-").slice(0, 60) || "session";
        const res = await window.api.tab.rpcRequest(
          tabId,
          { type: "export_html", outputPath: `${safe}.html` },
          30000,
        );
        if (res.success) {
          commit();
          const p = (res.data as { path?: string } | undefined)?.path;
          useUiStore.getState().showToast(`已导出：${p ?? "HTML"}`, "ok");
        } else {
          useUiStore.getState().showToast(res.error ?? "导出失败", "err");
        }
        return true;
      }
      case "reload": {
        const tabMode = useTabsStore.getState().tabs.find((tab) => tab.id === tabId)?.mode;
        // `reload` is an SDK session operation, not a pi RPC protocol
        // command. Sending it through the remote/WSL RPC transport makes pi
        // answer "Unknown command: reload" even though get_commands exposes
        // the built-in command list. Never forward an unsupported protocol
        // command; explain the transport difference instead.
        if (tabMode !== "sdk") {
          useUiStore.getState().showToast("远程/WSL 聊天暂不支持 reload，请切换到终端视图后执行 /reload", "err");
          return true;
        }
        const res = await window.api.tab.rpcRequest(tabId, { type: "reload" }, 30000);
        if (res.success) {
          commit();
          useUiStore.getState().showToast("已重新加载扩展 / 技能 / 模板", "ok");
          // Commands may have changed — refresh the slash menu cache.
          invalidateCommands(tabId);
          void fetchCommands(tabId, true).then((r) => {
            // A failed read is not a command list: applying it would replace the
            // menu with mirror built-ins, i.e. drop exactly the extension commands
            // the reload was meant to refresh. Keep what we had.
            if (r.error) {
              window.api.debug.log(`[commands] tab ${tabId}: reload 后重读命令失败（${r.error}）—— 沿旧列表`, "warn");
              return;
            }
            setCommands(r.commands);
          });
        } else {
          useUiStore.getState().showToast(res.error ?? "reload 仅支持 SDK 后端", "err");
        }
        return true;
      }
      case "resume":
        commit();
        // Open the tree dialog (session history) — resume = navigate to a
        // past point; switching to a different session file is available via
        // the sidebar session list.
        setTreeOpen(true);
        useUiStore.getState().showToast("在会话树中选择历史位置继续（切换会话请用侧边栏）", "ok");
        return true;
      default:
        return false;
    }
  };

  const runBuiltinSlash = async (text: string): Promise<boolean> => {
    try {
      return await submissionRef.current.run(
        (commit) => executeBuiltinSlash(text, commit),
        () => setInput(""),
      );
    } catch (error) {
      useUiStore.getState().showToast(`命令执行失败：${error instanceof Error ? error.message : String(error)}`, "err");
      return true;
    }
  };

  const send = async () => {
    const text = input.trim();
    if ((!text && pendingAttachments.length === 0) || state?.exited || attachingFilesRef.current || submissionRef.current.busy) return;
    const now = Date.now();
    if (now - lastSendAtRef.current < 300) return; // double-fire guard
    lastSendAtRef.current = now;
    if (pendingAttachments.length === 0 && await runBuiltinSlash(text)) {
      setSlashOpen(false);
      return;
    }
    if (attachingFilesRef.current) return;
    attachingFilesRef.current = true;
    setAttachingFiles(true);
    const mentionedPaths = fileMentionPaths(text);
    const attachments: string[] = [attachmentContext(pendingAttachments)];
    const images = pendingAttachments.flatMap((file) => file.image ? [file.image] : []);
    let attachmentChars = pendingAttachments.reduce((total, file) => total + (file.content?.length ?? 0), 0);
    try {
    for (const path of mentionedPaths.slice(0, 8)) {
      const result = await window.api.file.read(tabId, path, undefined, true);
      if (result.error) {
        // Silent degrade: keep the authored @path in the message text — pi
        // has its own read tool and can fetch the file itself. Blocking with
        // an error toast was wrong: an unreferencable file is not the user's
        // mistake to fix, and the mention is still useful to the agent.
        continue;
      }
      if (result.image) {
        images.push({ type: "image", data: result.image.base64, mimeType: result.image.mimeType });
        attachments.push(`\n\n[已附加图片：${path}]`);
      } else if (!result.isBinary) {
        const remaining = 120_000 - attachmentChars;
        if (remaining <= 0) break;
        const content = result.content.slice(0, remaining);
        attachmentChars += content.length;
        attachments.push(`\n\n<file path="${path}">\n${content}${result.truncated ? "\n[文件过大，内容已截断]" : ""}\n</file>`);
      }
      // Binary (or oversized image beyond the preview cap): same silent
      // degrade — the @path text stays, pi fetches it with its own tools.
    }
    // Keep the authored @path in the visible chat history; only Pi receives
    // the expanded <file> context, matching the native TUI's UX.
    logViewport(`SEND chars=${text.length}`);
    bumpSendEpoch();
    const visibleText = [text, ...pendingAttachments.map((file) => `[附件：${file.name}]`)].filter(Boolean).join("\n");
    useChatStore.getState().sendPrompt(tabId, `${text || "请查看附件。"}${attachments.join("")}`, images.length ? images : undefined, visibleText);
    setPendingAttachments([]);
    setInput((current) => current === input ? "" : current);
    // The extension's awaited text was about the draft that just went out;
    // keeping the hint up offers to paste it into an empty box for no reason.
    setPendingEditorText(null);
    setSlashOpen(false);
    setMentionOpen(false);
    } catch (error) {
      useUiStore.getState().showToast(`读取引用文件失败: ${error instanceof Error ? error.message : String(error)}`, "err");
    } finally {
      attachingFilesRef.current = false;
      setAttachingFiles(false);
    }
    requestAnimationFrame(() => {
      if (!activeRef.current || document.activeElement !== taRef.current) return;
      grow();
    });
  };

  /** Insert a slash command token, or execute simple builtins immediately. */
  const insertCommand = async (cmd: SessionCommand) => {
    if (submissionRef.current.busy || attachingFilesRef.current) return;
    if (cmd.supportedInChat === false) {
      useUiStore.getState().showToast(`/${cmd.name} 仅支持原生 pi TUI`, "err");
      setSlashOpen(false);
      return;
    }
    if (cmd.source === "builtin") {
      // Run builtins immediately (model→picker, tree/fork→tree dialog, …).
      // runBuiltinSlash returns false for builtins that need an argument
      // template (login, name without args) — fall through to insertion.
      const handled = await runBuiltinSlash(`/${cmd.name}`);
      if (handled) {
        setSlashOpen(false);
        return;
      }
    }
    const ta = taRef.current;
    const caret = ta?.selectionStart ?? input.length;
    const token = commandTokenAt(input, caret);
    setInput(
      token
        ? replaceCommandToken(input, token.start, token.query.length, cmd.name, cmd.argumentHint)
        : input
          ? `${input} /${cmd.name}${cmd.argumentHint ? ` ${cmd.argumentHint}` : ""} `
          : `/${cmd.name}${cmd.argumentHint ? ` ${cmd.argumentHint}` : ""} `,
    );
    setSlashOpen(false);
    requestAnimationFrame(() => {
      taRef.current?.focus();
      grow();
    });
  };

  /** Optimistic local update for session-behavior settings; get_state
   *  returns the authoritative value right after. */
  const patchSessionState = (extra: { steeringMode?: string; followUpMode?: string; autoCompactionEnabled?: boolean }) =>
    useChatStore.getState().patchSessionState(tabId, extra);

  const slashList = useMemo(() => filterCommands(commands, slashQuery), [commands, slashQuery]);
  /** 本会话发现的技能（get_commands 的 source === "skill"）：输入框上方一排可点的芯片。 */
  const skillCommands = useMemo(() => commands.filter((c) => c.source === "skill"), [commands]);
  const commandMode = useTabsStore((s) => s.tabs.find((tab) => tab.id === tabId)?.mode);
  const visibleCommands = useMemo(
    () => commands.map((command) => command.name === "reload" && commandMode !== "sdk"
      ? { ...command, supportedInChat: false, description: `${command.description ?? "重新加载扩展"}（远程/WSL 请在终端执行）` }
      : command),
    [commands, commandMode],
  );
  const visibleSlashList = useMemo(() => filterCommands(visibleCommands, slashQuery), [visibleCommands, slashQuery]);

  /** 技能芯片：把 `/skill:name ` 接到输入框（与 `/` 菜单选中同一条路）。 */
  const insertSkill = (name: string) => {
    setInput((v) => (v ? `${v} /${name} ` : `/${name} `));
    setSlashOpen(false);
    requestAnimationFrame(() => {
      taRef.current?.focus();
      grow();
    });
  };

  const insertMention = (file: FileMention) => {
    const ta = taRef.current;
    const caret = ta?.selectionStart ?? input.length;
    const token = fileMentionTokenAt(input, caret);
    if (!token) return;
    const nextValue = replaceFileMention(input, token, file.path);
    // Selecting a file completes the mention. Invalidate the in-flight query
    // before changing the controlled textarea; otherwise its response can
    // keep the old completion lifecycle alive while the user continues typing.
    if (mentionTimerRef.current) clearTimeout(mentionTimerRef.current);
    mentionTimerRef.current = null;
    mentionRequestRef.current += 1;
    setInput(nextValue);
    setMentionOpen(false);
    setSlashOpen(false);
    requestAnimationFrame(() => {
      const editor = taRef.current;
      if (editor) {
        editor.focus();
        editor.setSelectionRange(nextValue.length, nextValue.length);
      }
      grow();
    });
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // IME composition: Enter/Arrow keys belong to the composition, not the
    // popup. Bail before any slash handling so committing Chinese text works.
    if (!e.nativeEvent.isComposing && mentionOpen) {
      const list = filterFileMentions(mentionFiles, mentionQuery);
      if (e.key === "ArrowDown") { e.preventDefault(); setMentionIndex((i) => list.length ? (i + 1) % list.length : 0); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setMentionIndex((i) => list.length ? (i - 1 + list.length) % list.length : 0); return; }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        const file = list[Math.min(mentionIndex, Math.max(list.length - 1, 0))];
        if (file) { e.preventDefault(); insertMention(file); return; }
        if (e.key === "Tab") return;
      }
      if (e.key === "Escape") { e.preventDefault(); setMentionOpen(false); return; }
    }
    if (!e.nativeEvent.isComposing && slashOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashIndex((i) => (slashList.length ? (i + 1) % slashList.length : 0));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashIndex((i) => (slashList.length ? (i - 1 + slashList.length) % slashList.length : 0));
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        const idx = Math.min(slashIndex, Math.max(slashList.length - 1, 0));
        const cmd = slashList[idx];
        if (cmd) {
          e.preventDefault();
          insertCommand(cmd);
          return;
        }
        // No match: Enter falls through to send, Tab just moves on.
        if (e.key === "Tab") return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashOpen(false);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      recallRef.current = RECALL_IDLE;
      send();
      return;
    }
    if (
      (e.key === "ArrowUp" || e.key === "ArrowDown") &&
      !e.nativeEvent.isComposing && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey &&
      !slashOpen && !mentionOpen
    ) {
      const ta = e.currentTarget;
      const msgs = useChatStore.getState().states[tabId]?.messages ?? [];
      const texts = msgs.filter((m) => m.role === "user").map((m) => (m.blocks[0]?.kind === "text" ? m.blocks[0].text : ""));
      const step = recallStep(recallEntries(texts), recallRef.current, e.key === "ArrowUp" ? "up" : "down", ta.value, ta.selectionStart ?? 0);
      if (!step) return;
      e.preventDefault();
      recallRef.current = step.state;
      setInput(step.text);
      requestAnimationFrame(() => {
        const editor = taRef.current;
        if (editor) editor.setSelectionRange(step.text.length, step.text.length);
        grow();
      });
    }
  };

  /** Recompute the slash popup state from the caret position (typing,
   *  caret-only moves via arrows/clicks — onChange alone misses those). */
  const syncInputMenus = (v: string, caret: number) => {
    const mention = fileMentionTokenAt(v, caret);
    if (mention) {
      setMentionQuery(mention.query);
      setMentionOpen(true);
      setMentionIndex(0);
      setSlashOpen(false);
      if (mentionTimerRef.current) clearTimeout(mentionTimerRef.current);
      const request = ++mentionRequestRef.current;
      setMentionsLoading(true);
      mentionTimerRef.current = setTimeout(() => {
        mentionTimerRef.current = null;
        void window.api.file.searchMentions(tabId, mention.query).then((result) => {
          if (request !== mentionRequestRef.current) return;
          // A transient remote/SFTP failure must not erase usable candidates
          // and masquerade as an empty search result.
          if (result.error) {
            useUiStore.getState().showToast(result.error, "err");
            return;
          }
          setMentionFiles(result.files);
        }).catch(() => {
          if (request === mentionRequestRef.current) useUiStore.getState().showToast("搜索项目文件失败", "err");
        }).finally(() => {
          if (request === mentionRequestRef.current) setMentionsLoading(false);
        });
      }, 180);
      return;
    }
    if (mentionTimerRef.current) clearTimeout(mentionTimerRef.current);
    mentionTimerRef.current = null;
    mentionRequestRef.current += 1;
    setMentionOpen(false);
    const token = commandTokenAt(v, caret);
    if (token) {
      setSlashQuery(token.query);
      setSlashOpen(true);
      setSlashIndex(0);
    } else {
      setSlashOpen(false);
    }
  };

  const addAttachments = async (files: File[]) => {
    if (exited || attachingFilesRef.current || files.length === 0) return;
    attachingFilesRef.current = true;
    setAttachingFiles(true);
    try {
      const additions: ComposerAttachment[] = [];
      let textChars = pendingAttachments.reduce((n, file) => n + (file.content?.length ?? 0), 0);
      for (const file of files) {
        if (pendingAttachments.length + additions.length >= MAX_ATTACHMENTS) {
          useUiStore.getState().showToast(`最多添加 ${MAX_ATTACHMENTS} 个附件`, "err");
          break;
        }
        try {
          const attachment = await readComposerAttachment(file);
          const chars = attachment.content?.length ?? 0;
          if (textChars + chars > MAX_TEXT_CHARS) throw new Error("附件文本总量超过 120,000 字符限制");
          textChars += chars;
          additions.push(attachment);
        } catch (error) {
          useUiStore.getState().showToast(error instanceof Error ? error.message : String(error), "err");
        }
      }
      setPendingAttachments((current) => [...current, ...additions]);
    } finally {
      attachingFilesRef.current = false;
      setAttachingFiles(false);
      taRef.current?.focus();
    }
  };

  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.items)
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (files.length === 0) return;
    e.preventDefault();
    void addAttachments(files);
  };

  const switchToTerminal = async () => {
    setSwitchBusy(true);
    try {
      await window.api.tab.rpcSwitchToTerminal(tabId);
      // tabs:update flips this tab to mode "pty"; TerminalPane re-renders.
    } catch (e) {
      useUiStore.getState().showToast(`切换到终端视图失败: ${e instanceof Error ? e.message : String(e)}`, "err");
    } finally {
      setSwitchBusy(false);
    }
  };

  // Model list grouped by provider (first level = providers, second = models).
  const modelsByProvider = useMemo(() => {
    const map: Record<string, typeof modelList> = {};
    for (const m of modelList) {
      const p = m.provider ?? m.id.split("/")[0] ?? "其他";
      (map[p] ??= []).push(m);
    }
    return map;
  }, [modelList]);
  const providers = useMemo(() => Object.keys(modelsByProvider).sort(), [modelsByProvider]);
  const currentModelLabel = modelLabel({ id: state?.modelId, name: state?.modelName });
  const modelButtonLabel = state?.modelProvider
    ? `${state.modelProvider} · ${currentModelLabel}`
    : currentModelLabel;

  const currentProvider = useMemo(() => {
    // Prefer the provider recorded at state_ready (exact); fall back to
    // matching by name/id (ambiguous when providers share model names).
    if (state?.modelProvider) return state.modelProvider;
    const name = state?.modelName;
    if (!name) return null;
    for (const m of modelList) {
      if (m.name === name || m.id === name) return m.provider ?? m.id.split("/")[0] ?? null;
    }
    return null;
  }, [modelList, state?.modelName, state?.modelProvider]);

  return (
    <div className="chat-pane">
      <div className="chat-header">
        <div className="chat-header-left" ref={headerMenusRef}>
          {project && (
            <button
              className="chat-header-btn chat-project-btn"
              title={`项目：${project.full}\n点击复制路径`}
              onClick={() => {
                void navigator.clipboard.writeText(project.full).then(
                  () => useUiStore.getState().showToast("已复制项目路径", "ok"),
                  () => useUiStore.getState().showToast(`项目路径：${project.full}`, "ok"),
                );
              }}
            >
              <Icon name="folder" /> {project.short}
            </button>
          )}
          <span className="chat-model-switch-wrap">
            <button
              className="chat-header-btn chat-model-btn"
              onClick={() => {
                if (modelMenuOpen) {
                  setModelMenuOpen(false);
                  return;
                }
                setSessionMenuOpen(false);
                setModelMenuOpen(true);
                setModelView("providers");
                // Cache: don't re-request on every open (menu feels snappy).
                if (modelList.length === 0) {
                  void window.api.tab.rpcSend(tabId, { type: "get_available_models" });
                }
              }}
              title={`${modelButtonLabel}${state?.sessionName ? ` · ${state.sessionName}` : ""} — 点击切换模型`}
            >
              {modelButtonLabel} ▾
            </button>
            {modelMenuOpen && (
              <div className="chat-model-menu">
                {modelView === "providers" ? (
                  <>
                    <div className="chat-model-menu-title">提供商</div>
                    {providers.map((p) => (
                      <div
                        key={p}
                        className={`chat-model-provider${p === currentProvider ? " current" : ""}`}
                        onClick={() => {
                          setSelectedProvider(p);
                          setModelView("models");
                        }}
                      >
                        {p}
                      </div>
                    ))}
                  </>
                ) : (
                  <>
                    <div
                      className="chat-model-back"
                      onClick={() => {
                        setModelView("providers");
                        setSelectedProvider(null);
                      }}
                    >
                      ← {selectedProvider}
                    </div>
                    {(modelsByProvider[selectedProvider ?? ""] ?? []).map((m) => (
                      <div
                        key={m.id}
                        className={`chat-model-item${
                          (m.provider === state?.modelProvider && state?.modelId === m.id) ||
                          (!state?.modelProvider && !state?.modelId && state?.modelName === (m.name ?? m.id))
                            ? " current"
                            : ""
                        }`}
                        onClick={() => {
                          // rpcSend resolves false when the session process is
                          // gone (exited flag / dead channel) — the command was
                          // DROPPED, so no response (and no error toast from
                          // the handler above) will ever arrive. Say so now.
                          void window.api.tab
                            .rpcSend(tabId, { type: "set_model", provider: m.provider ?? selectedProvider ?? m.id.split("/")[0], modelId: m.id })
                            .then((sent) => {
                              if (!sent) useUiStore.getState().showToast("切换模型失败：会话未连接", "err");
                            });
                          setModelMenuOpen(false);
                        }}
                        title={modelTooltip(m)}
                      >
                        {modelLabel(m)}
                      </div>
                    ))}
                  </>
                )}
              </div>
            )}
          </span>
          {/**
            * 「思考」有两种形态，由 pi 的 Model 判定（`thinkingSelectable`）：
            *  - 有真档位 → 收进右边的「⋯」菜单（它在那个菜单的第一节）；
            *  - 只有开/关 → 一枚**不可点**的状态字。改前这里永远是个带 ▾ 的菜单，
            *    而真机实测这条路（deepseek 网关）两档发出去的请求逐字节相同
            *    （见 pi-events.ts 的 thinkingSelectability）。给一个假选择比不给更糟。
            */}
          {state?.thinkingSelectable === false && (
            <span
              className="chat-think-fixed"
              title={`思考：开（当前 ${state.thinkingLevel ?? "默认"}）—— 该端点只区分开/关，列出的档位发出去是同一个请求`}
            >
              思考 开
            </span>
          )}
          <span className="chat-model-switch-wrap">
            <button
              className="chat-header-btn chat-more-btn"
              onClick={() => {
                const open = !sessionMenuOpen;
                setSessionMenuOpen(open);
                setModelMenuOpen(false);
                // 思考档位只在**真能选**时请求：假选择时不发这条往返。
                if (open && state?.thinkingSelectable !== false && thinkingLevels.length === 0) {
                  void window.api.tab.rpcSend(tabId, { type: "get_available_thinking_levels" });
                }
              }}
              title="本会话设置：思考级别、排队模式、自动压缩"
              aria-label="本会话设置"
            >
              ⋯
            </button>
            {sessionMenuOpen && (
              <div className="chat-model-menu session-menu">
                {state?.thinkingSelectable !== false && (
                  <>
                    <div className="chat-model-menu-title">思考级别</div>
                    {thinkingLevels.length === 0 && <div className="chat-model-empty">该模型未声明可用的思考级别</div>}
                    {thinkingLevels.map((lv) => (
                      <div
                        key={lv}
                        className={`chat-model-item${lv === state?.thinkingLevel ? " current" : ""}`}
                        onClick={() => {
                          // Optimistic local update; get_state confirms later.
                          useChatStore.getState().patchSessionState(tabId, { thinkingLevel: lv });
                          void window.api.tab.rpcSend(tabId, { type: "set_thinking_level", level: lv });
                          void window.api.tab.rpcSend(tabId, { type: "get_state" });
                          setSessionMenuOpen(false);
                        }}
                      >
                        {lv}
                      </div>
                    ))}
                  </>
                )}
                <div className="chat-model-menu-title">steer 排队（运行中输入）</div>
                {["all", "one-at-a-time"].map((m) => (
                  <div
                    key={m}
                    className={`chat-model-item${state?.steeringMode === m ? " current" : ""}`}
                    onClick={() => {
                      patchSessionState({ steeringMode: m });
                      void window.api.tab.rpcSend(tabId, { type: "set_steering_mode", mode: m });
                      void window.api.tab.rpcSend(tabId, { type: "get_state" });
                    }}
                  >
                    {m === "all" ? "全部发送" : "每回合一条"}
                    {state?.steeringMode === m ? " ✓" : ""}
                  </div>
                ))}
                <div className="chat-model-menu-title">follow-up 排队（agent 完成后）</div>
                {["all", "one-at-a-time"].map((m) => (
                  <div
                    key={m}
                    className={`chat-model-item${state?.followUpMode === m ? " current" : ""}`}
                    onClick={() => {
                      patchSessionState({ followUpMode: m });
                      void window.api.tab.rpcSend(tabId, { type: "set_follow_up_mode", mode: m });
                      void window.api.tab.rpcSend(tabId, { type: "get_state" });
                    }}
                  >
                    {m === "all" ? "全部发送" : "每轮一条"}
                    {state?.followUpMode === m ? " ✓" : ""}
                  </div>
                ))}
                <div className="chat-model-menu-title">自动压缩（上下文接近上限时）</div>
                <div
                  className="chat-model-item"
                  onClick={() => {
                    const enabled = state?.autoCompactionEnabled !== true;
                    patchSessionState({ autoCompactionEnabled: enabled });
                    void window.api.tab.rpcSend(tabId, { type: "set_auto_compaction", enabled });
                    void window.api.tab.rpcSend(tabId, { type: "get_state" });
                  }}
                >
                  {state?.autoCompactionEnabled === true ? "已启用 ✓" : state?.autoCompactionEnabled === false ? "已停用（点击启用）" : "启用（默认）"}
                </div>
              </div>
            )}
          </span>
        </div>

        {extensionTitle && <span className="chat-ext-title" title={extensionTitle}>{extensionTitle}</span>}
        <div className="chat-header-right">
          <button className="chat-header-btn" onClick={() => setTreeOpen(true)} title="会话分支（fork）">
            分支
          </button>
          <button className="chat-header-btn" onClick={switchToTerminal} disabled={switchBusy} title="切换为完整终端视图（TUI）">
            终端视图
          </button>
        </div>
      </div>

      <ChatNotices />

      <ChatTimeline
        tabId={tabId}
        bootTimedOut={bootTimedOut}
        bootTimeoutDetail={bootTimeoutDetail}
        onRetryHistory={requestHistory}
        onRebuildAfterCompaction={rebuildAfterCompaction}
        onOpenTree={() => setTreeOpen(true)}
        sendEpoch={sendEpoch}
      />

      {exited && !piUnusable && (() => {
        const banner = exitBannerText(state?.exitCode, state?.exitDetail);
        return (
          <div className="chat-exited-bar">
            {/* title carries the full untruncated reason (the inline text is
                bounded so the bar stays one line). */}
            <span title={banner.detail ? state?.exitDetail ?? undefined : undefined}>
              {banner.headline}
              {banner.detail ? ` · ${banner.detail}` : ""}
            </span>
            <button className="chat-btn" onClick={resumeSession} disabled={switchBusy}>继续此会话</button>
            <button className="chat-btn" onClick={switchToTerminal} disabled={switchBusy}>终端视图</button>
          </div>
        );
      })()}

      {unresponsive && !exited && (
        <div className="chat-exited-bar chat-unresponsive-bar">
          <span title={unresponsive.detail ?? undefined}>
            Pi 已 {fmtElapsed(Math.max(1, Math.round(unresponsive.silentMs / 1000)))} 无响应 —
            连接可能已断开（远程主机掉线 / 网络中断）
            {unresponsive.detail ? `：${unresponsive.detail.slice(0, 120)}` : ""}
          </span>
          <button className="chat-btn" onClick={resumeSession} disabled={switchBusy}>重新连接</button>
          <button className="chat-btn" onClick={switchToTerminal} disabled={switchBusy}>终端视图</button>
        </div>
      )}

      <div className="chat-input-wrap">
        {/* turn 状态条**永远占位**（空时不可见但高度不变）：条件挂载曾把它从文档流里
            拿进拿出 —— 出现时把转录容器挤矮 33px、消失时弹回，读者看到的是整页
            文字上下跳（探针 diagnose-tool-jitter：ch 505→479→505，每回合两跳）。
            预留槽位后出现/消失只换内容不改几何。 */}
        <div className={`chat-turn-status ${phaseActive || completionVisible ? "" : "empty"} ${phase === "completed" ? "completed" : ""}`} aria-hidden={!phaseActive && !completionVisible}>
          {/* 状态用一枚着色 glyph + 扫光文字表达，不再转圈：转圈只说「在忙」，
              扫光的方向感把「还在往前走」画出来（借鉴 percho 的 shimmer-sweep）。 */}
          {phaseActive && <span className="chat-turn-dot" aria-hidden="true" />}
          <span>{phaseActive || completionVisible ? phaseLabel[phase] : ""}</span>
          {phaseActive && <span className="chat-turn-elapsed">已运行 {fmtElapsed(elapsed)}</span>}
        </div>
        {mentionOpen && (
          <FileMentionMenu
            files={mentionFiles}
            query={mentionQuery}
            selectedIndex={Math.min(mentionIndex, Math.max(filterFileMentions(mentionFiles, mentionQuery).length - 1, 0))}
            loading={mentionsLoading}
            onSelect={insertMention}
            onHover={setMentionIndex}
          />
        )}
        {slashOpen && (
          <SlashMenu
            commands={visibleCommands}
            query={slashQuery}
            selectedIndex={Math.min(slashIndex, visibleSlashList.length - 1)}
            onSelect={insertCommand}
            onHover={setSlashIndex}
          />
        )}
        <SkillChips skills={skillCommands} onInsert={insertSkill} />
        <ExtensionUiZone surface={extensionSurface} placement="aboveEditor" />
        {/* An extension called setEditorText while a draft was in the box: the
            draft won, and this is the one-click way to still get the text. */}
        {pendingEditorText !== null && (
          <div className="chat-ext-editor-hint">
            <span className="chat-ext-editor-hint-text">扩展提供了输入内容，未覆盖你的草稿</span>
            <button
              className="chat-btn"
              onClick={() => {
                setInput(pendingEditorText);
                setPendingEditorText(null);
                // Same as the fill path above: grow() measures, so it has to run
                // after React committed the new value.
                requestAnimationFrame(() => {
                  grow();
                  taRef.current?.focus();
                });
              }}
            >
              替换
            </button>
            <button className="chat-btn" onClick={() => setPendingEditorText(null)}>
              忽略
            </button>
          </div>
        )}
        <div className="chat-composer">
        {pendingAttachments.length > 0 && (
          <div className="chat-attachments" aria-label="待发送附件">
            {pendingAttachments.map((file) => (
              <div className="chat-attachment" key={file.id}>
                {file.image && <img src={`data:${file.image.mimeType};base64,${file.image.data}`} alt={file.name} />}
                <span title={file.name}>{file.name}</span>
                <button type="button" aria-label={`移除 ${file.name}`} disabled={attachingFiles} onClick={() => setPendingAttachments((current) => current.filter((item) => item.id !== file.id))}>×</button>
              </div>
            ))}
          </div>
        )}
        <textarea
          ref={taRef}
          className="chat-textarea"
          value={input}
          placeholder={exited ? "pi 已退出，请切换到终端视图" : phase === "submitting" || phase === "accepted" ? "消息已发送，等待 Pi 响应…" : phase === "cancelling" ? "正在停止当前任务…" : isStreaming ? "agent 运行中 — Enter 排队发送" : "输入消息…（Shift+Enter 换行 · ↑ 上一条提问）"}
          onChange={(e) => {
            const v = e.target.value;
            setInput(v);
            grow();
            syncInputMenus(v, e.target.selectionStart ?? v.length);
          }}
          onKeyDown={onKeyDown}
          onKeyUp={(e) => {
            // Caret-only moves (arrows/Home/End) don't fire onChange — keep
            // the popup query in sync so Enter inserts what the popup shows.
            if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
              const ta = taRef.current;
              if (ta) syncInputMenus(ta.value, ta.selectionStart ?? ta.value.length);
            }
          }}
          onClick={() => {
            const ta = taRef.current;
            if (ta) syncInputMenus(ta.value, ta.selectionStart ?? ta.value.length);
          }}
          onBlur={() => {
            if (mentionTimerRef.current) clearTimeout(mentionTimerRef.current);
            mentionTimerRef.current = null;
            mentionRequestRef.current += 1;
            setSlashOpen(false);
            setMentionOpen(false);
          }}
          onPaste={onPaste}
          disabled={exited}
          rows={1}
          spellCheck={false}
        />
        <div className="chat-composer-toolbar">
          <input ref={fileInputRef} type="file" multiple hidden onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            void addAttachments(files);
          }} />
          <button type="button" className="chat-add-attachment" aria-label="添加图片或文本文件" title="添加图片或文本文件（每个最多 10MB）" disabled={exited || attachingFiles} onClick={() => fileInputRef.current?.click()}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
          </button>
        <div className="chat-input-bar">
          <ContextUsageRing stats={stats} />
          {/* 扩展声明的 status 紧跟用量：两者都是本会话的事实（◆ 3 checkpoints 与
              ↑…↓… · 缓存… · 26.5% 是一句话的两半）。 */}
          <ExtensionStatusChips surface={extensionSurface} />
          <ComposerAction
            running={composerIsRunning(phase, isStreaming)}
            cancelling={phase === "cancelling"}
            sendDisabled={(!input.trim() && pendingAttachments.length === 0) || attachingFiles}
            exited={exited}
            onSend={() => void send()}
            onStop={() => useChatStore.getState().abort(tabId)}
          />
        </div>
        </div>
        </div>
        <ExtensionUiZone surface={extensionSurface} placement="belowEditor" />
      </div>
      {/* 停在会话树操作栏里的那条不在这里画（它的宿主是树窗口）；树窗口一关，
          这个条件自然为真，问题又回到叠加层——提问绝不会因为「停靠过」而消失。 */}
      {uiReq && !(treeOpen && dockedPromptId === uiReq.id) && <UiDialog tabId={tabId} req={uiReq} onClose={() => setUiReq(null)} />}
      {questionnaire && (
        <QuestionnaireDialog
          questions={questionnaire.questions}
          submitting={questionnaireSubmitting}
          active={active}
          sentinelLabel={questionnaire.sentinelLabel}
          onSubmit={handleQuestionnaireSubmit}
          onCancel={handleQuestionnaireCancel}
        />
      )}
      {treeOpen && (
        <Suspense fallback={null}>
        <TreeDialog
          tabId={tabId}
          onClose={() => setTreeOpen(false)}
          prompt={uiReq && dockedPromptId === uiReq.id ? uiReq : null}
          onAnswerPrompt={(payload) => {
            if (!uiReq) return;
            respondToUi(uiReq, payload);
            setUiReq(null);
            setDockedPromptId(null);
          }}

          onOpenTerminal={() => {
            setTreeOpen(false);
            void switchToTerminal();
          }}
          onNavigated={(editorText) => {
            // Navigation switched the leaf: reload history. requestHistory()
            // (rpcRequest → initMessages) is the ONLY path that actually
            // refreshes the transcript — a bare rpcSend(get_messages)
            // response is dropped by the event handlers, leaving the chat
            // stuck at the end of the old branch. get_state keeps the
            // session-behavior fields in sync. preferRpc: navigation just moved
            // the leaf, and an unflushed navigation is a documented divergence
            // from the file — pi's live state is authoritative here.
            requestHistory({ preferRpc: true, force: true });
            void window.api.tab.rpcSend(tabId, { type: "get_state" });
            setInput(editorText ?? "");
            if (editorText) {
              // grow() measures the textarea, so it has to run after the commit
              // (same as the extension set_editor_text path above).
              requestAnimationFrame(() => {
                grow();
                taRef.current?.focus();
              });
            }
          }}
        />
        </Suspense>
      )}
    </div>
  );
});
