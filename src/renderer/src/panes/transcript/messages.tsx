/**
 * 转写呈现模块（transcript presentation）—— 「一块内容该长什么样」的唯一决定处。
 *
 * 从 ChatPane 里搬出来的是**只读**部分：思考块、工具卡（含参数/结果/diff 预览）、
 * 流式正文、助手消息、消息视图。搬出来的理由不是行数，而是**缝**：
 *   - 编排（传输 / 历史 / 视口 / 输入 / 通知）留在 ChatPane，呈现只认 `ChatBlock`；
 *   - 于是「工具卡长什么样」可以用 block fixture 直接测，不必造 store + tab；
 *   - 新卡片类型（子代理 lane、搜索引用、图片）在这里是加法，不用改编排文件。
 *
 * 两条不变量：① 这里不读滚动几何（视口读写只有一处，见 transcript-viewport）；
 * ② 来自模型/文件的参数仍是**不受信数据**，先归一化再渲染（不变量 #4）。
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Markdown from "../../Markdown";
import { DiffView, editsToDiff, isDiffish, parseEditArgs } from "../../components/DiffView";
import { fmtDuration, summarizeTool, type ToolSummary } from "../../components/tool-summary";
import type { ChatBlock, ChatMessage } from "../../stores/chatStore";
import { partitionBlocks, runStartsCollapsed, toolRunSummary, type RunItem } from "./group-blocks";
import { summarizeLanes, type SubagentLane, type SubagentLaneStatus } from "../../../../shared/subagent-lane";

/** Context sizes in the compaction notice: 150000 → "150k". */
export function fmtTokens(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

// --- Block renderers --------------------------------------------------------

/** Inline budget for a FINISHED thinking block. Streaming text is never
 *  truncated: the tail is what the reader is watching grow. */
const THINKING_INLINE_MAX_CHARS = 3000;
/** A streaming thinking block grows one token at a time, and re-running the
 *  Markdown pipeline (+ highlight.js) per token costs far more than the paint —
 *  the same trade-off the assistant text block makes below. Rich text therefore
 *  refreshes on a timer while the block streams, and exactly once when it ends. */
const THINKING_MD_THROTTLE_MS = 400;

/**
 * Leading + trailing throttle: the first delta paints immediately (thinking must
 * not look dead when it starts) and the last one always lands, so the rendered
 * text can never lag the model by more than THINKING_MD_THROTTLE_MS. `done` is
 * passed through exactly — the final render has to be byte-faithful.
 */
function useThrottledText(text: string, done: boolean): string {
  const [shown, setShown] = useState(text);
  // The trailing timer fires outside React's render, so it reads the newest text
  // through a ref rather than closing over the text of the render that armed it.
  // Synced in an effect (declared first, so it runs before the throttle effect of
  // the same commit) rather than during render.
  const latestRef = useRef(text);
  const lastAtRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    latestRef.current = text;
  }, [text]);

  useEffect(() => {
    if (done) {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
      setShown(text);
      return;
    }
    const elapsed = Date.now() - lastAtRef.current;
    if (elapsed >= THINKING_MD_THROTTLE_MS) {
      lastAtRef.current = Date.now();
      setShown(text);
      return;
    }
    if (timerRef.current) return; // a trailing update is already scheduled
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      lastAtRef.current = Date.now();
      setShown(latestRef.current);
    }, THINKING_MD_THROTTLE_MS - elapsed);
  }, [text, done]);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  return done ? text : shown;
}

