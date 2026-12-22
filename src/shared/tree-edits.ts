/**
 * tree-edits.ts — 「哪些回合修改了文件」的索引，给分支树（TreeDialog）用。
 *
 * 背景（2026-12-05 用户反馈）：输入框下方的「◆ N checkpoints」状态芯片没用
 * （一个只增不减的计数器），文件改动应该显示在分支树里——用户要的是
 * 「哪些对话进行了文件修改」，不是「改过多少次」。每个 toolResult 行的回退点
 * 标记（⤺）只在「全部」视图看得见（默认视图把工具行折进回合，见
 * tree-view.ts 的 applyVisibility）。这里把编辑标记**提升到回合的所有者行**（用户消息 / 有正文的
 * AI 回复——恰好是默认视图保留的那些行），默认视图因此能一眼看出哪个
 * 回合动了文件。
 *
 * 锚点链（真机会话文件核对过）：toolResult.parentId 指向发起 toolCall 的
 * assistant 行；一段回合 = user → assistant(toolCall…) → toolResult →
 * assistant(toolCall…) → …。所以从「带编辑工具调用的 assistant 行」沿
 * parentId 向上走，跳过 toolResult 与无正文的 assistant，第一个
 * 「回合所有者」（判定与 applyVisibility 的保留规则一致）就是该标记的行。
 *
 * 与 indexToolCalls 同样的纪律：pi 把每条 entry 链在前一条上，树的深度 =
 * 会话长度，遍历必须迭代 + visited 守卫（递归版在 ~3500 层爆栈白屏，
 * docs/diagnosis/2026-10-07.md）。
 */
import type { TreeEntry, TreeNode } from "./tree-build";
import { textOfContent } from "./tree-view";

/** 会改文件的工具（TreeDialog 原有的口径，挪进来共享）。 */
export const EDIT_TOOLS = new Set(["edit", "apply_patch", "write_file", "write"]);

/** 从一次工具调用里取目标文件路径（args.path 优先，其次 args.filePath）。 */
export function editToolPath(tc: { name: string; args: unknown } | undefined): { path?: string } | null {
  if (!tc || !EDIT_TOOLS.has(tc.name)) return null;
  const args = (tc.args ?? {}) as { path?: unknown; filePath?: unknown };
  if (typeof args.path === "string") return { path: args.path };
  if (typeof args.filePath === "string") return { path: args.filePath };
  return {};
}

/** 一个回合上聚合出的文件改动。 */
export interface TurnEditInfo {
  /** 该回合内改文件的工具调用次数。 */
  count: number;
  /** 去重后的目标文件路径（取不到路径的调用不贡献路径，但仍计入 count）。 */
  paths: string[];
}

/** 回合所有者：默认视图会保留成行的那些消息（与 applyVisibility 的保留规则一致）。 */
function isTurnOwner(e: TreeEntry): boolean {
  if (e.type !== "message") return false;
  const role = e.message?.role;
  if (role === "user") return true;
  if (role === "assistant") {
    if (textOfContent(e.message?.content).trim().length > 0) return true;
    const stop = e.message?.stopReason;
    return (stop != null && stop !== "stop" && stop !== "toolUse") || e.message?.errorMessage != null;
  }
  return false;
}

/**
 * 每个回合所有者行上的文件改动，按 entry id 索引。取不到锚点的编辑（孤儿链）
 * 标在它自己的 assistant 行上——那行默认视图不可见，但「全部」视图还在，
 * 与原有的 toolResult ⤺ 同一待遇。
 */
export function indexTurnEdits(tree: readonly TreeNode[]): Map<string, TurnEditInfo> {
  // 编辑调用 id → 目标行 id；再聚合成 TurnEditInfo。
  const anchorOf = new Map<string, string>();
  const pathsOf = new Map<string, string[]>();
  const parentOf = new Map<string, TreeNode>();
  const seen = new Set<TreeNode>();
  const stack: TreeNode[] = [...tree].reverse();
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (seen.has(n)) continue;
    seen.add(n);
    if (n.entry.type === "message" && n.entry.message?.role === "assistant") {
      const content = n.entry.message.content;
      if (Array.isArray(content)) {
        for (const b of content) {
          const block = b as { type?: string; id?: string; name?: string; arguments?: unknown };
          if (block.type !== "toolCall" || !block.id) continue;
          const info = editToolPath({ name: block.name ?? "tool", args: block.arguments });
          if (!info) continue;
          // 沿 parentId 向上找回合所有者；找不到就落在自己身上。
          let anchor: TreeNode = n;
          let cur: TreeNode | undefined = parentOf.get(n.entry.id);
          const walked = new Set<string>();
          while (cur && !walked.has(cur.entry.id)) {
            walked.add(cur.entry.id);
            if (isTurnOwner(cur.entry)) {
              anchor = cur;
              break;
            }
            cur = parentOf.get(cur.entry.id);
          }
          anchorOf.set(block.id, anchor.entry.id);
          if (info.path) {
            const list = pathsOf.get(anchor.entry.id);
            if (list && !list.includes(info.path)) list.push(info.path);
            else if (!list) pathsOf.set(anchor.entry.id, [info.path]);
          }
        }
      }
    }
    for (let i = n.children.length - 1; i >= 0; i -= 1) {
      parentOf.set(n.children[i]!.entry.id, n);
      stack.push(n.children[i]!);
    }
  }
  const out = new Map<string, TurnEditInfo>();
  for (const [, anchorId] of anchorOf) {
    const prev = out.get(anchorId);
    out.set(anchorId, { count: (prev?.count ?? 0) + 1, paths: prev?.paths ?? pathsOf.get(anchorId) ?? [] });
  }
  return out;
}
