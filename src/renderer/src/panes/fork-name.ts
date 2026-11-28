/**
 * fork 出来的新会话叫什么（用户 2026-11-11：「fork 之后不知道哪个是新的，哪个是旧的」）。
 *
 * pi 的 fork 把被选消息之前的历史复制进一个新文件，名字与首条消息都和原会话一样，侧栏
 * 两行一模一样。这里给新会话一个能读出来历的名字：「原名 · 分支 MM-DD HH:mm」。
 * 原名缺省时用首条用户消息的开头（与侧栏 `sessionLabel` 同一个兜底顺序）。
 * 从分支再分支不叠后缀：「A · 分支 11-11 09:00 · 分支 11-11 10:00」读不动。
 */
const SUFFIX_RE = /\s·\s分支\s\d{2}-\d{2}\s\d{2}:\d{2}$/;
const BASE_MAX = 24;

export function forkSessionName(sessionName: string | null | undefined, firstUserText: string, now: Date): string {
  const raw = (sessionName ?? "").trim() || firstUserText.replace(/\s+/g, " ").trim();
  let base = raw.replace(SUFFIX_RE, "").trim() || "会话";
  if (base.length > BASE_MAX) base = `${base.slice(0, BASE_MAX)}…`;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${base} · 分支 ${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}:${p(now.getMinutes())}`;
}
