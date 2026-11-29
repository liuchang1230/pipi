/**
 * ui-rewind-i18n.ts — pi-rewind 扩展弹窗的显示层翻译（2026-11-29 用户反馈：
 * 「Restore Options / Keep current files … 是英文、和『导航』『摘要』格式不一致」）。
 *
 * 为什么翻译只能做在显示层：pi-rewind 的 `handleTreeRestore` / `handleForkRestore`
 * （src/commands.ts）按**精确英文串**匹配选择（`choice === "Keep current files"`），
 * 所以回传给 pi 的 value 必须是原串；中文只能落在渲染上。
 *
 * 为什么是白名单而不是词典：翻译面只有这一家扩展、这些字符串是它硬编码的——
 * 逐串映射，未收录的原样透传（扩展升级换了文案时不会答错题，只是回到英文）。
 * `isRewindSelect` 的判据是「title 或任一选项命中白名单」，防止未来别的扩展
 * 撞词（例如自己发一个 "Cancel" 选项）被误翻。
 */

/** pi-rewind select 弹窗的已知英文串 → 中文。键是**完整原串**（逐字）。 */
const REWIND_SELECT_STRINGS: Record<string, string> = {
  // 标题（两处 select 的共同 title）
  "Restore Options": "回退选项",
  // handleTreeRestore（树导航前的文件回退）
  "Keep current files": "保留当前文件（只回退对话）",
  "Restore files to that point": "把文件也回退到那个时点",
  "Cancel navigation": "取消导航",
  // handleForkRestore（fork/恢复前的整套回退）
  "Conversation only (keep files)": "只回退对话（保留文件）",
  "Restore all (files + conversation)": "全部回退（文件 + 对话）",
  "Code only (restore files, keep conversation)": "只回退文件（保留对话）",
  "Cancel": "取消",
  // 两处共用
  "↩ Undo last rewind": "↩ 撤销上次回退",
};

/** pi-rewind 的 notify toast（performRestore 的四句结果播报）。 */
const REWIND_NOTIFY_STRINGS: Record<string, string> = {
  "Files restored from checkpoint": "文件已回退到检查点",
  "Files restored to checkpoint": "文件已回退到检查点",
  "Files restored to before last rewind": "已撤销上次回退，文件恢复原状",
  "No checkpoint available": "没有可用的检查点",
};

/** 通用词：单独出现不构成「这是 pi-rewind」的证据（别的扩展也会发 "Cancel"）。
 *  翻译仍生效——前提是已判定为 pi-rewind（title 或专属选项命中）。 */
const GENERIC_STRINGS = new Set(["Cancel", "↩ Undo last rewind"]);

/** 这条 select 请求是不是 pi-rewind 的：title 命中，或任一选项命中**专属**白名单串。 */
export function isRewindSelect(title: string | undefined, options: string[] | undefined): boolean {
  if (title !== undefined && title in REWIND_SELECT_STRINGS) return true;
  return (options ?? []).some((opt) => opt in REWIND_SELECT_STRINGS && !GENERIC_STRINGS.has(opt));
}

/** select 选项的显示文案：白名单内返回中文，否则原样。 */
export function rewindOptionLabel(option: string): string {
  return REWIND_SELECT_STRINGS[option] ?? option;
}

/** select 标题的显示文案。 */
export function rewindTitleLabel(title: string): string {
  return REWIND_SELECT_STRINGS[title] ?? title;
}

/** notify toast 的显示文案：白名单内返回中文，否则原样。 */
export function rewindNotifyLabel(message: string): string {
  return REWIND_NOTIFY_STRINGS[message] ?? message;
}
