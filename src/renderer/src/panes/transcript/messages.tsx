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
import { DiffView, isDiffish } from "../../components/DiffView";
import { CopyButton } from "../../components/CopyButton";
import { fmtDuration, type ToolSummary } from "../../components/tool-summary";
import { projectToolCall } from "../../components/tool-call";
import type { ChatBlock, ChatMessage } from "../../stores/chatStore";
import { partitionBlocks, runStartsCollapsed, toolRunSummary, type RunItem } from "./group-blocks";
import { paceAdvance, splitStablePrefix } from "./stream-pace";
import { turnChanges } from "./turn-files";
import { summarizeLanes, type SubagentLane, type SubagentLaneStatus } from "../../../../shared/subagent-lane";

/** Context sizes in the compaction notice: 150000 → "150k". */
export function fmtTokens(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

// --- Block renderers --------------------------------------------------------

/** Inline budget for a FINISHED thinking block. Streaming text is never
 *  truncated: the tail is what the reader is watching grow. */
const THINKING_INLINE_MAX_CHARS = 3000;

function ThinkingBlock({ block, onLayoutChange, turnActive }: { block: Extract<ChatBlock, { kind: "thinking" }>; onLayoutChange?: () => void; turnActive?: boolean }) {
  // Collapsed by default (2026-12-05 用户反馈): 展开是显式动作，折叠态的
  // summary 行（“思考过程 · N 字”）就是展开入口。流式期间同样折叠——想看
  // 的读者点一下即可，不受影响。
  const [open, setOpen] = useState(false);
  const [showFull, setShowFull] = useState(false);
  const streaming = !block.done;
  // Truncate only a FINISHED block — cutting a live stream short would hide the
  // newest reasoning, which is exactly the part being read.
  // 截断只在**回合结束后**做。流式期间从不截断（尾巴正是读者在看的），而
  // `text_end` 恰好发生在「开始调工具/输出正文」那一刻 —— 此时把 3000 字以上的
  // 思考块截成前 3000 字，读者正看着的那段（尾巴）会整块消失、被开头替换，实测
  // 一次 **-1999px** 的重排（探针 diagnose-tool-jitter）。挪到回合结束后，读者
  // 的注意力早已不在思考块上，且贴底读者的底部内容不动。
  const truncated = block.done && !turnActive && !showFull && block.text.length > THINKING_INLINE_MAX_CHARS;
  const body = truncated ? block.text.slice(0, THINKING_INLINE_MAX_CHARS) : block.text;
  // 块内局部 state（展开/收起、截断切换）改变高度时**同步**通知面板：这些重渲染
  // 不改变 messages 身份，面板的「提交」effect 不会跑，贴底读者会被内容顶走一帧
  // 才补滚（探针实测：贴底锯齿 24 次 / 漂移 48 帧）。流式增长那部分由
  // PacedMarkdown 自己按 10Hz 通知（见 STREAM_LAYOUT_NOTIFY_MS）。
  useLayoutEffect(() => {
    onLayoutChange?.();
  }, [onLayoutChange, open, truncated, showFull]);
  // Match pi's terminal: a thinking block may carry only a signature or be
  // an empty streaming placeholder. No visible text means no thinking card.
  // Keep this after the hooks so text arriving later does not change hook order.
  if (!block.text.trim()) return null;
  return (
    <details className="chat-thinking" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary>{streaming ? "思考中…" : `思考过程 · ${block.text.length.toLocaleString()} 字`}</summary>
      {/* Mounted only while expanded: a collapsed `<details>` still mounts and
          (under react-markdown) parses its children, so a transcript full of
          collapsed thinking blocks would pay for all of them. */}
      {open && body.trim().length > 0 && (
        <div className="chat-thinking-body">
          <PacedMarkdown
            text={body}
            streaming={streaming && !truncated}
            maxChars={CHAT_MARKDOWN_MAX_CHARS}
            onLayoutChange={onLayoutChange}
          />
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
  // 一次调用 = 一次投影（`components/tool-call.ts`）：解析、路径归一、改动、预览、摘要
  // 全在一个 interface 后面。改前这里是五个 `useMemo` 各解析一次 argsText，再加
  // summarizeTool 自己一次 —— 一条流式工具卡每帧重算五遍。
  const projection = useMemo(
    () =>
      projectToolCall({
        name: block.name,
        argsText: block.argsText,
        resultText: block.resultText,
        isError: block.isError,
      }),
    [block.name, block.argsText, block.resultText, block.isError],
  );
  const summary = projection.summary;
  const preview = projection.preview;
  const prettyResult = projection.prettyResult;
  // 参数区的 diff（edit / patch）默认收起：head 行已给 +N −N，展开才画全文 —— 改前
  // 同一份 edit diff 会被画两遍（「编辑参数」与「编辑预览」两个块条件同时成立）。
  // 也不在失败时强开：失败的 edit 并没有落盘，画它的「将要发生的 diff」会误导；
  // 自动展开的错误结果才是该看的东西。
  return (
    <div className={`chat-tool${block.isError ? " error" : ""}`}>
      <div
        className="chat-tool-head"
        // 工具原名进 title：摘要已经说清「做了什么 · 哪个文件 · +N −N」，一个裸 `bash`
        // 不回答读者的任何问题，只占宽度（要认工具的人悬停一次就有）。
        title={block.name ?? "tool"}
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
        <ToolSummaryView summary={summary} running={running} name={block.name} />
        <span className="chat-tool-toggle">{showArgs ? "▾" : "▸"}</span>
      </div>
      {block.lane && block.lane.length > 0 && <SubagentLanes lanes={block.lane} />}
      {showArgs && preview?.kind === "shell" && (
        <div className="chat-tool-command">
          {preview.cwd && <div className="chat-tool-command-meta">$ cd {preview.cwd}</div>}
          <pre><code>{preview.command}</code></pre>
          {/* 超时值只有在这条命令没有正常结束时才回答问题。 */}
          {preview.timeout !== undefined && block.isError && <div className="chat-tool-command-meta">超时：{preview.timeout} ms</div>}
        </div>
      )}
      {showArgs && preview?.kind === "edit-diff" && (
        <div className="chat-tool-editdiff">
          <div className="chat-tool-result-head">编辑参数（diff 视图）</div>
          <DiffView diffText={preview.diff} />
        </div>
      )}
      {showArgs && preview?.kind === "patch-diff" && (
        <div className="chat-tool-editdiff">
          <div className="chat-tool-result-head">补丁内容（diff 视图）</div>
          <DiffView diffText={preview.diff} />
        </div>
      )}
      {showArgs && preview?.kind === "write" && (
        <div className="chat-tool-editdiff">
          <div className="chat-tool-result-head">写入 {preview.path || "（未知路径）"}</div>
          <pre className="chat-tool-write-preview">{preview.content || "（空内容）"}</pre>
        </div>
      )}
      {showArgs && !preview && (
        <pre className="chat-tool-args">
          {block.argsText || (running ? "(参数生成中…)" : "")}
        </pre>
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
  name,
}: {
  summary: ToolSummary | null;
  running: boolean;
  name?: string;
}) {
  /**
   * 运行中也要给出「跑的是什么」。
   *
   * 改前这里写的是 `if (!summary || running) return <span/>` —— 于是工具执行期间头部
   * 只剩一个闪烁的圆点，读者要等结果回来才知道跑的是 `git status` 还是 `rm -rf`。
   * 而参数在 `tool_execution_start` 就到了（chatStore 把 `event.args` 写进 argsText），
   * 根本没有理由压着。
   *
   * 运行中**不显示**结果类字段（行数 / 耗时 / 退出码 / ✓✗）：那时它们本来就不存在，
   * 画出来只能是 0 或猜测。没有可识别对象时退回工具名 —— 运行中的卡片至少得说
   * 「我在跑什么」。
   */
  if (!summary) {
    return running && name ? (
      <span className="chat-tool-summary">
        <span className="chat-tool-object">{name}</span>
      </span>
    ) : (
      <span className="chat-tool-summary" />
    );
  }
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
      {/* 结果类字段只在结束后才有意义（运行中它们要么没有、要么是空的）。 */}
      {!running && summary.durationMs !== undefined && <span className="chat-tool-chip">{fmtDuration(summary.durationMs)}</span>}
      {!running && summary.lines !== undefined && <span className="chat-tool-chip">{summary.lines} 行</span>}
      {!running && summary.exitCode !== undefined && summary.exitCode !== 0 && (
        <span className="chat-tool-chip chip-fail">exit {summary.exitCode}</span>
      )}
      {!running && <span className={`chat-tool-status${summary.alert ? " fail" : ""}`}>{summary.alert ? "✗" : "✓"}</span>}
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

/* ---------------------------------------------------------------------------
 * 匀速吐字（stream-pace.ts）：流式文本按速率逐帧滑出，而不是「来一块上屏一块」。
 *
 * 为什么不「来一块就上屏」（旧行为）：上游颗粒度由 provider 决定（有的网关一次
 * 20–50 token），整块上屏就是「几句话几句话」地蹦；而旧实现还把整块文本**节流到
 * 400ms** 一次提交（那是给 Markdown 重解析让路），每一跳因此更明显——用户
 * 2026-10-20 的原话是「不够丝滑」。percho 用的是 markstream 的 grapheme 级 pacing。
 *
 * 三件事必须同时成立，缺一件就又回到「一段一段」：
 * 1. **匀速**（`usePacedText`）：显示长度按速率推进，而不是有数据就整块上屏；
 * 2. **尾巴不解析**：`splitStablePrefix` 把最后一段（还没写完的那段）当纯文本，
 *    逐帧更新零成本——react-markdown + highlight.js 是**整段重算**的，逐帧跑不起，
 *    而增量解析要换渲染管线（percho 用 markstream），不值得为这一件事换；
 * 3. **前缀只解析一次**：前缀按字符串 memo（`Markdown` 本身是 memo 组件），
 *    每写完一段才重算一次，而不是每帧。
 *
 * 代价（明知）：正在写的那一段里，单个换行/列表符号/代码围栏会先以纯文本身份出现，
 * 该段写完的那一拍才变成排版——所以 `text_end` 仍有一次段落级重排（旧实现是整段
 * 重排，实测 -150px；现在是最后一段，并且 `PacedMarkdown` 会用 onLayoutChange 在
 * 同一帧把贴底读者钉回去）。
 * ------------------------------------------------------------------------- */

/** 挂载时已经在流式中的块：只把最后这么多个字交给打字机，前面的立刻显示。
 *  换 tab 回来不该把整段答案重新「打」一遍。 */
const STREAM_REVEAL_LAG_CHARS = 120;
/** 块内 setState 的重渲染不改变 messages 身份，面板的「提交」effect 不会自己跑；
 *  逐帧都通知会把视口模块打成 60Hz（它每次要读一次布局）。10Hz 足够让贴底读者
 *  看不到内容被切，又不至于每帧一次布局读。 */
const STREAM_LAYOUT_NOTIFY_MS = 100;

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

/**
 * 匀速吐字。`streaming === false` 时立刻给全文（已完成的块不该再演一遍打字机）。
 */
function usePacedText(text: string, streaming: boolean): string {
  const [shown, setShown] = useState(() => (streaming ? Math.max(0, text.length - STREAM_REVEAL_LAG_CHARS) : text.length));
  const latest = useRef(text);
  const pace = useRef<{ shown: number; at: number } | null>(null);
  const frame = useRef(0);
  if (pace.current === null) {
    pace.current = {
      shown: streaming ? Math.max(0, text.length - STREAM_REVEAL_LAG_CHARS) : text.length,
      at: nowMs(),
    };
  }

  useEffect(() => {
    latest.current = text;
    const state = pace.current!;
    if (!streaming) {
      // 完成：立刻补齐（观众不该等打字机把已经结束的答案吐完）
      if (frame.current) cancelAnimationFrame(frame.current);
      frame.current = 0;
      state.shown = text.length;
      setShown(text.length);
      return;
    }
    // 文本被换掉（不是增长）：游标跟着退回来，别把旧长度当成新内容的前缀。
    if (state.shown > text.length) state.shown = text.length;
    if (frame.current) return; // 已经在跑：下一帧会读到最新长度
    const tick = () => {
      const next = paceAdvance(pace.current!, latest.current.length, nowMs());
      pace.current = next;
      setShown(next.shown);
      frame.current = next.shown < latest.current.length ? requestAnimationFrame(tick) : 0;
    };
    frame.current = requestAnimationFrame(tick);
  }, [text, streaming]);

  useEffect(() => () => {
    if (frame.current) cancelAnimationFrame(frame.current);
    frame.current = 0;
  }, []);

  if (!streaming || shown >= text.length) return text;
  return text.slice(0, shown);
}

/**
 * 流式/已完成共用的一具「正文」：前缀走 Markdown，尾巴纯文本。
 * 非流式时退化成一次普通 Markdown 渲染（与旧路径逐字等价）。
 */
const PacedMarkdown = memo(function PacedMarkdown({
  text,
  streaming,
  maxChars,
  onLayoutChange,
}: {
  text: string;
  streaming: boolean;
  maxChars: number;
  onLayoutChange?: () => void;
}) {
  const paced = usePacedText(text, streaming);
  const { stable, tail } = useMemo(() => splitStablePrefix(paced), [paced]);
  const lastNotify = useRef(0);
  useLayoutEffect(() => {
    if (!streaming) return;
    const at = Date.now();
    if (at - lastNotify.current < STREAM_LAYOUT_NOTIFY_MS) return;
    lastNotify.current = at;
    onLayoutChange?.();
  }, [onLayoutChange, paced, streaming]);
  // 尾巴正好从代码围栏开始时（代码块几乎总是跟在空行后面），按代码块的样子显示：
  // 不然一段正在写的代码会以**比例字体**裸奔到结束才变等宽——对编程 agent 来说
  // 那比「分块上屏」更刺眼。真正的排版仍等围栏闭合后交给 Markdown。
  const tailIsCode = /^\s*```/.test(tail);
  return (
    <>
      {stable && <Markdown content={stable} plainCode={stable.length > maxChars} disableStrikeThrough />}
      {tail && (
        <span className={tailIsCode ? "chat-msg-streaming chat-stream-code" : "chat-msg-streaming"}>{tail}</span>
      )}
    </>
  );
});

/** 流式正文块：匀速吐字 + 前缀 Markdown。 */
const StreamingTextBlock = memo(function StreamingTextBlock({ text, onLayoutChange }: { text: string; onLayoutChange?: () => void }) {
  return (
    <div className="chat-msg-md">
      <PacedMarkdown text={text} streaming maxChars={CHAT_MARKDOWN_MAX_CHARS} onLayoutChange={onLayoutChange} />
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

/**
 * 回合尾部：这一轮改了哪几个文件、多少行、花了多久（借自 percho 的 TurnDiffChip）。
 *
 * 数据全部来自**已经流过的工具调用**（`turnChanges`，纯派生），所以历史会话、
 * 重连后的会话、回放都能算出同一份数；不新增传输，也不问主进程。
 * 展开后每个文件直接给 `<DiffView>`：`edit` 用 oldText/newText 合成，`write`
 * 整份算新增，`apply_patch` 用补丁原文 —— 与计数同一口径。
 */
const TurnFooter = memo(function TurnFooter({ message }: { message: ChatMessage }) {
  const tools = useMemo(
    () => message.blocks.filter((b): b is Extract<ChatBlock, { kind: "tool" }> => b.kind === "tool"),
    [message.blocks],
  );
  const changes = useMemo(() => turnChanges(tools), [tools]);
  const elapsed = message.startedAt !== undefined && message.endedAt !== undefined ? message.endedAt - message.startedAt : undefined;
  if (changes.files.length === 0 && elapsed === undefined) return null;
  const elapsedLabel = elapsed !== undefined && elapsed >= 1000 ? fmtDuration(elapsed) : undefined;
  return (
    <details className="chat-turn-chip">
      <summary title="这一轮的文件改动与耗时">
        <span className="chat-turn-chip-dot" aria-hidden="true" />
        {changes.files.length > 0 ? (
          <>
            <span className="chat-turn-chip-files">{changes.files.length} 文件</span>
            <span className="chat-turn-chip-add">+{changes.add}</span>
            <span className="chat-turn-chip-del">−{changes.del}</span>
          </>
        ) : (
          <span className="chat-turn-chip-files">本轮无文件改动</span>
        )}
        {elapsedLabel && <span className="chat-turn-chip-time">· {elapsedLabel}</span>}
      </summary>
      {changes.files.length > 0 && (
        <div className="chat-turn-chip-body">
          {changes.files.map((file) => (
            <details key={file.path} className="chat-turn-chip-file">
              <summary>
                <span className="chat-turn-chip-path">{file.path}</span>
                <span className="chat-turn-chip-add">+{file.add}</span>
                <span className="chat-turn-chip-del">−{file.del}</span>
              </summary>
              {file.diff ? <DiffView diffText={file.diff} /> : <div className="chat-turn-chip-nodiff">没有可显示的补丁</div>}
            </details>
          ))}
        </div>
      )}
    </details>
  );
});

/** 助手消息里可复制的正文：只取 text 块（不含思考、工具参数/结果），段间空一行。 */
function assistantCopyText(blocks: ChatBlock[]): string {
  return blocks
    .filter((b): b is Extract<ChatBlock, { kind: "text" }> => b.kind === "text")
    .map((b) => b.text)
    .join("\n\n")
    .trim();
}

export const MessageView = memo(function MessageView({ message, onLayoutChange, turnActive }: { message: ChatMessage; onLayoutChange?: () => void; turnActive?: boolean }) {
  if (message.role === "bash") {
    // 终端的 `!命令` 折叠卡（BashExecutionComponent 同款信息）：命令 + 退出码 /
    // 取消 / 截断标记 + 输出预览。不是气泡：用户没在聊天里说这句话。
    const bash = message.bash;
    if (!bash) return null;
    const failed = !bash.cancelled && bash.exitCode !== undefined && bash.exitCode !== 0;
    return (
      <details className={`chat-msg bash${failed ? " bash-fail" : ""}`} title={bash.fullOutputPath ? `完整输出：${bash.fullOutputPath}` : undefined}>
        <summary>
          <span className="chat-bash-label">!</span>
          <span className="chat-bash-cmd">{bash.command}</span>
          {bash.cancelled ? <span className="chat-bash-chip">已取消</span> : bash.exitCode !== undefined && bash.exitCode !== 0 && <span className="chat-bash-chip fail">exit {bash.exitCode}</span>}
          {bash.truncated && <span className="chat-bash-chip">输出已截断</span>}
          {bash.excludeFromContext && <span className="chat-bash-chip" title="这条命令的结果不进模型上下文">不入上下文</span>}
          {bash.output && <span className="chat-msg-summary-hint">点开查看输出</span>}
        </summary>
        {bash.output && <div className="chat-bash-output">{bash.output}</div>}
      </details>
    );
  }
  if (message.role === "skillBlock") {
    // 终端的 skill 调用折叠块（SkillInvocationMessageComponent 同款）：名称 +
    // 来源 + 可展开正文；用户随命令输入的正文单独一个气泡（顺序同终端）。
    const skill = message.skillBlock;
    if (!skill) return null;
    return (
      <div className="chat-msg skillblock">
        <details className="chat-skill-block" title={skill.location}>
          <summary>
            <span className="chat-skill-name">skill:{skill.name}</span>
            <span className="chat-skill-loc">{skill.location}</span>
            <span className="chat-msg-summary-hint">点开查看</span>
          </summary>
          <div className="chat-skill-content">{skill.content}</div>
        </details>
        {skill.userMessage && <div className="chat-bubble user">{skill.userMessage}</div>}
      </div>
    );
  }
  if (message.role === "notice") {
    // pi-subagents 的回执/请求/告警（custom 消息投影，shared/subagent-notice.ts）。
    // 终端里是 `[subagent] ✓ …` 一行可展开块；这里同行样式：一行摘要 + 可展开正文，
    // 状态点颜色随 tone。不是气泡：既不是用户说的也不是模型说的。
    const notice = message.notice;
    if (!notice) return null;
    return (
      <details className={`chat-msg notice notice-${notice.tone}`}>
        <summary>
          <span className={`chat-notice-dot ${notice.tone}`} />
          <span className="chat-notice-label">[subagent]</span> {notice.headline}
          {notice.body && <span className="chat-msg-summary-hint">点开查看</span>}
        </summary>
        {notice.body && <div className="chat-notice-body">{notice.body}</div>}
      </details>
    );
  }
  if (message.role === "summary") {
    // Context artifacts: never typed by the user and never written by the
    // model. Collapsed by default (a real summary is thousands of characters),
    // and emphatically not a user bubble — see shared/transcript.ts for the
    // shapes these arrive in. Two kinds: pi's compaction summary, and the
    // branch summary generated when navigating the session tree with 「摘要」
    // (used to be dropped, so that navigation looked like it did nothing).
    const text = message.blocks[0]?.kind === "text" ? message.blocks[0].text : "";
    return (
      <details className="chat-msg summary">
        <summary>
          {message.summaryKind === "branch" ? "分支摘要" : "上下文摘要"}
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
        {text && (
          <div className="chat-msg-actions">
            <CopyButton getText={() => text} />
          </div>
        )}
        <div className="chat-bubble user">{text}</div>
      </div>
    );
  }
  const canCopy = message.status === "done" && message.blocks.some((b) => b.kind === "text" && b.text.trim());
  return (
    <div className="chat-msg assistant">
      {canCopy && (
        <div className="chat-msg-actions">
          <CopyButton getText={() => assistantCopyText(message.blocks)} />
        </div>
      )}
      <div className="chat-bubble assistant">
        <AssistantBlocks blocks={message.blocks} onLayoutChange={onLayoutChange} turnActive={turnActive} />
        {message.status === "done" && message.role === "assistant" && <TurnFooter message={message} />}
        {message.error && <div className="chat-msg-error">⚠ 模型错误：{message.error}</div>}
        {/* A user-requested stop, NOT a failure: pi reports an abort as
            `stopReason: "error"` + "This operation was aborted", which used to
            render as the red 模型错误 above (see shared/abort-message.ts). */}
        {/* 只在**能证明**是用户按的时候才这么说：pi 自己的 15s 超时抛出的文案与
            「用户按了停止」逐字相同，把它说成「你中断了本轮」正是 2026-10-13 那次误报。 */}
        {message.interrupted && (
          <div className="chat-msg-interrupted" title={message.interruptedBy === "user" ? "你按了停止" : "本轮被中断（上游超时/断流；需要重试就从历史里复制或重新说一遍）"}>
            {message.interruptedBy === "user" ? "■ 已停止（你中断了本轮）" : "■ 本轮被中断"}
          </div>
        )}
      </div>
    </div>
  );
});

