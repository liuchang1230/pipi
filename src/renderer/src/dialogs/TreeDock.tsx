/**
 * TreeDock — 会话树窗口**底部那条常驻操作栏**（2026-10-16）。
 *
 * 为什么要有它：以前选中一行后的详情块（含「导航到这里」）直接排在
 * `.dialog-body` 的滚动流里、列表之后。会话一长，选中一条长消息就把详情块撑到
 * 对话框外面 —— 真机实测：详情块 561→767px 而对话框底边在 712px，
 * 按钮落在 724–756px，**要滚动才能看到**（scripts/diagnose-tree-dock.mjs）。
 * 现在它住在 .dialog-body **之外**：列表在中间自己滚，栏永远在。
 *
 * 栏里的内容由相（DockPhase，规则见 tree-dock.ts）决定，栏本身不随之出现或消失：
 *   idle                 → 选中那条的内容 + [导航到这里 / 回退文件到此状态 / 从这里继续]
 *   choose-summary       → pi 的分支摘要三选一（与终端视图 /tree 同一套语义）
 *   custom-instructions  → 自定义摘要提示词
 *   navigating           → 进度 + [不再等待]；行操作仍在（等待不锁，再点＝改主意）
 *   prompt               → 扩展（pi-rewind 的 Restore Options）的阻塞式提问就地作答
 *
 * 提问为什么画在这里：它以前是 `UiDialog` 的整屏叠加层（z-index 500），既把
 * 「生成分支摘要」挤成两层窗口，又**吃掉**了后面树上的点击（实测该像素上站的是
 * `dialog-overlay ui-dialog-overlay`，点一行选不中）。落点规则见 tree-dock.ts
 * 的 `docksPrompt`：只有导航等待期间到达的提问才停靠，窗口一关就回到叠加层
 * —— 提问是阻塞式的，绝不能不画出来。
 */
import { useEffect, useState } from "react";
import { splitConfirmMessage } from "../../../shared/confirm-detail";
import { isRewindSelect, rewindOptionLabel, rewindTitleLabel } from "../../../shared/ui-rewind-i18n";
import { stripAnsi } from "../../../shared/ansi";
import type { UiRequest } from "./UiDialog";

export type SummaryChoice = "none" | "auto" | "custom";

/** 选中那一行给操作栏的全部信息（TreeDialog 算好，这里只画）。 */
export interface DockSelection {
  text: string;
  hint: string;
  isUserMsg: boolean;
  canNavigate: boolean;
  editPath: string | null;
  canRollback: boolean;
  /** 这个节点现有的标签（pi 的 label 条目）。 */
  label?: string;
  /** 节点 id（换行判据）。 */
  id?: string;
}

export interface TreeDockProps {
  phase: "idle" | "choose-summary" | "custom-instructions" | "navigating" | "prompt";
  selection: DockSelection | null;
  /** 正在等的目标（`label` 是那行的预览文本），未在等待时为 null。 */
  navigating: { label: string; startedAt: number } | null;
  /** 停靠到栏里的扩展提问（pi-rewind 的 Restore Options 等）。 */
  prompt: UiRequest | null;
  customInstr: string;
  rollingBack: boolean;
  onNavigate: () => void;
  onRollback: () => void;
  onFork: () => void;
  /** 保存标签；`undefined` = 清除。 */
  onEditLabel: (label: string | undefined) => void;
  onChoose: (choice: SummaryChoice) => void;
  onCustomInstr: (text: string) => void;
  onBackToIdle: () => void;
  onStopWaiting: () => void;
  onAnswerPrompt: (payload: Record<string, unknown>) => void;
}

/** 「已等 Ns」需要一个时钟：远端一次往返约 3s、兜底 60s，用户有权看到自己在等什么。 */
function useElapsedSeconds(startedAt: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  return startedAt === null ? 0 : Math.max(0, Math.round((now - startedAt) / 1000));
}

/** 输入/编辑器类提问需要一份本地草稿（与 UiDialog 同一套：答案只在点确定时发出）。 */
function PromptDraft({ req, onAnswer }: { req: UiRequest; onAnswer: (payload: Record<string, unknown>) => void }) {
  const [text, setText] = useState(req.prefill ?? "");
  useEffect(() => setText(req.prefill ?? ""), [req.id, req.prefill]);
  return (
    <>
      {req.method === "editor" ? (
        <textarea className="dialog-input ui-editor tree-dock-editor" value={text} onChange={(e) => setText(e.target.value)} rows={4} spellCheck={false} placeholder="输入内容…" />
      ) : (
        <input className="dialog-input ui-input" value={text} onChange={(e) => setText(e.target.value)} placeholder="输入内容…" autoFocus />
      )}
      <div className="tree-dock-actions">
        <button className="btn btn-primary" onClick={() => onAnswer({ value: text })}>
          确定
        </button>
        <button className="btn" onClick={() => onAnswer({ cancelled: true })}>
          取消
        </button>
      </div>
    </>
  );
}

