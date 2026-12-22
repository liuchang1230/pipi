// The composer's extension zone: the widgets an extension declared for
// `aboveEditor` / `belowEditor`, plus the status chips that sit in the input bar.
//
// Why a component and not inline JSX in ChatPane: ChatPane is the pane's
// everything-file and this block has its own state (per-widget expand) and its
// own rules (the widget line cap). The rules themselves are pure and tested in
// stores/extension-ui-view.ts; this file only draws them.
//
// pi-subagents 的异步状态 widget（`subagent-async` key）在这里被特殊处理：
// RPC 模式下它的首行是 `PI_SUBAGENT_ASYNC_JSON:` 结构化快照（官方给无 TUI
// 宿主的协议，shared/subagent-async.ts 解析），渲染成后台运行树而不是那行
// 原始 JSON。解析不出来时退回普通文本行——不造一棵假树。
import { useMemo, useState } from "react";
import type { ExtensionUiSurface, WidgetPlacement } from "../../../shared/extension-ui";
import { statusEntries, widgetViews, type WidgetView } from "../stores/extension-ui-view";
import {
  parseAsyncStatusSnapshot,
  shortModel,
  stateLabel,
  summarizeSnapshot,
  SUBAGENT_INSPECT_WIDGET_KEY,
  type AsyncSnapshotNode,
  type AsyncStatusSnapshot,
} from "../../../shared/subagent-async";

/** One widget: text lines in a bordered block, collapsed to the cap with the
 *  remainder behind the same affordance the long thinking blocks use
 *  (.chat-expand-output). `key` is the extension's own key — it is the only name
 *  the widget has, so it becomes the tooltip rather than being dropped. */
function WidgetBlock({ view }: { view: WidgetView }) {
  const [expanded, setExpanded] = useState(false);
  const lines = expanded ? [...view.lines, ...view.rest] : view.lines;
  return (
    <div className="chat-ext-widget" title={view.key}>
      {lines.map((line, i) => (
        <div key={i} className="chat-ext-widget-line">
          {line || "\u00a0"}
        </div>
      ))}
      {!expanded && view.rest.length > 0 && (
        <button className="chat-ext-widget-more" onClick={() => setExpanded(true)}>
          {view.hidden > 0 ? `展开（还有 ${view.rest.length} 行）` : `展开全部（还有 ${view.rest.length} 行）`}
        </button>
      )}
      {expanded && view.hidden > 0 && (
        <div className="chat-ext-widget-note">另有 {view.hidden} 行未显示（扩展声明了 {view.hidden + view.rest.length + view.lines.length} 行）</div>
      )}
      {expanded && view.rest.length > 0 && (
        <button className="chat-ext-widget-more" onClick={() => setExpanded(false)}>
          收起
        </button>
      )}
    </div>
  );
}

const DOT_CLASS: Record<string, string> = {
  running: "run",
  queued: "wait",
  complete: "ok",
  failed: "fail",
  partial: "fail",
  paused: "warn",
  stopped: "warn",
  rejected: "warn",
};

/** 一行节点文案：`task-1 scout · 运行中 · inspect attention · 278k tok · glm-5.3-flash`。 */
function nodeLine(node: AsyncSnapshotNode, now: number): string {
  const parts = [node.label];
  if (node.agent && node.agent !== node.label) parts.push(node.agent);
  parts.push(stateLabel(node.state));
  if (node.state === "running" && node.activity?.currentTool) parts.push(node.activity.currentTool);
  if (node.activity?.toolCount) parts.push(`${node.activity.toolCount} 工具`);
  if (node.activity?.turnCount) parts.push(`${node.activity.turnCount} 轮`);
  if (node.model) parts.push(shortModel(node.model));
  if (node.state === "running" && node.startedAt) {
    const s = Math.max(0, Math.floor((now - node.startedAt) / 1000));
    if (s >= 10) parts.push(s >= 60 ? `${Math.floor(s / 60)}m${s % 60}s` : `${s}s`);
  } else if (node.endedAt && node.startedAt) {
    const s = Math.max(0, Math.floor((node.endedAt - node.startedAt) / 1000));
    if (s >= 1) parts.push(s >= 60 ? `${Math.floor(s / 60)}m${s % 60}s` : `${s}s`);
  }
  return parts.join(" · ");
}