function ThinkingBlock({ block, onLayoutChange, turnActive }: { block: Extract<ChatBlock, { kind: "thinking" }>; onLayoutChange?: () => void; turnActive?: boolean }) {
  // Expanded by default: the reasoning is content, not noise, and the summary
  // line stays on as the collapse affordance.
  const [open, setOpen] = useState(true);
  const [showFull, setShowFull] = useState(false);
  const streaming = !block.done;
  const rich = useThrottledText(block.text, block.done);
  // Truncate only a FINISHED block — cutting a live stream short would hide the
  // newest reasoning, which is exactly the part being read.
  // 截断只在**回合结束后**做。流式期间从不截断（尾巴正是读者在看的），而
  // `text_end` 恰好发生在「开始调工具/输出正文」那一刻 —— 此时把 3000 字以上的
  // 思考块截成前 3000 字，读者正看着的那段（尾巴）会整块消失、被开头替换，实测
  // 一次 **-1999px** 的重排（探针 diagnose-tool-jitter）。挪到回合结束后，读者
  // 的注意力早已不在思考块上，且贴底读者的底部内容不动。
  const truncated = block.done && !turnActive && !showFull && block.text.length > THINKING_INLINE_MAX_CHARS;
  const body = truncated ? block.text.slice(0, THINKING_INLINE_MAX_CHARS) : rich;
  // 块内局部 state（节流文本、展开/收起、截断切换）改变高度时**同步**通知面板：
  // 这些重渲染不改变 messages 身份，面板的「提交」effect 不会跑，贴底读者就会
  // 被内容顶走一帧才补滚（探针实测：贴底锯齿 24 次 / 漂移 48 帧，思考阶段每
  // 400ms 一次）。layout effect 在绘制前跑 → 钉回发生在同一帧，读者看不到位移。
  useLayoutEffect(() => {
    onLayoutChange?.();
  }, [onLayoutChange, rich, open, truncated, showFull]);
  return (
    <details className="chat-thinking" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary>{streaming ? "思考中…" : `思考过程 · ${block.text.length.toLocaleString()} 字`}</summary>
      {/* Mounted only while expanded: a collapsed `<details>` still mounts and
          (under react-markdown) parses its children, so a transcript full of
          collapsed thinking blocks would pay for all of them. */}
      {open && body.trim().length > 0 && (
        <div className="chat-thinking-body">
          <Markdown content={body} plainCode={block.text.length > CHAT_MARKDOWN_MAX_CHARS} disableStrikeThrough />
        </div>
      )}
      {open && truncated && (
        <button className="chat-expand-output" onClick={() => setShowFull(true)}>
          展开完整思考（{block.text.length.toLocaleString()} 字）
        </button>
      )}
      {open && block.done && showFull && block.text.length > THINKING_INLINE_MAX_CHARS && (
        <button className="chat-expand-output" onClick={() => setShowFull(false)}>
          收起
        </button>
      )}
    </details>
  );
}

const INLINE_PREVIEW_MAX_CHARS = 24_000;

