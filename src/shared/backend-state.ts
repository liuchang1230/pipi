/**
 * `get_state` 的线协议形状：**唯一**决定「这个命令的回执里有哪些字段、哪些可信」
 * 的地方（ADR 0028 的后半刀）。
 *
 * 为什么需要：同一条 `get_state` 有两个生产端——本地 SDK worker
 * （chat-backend/sdk-worker.ts，13 字段全量）与远程 `pi --mode rpc`
 * （rpc-session.ts 的 probeState，pi 只报 4 个），此前两端各自手拼形状、
 * 渲染层再手写第三份行内断言（ChatPane 的 get_state response 分支）。
 * 对齐没有任何机械守卫，字段名漂移只能靠真机撞出来。
 *
 * 契约（对齐 shared/pi-events.ts 的三条，减一）：
 * 1. **宽容解码**：字段类型不对就当它不存在。缺失 ≠ 出错——RPC 后端天生
 *    不带 `steeringMode` 等字段，调用方本来就有 `?? 默认值` / 缺席即沿用。
 * 2. **字段名与线上一字不差**（`sessionFile` / `pendingMessageCount` /
 *    `modelFallbackMessage` …）：decode 的产出直接当 `state_ready` 的兄弟形状
 *    消费，读错字段/读不存在的字段变成**编译错**。
 * 3. **wire 不在此处变更**：本模块只描述 pi 与两个后端已经在线上说的形状，
 *    不新增字段、不重命名、不改变谁负责哪个字段（state_ready 4 字段仍由
 *    rpc-session.ts 的 probeState 拼，sessionFile 仍走 linkTabSession）。
 *
 * 不在本模块：入站事件流（`shared/pi-events.ts`）、state_ready 事件的解码、
 * 命令侧构造（prompt/abort/…，ADR 0027 的「下一步」）。
 */

/** pi 定义的 model 三元组（与 pi-events.ts 的 PiModelInfo 同形）。 */
export interface BackendModelInfo {
  name?: string;
  id?: string;
  provider?: string;
}

/**
 * 两个后端的 `get_state` 回执超集。RPC/pi 原生只报前 4 个（sessionFile /
 * sessionName / thinkingLevel / model）；其余字段 SDK 专属，decode 后缺席
 * 即「后端没说」。
 */
export interface BackendState {
  model?: BackendModelInfo | null;
  thinkingLevel?: string | null;
  /** SDK 在会话建立前报 null（string | null）；decode 后调用方用真值守卫。 */
  sessionFile?: string | null;
  sessionName?: string | null;
  steeringMode?: string;
  followUpMode?: string;
  isStreaming?: boolean;
  isCompacting?: boolean;
  autoCompactionEnabled?: boolean;
  sessionId?: string;
  messageCount?: number;
  pendingMessageCount?: number;
  /** SDK 专属：pi 恢复会话模型失败（如 provider 丢 auth）时的人类可读原因。 */
  modelFallbackMessage?: string | null;
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const asString = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

const asStringOrNull = (v: unknown): string | null | undefined =>
  v === null ? null : typeof v === "string" && v.length > 0 ? v : undefined;

const asNumber = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

const asBoolean = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);

function decodeModel(raw: unknown): BackendModelInfo | null | undefined {
  if (raw === null) return null;
  const rec = asRecord(raw);
  // 与 pi-events.ts 的 state_ready 分支同构：record（哪怕空对象）保留为对象，
  // 非 record（数字/字符串/数组）当字段不存在。
  if (!rec) return undefined;
  const model: BackendModelInfo = {};
  for (const key of ["name", "id", "provider"] as const) {
    const value = asString(rec[key]);
    if (value !== undefined) model[key] = value;
  }
  return model;
}

/**
 * 解码一帧 `get_state` 回执。**不是对象（含 undefined）→ `null`**；
 * record 一律产出 state（字段可能全缺席）——「字段全空算不算有话」由调用方
 * 守卫决定（ChatPane 的准入谓词、probeState 的 `!data`），解码器不越权。
 */
export function decodeBackendState(raw: unknown): BackendState | null {
  const src = asRecord(raw);
  if (!src) return null;
  return {
    model: decodeModel(src.model),
    thinkingLevel: asStringOrNull(src.thinkingLevel),
    sessionFile: asString(src.sessionFile),
    sessionName: asStringOrNull(src.sessionName),
    steeringMode: asString(src.steeringMode),
    followUpMode: asString(src.followUpMode),
    isStreaming: asBoolean(src.isStreaming),
    isCompacting: asBoolean(src.isCompacting),
    autoCompactionEnabled: asBoolean(src.autoCompactionEnabled),
    sessionId: asString(src.sessionId),
    messageCount: asNumber(src.messageCount),
    pendingMessageCount: asNumber(src.pendingMessageCount),
    modelFallbackMessage: asStringOrNull(src.modelFallbackMessage),
  };
}
