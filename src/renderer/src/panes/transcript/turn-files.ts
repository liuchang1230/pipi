/**
 * 一轮对话改了哪些文件、多少行 —— 从**已经流过的工具调用**派生出来的纯统计。
 *
 * 为什么需要（2026-10-20，架构评审候选 #6，借自 percho 的 `turn-files.ts`）：
 * 远程机器上没有本地编辑器回答「这一轮到底改了什么」。右栏的 ChangesView 是
 * **工作区**视角（现在和 git 差多少），不是**这一轮**视角（这次 agent 动了什么）。
 *
 * 三条边界：
 * 1. **不新增传输**：只读 `ChatBlock` 里已有的 `name/argsText/resultText/isError`，
 *    所以历史会话、回放、断线重连后的会话都能算出一模一样的数。
 * 2. **失败的工具不算**：`isError` 的 edit/write 没有落到磁盘上，算进「改了 3 个文件」
 *    就是撒谎。
 * 3. **同一文件多次改动合并**：一轮里对 `a.ts` 改三次，读者要的是「a.ts +12 −4」，
 *    不是三行。
 *
 * 计数口径与工具卡自己的 `diffStat` 一致（同一份 `diff-utils`），所以 chip 上的数字
 * 与展开卡片里的 "+24 −8" 永远不会打架。
 */
import { editsToDiff, isDiffish, parseEditArgs } from "../../components/diff-utils";
import { diffStat } from "../../components/tool-summary";

/** 结构化输入：工具块的显示字段（`ChatBlock` 的 tool 变体结构上就是它）。 */
export interface ToolCallLike {
  name?: string;
  argsText: string;
  resultText?: string;
  isError?: boolean;
}

export interface TurnFileChange {
  path: string;
  add: number;
  del: number;
  /** 这一轮里该文件的 diff 原文（合成的或补丁里的），展开 chip 时直接喂 DiffView。
   *  同一文件多次改动会**拼接**，与计数口径一致。 */
  diff?: string;
}

export interface TurnChanges {
  files: TurnFileChange[];
  add: number;
  del: number;
}

const WRITE_TOOLS = new Set(["write", "write_file"]);
const PATCH_TOOLS = new Set(["apply_patch", "patch"]);

function parseJson(text: string | undefined): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 行数：尾部那个换行不算一行（否则每个文件都多算 1）。 */
export function countLines(text: string): number {
  if (!text) return 0;
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.length;
}

/**
 * 把一段 unified diff 按文件切开。`diff --git a/x b/x` 优先；只有
 * `--- a/x` / `+++ b/x` 的合成 diff（`editsToDiff` 的产物）退到 `+++` 行取路径。
 */
export function splitFileDiffs(diff: string): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  let current: { path: string; lines: string[] } | null = null;
  for (const line of diff.split("\n")) {
    const git = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    const plus = /^\+\+\+ b\/(.+)$/.exec(line);
    if (git || plus) {
      if (current) out.push({ path: current.path, text: current.lines.join("\n") });
      const path = git ? git[2] : plus![1];
      current = { path, lines: [line] };
      continue;
    }
    if (current) current.lines.push(line);
  }
  if (current) out.push({ path: current.path, text: current.lines.join("\n") });
  return out;
}

/** 一轮的工具调用 → 文件级改动（按出现顺序，同一路径合并）。 */
export function turnChanges(tools: readonly ToolCallLike[]): TurnChanges {
  const byPath = new Map<string, TurnFileChange>();
  const add = (path: string, adds: number, dels: number, diff?: string) => {
    if (!path) return;
    const cur = byPath.get(path);
    if (cur) {
      cur.add += adds;
      cur.del += dels;
      if (diff) cur.diff = cur.diff ? `${cur.diff}
${diff}` : diff;
    } else {
      byPath.set(path, { path, add: adds, del: dels, ...(diff ? { diff } : {}) });
    }
  };

  for (const tool of tools) {
    if (!tool || tool.isError === true) continue;
    const name = tool.name ?? "";

    if (name === "edit") {
      const args = parseJson(tool.argsText);
      const { path, edits } = parseEditArgs(args);
      if (!path || edits.length === 0) continue;
      const diff = editsToDiff(path, edits);
      const stat = diffStat(diff);
      if (stat) add(path, stat.adds, stat.dels, diff);
      continue;
    }

    if (WRITE_TOOLS.has(name)) {
      const args = parseJson(tool.argsText);
      const path = typeof args?.path === "string" ? args.path : typeof args?.filePath === "string" ? args.filePath : undefined;
      const content = typeof args?.content === "string" ? args.content : undefined;
      if (path && content !== undefined) {
        // 旧内容未知：整份算新增（与计数口径一致，diff 里也只给 +）。
        const added = content.split("\n").map((line) => `+${line}`).join("\n");
        add(path, countLines(content), 0, `--- a/${path}\n+++ b/${path}\n${added}`);
      }
      continue;
    }

    if (PATCH_TOOLS.has(name)) {
      const args = parseJson(tool.argsText);
      const patch =
        typeof args?.patch === "string" && isDiffish(args.patch)
          ? args.patch
          : tool.resultText && isDiffish(tool.resultText)
            ? tool.resultText
            : "";
      if (!patch) continue;
      const sections = splitFileDiffs(patch);
      if (sections.length === 0) {
        // 没有任何文件头（裸 hunk）：只能记到 args.path 名下，宁少不错。
        const path = typeof args?.path === "string" ? args.path : "";
        const stat = diffStat(patch);
        if (path && stat) add(path, stat.adds, stat.dels);
        continue;
      }
      for (const section of sections) {
        const stat = diffStat(section.text);
        if (stat) add(section.path, stat.adds, stat.dels, section.text);
      }
    }
  }

  const files = [...byPath.values()].filter((f) => f.add > 0 || f.del > 0);
  return {
    files,
    add: files.reduce((n, f) => n + f.add, 0),
    del: files.reduce((n, f) => n + f.del, 0),
  };
}
