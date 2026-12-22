/**
 * 子代理异步状态快照（Async Status Snapshot）—— 解析 pi-subagents 在 RPC 模式
 * 下通过 `ctx.ui.setWidget("subagent-async", …)` 推给宿主的状态行。
 *
 * 为什么存在：终端 TUI 用组件树渲染后台运行（`async workflow: 69bcaf3d ─
 * background` 那棵树），而 SDK/RPC 后端拿到的是一条**机器可读 JSON**：
 *
 *   PI_SUBAGENT_ASYNC_JSON:{"kind":"pi-subagents.async-status-snapshot",…}
 *
 * 这是 pi-subagents 官方给无 TUI 宿主的协议（其 docs/observability.md §Host
 * inspection protocol），形状由 0.78.0 的
 * `runs/shared/async-status-projection.js` 权威定义：
 *   - `kind` / `version` 门禁，不认识就整个退回原始文本；
 *   - `runs[]` 是树：run → steps → nested children（深度 ≤3、每层 ≤8 个、
 *     单串 ≤160 字、整包 ≤32KB，全部由上游截断，我们只画不裁）；
 *   - `omitted` 明说上游丢了多少（渲染出来，不静默）。
 *
 * 纪律（与 shared/subagent-lane.ts 同款）：
 *   - **不认识的形状返回 null**——widget 原样显示，不造一棵假树；
 *   - **只挑显示字段**，上游给的是有界快照，但字段仍按需取。
 */

/** RPC widget 首行的载荷前缀（pi-subagents shared/async-status-projection.js）。 */
const ASYNC_STATUS_SNAPSHOT_WIDGET_PREFIX = "PI_SUBAGENT_ASYNC_JSON:";

/** 官方 inspect 回执走的另一个 widget key：宿主不得渲染（observability.md）。 */
export const SUBAGENT_INSPECT_WIDGET_KEY = "subagent-inspect";

const ASYNC_STATUS_SNAPSHOT_KIND = "pi-subagents.async-status-snapshot";
const ASYNC_STATUS_SNAPSHOT_VERSION = 1;

export type AsyncSnapshotState =
  | "queued"
  | "running"
  | "complete"
  | "failed"
  | "partial"
  | "paused"
  | "stopped"
  | "rejected";

export interface AsyncSnapshotNode {
  id: string;
  kind: "subagent" | "workflow" | "step" | "host-step";
  label: string;
  state: AsyncSnapshotState;
  startedAt?: number;
  updatedAt?: number;
  endedAt?: number;
  activity?: {
    state?: string;
    currentTool?: string;
    lastActivityAt?: number;
    currentToolStartedAt?: number;
    turnCount?: number;
    toolCount?: number;
  };
  progressText?: string;
  progressUpdatedAt?: number;
  /** Step 节点：子代理实际以谁的身份跑、跑在什么模型上。 */
  agent?: string;
  model?: string;
  thinking?: string;
  children?: AsyncSnapshotNode[];
}

export interface AsyncStatusSnapshot {
  kind: string;
  version: number;
  generatedAt: number;
  omitted: { runs: number; children: number; byteLimitExceeded: boolean };
  runs: AsyncSnapshotNode[];
}