function SnapshotRow({ node, depth, now }: { node: AsyncSnapshotNode; depth: number; now: number }) {
  const hasChildren = (node.children?.length ?? 0) > 0;
  return (
    <>
      <div
        className={`chat-async-row state-${DOT_CLASS[node.state] ?? "wait"}`}
        style={depth > 0 ? { paddingLeft: `${depth * 16 + 6}px` } : undefined}
        title={node.progressText ?? node.id}
      >
        <span className={`chat-async-dot ${DOT_CLASS[node.state] ?? "wait"}`} />
        <span className="chat-async-line">{nodeLine(node, now)}</span>
      </div>
      {hasChildren && node.children!.map((child) => <SnapshotRow key={child.id} node={child} depth={depth + 1} now={now} />)}
    </>
  );
}

/** pi-subagents 的后台运行树（async 快照解析成功时取代原始 JSON 行）。 */
function AsyncSnapshotBlock({ snapshot, widgetKey }: { snapshot: AsyncStatusSnapshot; widgetKey: string }) {
  // generatedAt 随每次推送刷新，用 useSafeInterval 的替代：只在组件重渲染时
  // 重算时长。后台 widget 推送频率足够（poller 周期 + 生命周期事件），不另起
  // 定时器——推送停了说明没有活动行，静止的时长不会撒谎。
  const now = useMemo(() => snapshot.generatedAt || Date.now(), [snapshot.generatedAt]);
  const omittedParts: string[] = [];
  if (snapshot.omitted.runs > 0) omittedParts.push(`${snapshot.omitted.runs} 个运行`);
  if (snapshot.omitted.children > 0) omittedParts.push(`${snapshot.omitted.children} 个子任务`);
  if (snapshot.omitted.byteLimitExceeded) omittedParts.push("超出 32KB 截断");
  return (
    <div className="chat-ext-widget chat-async-widget" title={widgetKey}>
      <div className="chat-async-head">{summarizeSnapshot(snapshot)}</div>
      {snapshot.runs.map((run) => (
        <SnapshotRow key={run.id} node={run} depth={0} now={now} />
      ))}
      {omittedParts.length > 0 && <div className="chat-async-omitted">上游已省略 {omittedParts.join("、")}</div>}
    </div>
  );
}

/** pi's `setStatus` text, drawn in the input bar **right after the token/usage
 *  stats**: 「↑6.7k ↓2.4k · 缓存664k · 26.5%」 then 「◆ 3 checkpoints」. Both are
 *  facts about THIS session, so one line reads them together; on its own row
 *  above the composer the status looked like a message nobody sent. The row
 *  shrinks/ellipsises instead of wrapping — the send button must not move.
 *  `title` carries a status the row had to clip. */
export function ExtensionStatusChips({ surface }: { surface: ExtensionUiSurface }) {
  const statuses = statusEntries(surface);
  if (statuses.length === 0) return null;
  return (
    <div className="chat-ext-status">
      {statuses.map((s) => (
        <span key={s.key} className="chat-ext-status-item" title={s.full === s.text ? s.key : `${s.key}：${s.full}`}>
          {s.text}
        </span>
      ))}
    </div>
  );
}

export function ExtensionUiZone({
  surface,
  placement,
}: {
  surface: ExtensionUiSurface;
  placement: WidgetPlacement;
}) {
  const widgets = widgetViews(surface, placement);
  if (widgets.length === 0) return null;
  return (
    <div className={`chat-ext-zone chat-ext-zone-${placement}`}>
      {widgets.map((w) => {
        // pi-subagents 的 async 状态（RPC 模式下是 PI_SUBAGENT_ASYNC_JSON 行）：
        // 解析成功渲染成树；inspect 回执（宿主协议，明确「不得渲染」）跳过；
        // 其它 widget 走纯文本行。
        if (w.key === SUBAGENT_INSPECT_WIDGET_KEY) return null;
        const snapshot = parseAsyncStatusSnapshot([...w.lines, ...w.rest]);
        if (snapshot) return <AsyncSnapshotBlock key={w.key} snapshot={snapshot} widgetKey={w.key} />;
        return <WidgetBlock key={w.key} view={w} />;
      })}
    </div>
  );
}
