/**
 * tool-call.ts — 「一次工具调用给人看什么」的唯一决定处（纯函数，无 React、无 store）。
 *
 * 它存在的理由是一次真实的错位：同一份知识（工具名 → 参数里哪个键是路径 / 正文）曾经有
 * 四个 owner，而且**拼法互不一致**：
 *   - `tool-summary.ts`：write 认 `file_path ?? path`
 *   - `messages.tsx` 的 `writePreview`：只认 `path`
 *   - `turn-files.ts`（回合 chip）：`path ?? filePath`
 *   - `TreeDialog`（回滚目标）：`path ?? filePath`
 * 于是一次 `write` 可以「卡片显示路径、回合 chip 不计这个文件」—— 而 chip 的注释还写着
 * 「与卡片里的 +24 −8 永远不会打架」（那只共享了 `diffStat`，没共享路径口径）。
 *
 * 现在三个消费面只读这一份投影：
 *
 *   projectToolCall({ name, argsText, resultText, isError }) → {
 *     args,            // 解析一次（坏 JSON / 未完成的 args → null）
 *     path,            // 归一化后的目标路径（三种拼法一个答案）
 *     change,          // 这次调用对**单个文件**的改动（edit / write）；patch 是多文件，见下
 *     preview,         // 卡片要画的专用预览，互斥
 *     prettyResult,    // 结果是 JSON 就格式化
 *     summary,         // 折叠head 行的一行话（object / diffstat / exit code…）
 *   }
 *
 * 三条纪律：
 * 1. **argsText 只解析一次**。改前 ToolBlock 里五个 `useMemo` 各解析一次、`summarizeTool`
 *    里面又一次 —— 一条流式工具卡每帧都在重算。
 * 2. **路径键只有这一处顺序**：`path → filePath → file_path`（pi 原生在前，MCP/Claude 风格
 *    兜底）。要加第四种拼法，改这里，别改消费面。找到之后**写回 `args.path`**，所以下游
 *    （`parseEditArgs`、回合 chip、树回滚）只需认一个键。
 * 3. **不完整就返回 null，不猜**：半截 JSON（流式 args 写到一半）不是「空参数」，预览与
 *    改动都必须是空，否则界面会短暂显示一个假路径。
 *
 * `patch` 为什么没有 `change`：一个 `apply_patch` 可以同时改多个文件，单个 `change` 表达不了。
 * 它的 diff 在 `preview` 里，由回合 chip 用 `splitFileDiffs` 按文件切开（谁切谁负责聚合）。
 */
import { editsToDiff, isDiffish, parseEditArgs } from "./diff-utils";
import { diffStat, summarizeParsedTool, type ToolSummary } from "./tool-summary";

/** 一次调用对**一个文件**的改动。行数口径与 `diffStat` 同源，所以 chip 与卡片不会打架。 */
export interface ToolChange {
  path: string;
  add: number;
  del: number;
  /** 重放/展开用的 diff 原文（写入是合成的「整份新增」）。 */
  diff: string;
}

/** 卡片展开「参数」时该画什么 —— 互斥的一具。 */
export type ToolPreview =
  | { kind: "shell"; command: string; cwd?: string; timeout?: number }
  | { kind: "edit-diff"; diff: string }
  | { kind: "patch-diff"; diff: string }
  | { kind: "write"; path: string; content: string }
  | null;

export interface ToolCallProjection {
  args: Record<string, unknown> | null;
  path: string | null;
  change: ToolChange | null;
  preview: ToolPreview;
  prettyResult: string | null;
  summary: ToolSummary | null;
}

const WRITE_TOOLS = new Set(["write", "write_file"]);
const PATCH_TOOLS = new Set(["apply_patch", "patch"]);

/** 路径键的**唯一**优先顺序。pi 原生的 `path` 在前，MCP（`filePath`）与 Claude 风格
 *  （`file_path`）兜底 —— 顺序本身不重要，只出现一次才重要。 */
const ARG_PATH_KEYS = ["path", "filePath", "file_path"] as const;