/** 扩展提问的就地版本。select 直接点选项作答（与叠加层同形），confirm/input/editor 给按钮。 */
function DockPrompt({ req, onAnswer }: { req: UiRequest; onAnswer: (payload: Record<string, unknown>) => void }) {
  const title = stripAnsi(req.title || "pi");
  if (req.method === "select") {
    // pi-rewind 的回退弹窗（Restore Options）：显示层翻译成中文、渲染成与
    // 「导航/摘要」同款的按钮行；回传 value 仍是原英文串（pi-rewind 按精确串匹配）。
    const options = (req.options ?? []).map((opt) => stripAnsi(opt));
    const isRewind = isRewindSelect(stripAnsi(title), options);
    if (isRewind) {
      return (
        <>
          <div className="tree-dock-question">{rewindTitleLabel(stripAnsi(title))}</div>
          <div className="tree-dock-actions">
            {options.map((opt, i) => (
              <button
                key={i}
                className={`btn${opt === "Cancel navigation" || opt === "Cancel" ? "" : " btn-primary"}`}
                onClick={() => onAnswer({ value: req.options![i] })}
              >
                {rewindOptionLabel(opt)}
              </button>
            ))}
          </div>
        </>
      );
    }
    return (
      <>
        {title && <div className="tree-dock-title">{title}</div>}
        <div className="ui-select-list tree-dock-select">
          {(req.options ?? []).map((opt, i) => (
            <div key={i} className="ui-select-item" onClick={() => onAnswer({ value: opt })}>
              {stripAnsi(opt)}
            </div>
          ))}
          {!req.options?.length && <div className="ui-select-empty">（无选项）</div>}
        </div>
        <div className="tree-dock-actions">
          <button className="btn" onClick={() => onAnswer({ cancelled: true })}>
            取消
          </button>
        </div>
      </>
    );
  }
  if (req.method === "confirm") {
    // 与我们自己的结构化确认（shared/confirm-detail.ts）同一套文案：先说人话，
    // 原文折叠在「查看具体内容」里；没有标记的普通 confirm 仍是确定/取消。
    const { headline, detail } = splitConfirmMessage(stripAnsi(req.message ?? title));
    const structured = detail !== undefined || req.message === undefined;
    return (
      <>
        <div className="ui-confirm-msg tree-dock-confirm">{headline || title}</div>
        {detail ? <pre className="ui-confirm-detail">{detail}</pre> : null}
        <div className="tree-dock-actions">
          <button className="btn btn-primary" onClick={() => onAnswer({ confirmed: true })}>
            {structured ? "允许" : "确定"}
          </button>
          <button className="btn" onClick={() => onAnswer({ cancelled: true })}>
            {structured ? "不允许" : "取消"}
          </button>
        </div>
      </>
    );
  }
  if (req.method === "input" || req.method === "editor") {
    return (
      <>
        {title && <div className="tree-dock-title">{title}</div>}
        <PromptDraft req={req} onAnswer={onAnswer} />
      </>
    );
  }
  return null;
}

/** 操作栏里的就地标签编辑（同 pi 终端 /tree 的 Shift+L）：Enter 保存、Esc 取消、留空保存 = 清除。 */
function LabelEditor({ initial, onSave, onCancel }: { initial: string; onSave: (label: string | undefined) => void; onCancel: () => void }) {
  const [text, setText] = useState(initial);
  const commit = () => onSave(text.trim() || undefined);
  return (
    <div className="tree-dock-step tree-label-editor">
      <input
        className="dialog-input ui-input"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") { e.preventDefault(); commit(); }
          else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onCancel(); }
        }}
        placeholder="标签名，例如：方案A / 改动前 / 可用版本（留空保存 = 清除）"
        maxLength={60}
        autoFocus
      />
      <div className="tree-dock-actions">
        <button className="btn btn-primary" onClick={commit}>保存标签</button>
        {initial && <button className="btn" onClick={() => onSave(undefined)}>清除标签</button>}
        <button className="btn" onClick={onCancel}>取消</button>
      </div>
    </div>
  );
}

