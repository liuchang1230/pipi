/**
 * remote-hydration-cache.ts —— 远端会话行的**标签**按 `(path, size)` 落盘复用。
 *
 * 第一性原理（2026-11-05）：侧栏一行需要的只是「名字或首条消息 + 条数」（约 100 字节），
 * 而现在为了它要从服务器**下载 128 KiB 正文**（无 exec 的服务器还要再读 64 KiB 尾窗找
 * 名字）。实测这台机 69 个会话 / 359 MB：整份水合 **3.0s（9 批）**，而其中没有一个字节
 * 在两次打开之间变过 —— 会话文件是 append-only，标签只在**追加**时才会变，而追加一定
 * 改变 `size`（readdir 本来就免费给了我们）。
 *
 * 所以最优不是「少读一点」（把 128K 降到 16K 实测**更慢**：代价是每文件的往返与尾窗读，
 * 不是字节数），也不是「让服务器算」（exec 被拒的服务器上根本没有这条路），而是：
 * **已经算过的答案不要重算**。按 `(path, size)` 命中就跳过水合；`size` 变了（追加了
 * 消息 / 改名追加了 `session_info`）才重读那一行。
 *
 * 纪律：
 *  - **只填空**：只给「三样都空」的行补标签（`needsHydration`），已有值一律不动 ——
 *    内存里的新鲜数据永远优先于盘上的旧答案。
 *  - **size 必须相等**：等长改写是已知洞（与 SessionIndex 的增量解析同一个），它会被
 *    当成命中 —— 代价是那一行显示旧标签，直到下一次追加。
 *  - **有界**：按目录数（LRU）与单目录行数封顶，删会话后旧条目会被裁剪掉。
 */
import { existsSync } from "node:fs";
import { readJsonRecoverable, writeJsonAtomic } from "./json-store";

export interface HydrationLabel {
  /** 这个标签对应的文件大小 —— 唯一的失效判据。 */
  size: number;
  name: string | null;
  firstMessage: string;
  messageCount: number;
  parentSession?: string;
}

/** 一个会话目录的标签表：path → label。 */
export type DirLabels = Record<string, HydrationLabel>;

export interface HydrationCacheFile {
  version: 1;
  dirs: Record<string, DirLabels>;
  /** LRU：目录 → 最后使用时间（毫秒）。裁剪时按它淘汰。 */
  usedAt: Record<string, number>;
}

/** 单目录最多记多少行（一个目录 400 条会话足够；超出部分只是不缓存，不影响正确性）。 */
export const MAX_ROWS_PER_DIR = 400;
/** 最多缓存多少个会话目录（一台服务器上的几个项目）。 */
export const MAX_DIRS = 24;

export function emptyHydrationCache(): HydrationCacheFile {
  return { version: 1, dirs: {}, usedAt: {} };
}

interface RowLike {
  path: string;
  size: number;
  name: string | null;
  firstMessage: string;
  messageCount: number;
  parentSession?: string;
}

/** 「这一行还没水合」——与 `shared/session-hydration.ts` 同一个判据（这里内联是为了
 *  不让缓存模块依赖渲染层的语义；两边都由测试钉住相同的三字段规则）。 */
function blank(row: RowLike): boolean {
  return row.name === null && row.firstMessage === "" && row.messageCount === 0;
}

/**
 * 用盘上的标签填空：只补「还没内容」且 **size 相同** 的行。返回新数组（不命中就原样返回
 * 同一个数组，调用方据此判断有没有变化）。
 */
export function applyCachedLabels<T extends RowLike>(rows: readonly T[], labels: DirLabels | undefined): readonly T[] {
  if (!labels) return rows;
  let changed = false;
  const out = rows.map((row) => {
    if (!blank(row)) return row;
    const label = labels[row.path];
    if (!label || label.size !== row.size) return row;
    changed = true;
    return {
      ...row,
      name: label.name,
      firstMessage: label.firstMessage,
      messageCount: label.messageCount,
      ...(label.parentSession ? { parentSession: label.parentSession } : {}),
    };
  });
  return changed ? out : rows;
}

/** 把已经水合的行记进标签表（未水合的行不记 —— 它们什么都没证明）。 */
export function rememberLabels(labels: DirLabels | undefined, rows: readonly RowLike[]): DirLabels {
  const next: DirLabels = { ...(labels ?? {}) };
  for (const row of rows) {
    if (blank(row)) continue;
    next[row.path] = {
      size: row.size,
      name: row.name,
      firstMessage: row.firstMessage,
      messageCount: row.messageCount,
      ...(row.parentSession ? { parentSession: row.parentSession } : {}),
    };
  }
  // 封顶：超出按 path 排序丢弃（确定性，测试可断言）。只影响"下次要不要重读"。
  const paths = Object.keys(next);
  if (paths.length > MAX_ROWS_PER_DIR) {
    for (const path of paths.sort().slice(0, paths.length - MAX_ROWS_PER_DIR)) delete next[path];
  }
  return next;
}

/** 一个目录的标签表按**当前列表**裁剪（删掉的会话不该继续占位并留下假名字）。 */
export function pruneLabels(labels: DirLabels | undefined, livePaths: readonly string[]): DirLabels | undefined {
  if (!labels) return undefined;
  const live = new Set(livePaths);
  let changed = false;
  const next: DirLabels = {};
  for (const [path, label] of Object.entries(labels)) {
    if (!live.has(path)) {
      changed = true;
      continue;
    }
    next[path] = label;
  }
  return changed ? next : labels;
}

/** 记一次目录使用（LRU 用），并按 MAX_DIRS 淘汰最久未用的目录。 */
export function touchDir(cache: HydrationCacheFile, dirKey: string, now = Date.now()): HydrationCacheFile {
  const usedAt = { ...cache.usedAt, [dirKey]: now };
  const keys = Object.keys(usedAt);
  const dirs = { ...cache.dirs };
  if (keys.length > MAX_DIRS) {
    const stale = keys.sort((a, b) => usedAt[a]! - usedAt[b]!).slice(0, keys.length - MAX_DIRS);
    for (const key of stale) {
      delete usedAt[key];
      delete dirs[key];
    }
  }
  return { ...cache, dirs, usedAt };
}

/** 校验盘上那份内容（形状不认识就当空缓存重来，绝不把坏结构当数据用）。 */
export function parseHydrationCache(raw: unknown): HydrationCacheFile {
  if (!raw || typeof raw !== "object") return emptyHydrationCache();
  const rec = raw as Partial<HydrationCacheFile>;
  if (rec.version !== 1 || !rec.dirs || typeof rec.dirs !== "object") return emptyHydrationCache();
  return {
    version: 1,
    dirs: rec.dirs as Record<string, DirLabels>,
    usedAt: (rec.usedAt && typeof rec.usedAt === "object" ? rec.usedAt : {}) as Record<string, number>,
  };
}

export function hydrationCachePath(userDataDir: string): string {
  return `${userDataDir}/remote-hydration-cache.json`;
}

export function loadHydrationCache(file: string): HydrationCacheFile {
  if (!existsSync(file)) return emptyHydrationCache();
  return readJsonRecoverable(file, emptyHydrationCache(), (value) => parseHydrationCache(value)).value;
}

export function saveHydrationCache(file: string, cache: HydrationCacheFile): void {
  writeJsonAtomic(file, cache);
}
