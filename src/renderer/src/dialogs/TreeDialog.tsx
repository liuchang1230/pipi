/**
 * Session tree dialog — aligned with pi's TUI /tree (TreeSelectorComponent):
 *  - branch marks (│/├/└), drawn in a fixed-width connector GUTTER of their own
 *    (_not_ inside the indentation — see `treeGutters` in tree-layout.ts), plus
 *    fold markers (⊞/⊟, like the TUI), active-path stripes, branch labels and
 *    per-row timestamps (HH:MM today, M/D otherwise)
 *    The gutter is derived from the rows that are actually RENDERED (filter and
 *    fold included) and gives every BRANCHING ancestor its own lane, so a fork is
 *    tied to its siblings by a real vertical line instead of one 12px glyph that
 *    could point at a hidden row (2026-10-12: 「层级关系可视化不是很好」).
 *  - per-type entry labels (你/AI for messages, [tool]/[model]/[compaction]/… for
 *    the rest)
 *  - default view hides bookkeeping entries (label/model_change/…) and
 *    tool-call-only assistant rows — same visibility rules as the TUI's
 *    applyFilter; quick filter chips (标准/用户/无工具/标签/全部) + multi-token search
 *  - folding hides descendants (a child whose parent is folded collapses
 *    into it, like the TUI's fold handling; the hidden set is resolved over the
 *    FULL flat list by `foldedAwayIds` in shared/tree-view.ts, because a row's
 *    immediate parent is often filtered out of the rendered list)
 *  - windowed rendering: only the rows around the viewport mount, so a
 *    thousand-entry session renders ~30 rows regardless of size
 *  - ONE view (导图/完整 merged 2026-09-28). The mind map hid tool rows, which
 *    also hid the entries rollback needs; the two-column shape it aimed for now
 *    comes from the layout itself: indentation is the entry's CONVERSATION level
 *    (你 = 第 0 列, AI 回复 = 第 1 列, 工具/结果 = 第 2 列 — see conversationLevel in
 *    src/shared/tree-layout.ts), so every row at the same level lines up. The
 *    user: 「分支按钮的窗口还是回到之前吧，同一层一定要对齐」.
 *  - keyboard: ↑/↓ move, Home/End jump, Enter navigates, Shift+Enter offers
 *    the summary choice, Ctrl+F focuses search, Esc backs out / closes
 *  - active-branch-first ordering
 *  - current leaf pre-selected, fold/unfold
 *  - navigate to a point (SDK tabs: native `navigate_tree` RPC — a silent
 *    session operation, nothing enters the prompt channel; RPC-backed
 *    remote/WSL tabs: pipi-tree-nav extension command bridge, since
 *    upstream pi has no native command), with the same "Summarize branch?"
 *    choice as /tree; fork kept as the "start new branch" action
 *    (equivalent to /fork).
 *
 * Self-healing fetch: the tree is re-asked every 3s while the dialog is
 * open (paused during navigation), so a remote/WSL pi still booting, a
 * dropped first request, or a worker hiccup fills in instead of leaving a
 * stale empty tree; explicit failures show an error + retry, and a truly
 * blank session gets its own empty-state copy instead of a misleading
 * "（无匹配）". Identical snapshots (same entries + leaf) are dropped
 * instead of re-rendering — the poll costs nothing while nothing changes.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { projectToolCall } from "../components/tool-call";
import { useUiStore } from "../stores/uiStore";
import { useTabsStore } from "../stores/tabsStore";
import { useChatStore } from "../stores/chatStore";
import { buildTreeFromEntries, type TreeEntry, type TreeNode } from "../../../shared/tree-build";
import { indexToolCalls } from "../../../shared/tree-index";
import { editToolPath, indexTurnEdits, type TurnEditInfo } from "../../../shared/tree-edits";
import { projectEntry, type SessionPageCursor, type SessionPageDegradation } from "../../../shared/session-page";
import { restoreScrollTop, type ScrollAnchor } from "../../../shared/scroll-anchor";
import { isInternalProbeId } from "../../../shared/transcript";
import { flattenTree, isAlreadyAtTarget, isNavigationSettled, nearestVisibleAncestor, type TreeFlatRow } from "../../../shared/tree-layout";
import { computeTreeGraph, emptyGraphRow, GRAPH_LANE_W, type TreeGraphRow } from "../../../shared/tree-graph";
import { activeFolds, applyVisibility, foldedAwayIds, formatEntryTime, type TreeFilterMode } from "../../../shared/tree-view";
import { CONTROL_TREE_NAV_CANCELLED, CONTROL_TREE_NAV_FAILED, treeNavPromptMessage } from "../../../shared/extension-ui";
import { TreeDock, type DockSelection, type SummaryChoice } from "./TreeDock";
import { canRollbackFiles, canStartNavigation, dockPhase, type NavPhase } from "./tree-dock";
import type { UiRequest } from "./UiDialog";
import { createEntriesSlot, ENTRIES_STALL_MS } from "./tree-poll-guard";
import { useTreeNavStore } from "../stores/treeNavStore";
import { parseEditArgs } from "../components/DiffView";
import { modalOwnsElement } from "../components/modal-scope";
import { useOverlayDismiss } from "../components/overlay-dismiss";
import { fetchCommands } from "../commands";

interface TreeResponse {
  tree?: TreeNode[];
  leafId?: string | null;
}

// --- text/content helpers ---------------------------------------------------

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        const block = b as { type?: string; text?: string };
        return block.type === "text" && typeof block.text === "string" ? block.text : "";
      })
      .join("");
  }
  return "";
}

function normalize(s: string): string {
  return s.replace(/[\n\t]/g, " ").trim();
}

/** Turn raw get_entries failures into user-facing copy. */
function friendlyTreeError(raw: string): string {
  if (/unknown command/i.test(raw)) {
    return "pi 版本过低：会话树需要 get_entries/get_tree 命令（pi ≥ 0.80.3）";
  }
  return raw;
}

function formatToolCall(name: string, args: unknown): string {
  const a = args as Record<string, unknown> | undefined;
  if (!a) return name;
  const parts: string[] = [];
  for (const key of ["command", "path", "filePath", "pattern", "query", "dirPath", "tool"]) {
    const v = a[key];
    if (typeof v === "string") {
      parts.push(`${key}=${normalize(v).slice(0, 60)}`);
      break;
    }
  }
  if (parts.length === 0) {
    const first = Object.entries(a)[0];
    if (first) parts.push(`${first[0]}=${String(first[1]).slice(0, 60)}`);
  }
  return parts.length ? `${name} ${parts.join(" ")}` : name;
}

// --- flattening (mirrors TreeSelectorComponent.flattenTree) -----------------

// --- entry display (mirrors getEntryDisplayText) ----------------------------
// 改文件的工具（edit / apply_patch / write_file / write）已挪到 shared/tree-edits.ts：
// 「哪些回合动了文件」的索引（indexTurnEdits）与回退点共用同一口径。

/** RPC `get_entries` batches arrive as raw pi entries; the dialog only ever renders
 *  projected ones (see shared/session-page.ts), so both sources agree on one shape. */
function projectEntries(raw: readonly unknown[]): TreeEntry[] {
  const out: TreeEntry[] = [];
  for (const record of raw) {
    const entry = projectEntry(record);
    if (entry) out.push(entry);
  }
  return out;
}

/** A session-file read that never answers must not leave the dialog empty (or the paging
 *  bar stuck disabled) forever: on both paths we degrade to something visible instead —
 *  the RPC full load for the first page, and a re-enabled bar for a later one. Invariant #1
 *  (stalls are bounded and visible) is what this deadline buys. */
const PAGE_READ_TIMEOUT_MS = 20_000;

