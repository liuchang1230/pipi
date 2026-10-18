/**
 * 工具调用分组（纯函数）—— 转写呈现的「这一段该怎么读」部分。
 *
 * 为什么是纯模块：一次长任务常留下十几张工具卡，逐张摊开会让转录变成一堵墙。
 * 「哪几张属于同一段」「头部该说哪几句话」是**展示决策**，与 React、store、
 * 布局都无关，因此可以脱离组件直接测（transcript/messages.tsx 只负责画）。
 */
import type { ChatBlock } from "../../stores/chatStore";
import { summarizeTool } from "../../components/tool-summary";

export type ToolBlockData = Extract<ChatBlock, { kind: "tool" }>;
export type RunItem = { block: ToolBlockData; key: number };

export type BlockPart =
  | { kind: "block"; block: ChatBlock; key: number }
  | { kind: "run"; items: RunItem[]; key: number };

/**
 * 只在**连续**的 tool 块之间聚合：中间夹着叙述文本时（agent 边做边说），
 * 顺序本身是信息，拆开比合并更诚实。
 */
export function partitionBlocks(blocks: ChatBlock[]): BlockPart[] {
  const parts: BlockPart[] = [];
  let run: RunItem[] = [];
  const flush = () => {
    if (run.length > 0) parts.push({ kind: "run", items: run, key: run[0].key });
    run = [];
  };
  blocks.forEach((block, key) => {
    if (block.kind === "tool") {
      run.push({ block, key });
      return;
    }
    flush();
    parts.push({ kind: "block", block, key });
  });
  flush();
  return parts;
}

/** 头部一句话：次数 · 改动文件数 · 失败数。 */
export function toolRunSummary(items: Array<{ block: ToolBlockData }>): string {
  const parts = [`${items.length} 次工具调用`];
  const edits = items.filter((item) => {
    const block = item.block;
    const summary = summarizeTool(block.name, block.argsText, block.resultText ?? "", block.isError);
    return Boolean(summary?.stat);
  }).length;
  if (edits > 0) parts.push(`${edits} 个文件改动`);
  const failed = items.filter((item) => item.block.isError).length;
  if (failed > 0) parts.push(`${failed} 次失败`);
  return parts.join(" · ");
}

/**
 * 一轮**结束后**，成功且 ≥4 张的段可以默认收起（长会话的可读性）；任何失败或
 * 仍在跑的段都必须展开。这个判定放在这里是因为它是纯的：组件只读结果。
 */
export function runStartsCollapsed(items: Array<{ block: ToolBlockData }>, turnActive: boolean | undefined): boolean {
  if (turnActive) return false;
  if (items.length < 4) return false;
  return !items.some((item) => item.block.isError || item.block.status !== "done");
}