function CollapsibleText({
  text,
  className,
  label,
}: {
  text: string;
  className: string;
  label: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const truncated = text.length > INLINE_PREVIEW_MAX_CHARS;
  const shown = truncated && !expanded ? text.slice(0, INLINE_PREVIEW_MAX_CHARS) : text;
  return (
    <>
      <pre className={className}>{shown || "(空)"}</pre>
      {truncated && (
        <button className="chat-expand-output" onClick={() => setExpanded((value) => !value)}>
          {expanded ? `收起 ${label}` : `展开完整${label}（${text.length.toLocaleString()} 字）`}
        </button>
      )}
    </>
  );
}

function ToolBlock({ block }: { block: Extract<ChatBlock, { kind: "tool" }> }) {
  // Collapsed by default; failures auto-expand the result area so errors are
  // visible without a click. args/result stay click-to-toggle.
  const [showArgs, setShowArgs] = useState(false);
  const failed = block.isError === true;
  const [showResult, setShowResult] = useState(failed);
  // Live-streamed failures arrive after mount → auto-expand when isError turns
  // true so the error is visible without a click (never auto-collapse).
  useEffect(() => {
    if (block.isError) setShowResult(true);
  }, [block.isError]);
  const running = block.status === "streaming";
  const resultText = block.resultText ?? "";
  const isDiff = isDiffish(resultText);
  const summary = useMemo(
    () => summarizeTool(block.name, block.argsText, resultText, block.isError),
    [block.name, block.argsText, resultText, block.isError],
  );
  // edit tool: render a real diff from args (oldText→newText) even before
  // the result arrives — args-only JSON is unreadable.
  const editDiff = useMemo(() => {
    if (block.name !== "edit") return null;
    try {
      const { path, edits } = parseEditArgs(JSON.parse(block.argsText || "{}"));
      return edits.length ? editsToDiff(path, edits) : null;
    } catch {
      return null;
    }
  }, [block.name, block.argsText]);
  // bash tool: render the command as a shell snippet rather than exposing its
  // transport JSON (`{ command, cwd, timeout… }`) to the user.
  const bashPreview = useMemo(() => {
    if (block.name !== "bash") return null;
    try {
      const args = JSON.parse(block.argsText || "{}") as { command?: unknown; cwd?: unknown; timeout?: unknown };
      if (typeof args.command !== "string") return null;
      return {
        command: args.command,
        cwd: typeof args.cwd === "string" ? args.cwd : undefined,
        timeout: typeof args.timeout === "number" ? args.timeout : undefined,
      };
    } catch {
      return null;
    }
  }, [block.name, block.argsText]);
  // write tool: show path + content preview instead of JSON args.
  const writePreview = useMemo(() => {
    if (block.name !== "write_file" && block.name !== "write") return null;
    try {
      const args = JSON.parse(block.argsText || "{}") as { path?: string; content?: string };
      if (typeof args.content !== "string" && typeof args.path !== "string") return null;
      return { path: args.path ?? "", content: args.content ?? "" };
    } catch {
      return null;
    }
  }, [block.name, block.argsText]);
  // apply_patch: the patch argument is already a unified diff → render it.
  const patchDiff = useMemo(() => {
    if (block.name !== "apply_patch" && block.name !== "patch") return null;
    try {
      const args = JSON.parse(block.argsText || "{}") as { patch?: unknown };
      if (typeof args.patch === "string" && isDiffish(args.patch)) return args.patch;
    } catch {
      /* partial args */
    }
    return null;
  }, [block.name, block.argsText]);
  // JSON result texts get pretty-printed instead of raw single-line dumps.
  const prettyResult = useMemo(() => {
    const t = resultText.trim();
    if (!t.startsWith("{") && !t.startsWith("[")) return null;
    try {
      return JSON.stringify(JSON.parse(t), null, 2);
    } catch {
      return null;
    }
  }, [resultText]);
  // Edit diff defaults to collapsed: the head row shows a +N −N diffstat and
  // the full diff renders only when the row is expanded. Not force-opened on
  // failure — a failed edit did NOT apply, so showing its would-be diff
  // misleads; the auto-expanded error result explains what went wrong instead.
  const hasDiffDetail = !!editDiff && !isDiff;
  return (
    <div className={`chat-tool${block.isError ? " error" : ""}`}>
      <div
        className="chat-tool-head"
        onClick={() => setShowArgs((v) => !v)}
        role="button"
        tabIndex={0}
        aria-expanded={showArgs}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setShowArgs((v) => !v);
          }
        }}
      >
        <span className={`chat-tool-dot${running ? " running" : ""}`} />
        <span className="chat-tool-name">{block.name ?? "tool"}</span>
        <ToolSummaryView summary={summary} running={running} />
        <span className="chat-tool-toggle">{showArgs ? "▾" : "▸"}</span>
      </div>
      {block.lane && block.lane.length > 0 && <SubagentLanes lanes={block.lane} />}
      {showArgs && bashPreview && (
        <div className="chat-tool-command">
          {bashPreview.cwd && <div className="chat-tool-command-meta">$ cd {bashPreview.cwd}</div>}
          <pre><code>{bashPreview.command}</code></pre>
          {bashPreview.timeout !== undefined && <div className="chat-tool-command-meta">超时：{bashPreview.timeout} ms</div>}
        </div>
      )}
      {showArgs && !bashPreview && !writePreview && (editDiff ? (
        <div className="chat-tool-editdiff">
          <div className="chat-tool-result-head">编辑参数（diff 视图）</div>
          <DiffView diffText={editDiff} />
        </div>
      ) : patchDiff ? (
        <div className="chat-tool-editdiff">
          <div className="chat-tool-result-head">补丁内容（diff 视图）</div>
          <DiffView diffText={patchDiff} />
        </div>
      ) : (
        <pre className="chat-tool-args">
          {block.argsText || (running ? "(参数生成中…)" : "")}
        </pre>
      ))}
      {showArgs && writePreview && (
        <div className="chat-tool-editdiff">
          <div className="chat-tool-result-head">写入 {writePreview.path || "（未知路径）"}</div>
          <pre className="chat-tool-write-preview">{writePreview.content || "（空内容）"}</pre>
        </div>
      )}
      {hasDiffDetail && showArgs && (
        <div className="chat-tool-editdiff">
          <div className="chat-tool-result-head">编辑预览</div>
          <DiffView diffText={editDiff!} />
        </div>
      )}
      {(block.resultDone || running) && (
        <div
          className="chat-tool-result-wrap"
          onClick={() => setShowResult((v) => !v)}
          role="button"
          tabIndex={0}
          aria-expanded={showResult}
          aria-label={running ? "工具执行中，点按展开或收起输出" : block.isError ? "执行失败，点按展开或收起错误信息" : "点按展开或收起执行结果"}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setShowResult((v) => !v);
            }
          }}
        >
          <div className="chat-tool-result-head">
            {running ? "执行中…" : block.isError ? "执行失败" : "执行结果"}
            <span>{showResult ? "▾" : "▸"}</span>
          </div>
          {showResult &&
            (isDiff ? (
              <div className="chat-tool-result diff">
                <DiffView diffText={resultText} />
              </div>
            ) : prettyResult ? (
              <CollapsibleText text={prettyResult} className={`chat-tool-result${block.isError ? " error" : ""}`} label="结果" />
            ) : (
              <CollapsibleText text={resultText} className={`chat-tool-result${block.isError ? " error" : ""}`} label="结果" />
            ))}
        </div>
      )}
    </div>
  );
}

