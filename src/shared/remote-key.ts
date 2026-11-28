/**
 * 远程身份键（远程身份的**可读**形态）：`user@host:port[agentDir]`。
 *
 * 这是全 app 唯一的实现——主进程（标签注册、remote:status、缓存键前缀、
 * target-fs）与渲染层（侧栏分组、项目行、target 缓存键）必须对同一条
 * SSH 连接算出**同一个字符串**，否则「侧栏绿点 ↔ 标签/缓存」的匹配静默
 * 断裂（历史教训：这里曾是四处手抄的模板串，格式漂移无人能查）。
 *
 * 容忍部分画像：host/user 可能缺省（渲染层的项目行/种子可能不全），
 * 此时各段为空串——键仍然稳定、仍然对称。主进程侧永远传全量。
 *
 * 注意与主进程内部哈希键（`index.ts` 的 `stableRemoteKey`，sha1，含 path）
 * 的分工：那是缓存/租约的内部键，刻意不含 path 的可读键不承担它的职责。
 */
export interface RemoteKeyInput {
  host?: string;
  user?: string;
  /** 省略/未定时按 22。 */
  port?: number | null;
  agentDir?: string;
}

export function buildRemoteKey(remote: RemoteKeyInput): string {
  return `${remote.user ?? ""}@${remote.host ?? ""}:${remote.port ?? 22}${remote.agentDir ? `[${remote.agentDir}]` : ""}`;
}
