/**
 * pi 的线协议：**唯一**决定「一帧事件长什么样、哪些字段可信」的地方。
 *
 * 为什么需要（2026-10-20，架构评审候选 #3）：这个 app 一生中大部分时间在读这条线，
 * 可它此前是 `Record<string, unknown>` 从头到尾 —— 字段名直接住在 `chatStore` 的
 * `applyEvent` switch 里（62 处 `event.xxx`），类型断言散在各分支，测试要手拼原始帧。
 * 本仓其它每一根线都有 owner（`session-page.ts` / `extension-ui.ts` /
 * `capabilities.ts` / `pi-drift.ts`），唯独最常用的一根没有。
 *
 * 契约（三条）：
 * 1. **宽容解码**：字段类型不对就当它不存在（`typeof v === "number"` 这类判断集中
 *    在这里，而不是散在 62 个读取点）。缺失 ≠ 出错：调用方本来就有 `?? 默认值`。
 * 2. **未知帧返回 `null`**：pi 加新事件不该让老客户端崩，也不该被当成「什么都不做
 *    的已知事件」—— 用一条测试钉住「未知 → null」。
 * 3. **字段名与线上一字不差**（`attempt` / `maxAttempts` / `toolCallId` …）：这样
 *    `applyEvent` 里的 `if (event.type === "auto_retry_start")` 天然把它窄化成那个
 *    变体，读错字段/读不存在的字段变成**编译错**，而不需要把 700 行 switch 重写一遍。
 *
 * 不在本模块：pi 的扩展 UI 帧（`extension_ui_request`，另一条协议，见
 * `shared/extension-ui.ts`）、我们自己的控制信号（`control:*`）、以及 pi 的
 * 命令侧（`prompt`/`abort`/… 仍在 ChatPane 里按需拼，见 ADR 0027 的「下一步」）。
 */

/** `assistantMessageEvent` 里我们真正读的字段（其余原样保留在 `raw` 里）。 */
export interface AssistantStreamEvent {
  type?: string;
  contentIndex?: number;
  delta?: string;
  /** toolcall_start/end 的形状（工具参数增量）。 */
  id?: string;
  name?: string;
  toolCall?: unknown;
  [extra: string]: unknown;
}

/** 工具结果/增量的载荷：形状由 pi 决定，我们只做「是不是对象」的门。 */
export type PiPayload = Record<string, unknown>;

export interface PiModelInfo {
  name?: string;
  id?: string;
  provider?: string;
}

/**
 * 入站事件的判别联合。**每个变体只带该事件真实拥有的字段** —— 这就是「读错字段
 * 会编译错」的来源。`message` / `result` / `partialResult` / `model` 这些由 pi
 * 定义的复合对象保持宽松（`unknown` / `PiPayload`），它们的字段名归 `transcript.ts`
 * 与呈现层解释，不在这里重复建模。
 */
export type PiEvent =
  | { type: "rpc_reconnecting"; attempt?: number; maxAttempts?: number; delayMs?: number; detail?: string; reason?: string }
  | { type: "app_phase"; phase?: string }
  | {
      type: "state_ready";
      model?: PiModelInfo | null;
      thinkingLevel?: string | null;
      /** 「思考」在这个模型上是否有**真档位**（见 thinkingSelectability）。缺省＝不知道，按旧行为给菜单。 */
      thinkingSelectable?: boolean;
      sessionName?: string | null;
      steeringMode?: string;
      followUpMode?: string;
      autoCompactionEnabled?: boolean;
    }
  | { type: "agent_start" }
  | { type: "agent_settled" }
  | { type: "queue_update"; steering?: string[]; followUp?: string[] }
  | { type: "auto_retry_start"; attempt?: number; maxAttempts?: number; delayMs?: number; errorMessage?: string }
  | { type: "auto_retry_end"; success?: boolean; attempt?: number; finalError?: string }
  | { type: "compaction_start"; reason?: string }
  | { type: "compaction_end"; reason?: string; aborted?: boolean; errorMessage?: string; result?: PiPayload }
  | {
      type: "summarization_retry_scheduled";
      attempt?: number;
      maxAttempts?: number;
      delayMs?: number;
      errorMessage?: string;
    }
  | { type: "summarization_retry_finished" }
  | { type: "response"; id?: string; command?: string; success?: boolean; error?: string }
  | { type: "message_start"; message?: unknown }
  | { type: "message_update"; message?: unknown; assistantMessageEvent?: AssistantStreamEvent }
  | { type: "message_end"; message?: unknown }
  | {
      type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end";
      toolCallId?: string;
      toolName?: string;
      args?: PiPayload;
      partialResult?: PiPayload;
      result?: PiPayload;
      isError?: boolean;
    }
  | { type: "extension_error"; error?: string; extensionPath?: string; event?: string };

const asString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const asNumber = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const asBoolean = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
/**
 * 「思考」在这个模型上到底有没有真档位？
 *
 * 只回答两个**确知**的否定（其余一律 true，保持原来的菜单，不猜）：
 *  - 不是推理模型（`reasoning: false`）→ 没有任何档位；
 *  - 端点只接受开/关（`compat.supportsReasoningEffort === false` 且
 *    `thinkingLevelMap.off` 显式为 `null`）→ 每一档发出去都是同一个请求体。
 *
 * 真机证据（2026-11-05）：`deepseek-v4-pro` 走自定义网关时只列出 `["high","max"]`，
 * 而 pi 的 openai-completions 构造器在 `supportsReasoningEffort: false` 下只发
 * `thinking: {type:"enabled"}`、**永不发** `reasoning_effort` ⇒ 两档请求逐字节相同；
 * 又因 `off` 映射为 `null`，pi 的「关闭」分支也进不去 ⇒ 只能开。这时给一个菜单让人
 * 选两档是假选择。
 */
