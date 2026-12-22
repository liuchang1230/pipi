/**
 * 子代理通知（Subagent Notice）—— pi-subagents 通过 `sendCustomMessage` 写进
 * 会话的回执/请求/告警（终端里渲染成 `[subagent] ✓ …` 块的那批 custom 消息）。
 *
 * 为什么存在：聊天页此前把 `role:"custom"` 整类丢弃（历史路径与实时路径都只认
 * user/assistant/toolResult），于是后台 run 的完成/失败/需要关注回执在 app 里
 * 消失——终端里能看到，聊天里没有。pi 的交互模式对 custom 消息的门槛是
 * `display` 为真（interactive-mode.js:2841），这里沿用同一门槛。
 *
 * customType 清单来自 0.78.0 的 `tui/subagent-messages.js`（MESSAGE_VIEWS 的键），
 * 摘要尽量读 `details`（结构化、有界），读不到再从 content 首行兜底。
 *
 * 纪律：**不在清单里的 customType 返回 null**——其它扩展的 custom 消息（员工
 * 记忆注入等 display:false 的）保持既有行为（不显示），我们不为认识的形状
 * 之外的任何东西发明一行字。
 */

export interface SubagentNotice {
  customType: string;
  /** 终端块标题同款的一行摘要，例如 `scout ✓ completed`。 */
  headline: string;
  /** 严重度：决定状态点的颜色。 */
  tone: "ok" | "fail" | "warn" | "info";
  /** 展开后的正文（有界）：回执的输出预览 / 请求的问题正文 / 告警全文。 */
  body: string;
}

const MAX_BODY = 2000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) => (isRecord(part) && typeof part.text === "string" ? [part.text] : []))
    .join("\n");
}

function clamp(value: string): string {
  const one = value.replace(/\s+\n/g, "\n").trim();
  return one.length > MAX_BODY ? `${one.slice(0, MAX_BODY - 1)}…` : one;
}

const RUN_STATUS_TONE: Record<string, SubagentNotice["tone"]> = {
  completed: "ok",
  failed: "fail",
  partial: "fail",
  paused: "warn",
  stopped: "warn",
};

function toneOf(status: string | undefined): SubagentNotice["tone"] {
  return (status && RUN_STATUS_TONE[status]) || "warn";
}

/** 完成回执（`subagent-notify`）：details.runs[] 或首行 `…: **agent** (…)`. */
function noticeFromDetails(customType: string, details: unknown, content: unknown): SubagentNotice | null {
  const runs = isRecord(details) && Array.isArray(details.runs) ? details.runs : [];
  const parsed = runs.flatMap((run) => {
    if (!isRecord(run) || typeof run.agent !== "string") return [];
    const status = text(run.status) ?? "unknown";
    return [{ agent: run.agent, status }];
  });
  if (parsed.length === 1) {
    const { agent, status } = parsed[0]!;
    return {
      customType,
      headline: `${agent} ${status}`,
      tone: toneOf(status),
      body: clamp(contentText(content)),
    };
  }
  if (parsed.length > 1) {
    const allOk = parsed.every((run) => run.status === "completed");
    const failed = parsed.filter((run) => RUN_STATUS_TONE[run.status] === "fail").length;
    return {
      customType,
      headline: `${parsed.length} 个后台运行${allOk ? "完成" : failed > 0 ? `结束（${failed} 失败）` : "结束"}`,
      tone: allOk ? "ok" : failed > 0 ? "fail" : "warn",
      body: clamp(contentText(content)),
    };
  }
  // 旧版形状：首行 `Background task completed: **agent** (…)`。
  const first = contentText(content).split("\n")[0] ?? "";
  const saved = first.match(/^(?:Background task|Detached foreground task) (\w+): \*\*(.+?)\*\*/);
  if (saved) {
    return {
      customType,
      headline: `${saved[2]} ${saved[1]}`,
      tone: toneOf(saved[1]),
      body: clamp(contentText(content)),
    };
  }
  return null;
}

/** supervisor 请求/提醒（`subagent_supervisor_request` 等）：details.agent。 */
function supervisorNotice(customType: string, details: unknown, content: unknown): SubagentNotice | null {
  const agent = isRecord(details) ? text(details.agent) : undefined;
  const reason = isRecord(details) ? text(details.reason) : undefined;
  const who = agent ?? "子代理";
  if (reason === "interview_request") {
    return { customType, headline: `${who} 请求结构化答复`, tone: "warn", body: clamp(contentText(content)) };
  }
  if (reason === "progress_update") {
    return { customType, headline: `${who} 发来进度`, tone: "info", body: clamp(contentText(content)) };
  }
  if (reason === "need_decision") {
    return { customType, headline: `${who} 等待决定`, tone: "warn", body: clamp(contentText(content)) };
  }
  if (customType.endsWith("unanswered") || customType.endsWith("blocked")) {
    return { customType, headline: `${who} 的请求无人应答`, tone: "warn", body: clamp(contentText(content)) };
  }
  return { customType, headline: `${who} 需要关注`, tone: "warn", body: clamp(contentText(content)) };
}