/** Right side of the collapsed head row: object + result status. */
const ToolSummaryView = memo(function ToolSummaryView({
  summary,
  running,
}: {
  summary: ToolSummary | null;
  running: boolean;
}) {
  if (!summary || running) return <span className="chat-tool-summary" />;
  return (
    <span className="chat-tool-summary">
      {summary.object && (
        <span className="chat-tool-object" title={summary.object}>
          {summary.objectDir && <span className="chat-tool-object-dir">{summary.objectDir}</span>}
          {summary.object}
        </span>
      )}
      {summary.size && <span className="chat-tool-chip">{summary.size}</span>}
      {summary.stat && (
        <span className="chat-tool-chip">
          <span className="diffstat-add">+{summary.stat.adds}</span> <span className="diffstat-del">−{summary.stat.dels}</span>
        </span>
      )}
      {summary.durationMs !== undefined && <span className="chat-tool-chip">{fmtDuration(summary.durationMs)}</span>}
      {summary.lines !== undefined && <span className="chat-tool-chip">{summary.lines} 行</span>}
      {summary.exitCode !== undefined && summary.exitCode !== 0 && (
        <span className="chat-tool-chip chip-fail">exit {summary.exitCode}</span>
      )}
      <span className={`chat-tool-status${summary.alert ? " fail" : ""}`}>{summary.alert ? "✗" : "✓"}</span>
    </span>
  );
});

const LANE_LABEL: Record<SubagentLaneStatus, string> = {
  pending: "等待",
  running: "运行中",
  completed: "完成",
  failed: "失败",
  detached: "已分离",
};

/** `rightcode/deepseek-v4` → `deepseek-v4`：模型 chip 只需要能区分，不需要全文。 */
function shortModel(model: string): string {
  const cut = Math.max(model.lastIndexOf("/"), model.lastIndexOf(":"));
  return cut >= 0 ? model.slice(cut + 1) : model;
}

/**
 * 子代理泳道：一次委派里的每个子任务一行（角色 / 任务 / 状态 / 工具 / token）。
 * 数据来自 `subagent` 工具结果的 details（shared/subagent-lane.ts 投影），
 * 所以并行、失败、耗时都能在卡片头部一眼看到，而不必展开一段长文本。
 */
function SubagentLanes({ lanes }: { lanes: SubagentLane[] }) {
  return (
    <div className="chat-lanes">
      {lanes.length > 1 && <div className="chat-lanes-head">{summarizeLanes(lanes)}</div>}
      {lanes.map((lane) => (
        <div key={`${lane.index}-${lane.agent}`} className={`chat-lane lane-${lane.status}`}>
          <span className={`chat-lane-dot ${lane.status}`} />
          <span className="chat-lane-agent">{lane.agent}</span>
          <span className="chat-lane-task" title={lane.task}>{lane.task}</span>
          {lane.status === "running" && lane.currentTool && (
            <span className="chat-lane-chip">{lane.currentTool}</span>
          )}
          {lane.tokens !== undefined && <span className="chat-lane-chip">{fmtTokens(lane.tokens)} tok</span>}
          {lane.model && (
            <span className="chat-lane-chip chat-lane-model" title={lane.model}>{shortModel(lane.model)}</span>
          )}
          <span className="chat-lane-state">{LANE_LABEL[lane.status]}</span>
        </div>
      ))}
    </div>
  );
}

