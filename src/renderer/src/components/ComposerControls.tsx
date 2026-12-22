import type { ReactNode } from "react";

export interface ComposerUsage {
  tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  context?: { percent?: number | null };
}

/** Zero usage is still usage: never put a numeric short-circuit into JSX. */
export function ContextUsageRing({ stats }: { stats: ComposerUsage | null }) {
  if (!stats) return null;
  const percent = stats.context?.percent;
  const known = typeof percent === "number" && Number.isFinite(percent);
  const label = known ? `上下文已使用 ${percent.toFixed(1)}%` : "上下文占用未知";
  const fmt = (n?: number) => n ? (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)) : "0";
  const tokens = stats.tokens;
  const title = `${label}${tokens ? ` · 输入 ↑${fmt(tokens.input)} · 输出 ↓${fmt(tokens.output)}${tokens.cacheRead ? ` · 缓存读取 ${fmt(tokens.cacheRead)}` : ""}` : ""}`;
  return <span className="chat-input-stats" role="img" aria-label={label} tabIndex={0} title={title}>
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle className="chat-context-track" cx="12" cy="12" r="8" strokeWidth="2" />
      <circle className="chat-context-value" cx="12" cy="12" r="8" strokeWidth="2" pathLength="100"
        strokeDasharray={`${known ? Math.min(100, Math.max(0, percent)) : 0} 100`} transform="rotate(-90 12 12)" />
    </svg>
  </span>;
}

export function composerIsRunning(phase: string, streaming: boolean): boolean {
  return streaming || ["submitting", "accepted", "thinking", "streaming", "tool", "retrying", "compacting", "queued", "cancelling"].includes(phase);
}

export function ComposerAction({ running, cancelling, sendDisabled, exited, onSend, onStop }: {
  running: boolean; cancelling: boolean; sendDisabled: boolean; exited: boolean;
  onSend: () => void; onStop: () => void;
}) {
  const label = running ? (cancelling ? "正在停止…" : "停止生成") : "发送消息";
  const icon: ReactNode = running
    ? <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" />
    : <path d="M12 19V5m-6 6 6-6 6 6" />;
  return <button type="button" className="chat-btn send" aria-label={label} title={label}
    onClick={running ? onStop : onSend} disabled={exited || (running ? cancelling : sendDisabled)}>
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{icon}</svg>
  </button>;
}