/** workflow 子任务通知：details.childKey + outcome，或首行正则。 */
function workflowChildNotice(customType: string, details: unknown, content: unknown): SubagentNotice | null {
  const child = isRecord(details) ? text(details.childKey) : undefined;
  const outcome = isRecord(details) ? text(details.outcome) : undefined;
  if (child && outcome) {
    return { customType, headline: `workflow 子任务 ${child} ${outcome}`, tone: toneOf(outcome), body: clamp(contentText(content)) };
  }
  const saved = /^\[?subagent\]?\s*Workflow child (\w+)(?: \(needs attention\))?: \*\*(.+?)\*\*/.exec(contentText(content));
  if (saved) {
    return { customType, headline: `workflow 子任务 ${saved[2]} ${saved[1]}`, tone: toneOf(saved[1]), body: clamp(contentText(content)) };
  }
  return null;
}

/** pi-subagents 会写进会话、且 display 为真的 customType（0.78.0 MESSAGE_VIEWS 键）。 */
const KNOWN_TYPES = new Set([
  "subagent-notify",
  "subagent-completion-unanswered",
  "subagent-completion-unhandled",
  "subagent-wait-subscription",
  "subagent-incremental-child-notify",
  "subagent-workflow-result-write-failed",
  "subagent-auto-resume",
  "subagent-supervisor-unanswered",
  "subagent-supervisor-blocked",
  "subagent_supervisor_request",
  "subagent_control_notice",
  "subagent_steering_notice",
  "subagent_watchdog_warning",
  "subagent_watchdog_clarification",
]);

/**
 * 一条 custom 消息 → 回实行。不认识的 customType、或认识但读不出 headline 时
 * 返回 null（调用方不渲染这一条）。
 */
export function projectSubagentNotice(customType: string | undefined, content: unknown, details: unknown): SubagentNotice | null {
  if (!customType || !KNOWN_TYPES.has(customType)) return null;
  const fromDetails = noticeFromDetails(customType, details, content);
  if (fromDetails && fromDetails.headline) return fromDetails;
  if (customType === "subagent-notify" || customType.startsWith("subagent-completion-")) return fromDetails;
  if (customType === "subagent-incremental-child-notify" || customType === "subagent-workflow-result-write-failed" || customType === "subagent-auto-resume") {
    return workflowChildNotice(customType, details, content);
  }
  if (customType === "subagent-wait-subscription") {
    const runId = isRecord(details) ? text(details.runId) : undefined;
    const outcome = isRecord(details) ? text(details.outcome) : undefined;
    return {
      customType,
      headline: `wait: run ${runId ?? "?"} ${outcome ?? "触发"}`,
      tone: toneOf(outcome),
      body: clamp(contentText(content)),
    };
  }
  if (customType === "subagent_supervisor_request" || customType === "subagent-supervisor-unanswered" || customType === "subagent-supervisor-blocked") {
    return supervisorNotice(customType, details, content);
  }
  if (customType === "subagent_control_notice") {
    const event = isRecord(details) && isRecord(details.event) ? details.event : undefined;
    const agent = event ? text(event.agent) : undefined;
    const type = event ? text(event.type) : undefined;
    if (agent && type) {
      const label = type === "needs_attention" ? "需要关注" : type.replaceAll("_", " ");
      return { customType, headline: `${agent} ${label}`, tone: type === "needs_attention" ? "warn" : "info", body: clamp(contentText(content)) };
    }
    return { customType, headline: "子代理通知", tone: "info", body: clamp(contentText(content)) };
  }
  if (customType === "subagent_steering_notice") {
    const runId = isRecord(details) ? text(details.runId) : undefined;
    const state = isRecord(details) ? text(details.state) : undefined;
    return { customType, headline: `steering：run ${runId ?? "?"} ${state ?? ""}`.trimEnd(), tone: toneOf(state), body: clamp(contentText(content)) };
  }
  if (customType === "subagent_watchdog_warning" || customType === "subagent_watchdog_clarification") {
    const severity = isRecord(details) ? text(details.severity) : undefined;
    return {
      customType,
      headline: `watchdog ${severity ?? "警告"}`,
      tone: severity === "error" ? "fail" : "warn",
      body: clamp(contentText(content)),
    };
  }
  return null;
}
