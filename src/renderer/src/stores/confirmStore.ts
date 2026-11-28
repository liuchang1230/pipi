/**
 * 应用内确认框（取代原生 `window.confirm`）。
 *
 * 原生 confirm 是 Electron 的系统弹窗：标题是 exe 名、按钮是系统语言、深色主题下
 * 是一块白板，而且会阻塞整个渲染线程（流式输出在弹窗期间停住）。这里改成异步：
 * `askConfirm()` 返回 Promise<boolean>，由 App 里挂的 `<ConfirmHost>` 渲染。
 *
 * 没有挂宿主时（单元测试、宿主还没 mount）退回 `window.confirm`，所以调用方的行为
 * 与测试桩（`vi.stubGlobal("confirm", …)`）保持不变。
 */
import { create } from "zustand";

export interface ConfirmRequest {
  title: string;
  /** 第二行起的补充说明（可多行）。 */
  detail?: string;
  confirmLabel?: string;
  /** 破坏性操作：确认按钮用危险色，默认焦点落在「取消」。 */
  danger?: boolean;
}

interface ConfirmState {
  current: (ConfirmRequest & { resolve: (ok: boolean) => void }) | null;
  hostMounted: boolean;
  setHostMounted: (v: boolean) => void;
  settle: (ok: boolean) => void;
}

export const useConfirmStore = create<ConfirmState>((set, get) => ({
  current: null,
  hostMounted: false,
  setHostMounted: (v) => set({ hostMounted: v }),
  settle: (ok) => {
    const cur = get().current;
    if (!cur) return;
    set({ current: null });
    cur.resolve(ok);
  },
}));

export function askConfirm(req: ConfirmRequest): Promise<boolean> {
  const st = useConfirmStore.getState();
  if (!st.hostMounted) {
    return Promise.resolve(confirm(req.detail ? `${req.title}\n${req.detail}` : req.title));
  }
  // 同时只有一个：新的请求把旧的当作取消（与原生 confirm 的「一次一个」等价）。
  st.current?.resolve(false);
  return new Promise<boolean>((resolve) => useConfirmStore.setState({ current: { ...req, resolve } }));
}
