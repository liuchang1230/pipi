/**
 * 复制按钮：代码块右上角、消息悬停操作栏共用。
 *
 * 文本在**点击时**才取（`getText`），所以按钮本身不持有大字符串、不让父级 memo 失效。
 * 写剪贴板走主进程（`window.api.clipboard.writeText`）：渲染层的异步剪贴板 API
 * 要求文档有焦点，从托盘/通知切回来的第一下点击会静默失败。
 */
import { useEffect, useRef, useState } from "react";
import { Icon } from "./Icon";

/** 「已复制」回执停留时长。 */
export const COPIED_MS = 1500;

export function CopyButton({ getText, label = "复制", className }: { getText: () => string; label?: string; className?: string }) {
  const [state, setState] = useState<"idle" | "ok" | "err">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const onClick = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation(); // 不让外层 <summary>/<details> 被一起切换
    let ok = false;
    try {
      const text = getText();
      ok = text.length > 0 && (await window.api.clipboard.writeText(text));
    } catch {
      ok = false;
    }
    setState(ok ? "ok" : "err");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), COPIED_MS);
  };

  const title = state === "ok" ? "已复制" : state === "err" ? "复制失败" : label;
  return (
    <button
      type="button"
      className={`copy-btn${className ? ` ${className}` : ""}${state === "ok" ? " is-copied" : ""}`}
      onClick={onClick}
      title={title}
      aria-label={title}
    >
      <Icon name={state === "ok" ? "check" : "copy"} />
      <span className="copy-btn-text">{state === "ok" ? "已复制" : state === "err" ? "失败" : label}</span>
    </button>
  );
}
