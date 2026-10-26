/**
 * The label of a session row / tab: an explicit name (pi's `session_info`,
 * written by a rename) first, the first user message otherwise, one line,
 * 40 chars.
 *
 * Why a module for one expression: the same label is rendered in three places
 * (sidebar row, middle tab bar, project list) and, until 2026-10-20, each place
 * had its own reader of the session file — the sidebar's whole-file parse was
 * right while the tab title's head+tail 64 KiB window silently lost a rename
 * entry that sat 3.7 MB before EOF. One expression does not prevent that on its
 * own, but it makes "the label" one named thing, so a new reader has one place
 * to look instead of inventing a fourth definition. Evidence:
 * `docs/diagnosis/2026-10-20.md`.
 *
 * Lives in `shared/` because both sides need it: main renders tab titles and the
 * remote list sync, the renderer renders the sidebar (it adds its own
 * "正在加载会话信息…" placeholder for rows that have no label yet).
 */
export function sessionLabelOf(
  session: { name?: string | null; firstMessage?: string | null } | null | undefined,
): string | null {
  const label = (session?.name || session?.firstMessage || "").trim();
  return label ? label.slice(0, 40) : null;
}
