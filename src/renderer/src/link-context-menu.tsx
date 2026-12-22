/**
 * 聊天/预览里**文件链接**的右键菜单 —— 全应用一份，挂在 App 根部。
 *
 * 为什么是全局 store 而不是每条消息自带一份：转录是窗口化的（挂载约 60 条，
 * 滚动就换），菜单如果寄宿在某条消息上，打开期间那条消息被回收 = 菜单跟着
 * 消失。全局一份，Markdown 的锚点只负责“打开”，不负责“持有”。
 *
 * 菜单项在**打开菜单的同一次事件里**同步决定（右键菜单必须同步弹出，不能等
 * 一次 IPC 往返）；真正费时的事（resolveLink / 资源管理器定位）放进菜单项的
 * onSelect 里做。
 */
import { create } from "zustand";
import { FileContextMenu, type CtxMenuItem } from "./FileDialogs";

interface LinkMenuState {
  menu: { x: number; y: number; items: CtxMenuItem[] } | null;
  open: (x: number, y: number, items: CtxMenuItem[]) => void;
  close: () => void;
}

export const useLinkMenuStore = create<LinkMenuState>((set) => ({
  menu: null,
  open: (x, y, items) => set({ menu: { x, y, items } }),
  close: () => set({ menu: null }),
}));

/** App 根部挂一次；所有 Markdown 实例的文件链接共用。 */
export function LinkContextMenuHost() {
  const menu = useLinkMenuStore((s) => s.menu);
  const close = useLinkMenuStore((s) => s.close);
  if (!menu) return null;
  return <FileContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={close} />;
}