export const CHAT_MARKDOWN_MAX_CHARS = 120_000;

/**
 * 流式正文块：**节流**地走 Markdown 渲染，而不是纯文本 pre-wrap。
 *
 * 为什么不用 pre-wrap（旧实现）：两种渲染的排版不同 —— Markdown 会把单换行合并成
 * 空格（段落），pre-wrap 逐行保留；同一段文字在 `text_end` 那一刻切换会**整体重排**
 * （探针实测 -150px，而且恰好在「输出完文字、开始调工具」那一瞬间），上滚阅读的
 * 读者眼前整段字会跳一下。
 *
 * 代价与思考块完全一样（它一直这么做）：Markdown 解析按 400ms 节流而不是逐 token，
 * 比「每 token 解析」便宜两个数量级；实测增量下每 400ms 一次解析。
 */
/**
 * 流式正文块：**节流** Markdown 渲染，而不是纯文本 pre-wrap。
 *
 * 为什么不用 pre-wrap（旧实现）：两种渲染排版不同 —— Markdown 把单换行合并成空格
 * （段落），pre-wrap 逐行保留；同一段文字在 `text_end` 那一刻切换会整体重排
 * （实测 -148px，且恰好发生在「输出完文字、开始调用工具」那一刻）。上滚阅读的读者
 * 眼前整段字会跳一下。
 *
 * 与思考块同一条路（它一直这么做）：Markdown 解析按 400ms 节流，而不是每 token
 * 一次，代价与思考块相同。**必须调 onLayoutChange**：这是在块内 setState 的重渲染，
 * 不改变 messages 身份，面板的「提交」effect 不会自己跑 —— 少了它，贴底读者会被
 * 内容顶走一帧才补滚（实测漂移 4 帧、+477px 一次跳变）。
 */
const StreamingTextBlock = memo(function StreamingTextBlock({ text, onLayoutChange }: { text: string; onLayoutChange?: () => void }) {
  const shown = useThrottledText(text, false);
  useLayoutEffect(() => {
    onLayoutChange?.();
  }, [onLayoutChange, shown]);
  return (
    <div className="chat-msg-md">
      <Markdown content={shown} plainCode={shown.length > CHAT_MARKDOWN_MAX_CHARS} disableStrikeThrough />
    </div>
  );
});

/**
 * 一段工具调用。默认展开；一轮结束后，成功且 ≥4 张的段自动收起（给长会话留出
 * 可读性），任何失败或仍在跑的都保持展开。用户手动点过之后就不再自动改。
 *
 * 收起条件是纯展示决策（group-blocks.ts 的 `runStartsCollapsed`）：不丢数据、
 * 不改变块的身份，展开即见原文。
 */
const ToolRun = memo(function ToolRun({ items, turnActive }: { items: RunItem[]; turnActive?: boolean }) {
  const running = items.some((item) => item.block.status !== "done");
  const failed = items.some((item) => item.block.isError);
  const [open, setOpen] = useState(() => !runStartsCollapsed(items, turnActive));
  const touched = useRef(false);
  useEffect(() => {
    if (touched.current) return;
    setOpen(!runStartsCollapsed(items, turnActive));
  }, [items, turnActive]);
  const toggle = () => {
    touched.current = true;
    setOpen((value) => !value);
  };
  return (
    <div className={`chat-toolrun${failed ? " failed" : ""}${running ? " running" : ""}`}>
      <button
        type="button"
        className="chat-toolrun-head"
        aria-expanded={open}
        onClick={toggle}
        title={open ? "收起这段工具调用" : "展开这段工具调用"}
      >
        <span className={`chat-tool-dot${running ? " running" : ""}`} />
        <span className="chat-toolrun-title">{toolRunSummary(items)}</span>
        <span className="chat-toolrun-toggle">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="chat-toolrun-body">
          {items.map((item) => <ToolBlock key={item.key} block={item.block} />)}
        </div>
      )}
    </div>
  );
});

