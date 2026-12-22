/**
 * 会话内容形状投影（与 pi 终端 interactive-mode 的显示对齐）——
 * `bashExecution` 消息与 `<skill>` 块。
 *
 * 为什么存在：终端对这两类内容有专用渲染（`BashExecutionComponent`、
 * `SkillInvocationMessageComponent`），聊天页此前整类丢弃（①）/重开时显示 XML 墙（②）。
 * 字段定义抄自 pi 1.5.0：`agent-session.js` 的 `recordBashResult`（role:
 * "bashExecution"）与 `parseSkillBlock`（agent-session.js:63）。
 *
 * 纪律（与 subagent-lane / subagent-async 同款）：字段不全返回 null，调用方
 * 退回通用渲染，不造一行假数据。
 */

export interface BashExecutionView {
  command: string;
  output?: string;
  exitCode?: number;
  cancelled?: boolean;
  truncated?: boolean;
  /** pi 的满量输出落盘路径（截断时终端给「完整输出」指引，这里同款）。 */
  fullOutputPath?: string;
  excludeFromContext?: boolean;
}

const MAX_OUTPUT = 4000;

/**
 * `role:"bashExecution"` 消息 → 视图。没有 command 的形状（旧版本/手编文件）
 * 返回 null。
 */
export function projectBashExecution(raw: Record<string, unknown>): BashExecutionView | null {
  const command = typeof raw.command === "string" && raw.command ? raw.command : undefined;
  if (!command) return null;
  const output = typeof raw.output === "string" ? raw.output : undefined;
  return {
    command,
    output: output ? output.slice(0, MAX_OUTPUT) : undefined,
    exitCode: typeof raw.exitCode === "number" ? raw.exitCode : undefined,
    cancelled: raw.cancelled === true,
    truncated: raw.truncated === true,
    fullOutputPath: typeof raw.fullOutputPath === "string" ? raw.fullOutputPath : undefined,
    excludeFromContext: raw.excludeFromContext === true,
  };
}

export interface SkillBlockView {
  name: string;
  location: string;
  /** skill 的正文（折叠时隐藏）。 */
  content: string;
  /** 用户随 skill 一起输入的正文（若有）。 */
  userMessage?: string;
}

/**
 * pi `parseSkillBlock`（1.5.0 agent-session.js:63）的 TS 版：user 消息以
 * `<skill name="…" location="…">…</skill>` 开头时拆出折叠块 + 用户正文。
 * 不是这个形状返回 null（按普通 user 气泡显示）。
 */
export function parseSkillBlockView(text: string): SkillBlockView | null {
  const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
  if (!match) return null;
  return {
    name: match[1]!,
    location: match[2]!,
    content: match[3]!,
    userMessage: match[4]?.trim() || undefined,
  };
}