function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label}超时（${Math.round(ms / 1000)}s）`)), ms);
      promise.then(
        () => clearTimeout(timer),
        () => clearTimeout(timer),
      );
    }),
  ]);
}

function isEditToolCall(tc: { name: string; args: unknown } | undefined): { path?: string } | null {
  return editToolPath(tc);
}

function entryDisplay(node: TreeNode, toolCalls: Map<string, { name: string; args: unknown }>): { label: string; cls: string; text: string } {
  const e = node.entry;
  switch (e.type) {
    case "message": {
      const role = e.message?.role;
      const text = normalize(textOf(e.message?.content));
      // The label is the SPEAKER, not the wire role: 「你」/「AI」 reads at a glance
      // and the two are easy to tell apart by colour (see .tree-entrylabel).
      const you = "你";
      const ai = "AI";
      if (role === "user") return { label: you, cls: "user", text };
      if (role === "assistant") {
        if (text) return { label: ai, cls: "assistant", text };
        if (e.message?.stopReason === "aborted") return { label: ai, cls: "assistant", text: "(aborted)" };
        if (e.message?.errorMessage) return { label: ai, cls: "assistant error", text: normalize(e.message.errorMessage).slice(0, 80) };
        return { label: ai, cls: "assistant", text: "(no content)" };
      }
      if (role === "toolResult") {
        const m = e.message as { toolCallId?: string; toolName?: string } | undefined;
        const tc = m?.toolCallId ? toolCalls.get(m.toolCallId) : undefined;
        if (tc) return { label: "", cls: "muted", text: formatToolCall(tc.name, tc.args) };
        return { label: "", cls: "muted", text: `[${m?.toolName ?? "tool"}]` };
      }
      if (role === "bashExecution") return { label: "", cls: "muted", text: `[bash]: ${normalize(e.command ?? "")}` };
      return { label: "", cls: "muted", text: `[${role}]` };
    }
    case "custom_message": {
      const content = typeof e.content === "string" ? e.content : textOf(e.content);
      return { label: "", cls: "custom", text: `[${e.customType ?? "custom"}]: ${normalize(content)}` };
    }
    case "compaction":
      return { label: "", cls: "compaction", text: `[compaction: ${Math.round((e.tokensBefore ?? 0) / 1000)}k tokens]` };
    case "branch_summary":
      return { label: "", cls: "summary", text: `[branch summary]: ${normalize(e.summary ?? "")}` };
    case "model_change":
      return { label: "", cls: "muted", text: `[model: ${e.modelId ?? ""}]` };
    case "thinking_level_change":
      return { label: "", cls: "muted", text: `[thinking: ${e.thinkingLevel ?? ""}]` };
    case "label":
      return { label: "", cls: "muted", text: `[label: ${e.label ?? "(cleared)"}]` };
    case "session_info":
      return { label: "", cls: "muted", text: e.name ? `[title: ${e.name}]` : "[title: empty]" };
    case "context_edit":
      return {
        label: "",
        cls: "muted",
        text: `[context edit: ${e.replacement === null ? "omitted" : "replaced"}]`,
      };
    case "custom":
      return { label: "", cls: "muted", text: `[custom: ${e.customType ?? ""}]` };
    default:
      return { label: "", cls: "muted", text: "" };
  }
}

// --- component --------------------------------------------------------------

// SummaryChoice（不摘要 / 自动摘要 / 自定义）是操作栏的语义，定在 tree-dock.ts 里，
// 跟着规则一起走（以前这里另立一份同名类型）。
/**
 * 可见的筛选器。`标准`（工具折进回合）是默认形态：树只回答「谁说了什么、
 * 分叉在哪」，工具条目在被点开的「全部」里。`no-tools` 从界面撤掉——它现在与
 * 默认同义（类型保留，防止旧的测试/调用方断掉）。
 */
const FILTERS: Array<{ mode: TreeFilterMode; label: string; title: string }> = [
  { mode: "default", label: "结构", title: "会话结构：工具调用折进回合，隐藏簿记条目" },
  { mode: "user-only", label: "我", title: "只看用户消息（快速定位分支点）" },
  { mode: "labeled-only", label: "标签", title: "只看有标签的节点" },
  { mode: "all", label: "全部", title: "显示全部条目（含工具调用与簿记）" },
];
const filterLabel = (mode: TreeFilterMode): string => FILTERS.find((f) => f.mode === mode)?.label ?? mode;

/** Row window around the viewport — long sessions mount ~2×40 rows, not all. */
const WINDOW_MARGIN = 20;
/** `.tree-row` height from styles.css. One definition, because the window math
 *  and the spacer heights must agree or the scrollbar jitters. */
const ROW_H = 24;
/** One delayed re-probe after the first command-list read failed. A cold remote
 *  pi answers get_commands in 10-21s (see GET_COMMANDS_TIMEOUT_MS); by the time
 *  we retry it is warm and answers in ~3s, so the guard gets a real answer
 *  instead of staying "unknown" for the rest of the dialog's life. */
const TREE_NAV_PROBE_RETRY_MS = 1500;

/**
 * One tree row.
 *
 * Extracted + memoized because the windowed list re-renders on EVERY scroll
 * event: without memo each wheel tick reconciled all ~80 rows (each rebuilding
 * its MARKER glyph and re-normalizing its entry text — `entryDisplay` walks the
 * message content), which is what made scrolling feel sticky on long sessions.
 * With memo, a scroll only mounts/unmounts the rows entering and leaving the
 * window; the ~70 rows that stay are skipped entirely.
 *
 * All per-row derived values (marker glyph, display label/text) are computed
 * HERE, from props that are stable between renders, so the parent does not have
 * to hand down freshly-allocated objects (which would defeat the memo).
 */
const laneX = (lane: number) => lane * GRAPH_LANE_W + GRAPH_LANE_W / 2;

/**
 * 一行的泳道（SVG）。几何全部来自 shared/tree-graph.ts 的纯函数：
 *  - `through`：穿过本行的其它分支，画满高；
 *  - `started`：本行分叉出去的分支，从本行中心的节点拐下去；
 *  - 本行自己的线段：上方（有祖先）+ 下方（这条分支还没到末端）；
 *  - 圆点 = 本行节点，活动路径上实心强调色，其余空心。
 */
const TreeGraph = memo(function TreeGraph({ graph, width, rowHeight }: { graph: TreeGraphRow; width: number; rowHeight: number }) {
  const mid = rowHeight / 2;
  const x = laneX(graph.lane);
  return (
    <span className="tree-graph" style={{ width }}>
      <svg width={width} height={rowHeight} aria-hidden="true">
        {graph.through.map((lane) => (
          <line key={`t${lane}`} className="tree-edge" x1={laneX(lane)} y1={0} x2={laneX(lane)} y2={rowHeight} />
        ))}
        {graph.started.map((lane) => {
          const tx = laneX(lane);
          const r = Math.min(5, Math.abs(tx - x) / 2);
          const dir = tx > x ? 1 : -1;
          return (
            <path
              key={`s${lane}`}
              className={`tree-edge${graph.active ? " active" : ""}`}
              d={`M ${x} ${mid} H ${tx - dir * r} Q ${tx} ${mid} ${tx} ${mid + r} V ${rowHeight}`}
            />
          );
        })}
        {graph.incoming && (
          <line className={`tree-edge${graph.active ? " active" : ""}`} x1={x} y1={0} x2={x} y2={mid} />
        )}
        {graph.outgoing && (
          <line className={`tree-edge${graph.active ? " active" : ""}`} x1={x} y1={mid} x2={x} y2={rowHeight} />
        )}
        {/* 选中路径的线（点选点亮）叠在底线上层：白亮 = 你点的这条分支。 */}
        {graph.selThrough.map((lane) => (
          <line key={`st${lane}`} className="tree-edge sel" x1={laneX(lane)} y1={0} x2={laneX(lane)} y2={rowHeight} />
        ))}
        {graph.selStarted.map((lane) => {
          const tx = laneX(lane);
          const r = Math.min(5, Math.abs(tx - x) / 2);
          const dir = tx > x ? 1 : -1;
          return (
            <path
              key={`ss${lane}`}
              className="tree-edge sel"
              d={`M ${x} ${mid} H ${tx - dir * r} Q ${tx} ${mid} ${tx} ${mid + r} V ${rowHeight}`}
            />
          );
        })}
        {graph.selIncoming && <line className="tree-edge sel" x1={x} y1={0} x2={x} y2={mid} />}
        {graph.selOutgoing && <line className="tree-edge sel" x1={x} y1={mid} x2={x} y2={rowHeight} />}
        <circle
          className={`tree-node${graph.active ? " active" : ""}${graph.selPath ? " sel" : ""}`}
          cx={x}
          cy={mid}
          r={graph.active ? 4 : 3.5}
        />
      </svg>
    </span>
  );
});

/**
 * One tree row.
 *
 * 2026-10-18 重做：层级不再靠缩进与 ASCII 连接线（「根本看不清具体的分支」），
 * 而是靠左侧真实的泳道图（`shared/tree-graph.ts`）。行内容保持原样：说话人、
 * 预览、时间、分支数、标签、回退点、当前标记；工具条目默认折进回合，只在行上
 * 留一个「N 工具」的入口（点它切到「全部」）。
 *
 * All per-row derived values (display label/text) are computed HERE, from props
 * that are stable between renders, so the parent does not hand down freshly
 * allocated objects (which would defeat the memo).
 */
const TreeRow = memo(function TreeRow({
  row,
  graph,
  graphWidth,
  toolCalls,
  selectedId,
  folded,
  leafId,
  editPoint,
  turnEdit,
  dimmed,
  onSelect,
  onToggleFold,
  onShowTools,
}: {
  row: TreeFlatRow;
  graph: TreeGraphRow;
  /** 整个对话框共用一个泳道列宽：所有行的文字因此从同一个 x 开始。 */
  graphWidth: number;
  toolCalls: Map<string, { name: string; args: unknown }>;
  selectedId: string | null;
  folded: Set<string>;
  leafId: string | null;
  editPoint: { path?: string } | undefined;
  /** 本回合（到这条消息为止）聚合出的文件改动；undefined = 这个回合没动文件。 */
  turnEdit: TurnEditInfo | undefined;
  /** 点选点亮激活时，本行不在选中路径上（当前行除外）→ 压暗。 */
  dimmed: boolean;
  onSelect: (id: string) => void;
  onToggleFold: (id: string) => void;
  onShowTools: () => void;
}) {
  const e = row.node.entry;
  const d = useMemo(() => entryDisplay(row.node, toolCalls), [row.node, toolCalls]);
  const isSelected = e.id === selectedId;
  const branchCount = row.node.children.length;
  const isFolded = folded.has(e.id);
  const ts = formatEntryTime(e.timestamp);
  const toolCount = useMemo(
    () => row.node.children.filter((c) => c.entry.type === "message" && c.entry.message?.role === "toolResult").length,
    [row.node],
  );
  // 折叠后可见子节点数会变成 0；按钮必须仍然在，否则没有展开的入口。
  const canFold = graph.childCount > 0 || (isFolded && row.node.children.length > 0);

  return (
    <div
      data-row-id={e.id}
      data-role={e.message?.role ?? "other"}
      data-lane={graph.lane}
      data-indent={row.indent}
      data-selected={isSelected ? "1" : undefined}
      className={`tree-row${isSelected ? " selected" : ""}${row.onActivePath ? " on-active-path" : ""}${row.isCurrent ? " current" : ""}${leafId && !row.onActivePath ? " off-path" : ""}${graph.selPath ? " sel-path" : ""}${dimmed ? " sel-dim" : ""}`}
      onClick={() => onSelect(e.id)}
      onDoubleClick={() => canFold && onToggleFold(e.id)}
      title={d.text || e.id}
    >
      <TreeGraph graph={graph} width={Math.max(GRAPH_LANE_W, graphWidth * GRAPH_LANE_W)} rowHeight={ROW_H} />
      {d.label && <span className={`tree-entrylabel ${d.cls}`}>{d.label}</span>}
      <span className={`tree-entrytext ${d.cls}`}>{d.text || "（空内容）"}</span>
      {toolCount > 0 && (
        <button
          className="tree-toolchip"
          title={`这一回合有 ${toolCount} 次工具调用（点按切到「全部」查看）`}
          onClick={(ev) => { ev.stopPropagation(); onShowTools(); }}
        >
          工具 {toolCount}
        </button>
      )}
      {branchCount > 1 && (
        <span className="tree-branchcount" title={`此处有 ${branchCount} 条分支`}>⑂{branchCount}</span>
      )}
      {row.node.label && <span className="tree-branch-tag">[{row.node.label}]</span>}
      {editPoint && <span className="tree-cp-tag" title={`回退点：此节点后文件已变更（${editPoint.path ?? "未知路径"}），可回退到此状态`}>⤺</span>}
      {turnEdit && (
        <span
          className="tree-turn-edit"
          title={`这个回合修改了 ${turnEdit.count} 个文件：${turnEdit.paths.join("、") || "（路径未知）"}`}
        >
          ✎ {turnEdit.paths.length > 0 ? turnEdit.paths.length : turnEdit.count}
        </span>
      )}
      {ts && <span className="tree-time" title={e.timestamp}>{ts}</span>}
      {row.isCurrent && <span className="tree-leaf-tag">当前</span>}
      <button
        className="tree-fold"
        onClick={(ev) => { ev.stopPropagation(); if (canFold) onToggleFold(e.id); }}
        tabIndex={canFold ? 0 : -1}
        aria-label={isFolded ? "展开分支" : "折叠分支"}
        title={canFold ? (isFolded ? `展开（${graph.childCount} 个直接子节点）` : "折叠这个分支") : ""}
      >
        {canFold ? (isFolded ? "⊞" : "⊟") : ""}
      </button>
    </div>
  );
});


export function TreeDialog({
  tabId,
  onClose,
  onOpenTerminal,
  onNavigated,
  prompt,
  onAnswerPrompt,
}: {
  tabId: string;
  onClose: () => void;
  /** Switch to the terminal view (TUI), where the native /tree lives. */
  onOpenTerminal?: () => void;
  /** Called after a successful navigation; editorText = the replayed/fill text. */
  onNavigated?: (editorText?: string) => void;
  /** 停靠到操作栏里的扩展提问（导航等待期间到达的那条；规则见 tree-dock.ts）。 */
  prompt?: UiRequest | null;
  onAnswerPrompt?: (payload: Record<string, unknown>) => void;
}) {
  const [tree, setTree] = useState<TreeNode[]>([]);
  // Backdrop dismissal needs a press AND a release on the backdrop; with a plain
  // onClick a text selection dragged past the edge closed the dialog mid-edit
  // (overlay-dismiss.ts).
  const overlayDismiss = useOverlayDismiss(onClose);
  const [leafId, setLeafId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // 点选点亮：用户点中的那一行（不是自动选中的叶）。从根到它的整条分支在图谱上
  // 白亮，其余分支压暗（computeTreeGraph 的 highlightId）。自动选中/键盘移动
  // 不点亮 —— 只有真正的点击算「我要看这条」。
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [filterMode, setFilterMode] = useState<TreeFilterMode>("default");
  const [error, setError] = useState<string | null>(null);
  const [navPhase, setNavPhase] = useState<NavPhase>("idle");
  const [customInstr, setCustomInstr] = useState("");
  const [navigatingId, setNavigatingId] = useState<string | null>(null);
  /** 这次等待是什么时候开始的（操作栏显示「已等 Ns」；也让新的一次等待重新计时）。 */
  const [navStartedAt, setNavStartedAt] = useState<number | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  // Tree fetch state machine: "loading" until the first get_tree response
  // (remote/WSL pi boot is p50 3.5s and can reach ~20s when a startup extension
  // blocks on the worktree — see docs/adr/0002-remote-rpc-process-pool.md §结案 —
  // so this can be a long wait),
  // "error" on an explicit failure, "ready" after any successful snapshot.
  // The dialog re-asks on an interval (below) so a slow boot or a dropped
  // first request heals itself instead of sitting on an empty tree.
  const [treeStatus, setTreeStatus] = useState<"loading" | "ready" | "error">("loading");
  const [slowTicks, setSlowTicks] = useState(0); // ~3s each; drives the "still loading" hint
  const refreshTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  /** Last applied snapshot (entries + leaf) — identical polls are dropped. */
  const lastSnapshotRef = useRef<{ entries: TreeEntry[]; leafId: string | null } | null>(null);
  /**
   * Cursor for incremental polling: the last entry id we have. `get_entries`
   * with `since` returns ONLY entries after it plus the current `leafId` — the
   * difference between a few hundred bytes and a 2778-entry payload (the user's
   * session!). Measured on their remote: every full poll cost 3.0-3.4s, and
   * navigation polls made it worse (the app log shows 8 polls over 56s).
   * `null` = ask for everything (first load, or after a rejected cursor).
   */
  const entriesCursorRef = useRef<string | null>(null);
  /**
   * Which kind of answer does request `<id>` bring? A cursor response must be
   * APPENDED, a full one REPLACES the list. Deciding from "is a cursor set right
   * now" was wrong — the cursor can change between sending and receiving (another
   * response lands first), which would either duplicate the whole session or drop
   * the entries we already had. Unknown ids (other components' requests) default
   * to "replace", which is always safe.
   */
  const entriesRequestKindRef = useRef(new Map<string, "replace" | "append">());
  const nextEntriesRequestId = useRef(0);
  /** Ids already in `lastSnapshotRef` — appended batches are de-duplicated so
   *  two overlapping polls (the 3s refresh and the 1s navigation poll) cannot
   *  double a row. Rebuilt on a replacing response. */
  const knownEntryIdsRef = useRef(new Set<string>());
  // Mirrors for timers/closures that must not capture stale render values.
  const treeStatusRef = useRef(treeStatus);
  treeStatusRef.current = treeStatus;
  /** When the last get_tree response (any outcome) arrived — stall detection. */
  const lastResponseAtRef = useRef(Date.now());
  /** True once a LIVE get_tree response applied — file snapshot must not
   *  overwrite newer live data (e.g. RPC answered before the file read). */
  const rpcTreeArrivedRef = useRef(false);
  /** True while the shown tree is the file snapshot (RPC not yet answered). */
  const [fileSnapshot, setFileSnapshot] = useState(false);
  /** Last from-file attempt outcome — only "no session file" (tab's session
   *  path not linked yet, pi still booting) is worth retrying; a real read
   *  failure would just repeat the same SFTP/ssh cost. */
  const fileAttemptRef = useRef<{ error: string; at: number }>({ error: "", at: 0 });
  /**
   * The OLDER end of what we hold: where the next page continues, whether there is
   * one, and whether this link could serve it cheaply.
   *
   * Why pages at all: reading the whole session file (and shipping every entry) is
   * what made opening the branch dialog on a long session freeze the app — 8 MB for a
   * 2763-entry session, and the remote one that reported it was 10-50x that. The file
   * is append-only, so the RECENT conversation is one ranged read away and the rest is
   * fetched only when the user asks for it (docs/adr/0011-session-entry-paging.md).
   */
  const [earlierPage, setEarlierPage] = useState<{ cursor: SessionPageCursor | null; eof: boolean; degraded: SessionPageDegradation | null }>({ cursor: null, eof: true, degraded: null });
  const earlierPageRef = useRef(earlierPage);
  earlierPageRef.current = earlierPage;
  const [earlierLoading, setEarlierLoading] = useState(false);
  const loadingEarlierRef = useRef(false);
  /** The row the reader is looking at when a page prepend is in flight, plus where the list
   *  sat: the viewport must stay on IT (see shared/scroll-anchor.ts), or loading earlier
   *  history jumps. */
  const anchorRef = useRef<ScrollAnchor | null>(null);
  /** Armed once per prepend so the restoring layout effect runs even when the page added no
   *  VISIBLE row (active search / folded subtree) — a stale anchor would then fire on some
   *  later list change and yank the reader back. */
  const [prependSeq, setPrependSeq] = useState(0);
  const prevVisibleCountRef = useRef(0);
  /** Bumped when the loaded entries are known to belong to a DIFFERENT session (pi rejected
   *  our cursor: /new, session switch, rewind). An older-page read that started before that
   *  must not be spliced onto the new session's entries — its ids are all "unknown" again. */
  const sessionGenRef = useRef(0);
  const loadEarlierRef = useRef<() => void>(() => {});
  /** Mirrors the load effect's `applyEarlier` (recreated per tab) so `loadEarlier`, which
   *  lives in component scope, can update the cursor ref and the state together. */
  const applyEarlierPageRef = useRef<(next: { cursor: SessionPageCursor | null; eof: boolean; degraded: SessionPageDegradation | null }) => void>(() => {});

  useEffect(() => {
    // Initial fetch + auto-refresh loop. get_tree answers may be delayed
    // (RPC boot) or never arrive (worker crash / tab gone mid-open): the
    // loop re-asks every 3s while the dialog is open (paused during
    // navigation — the navigation poll owns get_tree then) and surfaces an
    // explicit error when rpcSend reports the tab is gone.
    //
    // Gated on the session-file page: a poll that fires first would ask pi for the WHOLE
    // session (the payload a page exists to avoid). `tryFileSnapshot` sends the first
    // refresh itself, right after it either applied a page or gave up on one.
    const applyEarlier = (next: { cursor: SessionPageCursor | null; eof: boolean; degraded: SessionPageDegradation | null }) => {
      earlierPageRef.current = next;
      setEarlierPage(next);
    };
    applyEarlierPageRef.current = applyEarlier;
    let baseSettled = false;
    const sendRefresh = () => {
      if (!baseSettled) return;
      // get_entries (flat) instead of get_tree (nested): Electron's
      // contextBridge rejects trees nested deeper than 1000 levels, which a
      // long linear session is. The renderer rebuilds the tree from entries.
      // Single-flight: never stack a second request while one is unanswered
      // (see entriesInFlightRef) — the poll interval is far shorter than a
      // slow remote round trip.
      if (!tryAcquireEntriesSlot()) return;
      const since = entriesCursorRef.current;
      const id = `tree-poll-${++nextEntriesRequestId.current}`;
      entriesRequestKindRef.current.set(id, since ? "append" : "replace");
      void window.api.tab.rpcSend(tabId, since ? { type: "get_entries", since, id } : { type: "get_entries", id })
        .then((ok) => {
          window.api.debug.log(`TreeDialog(${tabId}) get_entries sent ok=${ok} since=${since ?? "-"}`, ok ? "debug" : "warn");
          if (!ok) {
            releaseEntriesSlot();
            if (!pendingNavRequestId.current) {
              setTreeStatus("error");
              setError("会话不可用（标签页未就绪或已退出）");
            }
          }
        })
        .catch(() => {
          // IPC rejected (e.g. window torn down mid-invoke): release the slot
          // so the interval retries and heals on success.
          releaseEntriesSlot();
        });
    };
    /** Apply a fetched snapshot, dropping no-op polls so nothing re-renders
     *  while the session is unchanged (the 3s poll stays free).
     *
     *  A cursor response carries only the NEW entries (append), a full one
     *  replaces the list — the session is append-only, so appending is exact and
     *  keeps the abandoned branches we already have. */
    /** Identity-preserving compare of two entry lists (id+parent+type+time). */
    const sameEntries = (a: TreeEntry[], b: TreeEntry[]): boolean => {
      if (a === b) return true;
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) {
        const x = a[i]!, y = b[i]!;
        if (x.id !== y.id || x.type !== y.type || x.parentId !== y.parentId || x.timestamp !== y.timestamp) return false;
      }
      return true;
    };
    const applySnapshot = (rawBatch: unknown[], nextLeaf: string | null, mode: "replace" | "append") => {
      // Projected here too: the RPC delta arrives as raw pi entries, and every consumer
      // below (tree build, rows, search) must see the same shape the file page produces.
      const batch = projectEntries(rawBatch);
      const prev = lastSnapshotRef.current;
      let entries: TreeEntry[];
      if (mode === "append" && prev) {
        const known = knownEntryIdsRef.current;
        const fresh = batch.filter((e) => !known.has(e.id));
        for (const e of fresh) known.add(e.id);
        entries = fresh.length > 0 ? [...prev.entries, ...fresh] : prev.entries;
      } else {
        // A replace whose content equals what we already render (a poll answered
        // with the full list because the cursor was just reset) must not fork the
        // array identity: every useMemo below keys on it.
        entries = prev && sameEntries(prev.entries, batch) ? prev.entries : batch;
        knownEntryIdsRef.current = new Set(batch.map((e) => e.id));
        // A full answer from pi contains the whole session, so there is nothing older to
        // page in — and after a rewind/rollback the file itself was rewritten, so the byte
        // cursor we held is no longer trustworthy either.
        applyEarlier({ cursor: null, eof: true, degraded: null });
      }
      const lastId = entries.length ? entries[entries.length - 1]!.id : null;
      // Advance the cursor for the next poll (never move it backwards).
      if (lastId) entriesCursorRef.current = lastId;
      const prevLeaf = prev?.leafId ?? null;
      // Fast path FIRST: an identical array identity (the append branch reuses
      // prev.entries when a poll found nothing new) means nothing below — the
      // tree, the projection, the flat list, every memo — can be skipped. The
      // navigation poll relied on the element-wise compare below for this, which
      // still walked 2778 entries every second and, in append mode, allocated a
      // fresh `[...prev.entries]` so the compare never saw "same" anyway.
      if (prev && prevLeaf === nextLeaf && prev.entries === entries) {
        setError(null);
        setTreeStatus("ready");
        setSlowTicks(0);
        return;
      }
      if (prev && prevLeaf === nextLeaf && prev.entries.length === entries.length) {
        let same = true;
        for (let i = 0; i < entries.length; i++) {
          const a = prev.entries[i]!, b = entries[i]!;
          if (a.id !== b.id || a.type !== b.type || a.parentId !== b.parentId || a.timestamp !== b.timestamp) {
            same = false;
            break;
          }
        }
        if (same) {
          setError(null);
          setTreeStatus("ready");
          setSlowTicks(0);
          return;
        }
      }
      lastSnapshotRef.current = { entries, leafId: nextLeaf };
      setTree(buildTreeFromEntries(entries).tree);
      setLeafId(nextLeaf);
      setError(null);
      setTreeStatus("ready");
      setSlowTicks(0);
    };
    /**
     * The BASE of the tree: the newest page of the session file. Every later poll is a
     * delta after it (`get_entries {since}`), so opening the dialog costs one bounded read
     * instead of the whole session — and a remote pi still booting (or dead) cannot hold
     * the recent conversation hostage, because pi is not on this path at all.
     */
    const tryFileSnapshot = () => {
      void withDeadline(window.api.tree.fromFile(tabId), PAGE_READ_TIMEOUT_MS, "会话文件读取")
        .then((res) => {
          window.api.debug.log(
            `TreeDialog(${tabId}) fromFile tail ok=${res.ok} ${res.ok ? "" : res.error} entries=${res.ok ? res.entries.length : "?"}` +
              `${res.ok ? ` cursor=${res.cursor?.byteOffset ?? "-"} eof=${res.eof}${res.degraded ? ` degraded=${res.degraded}` : ""}` : ""}`,
          );
          fileAttemptRef.current = { error: res.ok ? "" : String(res.error ?? ""), at: Date.now() };
          baseSettled = true;
          // Skip when live data already arrived (a full RPC answer is a superset of a page),
          // OR while a navigation is in flight — a page's leaf must not trip the navigation
          // completion detector (which fires on leafId change + navigatingId).
          if (res.ok && !rpcTreeArrivedRef.current && !pendingNavRequestId.current) {
            const entries = projectEntries(res.entries);
            lastSnapshotRef.current = { entries, leafId: res.leafId ?? null };
            knownEntryIdsRef.current = new Set(entries.map((e) => e.id));
            // Continue from the newest entry we hold, so the next poll is a delta.
            entriesCursorRef.current = entries[entries.length - 1]?.id ?? null;
            applyEarlier({ cursor: res.cursor, eof: res.eof, degraded: res.degraded ?? null });
            setTree(buildTreeFromEntries(entries).tree);
            setLeafId(res.leafId ?? null);
            setError(null);
            setTreeStatus("ready");
            setSlowTicks(0);
            setFileSnapshot(true);
          }
          sendRefresh();
        })
        .catch((err) => {
          window.api.debug.log(`TreeDialog(${tabId}) fromFile REJECTED ${err instanceof Error ? err.message : String(err)}`, "error");
          fileAttemptRef.current = { error: "", at: Date.now() };
          baseSettled = true;
          // No page (session not linked yet, transient SFTP failure): the RPC path is the
          // fallback. It can only ask for everything (pi has no backwards paging), which is
          // exactly why it is the fallback and not the default.
          sendRefresh();
        });
    };
    tryFileSnapshot();
    // First-response boost: a dropped/late first request should not leave
    // the dialog spinning for a full 3s interval; re-ask once shortly after
    // mount when still loading (no-op once a response flipped us to ready).
    const boostTimer = setTimeout(() => {
      if (treeStatusRef.current === "loading" && !pendingNavRequestId.current) sendRefresh();
    }, 1500);
    const timer = setInterval(() => {
      if (pendingNavRequestId.current) return; // navigation poll owns get_tree
      sendRefresh();
      setSlowTicks((n) => n + 1);
      // The tab's session file may only become linkable AFTER pi answers
      // get_state (continueRecent / new remote sessions). If the last file
      // attempt said "no session file", retry now that pi had time to boot.
      if (treeStatusRef.current === "loading" && fileAttemptRef.current.error === "no session file" && Date.now() - fileAttemptRef.current.at > 15000) {
        tryFileSnapshot();
      }
      // No response for a long time while we still have nothing to show:
      // stop the infinite spinner and surface a diagnosis. The interval
      // keeps retrying underneath — a late response flips back to "ready".
      if (treeStatusRef.current === "loading" && Date.now() - lastResponseAtRef.current > 45000) {
        setTreeStatus("error");
        const fileErr = fileAttemptRef.current.error ? ` · 会话文件读取失败（${fileAttemptRef.current.error}）` : "";
        setError(`远程 pi 未响应（已等待较长时间）${fileErr}。请检查服务器 pi 版本（会话树需 ≥0.80.3）、网络连接或 pi 进程是否存活；可切到终端视图查看，或重开会话。正在后台自动重试…`);
      }
    }, 3000);
    refreshTimerRef.current = timer;
    const off = window.api.onRpcEvent(tabId, (event) => {
      // Entry diagnostics: which events actually reach this handler (a
      // response here proves the event channel is alive end-to-end).
      if (event.type === "response") {
        window.api.debug.log(`TreeDialog(${tabId}) EVENT resp ${String(event.command)}${event.success === false ? " success=false" : ""}${event.id ? ` id=${String(event.id)}` : ""}`, "debug");
      }
      if (event.type === "rpc_no_output") {
        // Remote pi produced ZERO bytes (ssh2 auth hang / exec stalled /
        // bash -ic blocked on .bashrc / pi missing). Only surface when the
        // file snapshot couldn't paint either — a shown tree stays useful.
        if (treeStatusRef.current === "loading") {
          setTreeStatus("error");
          setError("远程 pi 完全无输出（40s 无任何数据）。可能原因：远程服务器未安装 pi-agent / 登录脚本(.bashrc)卡住 / SSH 通道未建立，或保存的密码认证失败。请切到终端视图确认登录与 pi 安装。");
        }
        return;
      }
      if (event.type === "rpc_stalled") {
        // Bytes ARE flowing but pi never answers a command — the login shell
        // is likely stuck (bash -ic sources .bashrc, which can hang under
        // pipes) or the remote pi is unresponsive. The junk lines distinguish
        // "shell noise" from "silence".
        if (treeStatusRef.current === "loading") {
          const junk = Array.isArray((event as { junkLines?: unknown }).junkLines) ? ((event as { junkLines?: unknown }).junkLines as string[]) : [];
          const detail = junk.length > 0
            ? `远程登录脚本输出（非 pi 数据）：${junk.join(" | ").slice(0, 300)}`
            : "远程有字节流出但 pi 无任何应答";
          setTreeStatus("error");
          setError(`远程 pi 未应答（60s）· ${detail}。常见原因：服务器 .bashrc 在无终端管道下卡住（pi 未启动）、或远程 pi 异常。请切到终端视图确认登录与 pi --version。`);
        }
        return;
      }
      if (event.type === "response" && event.command === "navigate_tree") {
        if (pendingNavRequestId.current && event.id === pendingNavRequestId.current) {
          if (!event.success) {
            // Native navigation errors (e.g. entry not found / agent still
            // streaming) arrive as a failed response frame — surface them
            // instead of waiting out the polling timeout.
            if (pendingNavTimer.current) {
              clearInterval(pendingNavTimer.current);
              pendingNavTimer.current = null;
            }
            pendingNavRequestId.current = null;
            setNavigatingId(null);
            setNavStartedAt(null);
            // 只收回「正在导航」那一相：若用户已经点了新的「导航到这里」（正在选摘要），
            // 这条是**上一次**导航的回执 —— 不能把它刚打开的问题关掉。
            setNavPhase((p) => (p === "navigating" ? "idle" : p));
            useUiStore.getState().showToast(`导航失败: ${String(event.error ?? "未知错误")}`, "err");
          } else {
            // Success: session.navigateTree resolved — any extension prompt
            // (e.g. an extension's restore prompt during session_before_tree)
            // was answered as part of it. Finish immediately instead of
            // relying on the leaf-change poll, which never fires when the
            // target's parent equals the current leaf. Only a
            // cancelled/aborted navigation needs handling here.
            const data = event.data as { cancelled?: boolean; aborted?: boolean } | undefined;
            if (data?.cancelled || data?.aborted) {
              if (pendingNavTimer.current) {
                clearInterval(pendingNavTimer.current);
                pendingNavTimer.current = null;
              }
              pendingNavRequestId.current = null;
              setNavigatingId(null);
              setNavStartedAt(null);
              // 同上：取消的是上一次，别收回用户正在回答的那一问。
              setNavPhase((p) => (p === "navigating" ? "idle" : p));
              useUiStore.getState().showToast(data.aborted ? "摘要已中止" : "导航已取消", "ok");
            } else {
              completionRef.current();
            }
          }
        }
        return;
      }
      if (event.type !== "response" || event.command !== "get_entries") return;
      // A response to MAIN's internal probes (the chat transcript provider's tip probe) is
      // not this dialog's request: an unknown id would default to "replace" and swap the
      // tree for that handful of entries — and it must not free our single-flight slot
      // either. Same doctrine as ChatPane's `state_ready` guard.
      if (isInternalProbeId(event.id)) return;
      lastResponseAtRef.current = Date.now();
      // Any get_entries response — refresh poll or navigation poll — frees the
      // single-flight slot. Done BEFORE the navigation filter below: a late
      // refresh response must not leave the slot claimed forever.
      releaseEntriesSlot();
      // During navigation, ignore unrelated tree snapshots (initial refreshes
      // or another consumer's request). They must not be able to complete the
      // current navigation early.
      if (pendingNavRequestId.current && event.id !== pendingNavRequestId.current) return;
      const data = event.data as { entries?: unknown[]; leafId?: string | null; error?: string };
      const responseId = typeof event.id === "string" ? event.id : "";
      const mode = entriesRequestKindRef.current.get(responseId) ?? "replace";
      entriesRequestKindRef.current.delete(responseId);
      if (event.success && Array.isArray(data.entries)) {
        rpcTreeArrivedRef.current = true;
        setFileSnapshot(false);
        window.api.debug.log(`TreeDialog(${tabId}) get_entries RESPONSE mode=${mode} entries=${data.entries.length} leaf=${data.leafId ?? "null"}`, "debug");
        applySnapshot(data.entries, data.leafId ?? null, mode);
      } else if (entriesCursorRef.current) {
        // The cursor no longer exists (session replaced: /new, switch, rewind
        // rewrite). Drop it and ask for the whole list once.
        window.api.debug.log(`TreeDialog(${tabId}) get_entries cursor rejected: ${String(event.error ?? "")}`, "warn");
        entriesCursorRef.current = null;
        lastSnapshotRef.current = null;
        knownEntryIdsRef.current = new Set();
        // The list our byte cursor was minted for is gone: stop offering to page back into
        // it, and stamp the generation so a page read still in flight is discarded.
        sessionGenRef.current += 1;
        applyEarlier({ cursor: null, eof: true, degraded: null });
        sendRefresh();
      } else {
        setTreeStatus("error");
        setError(friendlyTreeError(String(event.error ?? "获取会话树失败")));
      }
    });
    return () => {
      off();
      clearTimeout(boostTimer);
      if (refreshTimerRef.current) {
        clearInterval(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [tabId]);

  // Corroboration for the empty-tree state: a session whose chat has
  // messages but whose tree is empty is an anomaly (auto-refresh retries);
  // a session with no messages is a genuinely blank session.
  const hasMessages = useChatStore((s) => (s.states[tabId]?.messages?.length ?? 0) > 0);
  /** pi process reported exited (e.g. RPC auth failed on a password remote). */
  const exited = useChatStore((s) => s.states[tabId]?.exited ?? false);

  // Tool-call lookup for toolResult rows. The traversal lives in
  // src/shared/tree-index.ts (iterative, unit-tested): pi chains every entry onto
  // the previous one, so this walk runs over a chain as deep as the session is
  // long, and a recursive version here blew the render stack at ~3500 entries
  // (「界面渲染出错，已阻止白屏 / RangeError: Maximum call stack size exceeded」,
  // docs/diagnosis/2026-10-07.md).
  const toolCalls = useMemo(() => indexToolCalls(tree), [tree]);

  // ONE layout: the full entry tree, laid out by CONVERSATION level (prompt /
  // reply / plumbing — see conversationLevel in src/shared/tree-layout.ts), so
  // every row at the same level sits in the same column.
  const flat = useMemo(() => flattenTree(tree, leafId).flat, [tree, leafId]);

  // Filter/search over the flattened rows. `onActivePath`/`isCurrent` come from
  // the shared layout (src/shared/tree-layout.ts), which is unit-tested — the
  // dialog no longer keeps a second, untested copy of the ancestor walk.
  const visible = useMemo(
    () => applyVisibility(flat, filterMode, query, leafId),
    [flat, filterMode, query, leafId],
  );

  // A fold only hides rows while its own row is rendered — see activeFolds.
  const folds = useMemo(() => activeFolds(visible, folded), [visible, folded]);

  const filtered = useMemo(() => {
    // Hidden set comes from the shared helper, which walks parentId chains over the
    // FULL flat list: an entry whose parent was filtered out of `visible` still
    // collapses together with its folded ancestor. A left-to-right pass over
    // `visible` missed exactly those rows — 「点折叠只折叠下面一条」. `folds` (not
    // `folded`) is what hides: a ⊟ the user cannot see must not hide anything, or
    // 「（无匹配）」 would lie and nothing on screen could unfold it.
    const hidden = foldedAwayIds(flat, folds);
    return hidden.size === 0 ? visible : visible.filter((f) => !hidden.has(f.node.entry.id));
  }, [flat, visible, folds]);

  // 泳道几何：基于**实际渲染**的行（过滤 + 折叠之后）。Keyed by id；折叠掉的分支
  // 不再占道，展开后重新计算。纯函数，见 shared/tree-graph.ts。第三参 = 点选点亮
  // 的行：只有它真的可见才传（被过滤/折叠掉就什么都不亮，也不压暗）。
  const graphById = useMemo(
    () => computeTreeGraph(flat, new Set(filtered.map((f) => f.node.entry.id)), highlightId),
    [flat, filtered, highlightId],
  );
  // 高亮是否生效：点中的行真的在可见行里（computeTreeGraph 只给可见行登记
  // selPath）。不生效时不压暗任何行 —— 亮的不会是半条不存在的分支。
  const highlightVisible = highlightId != null && (graphById.get(highlightId)?.selPath ?? false);
  // 泳道列宽 = 这一屏最宽的一行。所有行共用它，文字列才不会随分支深度左右跳
  // （旧设计为「缩进列共享一个宽度」正是同一个理由）。
  const graphWidth = useMemo(
    () => filtered.reduce((max, f) => Math.max(max, graphById.get(f.node.entry.id)?.width ?? 1), 1),
    [filtered, graphById],
  );

  const selected = useMemo(() => {
    for (const f of flat) if (f.node.entry.id === selectedId) return f.node;
    return null;
  }, [flat, selectedId]);

  const setNavPending = (pending: boolean) => useTreeNavStore.getState().setPending(tabId, pending);

  // Rollback support: which node ids are file-edit checkpoints, and their path.
  const editPoints = useMemo(() => {
    const m = new Map<string, { path?: string }>();
    for (const [tcId, tc] of toolCalls) {
      const info = isEditToolCall(tc);
      if (info) m.set(tcId, info);
    }
    return m;
  }, [toolCalls]);
  // 哪些回合改了文件（2026-12-05 用户反馈：◆ N checkpoints 没用，文件改动
  // 应该直接看得到）。编辑标记提升到回合所有者行（user / 有正文的 AI 回复），
  // 默认视图把工具行折进回合，只有这些行看得见——聚合必须落在看得见的行上。
  // 纯函数见 shared/tree-edits.ts。
  const turnEdits = useMemo(() => indexTurnEdits(tree), [tree]);
  const selectedEditPath = selected?.entry.type === "message" && selected.entry.message?.role === "toolResult"
    ? editPoints.get((selected.entry.message as { toolCallId?: string }).toolCallId ?? "")?.path ?? null
    : null;
  const [rollingBack, setRollingBack] = useState(false);

  const selectedText = selected ? normalize(textOf(selected.entry.message?.content)) : "";
  const isUserMsg = selected?.entry.type === "message" && selected.entry.message?.role === "user";
  const isLeaf = selected?.entry.id === leafId;

  /**
   * 操作栏要画的东西。`canNavigate` / `canRollback` 走 tree-dock.ts 的纯规则：
   * 它们**不看** navigatingId —— 等待期间再点一次就是改主意（2026-10-16 之前那版
   * `disabled={!!navigatingId}` 把整个窗口锁了 60s，见 scripts/diagnose-tree-dock.mjs）。
   */
  const dockSelection: DockSelection | null = selected
    ? {
        text: selectedText || selected.entry.type,
        hint: isLeaf ? "（当前分支的最新位置）" : isUserMsg ? "导航会回到该消息之前，并把消息填入输入框" : "导航会切换到该位置",
        isUserMsg,
        canNavigate: canStartNavigation({ hasSelection: true, isLeaf }),
        editPath: selectedEditPath,
        canRollback: canRollbackFiles({ hasTarget: !!selectedEditPath, rollingBack }),
        label: selected.label,
        id: selected.entry.id,
      }
    : null;

  /** 正在等的那个目标长什么样：给操作栏一句人话，而不是一个 entry id。 */
  const navigatingLabel = useMemo(() => {
    if (!navigatingId) return "";
    const row = flat.find((f) => f.node.entry.id === navigatingId);
    return row ? entryDisplay(row.node, toolCalls).text.slice(0, 40) : navigatingId.slice(0, 24);
  }, [navigatingId, flat, toolCalls]);

  /** Stable identities: an inline arrow here would defeat TreeRow's memo and
   *  re-render all ~80 rows on every scroll event. */
  const selectRow = useCallback((id: string) => {
    setSelectedId(id);
    // 点选点亮：这一次点击就是「亮这条分支」的指令。同行再点不重复计算。
    setHighlightId((h) => (h === id ? h : id));
    // 等待中的选择**不清掉**「正在导航」那一相：那次等待还在跑，栏里要还能看到它和
    // 「不再等待」。其它相（选摘要 / 写提示词）一选行就作废（那是上一个目标的问答）。
    setNavPhase((p) => (p === "navigating" ? "navigating" : "idle"));
  }, []);
  /** 行上的「工具 N」入口：切到「全部」，工具条目重新成为树里的节点。 */
  const showTools = useCallback(() => setFilterMode("all"), []);
  const toggleFold = useCallback((id: string) => {
    setFolded((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  /**
   * Fetch the page before what we hold and PREPEND it (the tree keeps its leaf, its
   * selection and its fold state — this only grows the past).
   *
   * Nothing here talks to pi: history is the session file's job (the same split the chat
   * transcript already uses). A page that yields no entry we lack ends the walk instead of
   * looping — that is what a rewritten file looks like from here.
   */
  /** The row at the viewport's top edge, its index and the current scroll offset — enough to
   *  put it back exactly after a page prepend (see the layout effect below). */
  const captureAnchor = useCallback((): ScrollAnchor | null => {
    const el = scrollRef.current;
    if (!el) return null;
    const box = el.getBoundingClientRect();
    for (const row of el.querySelectorAll(".tree-row")) {
      const r = row.getBoundingClientRect();
      if (r.bottom > box.top + 1) {
        const id = row.getAttribute("data-row-id");
        const index = id ? filtered.findIndex((f) => f.node.entry.id === id) : -1;
        return id && index >= 0 ? { id, index, scrollTop: el.scrollTop } : null;
      }
    }
    return null;
  }, [filtered]);

  const loadEarlier = useCallback(() => {
    const { cursor, eof } = earlierPageRef.current;
    if (!cursor || eof || loadingEarlierRef.current) return;
    loadingEarlierRef.current = true;
    setEarlierLoading(true);
    const gen = sessionGenRef.current; // the page belongs to THIS session's list
    void withDeadline(window.api.tree.fromFile(tabId, { before: cursor }), PAGE_READ_TIMEOUT_MS, "读取更早的对话")
      .then((res) => {
        if (gen !== sessionGenRef.current) {
          window.api.debug.log(`TreeDialog(${tabId}) fromFile before DROPPED (session replaced)`, "warn");
          return;
        }
        if (!res.ok) {
          window.api.debug.log(`TreeDialog(${tabId}) fromFile before FAILED ${res.error}`, "warn");
          applyEarlierPageRef.current({ cursor: null, eof: true, degraded: null });
          useUiStore.getState().showToast(`加载更早的对话失败：${res.error}`, "err");
          return;
        }
        const fresh = projectEntries(res.entries).filter((e) => !knownEntryIdsRef.current.has(e.id));
        if (fresh.length === 0) {
          applyEarlierPageRef.current({ cursor: null, eof: true, degraded: res.degraded ?? null });
          return;
        }
        for (const e of fresh) knownEntryIdsRef.current.add(e.id);
        const prev = lastSnapshotRef.current;
        const entries = [...fresh, ...(prev?.entries ?? [])];
        anchorRef.current = captureAnchor(); // keep the reader's place once the rows are in
        setPrependSeq((n) => n + 1); // …and make the restoring effect run even if nothing shows
        lastSnapshotRef.current = { entries, leafId: prev?.leafId ?? null };
        applyEarlierPageRef.current({ cursor: res.cursor ?? null, eof: res.eof, degraded: res.degraded ?? null });
        setTree(buildTreeFromEntries(entries).tree);
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        window.api.debug.log(`TreeDialog(${tabId}) fromFile before REJECTED ${message}`, "error");
        // Stop offering to page back (a retry loop from the scroll handler would just hammer
        // a failing channel) but SAY so: a timeout must not look like "nothing more to load".
        applyEarlierPageRef.current({ cursor: null, eof: true, degraded: null });
        useUiStore.getState().showToast(`加载更早的对话失败：${message}`, "err");
      })
      .finally(() => {
        loadingEarlierRef.current = false;
        setEarlierLoading(false);
      });
  }, [tabId, captureAnchor]);
  loadEarlierRef.current = loadEarlier;

  // Windowed rows: only entries within WINDOW_MARGIN of the viewport mount.
  const scrollRef = useRef<HTMLDivElement>(null);
  const [win, setWin] = useState({ start: 0, end: 80 });
  const winRef = useRef(win);
  winRef.current = win;
  /**
   * Recompute the mounted window from the scroll offset.
   *
   * rAF-throttled: a wheel can emit several scroll events per frame, and each
   * update re-renders the windowed list. Coalescing them to one update per
   * frame is what keeps long sessions scrollable at frame rate.
   */
  const rafRef = useRef<number | null>(null);
  const recomputeWindow = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const start = Math.max(0, Math.floor(el.scrollTop / ROW_H) - WINDOW_MARGIN);
    const count = Math.ceil(el.clientHeight / ROW_H) + WINDOW_MARGIN * 2;
    setWin((w) => (w.start === start && w.end === start + count ? w : { start, end: start + count }));
  }, []);
  const onScroll = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      recomputeWindow();
      // Reaching the top asks for the previous page (the button is the discoverable
      // path, this is the gesture). `loadEarlier` is idempotent while a page is in
      // flight, stops at EOF, and anchors the viewport — so it cannot run away.
      const el = scrollRef.current;
      if (el && el.scrollTop <= 0) loadEarlierRef.current();
    });
  }, [recomputeWindow]);
  /**
   * Scroll so `index` is visible — pure index arithmetic instead of
   * `scrollIntoView`.
   *
   * Two reasons: (1) `scrollIntoView` also scrolls every scrollable ANCESTOR
   * (the dialog, the page) and forces a synchronous layout of all of it, which
   * is what made opening the dialog on a long session janky; (2) the total
   * height is constant (top + bottom spacers), so a row does not even have to be
   * mounted for its position to be known.
   */
  const revealRow = useCallback((index: number, mode: "center" | "nearest" = "nearest", retry = true) => {
    const el = scrollRef.current;
    if (!el || index < 0) return;
    // Not laid out yet (clientHeight 0 right after mount): try once more on the
    // next frame instead of scrolling to a position computed from a zero height.
    if (el.clientHeight === 0) {
      if (retry) requestAnimationFrame(() => revealRow(index, mode, false));
      return;
    }
    const rowH = ROW_H;
    const top = index * rowH;
    const bottom = top + rowH;
    const view = el.clientHeight;
    if (mode === "center") {
      el.scrollTop = Math.max(0, top - (view - rowH) / 2);
    } else if (top < el.scrollTop) {
      el.scrollTop = top;
    } else if (bottom > el.scrollTop + view) {
      el.scrollTop = bottom - view;
    }
  }, []);
  /** Nudge the window so `index` is inside it (Home/End, big selection jumps). */
  const ensureWindowCovers = useCallback((index: number) => {
    const w = winRef.current;
    if (index >= w.start && index < w.end) return;
    const start = Math.max(0, index - WINDOW_MARGIN);
    setWin({ start, end: start + WINDOW_MARGIN * 2 + 40 });
  }, []);
  /** Listen for scroll (rAF-throttled through `onScroll`) and derive the window
   *  from the real layout once the dialog is mounted. */
  useEffect(() => {
    recomputeWindow();
    const el = scrollRef.current;
    if (!el) return;
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    };
  }, [recomputeWindow, onScroll]);

  /**
   * Keep the reader's place when a page is prepended: N new rows above the viewport move
   * everything down by N × ROW_H, so the scroll offset must follow. Layout effect (before
   * paint) — anchoring on the next frame would flash the jump.
   */
  useLayoutEffect(() => {
    const before = prevVisibleCountRef.current;
    prevVisibleCountRef.current = filtered.length;
    const anchor = anchorRef.current;
    // Cleared on every run: the anchor is armed for exactly one render (`prependSeq`). If the
    // prepended rows all landed in a filtered-out subtree the row count never changes, and a
    // left-over anchor would later fire on an unrelated list change — after the reader had
    // scrolled somewhere else.
    anchorRef.current = null;
    if (!anchor) return;
    const el = scrollRef.current;
    if (!el) return;
    const index = filtered.findIndex((f) => f.node.entry.id === anchor.id);
    if (index >= 0) {
      // Exact for every tree shape (shared/scroll-anchor.ts): the row keeps its pixel offset
      // from the viewport top, whether the new rows landed above it or below it.
      el.scrollTop = restoreScrollTop(anchor, index, ROW_H);
    } else if (filtered.length > before) {
      // The anchored row is not visible any more (search/fold swallowed it): approximate by
      // the number of rows that appeared. Only a fallback — it can over-correct when an
      // unrelated append lands in the same render.
      el.scrollTop += (filtered.length - before) * ROW_H;
    }
    recomputeWindow();
  }, [prependSeq, filtered, recomputeWindow]);
  // Clamp the window when the list size changes (filter switch, tree update).
  useEffect(() => {
    setWin((w) => ({
      start: Math.min(w.start, Math.max(0, filtered.length - 1)),
      end: Math.max(w.end, Math.min(w.start + 80, filtered.length)),
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered.length]);

  /**
   * 「导航到这里」：若这次导航的提问还停在操作栏里，先把它答掉（等价于终端视图里的
   * 「取消导航」）—— 用户点这一下就是想**改去别处**，而 pi 正阻塞在那个回调上。
   * 答完再让用户选新位置。（提问是阻塞式的，不能就这麽放着不管。）
   */
  const openSummaryChoice = useCallback(() => {
    if (prompt && onAnswerPrompt) onAnswerPrompt({ cancelled: true });
    setNavPhase("choose-summary");
  }, [prompt, onAnswerPrompt]);

  const navigate = (choice: SummaryChoice) => {
    if (!selected) return;
    if (choice === "custom") {
      setNavPhase("custom-instructions");
      return;
    }
    doNavigate(choice === "auto" ? "summarize" : undefined, undefined);
  };

  /** Roll the edited file back to the state right after the selected node. */
  const rollbackToNode = async () => {
    const nodeId = selected?.entry.type === "message" ? (selected.entry.message as { toolCallId?: string }).toolCallId : undefined;
    const rawPath = selectedEditPath;
    if (!nodeId || !rawPath) return;
    setRollingBack(true);
    try {
      const cwd = useTabsStore.getState().tabs.find((t) => t.id === tabId)?.cwd ?? "";
      const norm = (p: string) => p.replace(/\\/g, "/");
      const normCwd = norm(cwd).replace(/\/$/, "");
      // args.path may be absolute (pi passes the full path): relativize it.
      const path = norm(rawPath).startsWith(normCwd + "/")
        ? norm(rawPath).slice(normCwd.length + 1)
        : rawPath;
      const isTarget = (p: string) => {
        const np = norm(p);
        return np === path || np === normCwd + "/" + path;
      };
      // Collect file events in session order, cut at this node's tool call.
      const st = useChatStore.getState().states[tabId];
      const events: Array<Record<string, unknown>> = [];
      let cutAt = -1;
      for (const msg of st?.messages ?? []) {
        for (const b of msg.blocks) {
          if (b.kind !== "tool") continue;
          // 路径口径与工具卡 / 回合 chip 同源：一次投影、一种拼法（`path ?? filePath ?? file_path`）。
          // 事件形状仍是这里的事（一个 edit 由若干 oldText/newText 对组成，那正是
          // `diff.history` 要的结构），所以只借投影的 `path` 与解析后的 `args`。
          const call = projectToolCall({
            name: b.name,
            argsText: b.argsText,
            resultText: b.resultText,
            isError: b.isError,
          });
          const eventPath = call.path;
          if (!eventPath || !call.args || !isTarget(eventPath)) continue;
          if (b.name === "edit") {
            // Normalize untrusted model args: a failed edit call keeps malformed
            // entries in the session, and main's history walk must only see
            // usable oldText/newText pairs.
            const { edits } = parseEditArgs(call.args);
            if (edits.length === 0) continue;
            events.push({ type: "edit", edits });
          } else if ((b.name === "apply_patch" || b.name === "patch") && b.resultText) {
            events.push({ type: "patch", patch: b.resultText });
          } else if ((b.name === "write_file" || b.name === "write") && typeof call.args.content === "string") {
            events.push({ type: "write", content: call.args.content });
          } else {
            continue;
          }
          if (b.toolCallId === nodeId) cutAt = events.length - 1;
        }
      }
      if (cutAt < 0) {
        useUiStore.getState().showToast("未找到该节点的文件事件", "err");
        return;
      }
      const r = await window.api.diff.history(tabId, path, events.slice(0, cutAt + 1));
      const target = r.versions[r.versions.length - 1];
      if (!target || (r.versions.length <= 1 && target.content === "")) {
        useUiStore.getState().showToast("无法重建该节点的文件状态", "err");
        return;
      }
      const w = await window.api.diff.write(tabId, path, target.content);
      if (w.ok) {
        useUiStore.getState().showToast(`已回退 ${path} 到「${target.label}」`, "ok");
        // Reload the tree so leaf diff markers stay consistent.
        void window.api.tab.rpcSend(tabId, { type: "get_entries" });
      } else {
        useUiStore.getState().showToast(`回退失败: ${w.error ?? ""}`, "err");
      }
    } catch (e) {
      useUiStore.getState().showToast(`回退失败: ${e instanceof Error ? e.message : String(e)}`, "err");
    } finally {
      setRollingBack(false);
    }
  };

  /**
   * 给选中的节点打标签 / 改标签 / 清标签（pi 的 label 条目，终端 /tree 里是 Shift+L）。
   * 本地 SDK 标签走原生 `set_label`（sdk-worker 直接 appendLabelChange）；远端 / WSL 的
   * `pi --mode rpc` 没有这个命令，走随 app 分发的扩展命令 `/pipi-tree-label`（pi.setLabel）。
   * 两条路都不产生用户消息、不开回合。树每 3s 增量拉一次 entries，label 条目随之到达。
   */
  const editLabel = async (label: string | undefined) => {
    if (!selected) return;
    const entryId = selected.entry.id;
    const tab = useTabsStore.getState().tabs.find((t) => t.id === tabId);
    const clean = label?.replace(/\s+/g, " ").trim() || undefined;
    if (tab?.mode === "sdk") {
      const res = await window.api.tab.rpcRequest(tabId, { type: "set_label", entryId, label: clean }, 15_000);
      if (!res.success) {
        useUiStore.getState().showToast(`标签保存失败：${res.error ?? "未知错误"}`, "err");
        return;
      }
    } else {
      if (treeLabelAvailableRef.current === false) {
        useUiStore.getState().showToast("该会话的 pi 还没加载新版 pipi 扩展（缺 /pipi-tree-label）：重开这个会话后再试，或在终端视图 /tree 里按 Shift+L", "err");
        return;
      }
      const ok = await window.api.tab.rpcSend(tabId, { type: "prompt", message: `/pipi-tree-label ${entryId}${clean ? ` ${clean}` : ""}` });
      if (!ok) {
        useUiStore.getState().showToast("标签保存失败：会话进程不可用", "err");
        return;
      }
    }
    useUiStore.getState().showToast(clean ? `已标记「${clean}」` : "已清除标签", "ok");
  };

  const doNavigate = (summarize?: string, instructions?: string) => {
    if (!selected) return;
    const targetId = selected.entry.id;
    // Already there? pi would no-op, and the leaf would never "change" — which
    // used to leave the dialog waiting out its 60s timer and then reporting
    // 导航超时. Finish immediately instead.
    if (isAlreadyAtTarget(lastSnapshotRef.current?.entries ?? [], targetId, leafId)) {
      useUiStore.getState().showToast("已在当前位置", "ok");
      onNavigated?.(undefined);
      onClose();
      return;
    }
    // 改主意（等待期间又选了一个目标）：上一次等待作废 —— 以新目标为准，
    // 旧计时器/旧请求 id 都清掉。以前这里直接 `return`（还在等就不让动），
    // 于是等待期间整个窗口是死的。
    stopPendingWait();
    navStartLeafRef.current = leafId;
    setNavPhase("navigating");
    setNavigatingId(targetId);
    setNavStartedAt(Date.now());
    // 同步置位（不是等状态回传）：请求一发出，扩展的提问可能紧接着就到，
    // 那一刻 ChatPane 必须已经知道「这是会话树导航的提问」。
    setNavPending(true);
    // SDK tabs navigate via the native `navigate_tree` RPC: a direct session
    // operation, so NOTHING is sent through the prompt channel — no command
    // text, no user message, no agent turn; the chat just lands at the
    // target and waits for input. RPC-backed tabs (remote/WSL, upstream pi
    // has no native command) fall back to the pipi-tree-nav extension bridge.
    const tab = useTabsStore.getState().tabs.find((t) => t.id === tabId);
    // RPC-backed tabs navigate through the pipi-tree-nav extension command. If
    // that extension is not loaded on this target, sending the prompt would be
    // taken as an ordinary user message: the agent replies, the tree moves to an
    // unrelated place and a bogus message lands in the transcript. So refuse
    // when we KNOW — from a command list we actually read — that it is missing.
    // A probe that merely failed must NOT land here (it used to, and blamed the
    // extension sync on a host where the extension was present all along).
    if (tab?.mode !== "sdk" && treeNavAvailableRef.current?.available === false) {
      const probed = treeNavAvailableRef.current;
      setNavPhase("idle");
      setNavigatingId(null);
      setNavStartedAt(null);
      useUiStore
        .getState()
        .showToast("该会话未加载 pipi-tree-nav 扩展，无法跳转（可切到终端视图用 /tree）", "err", {
          failure: true,
          cause: `get_commands 已成功返回 ${probed.commandCount} 条命令（tab ${tabId}），其中没有 pipi-tree-nav：该扩展没有加载进这个 pi 进程 —— 未同步到该主机、扩展自身加载报错，或 pi 版本不支持扩展命令`,
        });
      return;
    }
    const started = Date.now();
    const requestId = `tree-nav-${started}`;
    pendingNavRequestId.current = requestId;
    const cmd: Record<string, unknown> =
      tab?.mode === "sdk"
        ? {
            type: "navigate_tree",
            id: requestId,
            entryId: targetId,
            summarize: summarize ? true : undefined,
            customInstructions: instructions,
          }
        : {
            type: "prompt",
            // `--request <id>`：扩展取消/失败时原样回传，app 据此分辨「哪一次没
            // 走完」（改主意时两次导航会重叠）。组装在 shared（treeNavPromptMessage）：
            // --request 排在 --instructions 前面（旧桥「吃掉剩余全部」的解析会把它
            // 吞进提示词），提示词 percent-encoding（含空格/中文不再拆散旗标）。
            message: treeNavPromptMessage(targetId, { summarize: !!summarize, instructions, requestId }),
          };
    void window.api.tab.rpcSend(tabId, cmd);
    // Poll get_tree until the leaf moves (or timeout) — navigateTree executes
    // synchronously inside pi, so this resolves quickly. Same single-flight
    // slot as the refresh poll: navigation can take up to 180s (a summarize
    // model call), and 1s polling without the guard queued ~180 requests on
    // pi's serial command loop.
    // Poll with the cursor: the navigation only needs the new `leafId`, and a
    // 2778-entry payload every second is what made this feel frozen (3.0-3.4s per
    // round trip in the user's log, 8 polls over 56s). The cursor is re-read on every tick
    // so a refresh poll that already appended entries is not re-fetched.
    const timer = setInterval(() => {
      if (tryAcquireEntriesSlot()) {
        const sinceNow = entriesCursorRef.current;
        entriesRequestKindRef.current.set(requestId, sinceNow ? "append" : "replace");
        void window.api.tab
          .rpcSend(tabId, sinceNow ? { type: "get_entries", since: sinceNow, id: requestId } : { type: "get_entries", id: requestId })
          .then((ok) => {
            // Tab gone → no response will ever arrive; free the slot so the
            // poll keeps trying instead of waiting out the stall window.
            if (!ok) releaseEntriesSlot();
          })
          .catch(() => releaseEntriesSlot());
      }
      // The timeout is a backstop for a worker that never answers. A human
      // answering an extension prompt during navigation can legitimately
      // extend the wait, so give plain navigation a generous 60s (summarize
      // runs a model call: 180s).
      if (Date.now() - started > (summarize ? 180_000 : 60_000)) {
        clearInterval(timer);
        pendingNavTimer.current = null;
        pendingNavRequestId.current = null;
        setNavPhase("idle");
        setNavigatingId(null);
        setNavStartedAt(null);
        useUiStore.getState().showToast("导航超时", "err");
      }
    }, 1000);
    // The onRpcEvent handler below detects the leaf change and clears the timer.
    pendingNavTimer.current = timer;
  };

  /**
   * Give up waiting (the navigation itself keeps its pi-side effect — we only
   * stop polling). Without this, a slow/unanswered navigation held the dialog
   * hostage for its whole 60s backstop.
   */
  const stopWaitingForNav = () => {
    stopPendingWait();
    setNavPhase("idle");
    setNavigatingId(null);
    setNavStartedAt(null);
    useUiStore.getState().showToast("已停止等待；分支切换可能仍在 pi 中执行，可稍后用会话树确认", "ok");
  };

  /** 只停掉"等"本身（计时器 + 单飞请求 id），不动相 —— 改主意与新一次导航都要它。 */
  const stopPendingWait = () => {
    if (pendingNavTimer.current) {
      clearInterval(pendingNavTimer.current);
      pendingNavTimer.current = null;
    }
    pendingNavRequestId.current = null;
  };

  const pendingNavTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const pendingNavRequestId = useRef<string | null>(null);
  /** The leaf when the current navigation started (the settle rule needs it). */
  const navStartLeafRef = useRef<string | null>(null);
  /** Does the RPC bridge command exist? null = still unknown — either not
   *  probed yet, or the probe could not READ the list (a failed read is not
   *  evidence of absence; see the probe effect). `commandCount` is kept so a
   *  real "missing" verdict can quote what was actually returned. */
  const treeNavAvailableRef = useRef<{ available: boolean; commandCount: number } | null>(null);
  /** Same probe, for the label bridge (`/pipi-tree-label`, same shipped extension file). */
  const treeLabelAvailableRef = useRef<boolean | null>(null);
  /** On open, centre the CURRENT conversation once — "where am I?" answered. */
  const didFocusCurrentRef = useRef(false);
  const focusCurrent = () => {
    if (!leafId) return;
    const idx = filtered.findIndex((f) => f.node.entry.id === leafId);
    if (idx < 0) return;
    ensureWindowCovers(idx);
    revealRow(idx, "center");
  };
  /**
   * Single-flight gate for `get_entries` (both the 3s refresh poll and the
   * 1s navigation poll). The RPC link can be FAR slower than the poll
   * interval — measured 15–18s per response on a high-latency remote — and
   * `pi --mode rpc` answers commands serially behind a stdout backpressure
   * gate. Polling without this gate stacks hundreds of requests (observed:
   * 12949 sends / 12932 responses for one dialog) and starves every other
   * command (prompt/get_state/get_messages), which is what made the app look
   * hung. See tree-poll-guard.ts for the policy + tests.
   */
  const entriesSlotRef = useRef(createEntriesSlot(ENTRIES_STALL_MS));
  /** Drop a stale in-flight claim before polling; false = a request is out. */
  const tryAcquireEntriesSlot = (): boolean => entriesSlotRef.current.acquire();
  const releaseEntriesSlot = (): void => entriesSlotRef.current.release();
  const prevLeafRef = useRef<string | null>(null);

  // Fresh view of the navigation completion. The onRpcEvent handler is
  // registered once (deps [tabId]), so it must not capture stale props or
  // state — this ref is reassigned on every render with the latest values.
  const completionRef = useRef<() => void>(() => {});
  completionRef.current = () => {
    if (pendingNavTimer.current) {
      clearInterval(pendingNavTimer.current);
      pendingNavTimer.current = null;
    }
    pendingNavRequestId.current = null;
    setNavPhase("idle");
    setNavigatingId(null);
    setNavStartedAt(null);
    useUiStore.getState().showToast("已导航到目标位置", "ok");
    const editorText = isUserMsg && selectedText ? selectedText : undefined;
    onNavigated?.(editorText);
    onClose();
  };

  /**
   * 我们自己的扩展发来的控制信号：pi 那边导航已经被取消（扩展在
   * session_before_tree 里选了「取消导航」）。远端/WSL 的导航走 `/pipi-tree-nav` 提示词桥，
   * 没有 `navigate_tree` 响应帧可等，唯一能抄近路的信号就是这条（真机实测：没有它
   * 时要等满 60s 兜底超时，59.8s；本地 SDK 有响应帧，308ms）。
   * 走 onControl 而不是 onRpcEvent：它不是 pi 协议帧。
   */
  useEffect(() => {
    const off = window.api.onControl(tabId, (control) => {
      const kind = control.kind;
      if (kind !== CONTROL_TREE_NAV_CANCELLED && kind !== CONTROL_TREE_NAV_FAILED) return;
      // 只认**自己那一次**的回执：改主意时（提问还停在栏里就换目标），上一次的
      // 取消回执会晚到，不能拿它把新一次的等待清掉 —— 否则新导航真的执行了，
      // 而 app 不再等它，窗口一直不关（2026-10-16 实测）。
      // requestId 为 null = 旧版扩展（没带上 --request），无从分辨，接受。
      if (control.requestId && control.requestId !== pendingNavRequestId.current) return;
      if (!pendingNavTimer.current && !pendingNavRequestId.current) return; // 没在等，不抢相
      stopPendingWait();
      setNavigatingId(null);
      setNavStartedAt(null);
      // 只把「正在导航」那一相收回去：若用户已经点了新的「导航到这里」（正在选摘要 /
      // 写提示词），这条信号是**上一次**导航的回执 —— 不能把它刚打开的问题关掉
      // （用户报的「想重新选一个会话导航」正好走这条路）。
      setNavPhase((p) => (p === "navigating" ? "idle" : p));
      // 失败回执（2026-12-03）：远端桥在 ctx.navigateTree throw 时发（最典型：
      // 远端没配模型，带摘要导航必败）。以前只有 notify（给人看），树窗口读不到，
      // 只能干等 60/180s 兑底超时 —— 用户看到的就是「点了摘要没反应」。
      if (kind === CONTROL_TREE_NAV_FAILED) {
        useUiStore.getState().showToast("导航失败（详见聊天区的错误提示）", "err");
      } else {
        useUiStore.getState().showToast("导航已取消", "ok");
      }
    });
    return off;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId]);

  /**
   * 把「正在等一次导航」同步告诉 ChatPane（它据此把导航期间到达的扩展提问停靠到
   * 这条操作栏里，而不是另开叠加层）。
   ** 卸载时一定报 false —— 停靠的提问必须在窗口关掉后回到叠加层，不能因为
   * 「停靠过」就消失。
   */
  useEffect(() => {
    // 两向都要写：只写 false 的话，null → target 那次提交的 cleanup 会把刚置上的
    // true 抹掉（React 先跑上一轮的 cleanup，再跑新一轮的 effect）。
    setNavPending(navigatingId !== null);
    return () => setNavPending(false);
  }, [navigatingId]);

  // Always stop polling when the dialog closes or the tab changes.
  useEffect(() => () => {
    if (pendingNavTimer.current) {
      clearInterval(pendingNavTimer.current);
      pendingNavTimer.current = null;
      pendingNavRequestId.current = null;
    }
  }, [tabId]);

  // Detect navigation completion. The honest question is not "did the leaf
  // change" but "is the session now at/under the node I asked for" (see
  // isNavigationSettled — a no-op jump is handled in doNavigate, and a summarize
  // appends a NEW entry below the target, which still counts as landing).
  useEffect(() => {
    if (!navigatingId) {
      prevLeafRef.current = leafId;
      return;
    }
    const entries = lastSnapshotRef.current?.entries ?? [];
    const settled = isNavigationSettled(entries, { targetId: navigatingId, startLeafId: navStartLeafRef.current, leafId });
    prevLeafRef.current = leafId;
    if (!settled) return;
    if (pendingNavTimer.current) {
      clearInterval(pendingNavTimer.current);
      pendingNavTimer.current = null;
    }
    pendingNavRequestId.current = null;
    const editorText = isUserMsg && selectedText ? selectedText : undefined;
    setNavPhase("idle");
    setNavigatingId(null);
    setNavStartedAt(null);
    useUiStore.getState().showToast("已导航到目标位置", "ok");
    onNavigated?.(editorText);
    onClose();
  }, [leafId, navigatingId, selected, selectedText, isUserMsg, onNavigated, onClose]);

  // Probe the RPC bridge command in the background: by the time the user presses
  // Enter it is usually known, and a missing extension is reported instead of
  // silently turning the jump into a user message.
  //
  // ONLY a successfully read command list counts as evidence. `rpcRequest`
  // RESOLVES `{success:false}` when it times out instead of throwing, and a
  // failed read returns just the mirrored built-ins — indistinguishable from
  // "this session has no extension commands". Treating that as `false` refused
  // jumps on a slow remote host (get_commands there takes 10-21s against the 20s
  // budget) and blamed the extension sync, which had actually succeeded. So a
  // failed probe stays `null` (= unknown → doNavigate still sends the bridge
  // prompt, the previous behaviour), is written to the log, and is retried once.
  useEffect(() => {
    const tab = useTabsStore.getState().tabs.find((t) => t.id === tabId);
    if (tab?.mode === "sdk") {
      // SDK tabs never use the bridge (native navigate_tree); nothing to probe.
      treeNavAvailableRef.current = { available: true, commandCount: 0 };
      return;
    }
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const probe = (force: boolean): void => {
      void fetchCommands(tabId, force)
        .then((r) => {
          if (cancelled) return;
          if (r.error) {
            window.api.debug.log(
              `[tree-nav] tab ${tabId}: get_commands 读取失败（${r.error}）—— 扩展有无仍未知，不拦截跳转`,
              "warn",
            );
            if (!force) retry = setTimeout(() => probe(true), TREE_NAV_PROBE_RETRY_MS);
            return;
          }
          const available = r.commands.some((c) => c.name === "pipi-tree-nav");
          treeNavAvailableRef.current = { available, commandCount: r.commands.length };
          treeLabelAvailableRef.current = r.commands.some((c) => c.name === "pipi-tree-label");
          // No log on the happy path (it would be noise); the forced re-probe and
          // every "missing" verdict are worth a line in the diagnostics file.
          if (!available || force) {
            window.api.debug.log(
              `[tree-nav] tab ${tabId}: pipi-tree-nav ${available ? "available" : "MISSING"}（成功读到 ${r.commands.length} 条命令）`,
              available ? "info" : "warn",
            );
          }
        })
        .catch((e: unknown) => {
          // fetchCommands does not reject today; anything thrown in the chain
          // still must not be mistaken for "the extension is missing".
          treeNavAvailableRef.current = null;
          window.api.debug.log(`[tree-nav] tab ${tabId}: probe threw (${e instanceof Error ? e.message : String(e)})`, "warn");
        });
    };
    probe(false);
    return () => {
      cancelled = true;
      if (retry !== undefined) clearTimeout(retry);
    };
  }, [tabId]);

  // Initial selection: current leaf.
  useEffect(() => {
    if (!selectedId && flat.length > 0) {
      setSelectedId(leafId && flat.some((f) => f.node.entry.id === leafId) ? leafId : flat[flat.length - 1]!.node.entry.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flat]);

  // Selection fallback: if the selected row is filtered/folded out, move to
  // the nearest still-visible ancestor (mirrors the TUI's findNearestVisible). The
  // walk is BOUNDED — a parentId ring among filtered-out rows used to spin here and
  // freeze the whole renderer (see nearestVisibleAncestor).
  useEffect(() => {
    if (!selectedId || filtered.some((f) => f.node.entry.id === selectedId)) return;
    const parentById = new Map<string, string | null>();
    for (const f of flat) parentById.set(f.node.entry.id, f.node.entry.parentId);
    const visibleIds = new Set(filtered.map((f) => f.node.entry.id));
    const nearest = nearestVisibleAncestor(parentById, selectedId, (id) => visibleIds.has(id));
    setSelectedId(nearest ?? filtered[filtered.length - 1]?.node.entry.id ?? null);
  }, [filtered, flat, selectedId]);

  // Keyboard: ↑/↓ move, Home/End jump, Enter navigates, Shift+Enter offers the
  // summary choice, Ctrl+F focuses search, Esc backs out / closes. The input
  // keeps all printing keys; nav keys are handled here so arrows work from
  // the search box too (like the TUI). isComposing guards keep an active
  // Chinese IME candidate window from moving the selection or closing.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!modalOwnsElement(searchRef.current)) return;
      // 等待中不再锁键盘（不锁的原则见 tree-dock.ts）：只有「选摘要 / 写提示词」
      // 两相（问题在屏幕上、等你回答）才不插手。有一个提问停在操作栏里时，Enter
      // 让给它（免得两边都把它当「确认」）。
      const navKeyboardLive = navPhase === "idle" || navPhase === "navigating";
      if (!navKeyboardLive || e.isComposing) return;
      if (prompt && e.key === "Enter") return;
      // 正在操作栏里写标签：Enter / Esc / 方向键属于那个输入框（它自己处理保存与取消）。
      if ((document.activeElement as HTMLElement | null)?.closest?.(".tree-label-editor")) return;
      const isSearchFocused = document.activeElement === searchRef.current;
      if ((e.ctrlKey || e.metaKey) && (e.key === "f" || e.key === "F")) {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (filtered.length === 0) return;
        const idx = filtered.findIndex((f) => f.node.entry.id === selectedId);
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const next = idx < 0 ? (delta > 0 ? 0 : filtered.length - 1) : Math.min(filtered.length - 1, Math.max(0, idx + delta));
        setSelectedId(filtered[next]!.node.entry.id);
      } else if (e.key === "Home" || e.key === "End") {
        if (isSearchFocused && !e.ctrlKey && !e.metaKey) return; // text caret
        if (filtered.length === 0) return;
        e.preventDefault();
        setSelectedId((e.key === "Home" ? filtered[0] : filtered[filtered.length - 1])!.node.entry.id);
      } else if (e.key === "Enter") {
        // Enter in the search box commits the search (re-focuses the list),
        // it does not navigate — navigate from the list with Enter/双击.
        if (isSearchFocused) {
          e.preventDefault();
          searchRef.current?.blur();
          return;
        }
        if (!selectedId) return;
        const target = filtered.find((f) => f.node.entry.id === selectedId);
        if (!target) return;
        e.preventDefault();
        if (e.shiftKey) {
          if (target.node.entry.id !== leafId) openSummaryChoice();
        } else {
          if (target.node.entry.id !== leafId) openSummaryChoice();
          else useUiStore.getState().showToast("已是当前分支的最新位置", "ok");
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [filtered, selectedId, navPhase, leafId, onClose, prompt, openSummaryChoice]);

  // Windowed rendering: keep the selected row in view. Jumps beyond the window
  // (Home/End, the initial pre-selection on a long session) first move the
  // window; the scroll position itself is index math, so the row does not have
  // to be mounted for this to land correctly.
  useEffect(() => {
    if (!selectedId || filtered.length === 0) return;
    const idx = filtered.findIndex((f) => f.node.entry.id === selectedId);
    if (idx < 0) return;
    ensureWindowCovers(idx);
    revealRow(idx, "nearest");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  useEffect(() => {
    if (query) searchRef.current?.focus();
  }, [query]);

  // "I cannot find where the current conversation is": on open, put it in the
  // middle of the viewport once (the tree can be hundreds of rows long).
  useEffect(() => {
    if (didFocusCurrentRef.current || treeStatus !== "ready" || !leafId || filtered.length === 0) return;
    didFocusCurrentRef.current = true;
    focusCurrent();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered, leafId, treeStatus]);

  const selectedIsCurrent = selectedId === leafId;

  return (
    <div className="dialog-overlay" {...overlayDismiss}>
      <div className="dialog tree-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-title">会话树（/tree）</div>
        <div className="dialog-body">
          {error && tree.length > 0 && <div className="tree-error">{error}</div>}
          <input
            ref={searchRef}
            className="dialog-input tree-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索消息…（多关键词用空格分隔）"
            title="↑↓ 选择 · Enter 导航 · Shift+Enter 导航并摘要 · Ctrl+F 搜索 · Esc 关闭"
          />
          <div className="tree-filters" role="group" aria-label="显示筛选">
            {FILTERS.map(({ mode: m, label, title }) => (
              <button
                key={m}
                className={`tree-chip${filterMode === m ? " active" : ""}`}
                aria-pressed={filterMode === m}
                onClick={() => setFilterMode(m)}
                title={title}
              >
                {label}
              </button>
            ))}
            <button
              className="tree-chip tree-chip-action"
              onClick={() => {
                focusCurrent();
                if (leafId) setSelectedId(leafId);
              }}
              title="把当前对话所在的位置滚到视图中间"
            >
              定位到当前
            </button>
            {folds.size > 0 && (
              <button className="tree-chip tree-chip-action" onClick={() => setFolded(new Set())} title="展开所有折叠的分支">
                展开全部({folds.size})
              </button>
            )}
          </div>
          {(!earlierPage.eof || earlierPage.degraded !== null) && (
            <div className="tree-earlier">
              <button
                type="button"
                className="tree-earlier-btn"
                onClick={loadEarlier}
                disabled={earlierLoading || earlierPage.cursor === null}
                title="从会话文件读取更早的一页（滚到最顶也会自动加载）"
              >
                {earlierLoading ? "加载更早的对话…" : `↑ 加载更早的对话（已有 ${flat.length} 条）`}
              </button>
              {earlierPage.degraded === "whole-file-read" && <span className="tree-earlier-note">该连接不支持分段读取，每次会整份读取会话文件</span>}
              {earlierPage.degraded === "window-too-large" && <span className="tree-earlier-note">更早处无法继续分段读取（超大条目，或读取期间会话文件被改写）</span>}
            </div>
          )}
          <div className="tree-scroll" ref={scrollRef}>
            {exited && filtered.length === 0 && (
              <div className="tree-empty">
                pi 进程已退出，无法读取会话树。常见原因：远程密码认证失败（应用内保存的密码可能已过期/变更）或连接断开。请在「远程服务器」设置里更新密码，或切到终端视图确认登录状态。
                <button
                  className="btn tree-retry"
                  onClick={() => {
                    setTreeStatus("loading");
                    setError(null);
                    setSlowTicks(0);
                    void window.api.tab.rpcSend(tabId, { type: "get_entries" });
                  }}
                >
                  重试
                </button>
              </div>
            )}
            {!exited && filtered.length === 0 && treeStatus === "loading" && (
              <div className="tree-empty">
                {slowTicks >= 10
                  ? `远程 pi 响应较慢（已等待 ${slowTicks * 3}s）${fileAttemptRef.current.error ? `· 会话文件读取失败（${fileAttemptRef.current.error}）` : ""}…可能原因：服务器繁忙 / 会话较大 / pi 启动中。再等一会会自动出现，或切到终端视图查看。`
                  : slowTicks >= 3
                    ? `正在从远程读取会话树…（已等待 ${slowTicks * 3}s，远程 pi 启动可能较慢）`
                    : "加载中…"}
              </div>
            )}
            {filtered.length === 0 && treeStatus === "error" && (
              <div className="tree-empty">
                加载失败：{error ?? "未知错误"}
                <button
                  className="btn tree-retry"
                  onClick={() => {
                    setTreeStatus("loading");
                    setError(null);
                    setSlowTicks(0);
                    void window.api.tab.rpcSend(tabId, { type: "get_entries" });
                  }}
                >
                  重试
                </button>
              </div>
            )}
            {filtered.length === 0 && treeStatus === "ready" && tree.length === 0 && (
              <div className="tree-empty">
                {hasMessages ? "会话树为空，正在自动刷新…" : "空会话：尚无消息。发送第一条消息后，这里会显示分支树。"}
              </div>
            )}
            {filtered.length === 0 && treeStatus === "ready" && tree.length > 0 && <div className="tree-empty">（无匹配）</div>}
            {(() => {
              // Windowed render: only rows near the viewport mount, so a
              // thousand-entry session costs the same as a 80-row one. The top
              // and bottom spacers keep the scrolled height CONSTANT, so moving
              // the window never changes the scrollbar range (a changing range
              // is what makes a virtualized list stutter while scrolling).
              const slice = filtered.slice(win.start, win.end);
              return (
                <>
                  {win.start > 0 && <div style={{ height: win.start * ROW_H }} aria-hidden="true" />}
                  {slice.map((f: TreeFlatRow) => {
                    const e = f.node.entry;
                    const cp = e.type === "message" && e.message?.role === "toolResult"
                      ? editPoints.get((e.message as { toolCallId?: string }).toolCallId ?? "")
                      : undefined;
                    const turnEdit = turnEdits.get(e.id);
                    return (
                      <TreeRow
                        key={e.id}
                        row={f}
                        graph={graphById.get(e.id) ?? emptyGraphRow()}
                        graphWidth={graphWidth}
                        toolCalls={toolCalls}
                        selectedId={selectedId}
                        folded={folded}
                        leafId={leafId}
                        editPoint={cp}
                        turnEdit={turnEdit}
                        dimmed={highlightVisible && !f.isCurrent && !(graphById.get(e.id)?.selPath ?? false)}
                        onSelect={selectRow}
                        onToggleFold={toggleFold}
                        onShowTools={showTools}
                      />
                    );
                  })}
                  {win.end < filtered.length && <div style={{ height: (filtered.length - win.end) * ROW_H }} aria-hidden="true" />}
                </>
              );
            })()}
          </div>
          <div className="tree-status">
            ({filtered.findIndex((f) => f.node.entry.id === selectedId) + 1 || 0}/{filtered.length})
            {query && " · 搜索中"}
            {filterMode !== "default" && ` · ${filterLabel(filterMode)}`}
            {folds.size > 0 && " · 有折叠"} · ↑↓ 选择 · Enter 导航 · Esc 关闭
          </div>
          {fileSnapshot && (
            <div className="tree-snapshot-note">
              树来自会话文件快照（最近 {flat.length} 条{earlierPage.eof ? "" : "，可向上加载更早"}）· 正在同步实时状态（远程 pi 未就绪时先显示存档数据）
            </div>
          )}
        </div>
        {/* 操作栏在 .dialog-body **之外**：列表在中间自己滚，按钮永远在同一个地方
            （以前详情块排在滚动流里，选一条长消息就把「导航到这里」推出窗口）。 */}
        <TreeDock
          phase={dockPhase({ navPhase, hasPrompt: !!prompt })}
          selection={dockSelection}
          navigating={navigatingId && navStartedAt !== null ? { label: navigatingLabel, startedAt: navStartedAt } : null}
          prompt={prompt ?? null}
          customInstr={customInstr}
          rollingBack={rollingBack}
          onNavigate={openSummaryChoice}
          onRollback={() => void rollbackToNode()}
          onFork={async () => {
            // fork = /fork：用被选用户消息之前的历史开一条新会话。成功/失败都等 pi 的回应
            // （ChatPane 的 fork 响应处理说话）—— 以前这里一发出就报「已创建」，失败也一样。
            const ok = await window.api.tab.rpcSend(tabId, { type: "fork", entryId: selected?.entry.id });
            if (ok) {
              useUiStore.getState().showToast("正在创建分支…", "ok");
              onClose();
            } else {
              useUiStore.getState().showToast("创建分支失败：会话进程不可用", "err");
            }
          }}
          onEditLabel={editLabel}
          onChoose={(choice) => {
            if (choice === "custom") doNavigate("summarize", customInstr.trim() || undefined);
            else navigate(choice);
          }}
          onCustomInstr={setCustomInstr}
          onBackToIdle={() => setNavPhase("idle")}
          onStopWaiting={stopWaitingForNav}
          onAnswerPrompt={(payload) => onAnswerPrompt?.(payload)}
        />
        <div className="ui-dialog-actions">
          {onOpenTerminal && (
            <span className="tree-native-hint">选中一行后可在下方「打标签」；顶部「标签」筛选只看打过标签的节点</span>
          )}
          <button
            className="btn"
            onClick={() => {
              onClose();
              onOpenTerminal?.();
            }}
          >
            终端视图 /tree
          </button>
          <button className="btn" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