/** 归一化目标路径；没有就是 `null`（不是空串）。 */
export function toolPathOf(args: Record<string, unknown> | null | undefined): string | null {
  if (!args) return null;
  for (const key of ARG_PATH_KEYS) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

/** 写入内容的行数：尾部那个换行不算一行（否则每个文件都多算 1）。 */
export function countContentLines(text: string): number {
  if (!text) return 0;
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.length;
}

/** 解析参数；坏 JSON 与「流式写到一半」都是 `null`，不是 `{}`。 */
function parseArgs(argsText: string | undefined): Record<string, unknown> | null {
  const text = argsText?.trim();
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function prettyJson(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return null;
  }
}

function previewOf(
  name: string,
  args: Record<string, unknown> | null,
  resultText: string,
): ToolPreview {
  if (name === "bash") {
    const command = str(args?.command);
    if (!command) return null;
    const cwd = str(args?.cwd);
    const timeout = typeof args?.timeout === "number" ? args.timeout : undefined;
    return { kind: "shell", command, ...(cwd ? { cwd } : {}), ...(timeout !== undefined ? { timeout } : {}) };
  }
  if (name === "edit") {
    // Model args can be malformed (a failed validation call is persisted in the
    // session file), so normalize instead of trusting the shape.
    const { path, edits } = parseEditArgs(args ?? {});
    return edits.length > 0 ? { kind: "edit-diff", diff: editsToDiff(path, edits) } : null;
  }
  if (PATCH_TOOLS.has(name)) {
    const patch = str(args?.patch);
    const diff = patch && isDiffish(patch) ? patch : isDiffish(resultText) ? resultText : undefined;
    return diff ? { kind: "patch-diff", diff } : null;
  }
  if (WRITE_TOOLS.has(name)) {
    const content = args && typeof args.content === "string" ? args.content : undefined;
    if (content === undefined) return null;
    return { kind: "write", path: toolPathOf(args) ?? "", content };
  }
  return null;
}

/** 单文件的改动。`patch` 不在这里（一个补丁可以改多个文件，见文件头）。 */
function changeOf(name: string, args: Record<string, unknown> | null): ToolChange | null {
  if (name === "edit") {
    const { path, edits } = parseEditArgs(args ?? {});
    if (!path || edits.length === 0) return null;
    const diff = editsToDiff(path, edits);
    const stat = diffStat(diff);
    return stat ? { path, add: stat.adds, del: stat.dels, diff } : null;
  }
  if (WRITE_TOOLS.has(name)) {
    const path = toolPathOf(args);
    const content = args && typeof args.content === "string" ? args.content : undefined;
    if (!path || content === undefined) return null;
    // 旧内容未知：整份算新增（与计数口径一致，diff 里也只给 +）。
    const added = content
      .split("\n")
      .map((line) => `+${line}`)
      .join("\n");
    return { path, add: countContentLines(content), del: 0, diff: `--- a/${path}\n+++ b/${path}\n${added}` };
  }
  return null;
}

export function projectToolCall(input: {
  name?: string;
  argsText?: string;
  resultText?: string;
  isError?: boolean;
}): ToolCallProjection {
  const name = input.name ?? "";
  const resultText = input.resultText ?? "";
  const raw = parseArgs(input.argsText);
  const path = toolPathOf(raw);
  // 不受信输入在**这个边界**归一化（不变量 #4）：把答案写回 `path`，于是下游只认一个键。
  // `parseEditArgs` 自己还有一份 `path ?? filePath`（第四个 owner），归一化之后它就不必知道
  // 第三种拼法 —— 这也是 `edit` 带 `file_path` 时以前不计数的原因。
  const args = raw && path && raw.path !== path ? { ...raw, path } : raw;
  return {
    args,
    path,
    change: changeOf(name, args),
    preview: previewOf(name, args, resultText),
    prettyResult: prettyJson(resultText),
    summary: summarizeParsedTool(input.name, args ?? {}, resultText, input.isError),
  };
}
