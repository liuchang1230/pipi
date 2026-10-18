/**
 * 会话树导航的「正在等一次导航」状态，按 tab 存。
 *
 * 为什么是 store，而不是从 TreeDialog 通过 props 回调报给 ChatPane：
 * **必须在发请求之前就是真值**。用 props/state 传会晚一帧（React 状态要等下一次
 * render），而导航请求一发出，pi-rewind 的 `session_before_tree` 提问可能紧接着
 * 就到了 —— 那一刻 ChatPane 读到 false，于是这条提问被画成**叠加层**而不是停靠进
 * 树窗口的操作栏（2026-10-16 实测：改主意换目标后第二条 Restore Options 落在叠加
 * 层，没人回答，pi 卡在那里，窗口一直不关）。store 是同步可读的，没有这一帧的时差。
 *
 * 写方只有 TreeDialog（发请求时置 true，相收回时置 false，卸载时兜底 false）；
 * 读方只有 ChatPane 的扩展帧处理（决定停靠还是弹窗，规则见 dialogs/tree-dock.ts）。
 */
import { create } from "zustand";

interface TreeNavStore {
  pending: Record<string, boolean>;
  setPending: (tabId: string, pending: boolean) => void;
}

export const useTreeNavStore = create<TreeNavStore>((set) => ({
  pending: {},
  setPending: (tabId, pending) =>
    set((s) => {
      const already = s.pending[tabId] === true;
      if (already === pending) return s; // 值没变：不制造渲染
      const next = { ...s.pending };
      if (pending) next[tabId] = true;
      else delete next[tabId];
      return { pending: next };
    }),
}));

/** 读一眼（帧到达时用；不订阅，免得帧处理被渲染节奏绑住）。 */
export function treeNavPending(tabId: string): boolean {
  return useTreeNavStore.getState().pending[tabId] === true;
}
