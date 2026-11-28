/**
 * session-hydration.ts — 「这一行水合了没有」的唯一定义，以及「下一批该水合哪几行」。
 *
 * 背景（2026-11-05，用户「每次删除一个会话，所有会话都需要加载」那条的后续）：
 * main 里原本用一条**水位线** `hydratedCount` 记水合进度（"前 N 行已水合"），而
 * `session:list-remote` 在文件集合变化时把它归零（`sameSessionPaths` 比较）。于是
 * **新建一个会话**这种最常见的动作，也会让整个项目的所有会话重新水合 —— 真机实测
 * 65 个会话 = 9 批 / 3.6s 的 SFTP 读取，侧栏一片「同步中…」。
 *
 * 正确的判据不是"水合到第几行了"，而是**这一行本身有没有内容**：`needsHydration`
 * 只看数据（名字 / 首条消息 / 条数），新建的行天生是"待水合"，已水合的行天生不是 ——
 * 集合怎么增删都不会把别人的进度冲掉。这个谓词原来只活在渲染层（侧栏的「同步中…」
 * 用它），现在两边共用一份：两处若各写一份，会出现"侧栏说要同步、main 说已同步完"
 * 这种互相矛盾的状态。
 *
 * 只放纯函数（无 IO、无缓存）：main 用它挑批次，渲染层用它画状态，测试直接喂数据。
 */

/** 水合需要的最小字段面（`SessionEntry` 与渲染层的 `SessionItem` 都满足）。 */
export interface HydratableSession {
  path: string;
  name: string | null;
  firstMessage: string;
  messageCount: number;
}

/**
 * 这一行**还没水合**：没有名字、没有首条消息、条数也是 0。
 *
 * 三个字段一起看是有来由的：远端列表（`readdir + stat`）只给路径与大小/时间，
 * 名字与首条消息来自水合时才读的头/尾窗口。任何一项非空就说明那一行已经被
 * 读过一次了（失败的行三样都还是空）。
 */
export function needsHydration(session: HydratableSession): boolean {
  return session.name === null && session.firstMessage === "" && session.messageCount === 0;
}

/** 已水合的行数（给日志/进度条用；**不是**调度判据）。 */
export function hydratedCountOf(sessions: readonly HydratableSession[]): number {
  let n = 0;
  for (const s of sessions) if (!needsHydration(s)) n += 1;
  return n;
}

/**
 * 还该水合的行，按原顺序；`attempted` 里的行跳过。
 *
 * `attempted` 是「这次缓存生命周期里已经失败过一次」的路径集合：失败行三样都还空着，
 * 若不排除就会变成热循环（同一台断了的 SSH 会每轮重试同一批）。它随缓存条目一起
 * 过期，所以一次瞬断仍会自愈，而真正坏掉的行不会一直烧链路。
 */
export function pendingHydration<T extends HydratableSession>(
  sessions: readonly T[],
  attempted?: ReadonlySet<string>,
): T[] {
  const out: T[] = [];
  for (const s of sessions) {
    if (needsHydration(s) && !attempted?.has(s.path)) out.push(s);
  }
  return out;
}

/** 下一批的取法：一次没水合过时先读一屏的量（`headLimit`），之后每批 `batchSize`。 */
export function nextHydrationBatch<T extends HydratableSession>(
  sessions: readonly T[],
  opts: { headLimit: number; batchSize: number; attempted?: ReadonlySet<string> },
): T[] {
  const pending = pendingHydration(sessions, opts.attempted);
  if (pending.length === 0) return [];
  const limit = hydratedCountOf(sessions) === 0 ? opts.headLimit : opts.batchSize;
  return pending.slice(0, Math.max(1, limit));
}
