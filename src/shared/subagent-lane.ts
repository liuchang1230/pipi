/**
 * 子代理泳道（Subagent Lane）—— 把 `subagent` 工具结果里的 `details` 投影成
 * 可渲染的几行。
 *
 * 为什么需要：`subagent` 是「真正解决问题」的主要手段（官方 pi-subagents），
 * 但它的工具结果在聊天里是一张通用卡片：一次并行委派里哪个子任务在跑、哪个
 * 失败了、花了多少 token，都只能从一长段文本里猜。pi-subagents 的
 * `details.results` / `details.progress`（已对照 0.78.0 的 `shared/types.d.ts`）
 * 本来就带这些字段，只是我们此前丢掉了。
 *
 * 纪律：
 *   - **只投影显示需要的字段**：`SingleResult` 里有每个子会话的完整 `messages`，
 *     原样放进 store 就是几百 KB 的内存与一次 IPC 放大；
 *   - **不认识的形状返回 `null`**（不要造空泳道）：上游以后改字段时，界面退回
 *     通用工具卡，而不是显示一排 "?"。
 */
export type SubagentLaneStatus = "pending" | "running" | "completed" | "failed" | "detached";

export interface SubagentLane {
  /** 子任务在本次委派里的稳定序号（上游 `SingleResult.index`）。 */
  index: number;
  /** 子代理角色名（analyst / reviewer / scout …）。 */
  agent: string;
  /** 任务正文的短摘要（上游是完整提示词，可能很长）。 */
  task: string;
  status: SubagentLaneStatus;
  /** 实际解析到的模型（ollama/xxx 或 provider/id）。 */
  model?: string;
  /** 正在跑的子任务此刻在用的工具（上游 `progress.currentTool`）。 */
  currentTool?: string;
  /** 已消耗 token（上游 `progress.tokens`）。 */
  tokens?: number;
  exitCode?: number;
}

const MAX_LANES = 16;
const MAX_TASK = 160;
const MAX_AGENT = 80;
const MAX_TOOL = 24;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const one = value.replace(/\s+/g, " ").trim();
  if (!one) return undefined;
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const STATUSES: readonly SubagentLaneStatus[] = ["pending", "running", "completed", "failed", "detached"];

function statusOf(raw: unknown, exitCode: number | undefined): SubagentLaneStatus {
  if (typeof raw === "string" && (STATUSES as readonly string[]).includes(raw)) {
    return raw as SubagentLaneStatus;
  }
  if (exitCode !== undefined) return exitCode === 0 ? "completed" : "failed";
  return "pending";
}

/**
 * `details` → 泳道行。支持两种快照：终态（`results[].progress`）与流式
 * （`progress[]`）。上限 16 行，任务文本截断到 160 字。
 */
export function projectSubagentLanes(details: unknown): SubagentLane[] | null {
  if (!isRecord(details)) return null;
  const results = Array.isArray(details.results) ? details.results : [];
  const progress = Array.isArray(details.progress) ? details.progress : [];
  const rows = results.length > 0 ? results : progress;
  if (rows.length === 0) return null;

  const lanes: SubagentLane[] = [];
  rows.slice(0, MAX_LANES).forEach((row, fallbackIndex) => {
    if (!isRecord(row)) return;
    const live = isRecord(row.progress) ? row.progress : undefined;
    const agent = text(live?.agent ?? row.agent, MAX_AGENT);
    if (!agent) return;
    const exitCode = count(row.exitCode);
    const task = text(live?.task ?? row.task, MAX_TASK)
      ?? text(row.sessionName, MAX_TASK)
      ?? "（未提供任务描述）";
    lanes.push({
      index: count(row.index) ?? fallbackIndex,
      agent,
      task,
      status: statusOf(live?.status ?? row.status, exitCode),
      model: text(row.model ?? live?.model, MAX_AGENT),
      currentTool: text(live?.currentTool ?? row.currentTool, MAX_TOOL),
      tokens: count(live?.tokens ?? row.tokens),
      exitCode,
    });
  });

  return lanes.length > 0 ? lanes : null;
}

/** 头部一句话：`3 个子代理 · 2 完成 · 1 失败`。 */
export function summarizeLanes(lanes: SubagentLane[]): string {
  const done = lanes.filter((lane) => lane.status === "completed").length;
  const failed = lanes.filter((lane) => lane.status === "failed").length;
  const running = lanes.filter((lane) => lane.status === "running" || lane.status === "pending").length;
  const parts = [`${lanes.length} 个子代理`];
  if (done > 0) parts.push(`${done} 完成`);
  if (failed > 0) parts.push(`${failed} 失败`);
  if (running > 0) parts.push(`${running} 进行中`);
  return parts.join(" · ");
}
