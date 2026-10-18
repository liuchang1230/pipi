/**
 * 文件夹展开/收起的连点守卫（纯函数）。
 *
 * 现场：左侧「当前项目文件」里点文件夹，「有时候打不开，有时候打开快速收缩」。
 * 一次单击只会切换一次状态，所以这两个症状共同指向**两次切换**：双击（或手抖
 * 连点两下）会让第一次展开、第二次立刻收起 —— 净效果就是「点了没反应」，而中间
 * 那一帧的展开看起来就是「打开后快速收缩」。
 *
 * 修复取的是最小语义：**同一个文件夹在 350ms 内的重复点击算一次**。这不是防抖
 * （不延迟真正的一次点击），只是把「双击」解释成「我要打开」，而不是「打开再关」。
 */
export const TREE_TOGGLE_GUARD_MS = 350;

export interface LastTreeToggle {
  path: string;
  at: number;
}

/** true = 这一次点击应该被吞掉（它是 350ms 内对同一行的重复点击）。 */
export function isRepeatedTreeToggle(last: LastTreeToggle | null, path: string, now: number): boolean {
  if (!last) return false;
  if (last.path !== path) return false;
  return now - last.at < TREE_TOGGLE_GUARD_MS;
}
