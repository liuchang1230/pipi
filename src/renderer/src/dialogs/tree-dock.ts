/**
 * tree-dock.ts — 会话树窗口底部操作栏的**规则**（纯函数，无 React、无 DOM）。
 *
 * 为什么要有这一层：这块的坑全是「什么时候显示什么、什么时候禁用」的判定，
 * 2026-10-16 的三条用户症状（按钮被推出窗口 / 扩展提问另开窗口 / 取回导航后
 * 什么都点不了）里，两条是判定错，一条是布局错。判定放这里，配
 * `__tests__/tree-dock.test.ts`，布局留给 scripts/diagnose-tree-dock.mjs 量。
 *
 * 三个契约：
 *   1. 操作栏常驻：相（phase）只决定栏里的内容，不决定栏在不在 —— 栏在不在是
 *      DOM 结构（TreeDialog 把它放在 .dialog-body **之外**），所以按钮不会被
 *      列表撑走。
 *   2. 导航期间到达的扩展提问（pi-rewind 的 Restore Options）属于那次导航：
 *      画在操作栏里。**窗口一关就作废**（回到叠加层）—— 提问是阻塞式的，
 *      绝不能因为「停靠过」就再也画不出来。
 *   3. 等待不锁：能不能导航只看「选没选中、选的是不是当前叶子」。签名里没有
 *      `navigatingId` 是**故意的**：等待期间再点一次就是改主意（旧等待作废）。
 */

import { isDialogUiMethod } from "../../../shared/extension-ui";

/** 跟 TreeDialog 的 navPhase 一一对应（这里是它的语义命名，不是状态）。 */
export type NavPhase = "idle" | "choose-summary" | "custom-instructions" | "navigating";

/** 操作栏此刻显示哪一相。`prompt` 压过一切：有一个阻塞式提问在等你回答。 */
export type DockPhase = "prompt" | "navigating" | "choose-summary" | "custom-instructions" | "idle";

export function dockPhase(input: { navPhase: NavPhase; hasPrompt: boolean }): DockPhase {
  // 提问优先于「正在导航」：导航此刻正卡在 pi 的这个回调用上，回答它就是推进它。
  if (input.hasPrompt) return "prompt";
  return input.navPhase;
}

/**
 * 这条扩展帧该停靠到操作栏里，还是照旧弹成叠加层？
 *
 * - 树窗口没开 → 不停靠（叠加层是唯一能显示它的地方）。
 * - 不是对话框帧（notify / set_editor_text / 面）→ 不归这里管。
 * - **已经停靠过的那一条**继续停靠：中间如果等待因为「不再等待」而结束，
 *   提问也不该在窗口里跳一次位置。
 * - 其余情况：导航等待期间到达的对话框就是那次导航的提问 → 停靠。
 */
export function docksPrompt(input: {
  treeOpen: boolean;
  navigating: boolean;
  dockedId: string | null;
  reqId: string;
  method: unknown;
}): boolean {
  if (!input.treeOpen) return false;
  if (!isDialogUiMethod(input.method)) return false;
  if (input.dockedId !== null && input.dockedId === input.reqId) return true;
  return input.navigating;
}

/**
 * 「导航到这里」此刻能不能点。
 *
 * 注意签名：**没有** `navigatingId`。这就是 2026-10-16 之前那条
 * `disabled={!!navigatingId}` 的修正 —— 远端一次往返 3s、兜底 60s，等待期间把
 * 整个窗口锁住就是用户报的「什么都选择不了了」。
 */
export function canStartNavigation(input: { hasSelection: boolean; isLeaf: boolean }): boolean {
  return input.hasSelection && !input.isLeaf;
}

/** 「回退文件到此状态」能不能点（等待/导航都与它无关，只看有没有目标、有没有在跑）。 */
export function canRollbackFiles(input: { hasTarget: boolean; rollingBack: boolean }): boolean {
  return input.hasTarget && !input.rollingBack;
}