function thinkingSelectability(model: PiPayload | undefined): boolean | undefined {
  if (!model) return undefined;
  if (model.reasoning === false) return false;
  const compat = asRecord(model.compat);
  const map = asRecord(model.thinkingLevelMap);
  if (compat?.supportsReasoningEffort === false && map !== undefined && map.off === null) return false;
  return true;
}

const asRecord = (v: unknown): PiPayload | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as PiPayload) : undefined;
const asStringArray = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? (v.filter((x) => typeof x === "string") as string[]) : undefined;

/** 只保留「线上真有」的字段：`undefined` 的键直接不出现，调用方的 `?? 默认值` 照旧生效。 */
function compact<T extends object>(obj: T): T {
  for (const key of Object.keys(obj) as Array<keyof T>) {
    if (obj[key] === undefined) delete obj[key];
  }
  return obj;
}

/**
 * 解码一帧入站事件。**未知 `type`（或没有 `type`）返回 `null`**。
 */
export function decodePiEvent(raw: unknown): PiEvent | null {
  const src = asRecord(raw);
  if (!src) return null;
  const type = asString(src.type);
  if (!type) return null;

  switch (type) {
    case "rpc_reconnecting":
      return compact({
        type,
        attempt: asNumber(src.attempt),
        maxAttempts: asNumber(src.maxAttempts),
        delayMs: asNumber(src.delayMs),
        detail: asString(src.detail),
        reason: asString(src.reason),
      });
    case "app_phase":
      return compact({ type, phase: asString(src.phase) });
    case "state_ready": {
      const model = asRecord(src.model);
      return compact({
        type,
        model: model
          ? compact({ name: asString(model.name), id: asString(model.id), provider: asString(model.provider) })
          : null,
        thinkingLevel: asString(src.thinkingLevel) ?? null,
        thinkingSelectable: thinkingSelectability(model),
        sessionName: asString(src.sessionName) ?? null,
        steeringMode: asString(src.steeringMode),
        followUpMode: asString(src.followUpMode),
        autoCompactionEnabled: asBoolean(src.autoCompactionEnabled),
      });
    }
    case "agent_start":
    case "agent_settled":
    case "summarization_retry_finished":
      return { type };
    case "queue_update":
      return compact({ type, steering: asStringArray(src.steering), followUp: asStringArray(src.followUp) });
    case "auto_retry_start":
      return compact({
        type,
        attempt: asNumber(src.attempt),
        maxAttempts: asNumber(src.maxAttempts),
        delayMs: asNumber(src.delayMs),
        errorMessage: asString(src.errorMessage),
      });
    case "auto_retry_end":
      return compact({
        type,
        success: asBoolean(src.success),
        attempt: asNumber(src.attempt),
        finalError: asString(src.finalError),
      });
    case "compaction_start":
      return compact({ type, reason: asString(src.reason) });
    case "compaction_end":
      return compact({
        type,
        reason: asString(src.reason),
        aborted: asBoolean(src.aborted),
        errorMessage: asString(src.errorMessage),
        result: asRecord(src.result),
      });
    case "summarization_retry_scheduled":
      return compact({
        type,
        attempt: asNumber(src.attempt),
        maxAttempts: asNumber(src.maxAttempts),
        delayMs: asNumber(src.delayMs),
        errorMessage: asString(src.errorMessage),
      });
    case "response":
      return compact({
        type,
        id: asString(src.id),
        command: asString(src.command),
        success: asBoolean(src.success),
        error: asString(src.error),
      });
    case "message_start":
    case "message_end":
      return compact({ type, message: src.message });
    case "message_update": {
      const stream = asRecord(src.assistantMessageEvent);
      return compact({
        type,
        message: src.message,
        assistantMessageEvent: stream ? (stream as AssistantStreamEvent) : undefined,
      });
    }
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end":
      return compact({
        type,
        toolCallId: asString(src.toolCallId),
        toolName: asString(src.toolName),
        args: asRecord(src.args),
        partialResult: asRecord(src.partialResult),
        result: asRecord(src.result),
        isError: asBoolean(src.isError),
      });
    case "extension_error":
      return compact({
        type,
        error: asString(src.error),
        extensionPath: asString(src.extensionPath),
        event: asString(src.event),
      });
    default:
      // 未知帧：pi 的前向兼容由调用方的「不认识的就不动」承担。
      return null;
  }
}

/**
 * 流式合并的键：同一份「视觉增量」在一个 rAF 内只提交一次（见 chatStore 的
 * queueStreamEvent）。放在这里是因为它**依赖线协议的形状**（哪些 delta 可以相加），
 * 属于同一个知识面。
 */
export function streamKeyOf(event: PiEvent): string | null {
  if (event.type === "message_update") {
    const update = event.assistantMessageEvent;
    if (update?.type === "text_delta" || update?.type === "thinking_delta" || update?.type === "toolcall_delta") {
      return `message:${update.type}:${update.contentIndex ?? 0}`;
    }
  }
  if (event.type === "tool_execution_update" && event.toolCallId) return `tool:${event.toolCallId}`;
  return null;
}