const STATES: readonly string[] = ["queued", "running", "complete", "failed", "partial", "paused", "stopped", "rejected"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** 上游的节点形状：字段齐全才收，宁可少一棵子树也不要渲染出 "?" 行。 */
function parseNode(value: unknown): AsyncSnapshotNode | null {
  if (!isRecord(value)) return null;
  const state = text(value.state);
  if (!state || !STATES.includes(state)) return null;
  const node: AsyncSnapshotNode = {
    id: text(value.id) ?? "",
    kind: value.kind === "workflow" || value.kind === "step" || value.kind === "host-step" ? value.kind : "subagent",
    label: text(value.label) ?? "…",
    state: state as AsyncSnapshotState,
  };
  const startedAt = count(value.startedAt);
  if (startedAt !== undefined) node.startedAt = startedAt;
  const updatedAt = count(value.updatedAt);
  if (updatedAt !== undefined) node.updatedAt = updatedAt;
  const endedAt = count(value.endedAt);
  if (endedAt !== undefined) node.endedAt = endedAt;
  const activity = isRecord(value.activity) ? value.activity : undefined;
  if (activity) {
    const clean: AsyncSnapshotNode["activity"] = {};
    const currentTool = text(activity.currentTool);
    if (currentTool) clean.currentTool = currentTool;
    const state2 = text(activity.state);
    if (state2) clean.state = state2;
    const turnCount = count(activity.turnCount);
    if (turnCount !== undefined) clean.turnCount = turnCount;
    const toolCount = count(activity.toolCount);
    if (toolCount !== undefined) clean.toolCount = toolCount;
    const lastActivityAt = count(activity.lastActivityAt);
    if (lastActivityAt !== undefined) clean.lastActivityAt = lastActivityAt;
    if (Object.keys(clean).length > 0) node.activity = clean;
  }
  const progressText = text(value.progressText);
  if (progressText) node.progressText = progressText;
  const agent = text(value.agent);
  if (agent) node.agent = agent;
  const model = text(value.model);
  if (model) node.model = model;
  const thinking = text(value.thinking);
  if (thinking) node.thinking = thinking;
  const children = Array.isArray(value.children) ? value.children : undefined;
  if (children) {
    const parsed = children.slice(0, 8).map(parseNode).filter((n): n is AsyncSnapshotNode => n !== null);
    if (parsed.length > 0) node.children = parsed;
  }
  return node;
}

/**
 * 根级运行的稳定排序：状态秩（running → queued → 终态，与上游/终端一致）→
 * `startedAt` 升序（先启动的在上）→ id 兜底。
 *
 * 为什么不用上游的顺序：快照的 `roots.sort(asyncJobOrder)`（0.78.0
 * async-status-projection.js:235）在同级内按 **updatedAt 降序**排——三个并行
 * researcher 每次工具调用/换轮都会 bump 自己的 updatedAt，谁最后动了谁跳到最上
 * 面，行序每次推送都换，界面就一直闪。终端 TUI 不闪是因为它的排序（
 * `orderedWidgetJobs`，render.js:2565）只按状态分组，组内保持原始顺序。我们取
 * 两者的交集：状态分组（一致）+ 组内固定序（startedAt 是 run 创建时定死的，
 * 永不回跳）。子节点（steps）不排：workflow 阶段顺序本身是信息，上游已定。
 */
const STATE_RANK: Record<AsyncSnapshotState, number> = {
  running: 0,
  queued: 1,
  complete: 2,
  failed: 3,
  partial: 3,
  paused: 3,
  stopped: 3,
  rejected: 3,
};

function stableRunOrder(left: AsyncSnapshotNode, right: AsyncSnapshotNode): number {
  const rank = STATE_RANK[left.state] - STATE_RANK[right.state];
  if (rank !== 0) return rank;
  const time = (left.startedAt ?? Number.MAX_SAFE_INTEGER) - (right.startedAt ?? Number.MAX_SAFE_INTEGER);
  if (time !== 0) return time;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * widget 首行 → 快照。不是这种载荷、kind/version 对不上、或 runs 为空时返回
 * null（调用方让 widget 走原有的纯文本渲染）。
 */
export function parseAsyncStatusSnapshot(lines: readonly string[] | undefined): AsyncStatusSnapshot | null {
  const first = lines?.find((line) => typeof line === "string" && line.startsWith(ASYNC_STATUS_SNAPSHOT_WIDGET_PREFIX));
  if (!first) return null;
  try {
    const raw = JSON.parse(first.slice(ASYNC_STATUS_SNAPSHOT_WIDGET_PREFIX.length)) as unknown;
    if (!isRecord(raw)) return null;
    if (raw.kind !== ASYNC_STATUS_SNAPSHOT_KIND || raw.version !== ASYNC_STATUS_SNAPSHOT_VERSION) return null;
    const runsRaw = Array.isArray(raw.runs) ? raw.runs : [];
    if (runsRaw.length === 0) return null;
    const runs = runsRaw.slice(0, 20).map(parseNode).filter((n): n is AsyncSnapshotNode => n !== null);
    if (runs.length === 0) return null;
    // 根级重排成稳定序（见 stableRunOrder）：上游按 updatedAt 降序，行序随每次
    // 推送跳动；子节点保持上游顺序。
    runs.sort(stableRunOrder);
    const omittedRaw = isRecord(raw.omitted) ? raw.omitted : {};
    return {
      kind: ASYNC_STATUS_SNAPSHOT_KIND,
      version: ASYNC_STATUS_SNAPSHOT_VERSION,
      generatedAt: count(raw.generatedAt) ?? 0,
      omitted: {
        runs: count(omittedRaw.runs) ?? 0,
        children: count(omittedRaw.children) ?? 0,
        byteLimitExceeded: omittedRaw.byteLimitExceeded === true,
      },
      runs,
    };
  } catch {
    return null;
  }
}

const STATE_LABEL: Record<AsyncSnapshotState, string> = {
  queued: "排队",
  running: "运行中",
  complete: "完成",
  failed: "失败",
  partial: "部分完成",
  paused: "已暂停",
  stopped: "已停止",
  rejected: "已拒绝",
};

/** 状态的中文标签（失败/部分完成在渲染层标红/标黄）。 */
export function stateLabel(state: AsyncSnapshotState): string {
  return STATE_LABEL[state] ?? state;
}

/** `rightcode/deepseek-v4` → `deepseek-v4`：模型 chip 只需要能区分。 */
export function shortModel(model: string): string {
  const cut = Math.max(model.lastIndexOf("/"), model.lastIndexOf(":"));
  return cut >= 0 ? model.slice(cut + 1) : model;
}

const RUNNING_STATES: readonly AsyncSnapshotState[] = ["running", "queued"];

/** 头部一句话：`1 个后台运行 · 1 进行中` / `2 个后台运行 · 1 完成 · 1 失败`。 */
export function summarizeSnapshot(snapshot: AsyncStatusSnapshot): string {
  const runs = snapshot.runs;
  const running = countState(runs, RUNNING_STATES);
  const failed = countState(runs, ["failed", "partial", "stopped", "rejected"]);
  const done = countState(runs, ["complete"]);
  const parts = [`${runs.length} 个后台运行`];
  if (running > 0) parts.push(`${running} 进行中`);
  if (done > 0) parts.push(`${done} 完成`);
  if (failed > 0) parts.push(`${failed} 失败/中止`);
  return parts.join(" · ");
}

function countState(nodes: readonly AsyncSnapshotNode[], states: readonly AsyncSnapshotState[]): number {
  return nodes.filter((node) => states.includes(node.state)).length;
}
