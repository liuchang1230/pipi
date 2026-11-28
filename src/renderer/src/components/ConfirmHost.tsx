/** 渲染 `askConfirm()` 的请求（stores/confirmStore.ts）。Enter = 确认，Esc / 点背景 = 取消。 */
import { useEffect, useRef } from "react";
import { useConfirmStore } from "../stores/confirmStore";
import { useOverlayDismiss } from "./overlay-dismiss";

export function ConfirmHost() {
  const current = useConfirmStore((s) => s.current);
  const settle = useConfirmStore((s) => s.settle);
  const okRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const overlayDismiss = useOverlayDismiss(() => settle(false));

  useEffect(() => {
    useConfirmStore.getState().setHostMounted(true);
    return () => {
      useConfirmStore.getState().setHostMounted(false);
      useConfirmStore.getState().settle(false);
    };
  }, []);

  useEffect(() => {
    if (!current) return;
    // 破坏性操作默认聚焦「取消」：手快的回车不会直接删东西。
    (current.danger ? cancelRef : okRef).current?.focus();
  }, [current]);

  if (!current) return null;
  return (
    <div className="dialog-overlay confirm-overlay" {...overlayDismiss}>
      <div
        className="dialog confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            settle(false);
          }
        }}
      >
        <div className="dialog-title" id="confirm-dialog-title">{current.title}</div>
        {current.detail && <div className="confirm-detail">{current.detail}</div>}
        <div className="confirm-actions">
          <button ref={cancelRef} className="btn" onClick={() => settle(false)}>取消</button>
          <button
            ref={okRef}
            className={current.danger ? "btn btn-danger-solid" : "btn btn-primary"}
            onClick={() => settle(true)}
          >
            {current.confirmLabel ?? "确定"}
          </button>
        </div>
      </div>
    </div>
  );
}