const AssistantBlocks = memo(function AssistantBlocks({ blocks, onLayoutChange, turnActive }: { blocks: ChatBlock[]; onLayoutChange?: () => void; turnActive?: boolean }) {
  return (
    <div className="chat-msg-blocks">
      {partitionBlocks(blocks).map((part) => {
        if (part.kind === "run") {
          // 单张工具卡保持原样（不套壳）：一段只有一个动作时，头部那行是纯噪音。
          if (part.items.length === 1) return <ToolBlock key={part.key} block={part.items[0].block} />;
          return <ToolRun key={part.key} items={part.items} turnActive={turnActive} />;
        }
        const b = part.block;
        if (b.kind === "thinking") return <ThinkingBlock key={part.key} block={b} onLayoutChange={onLayoutChange} turnActive={turnActive} />;
        const text = b.kind === "text" ? b.text : "";
        if (!text.trim()) return <div key={part.key} className="chat-msg-empty" />;
        // Markdown parsing + highlight.js on every token is much more
        // expensive than the terminal's plain text paint. Keep the active
        // block lightweight and parse Markdown once the block is complete.
        // （试过「流式也用节流 Markdown」来消掉 text_end 那次重排：它会切断
        //  「文本增长 → messages 身份变化 → 视口提交 → 钉底」这条依赖，
        //  实测漂移帧反而从 2 增到 4（出现 +477px 的一次跳变），已回退。）
        if (b.kind === "text" && !b.done) {
          return <StreamingTextBlock key={part.key} text={text} onLayoutChange={onLayoutChange} />;
        }
        return (
          <div key={part.key} className="chat-msg-md">
            <Markdown content={text} plainCode={text.length > CHAT_MARKDOWN_MAX_CHARS} disableStrikeThrough />
          </div>
        );
      })}
    </div>
  );
});

export const MessageView = memo(function MessageView({ message, onLayoutChange, turnActive }: { message: ChatMessage; onLayoutChange?: () => void; turnActive?: boolean }) {
  if (message.role === "summary") {
    // pi's compaction summary is a CONTEXT artifact: it was never typed by the
    // user and never written by the model. Collapsed by default (a real summary
    // is thousands of characters), and emphatically not a user bubble — see
    // shared/transcript.ts for the two shapes this arrives in.
    const text = message.blocks[0]?.kind === "text" ? message.blocks[0].text : "";
    return (
      <details className="chat-msg summary">
        <summary>
          上下文摘要
          {typeof message.tokensBefore === "number" ? `（压缩前约 ${fmtTokens(message.tokensBefore)} tokens）` : ""}
          {" "}
          <span className="chat-msg-summary-hint">点开查看</span>
        </summary>
        <div className="chat-msg-md">
          <Markdown content={text} plainCode={text.length > CHAT_MARKDOWN_MAX_CHARS} disableStrikeThrough />
        </div>
      </details>
    );
  }
  if (message.role === "user") {
    const text = message.blocks[0]?.kind === "text" ? message.blocks[0].text : "";
    return (
      <div className="chat-msg user">
        <div className="chat-bubble user">{text}</div>
      </div>
    );
  }
  return (
    <div className="chat-msg assistant">
      <div className="chat-bubble assistant">
        <AssistantBlocks blocks={message.blocks} onLayoutChange={onLayoutChange} turnActive={turnActive} />
        {message.error && <div className="chat-msg-error">⚠ 模型错误：{message.error}</div>}
        {/* A user-requested stop, NOT a failure: pi reports an abort as
            `stopReason: "error"` + "This operation was aborted", which used to
            render as the red 模型错误 above (see shared/abort-message.ts). */}
        {/* 只在**能证明**是用户按的时候才这么说：pi 自己的 15s 超时抛出的文案与
            「用户按了停止」逐字相同，把它说成「你中断了本轮」正是 2026-10-13 那次误报。 */}
        {message.interrupted && (
          <div className="chat-msg-interrupted" title={message.interruptedBy === "user" ? "你按了停止" : "本轮被中断（上游超时/断流；上一条已放回输入框，回车即可重试）"}>
            {message.interruptedBy === "user" ? "■ 已停止（你中断了本轮）" : "■ 本轮被中断"}
          </div>
        )}
      </div>
    </div>
  );
});