export function TreeDock(props: TreeDockProps) {
  const { phase, selection, navigating, prompt, customInstr, rollingBack } = props;
  const [labelEditing, setLabelEditing] = useState(false);
  // 换了一行就收起编辑器：标签属于「那一行」，不能带着草稿落到另一行上。
  const selectionKey = selection?.id ?? "";
  useEffect(() => setLabelEditing(false), [selectionKey]);
  const elapsed = useElapsedSeconds(phase === "navigating" && navigating ? navigating.startedAt : null);

  // 行操作在「等你选摘要 / 写提示词」两相里让位（那一相的按钮才是问题本身）；
  // 回退提问（pi-rewind 的文件去向三选一）也让位——它是导航流程自己的最后一问，
  // 下面再挂「导航到这里/分支」会和问题本身打架。等待中的非提问相仍然可用。
  const promptIsRewind =
    phase === "prompt" &&
    prompt?.method === "select" &&
    isRewindSelect(stripAnsi(prompt.title || ""), (prompt.options ?? []).map((opt) => stripAnsi(opt)));
  const showRowActions = phase === "idle" || phase === "navigating" || (phase === "prompt" && !promptIsRewind);

  return (
    <div className="tree-dock" data-phase={phase}>
      {phase === "prompt" && prompt && (
        <div className="tree-dock-step tree-dock-prompt">
          <DockPrompt req={prompt} onAnswer={props.onAnswerPrompt} />
          <div className="tree-dock-note">
            {promptIsRewind
              ? "导航前的最后一问：告诉 pi 文件怎么处理，导航才会继续。"
              : "这是这次会话树导航的提问（在 pi 里回答它才会继续）。"}
          </div>
        </div>
      )}

      {phase === "navigating" && navigating && (
        <div className="tree-dock-step tree-dock-progress">
          <span className="tree-dock-hint">
            已请求导航到「{navigating.label}」，正在等 pi 确认（已等 {elapsed}s；远端每次往返约 3s）。
            等待期间可以继续选别的会话 —— 点「导航到这里」就是改去新位置。
          </span>
          <button className="btn" onClick={props.onStopWaiting}>
            不再等待
          </button>
        </div>
      )}

      {phase === "choose-summary" && (
        <div className="tree-dock-step">
          <div className="tree-dock-question">导航到该位置前，是否生成分支摘要？</div>
          <div className="tree-dock-actions">
            <button className="btn" onClick={() => props.onChoose("none")}>
              不摘要
            </button>
            <button className="btn" onClick={() => props.onChoose("auto")}>
              自动摘要
            </button>
            <button className="btn" onClick={() => props.onChoose("custom")}>
              自定义提示词
            </button>
            <button className="btn" onClick={props.onBackToIdle}>
              取消
            </button>
          </div>
        </div>
      )}

      {phase === "custom-instructions" && (
        <div className="tree-dock-step">
          <div className="tree-dock-question">自定义摘要提示词：</div>
          <textarea
            className="dialog-input ui-editor tree-instr"
            value={customInstr}
            onChange={(e) => props.onCustomInstr(e.target.value)}
            rows={3}
            placeholder="例如：用中文总结这个分支做了什么…"
          />
          <div className="tree-dock-actions">
            <button className="btn btn-primary" onClick={() => props.onChoose("custom")}>
              导航并摘要
            </button>
            <button className="btn" onClick={props.onBackToIdle}>
              取消
            </button>
          </div>
        </div>
      )}

      {phase === "idle" && selection && (
        <div className="tree-dock-step tree-dock-preview">
          {selection.label && <span className="tree-branch-tag tree-dock-label">[{selection.label}]</span>}
          <div className="tree-detail-text">{selection.text || "（无内容）"}</div>
        </div>
      )}

      {phase === "idle" && selection && labelEditing && (
        <LabelEditor
          initial={selection.label ?? ""}
          onSave={(label) => {
            setLabelEditing(false);
            props.onEditLabel(label);
          }}
          onCancel={() => setLabelEditing(false)}
        />
      )}

      {selection && showRowActions && (
        <div className="tree-dock-actions tree-dock-row-actions">
          <span className="tree-dock-hint">
            {selection.hint}
            {(phase === "navigating" || phase === "prompt") && selection.canNavigate && " · 会先取消当前这次导航"}
          </span>
          <button className="btn" onClick={props.onNavigate} disabled={!selection.canNavigate}>
            导航到这里
          </button>
          {selection.editPath && (
            <button className="btn" onClick={props.onRollback} disabled={!selection.canRollback} title={`把 ${selection.editPath} 回退到此节点编辑后的状态`}>
              {rollingBack ? "回退中…" : "回退文件到此状态"}
            </button>
          )}
          {selection.isUserMsg && (
            <button
              className="btn"
              onClick={props.onFork}
              disabled={!selection.canNavigate}
              title="复制这条消息之前的对话到一个新会话（原会话不变），并把这条消息放进输入框，改完再发"
            >
              从这里分支（新会话）
            </button>
          )}
          {phase === "idle" && !labelEditing && (
            <button className="btn" onClick={() => setLabelEditing(true)} title="给这个节点起个名字，之后可用顶部「标签」筛选快速找到（同终端 /tree 的 Shift+L）">
              {selection.label ? "改标签" : "打标签"}
            </button>
          )}
        </div>
      )}

      {!selection && phase === "idle" && (
        <div className="tree-dock-step">
          <span className="tree-dock-hint">选择一条消息：可以导航到它、回退文件到那个状态，或从它开一个新分支。</span>
        </div>
      )}
    </div>
  );
}
