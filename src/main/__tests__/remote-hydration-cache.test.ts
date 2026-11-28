/**
 * remote-hydration-cache —— 按 (path, size) 复用远端会话的标签。
 *
 * 第一性原理：侧栏一行只要 ~100 字节（名字/首条 + 条数），现在为了它下载 128 KiB 正文。
 * 而这些字节在两次打开之间通常一个都没变（会话文件 append-only，`size` 免费来自 readdir），
 * 所以最优是**已经算过的答案不要重算**。这里的用例钉住三条纪律：
 *   1. 只填空（内存里的新鲜值永远优先）；
 *   2. size 必须相等（追加一定改 size；等长改写是已知洞）；
 *   3. 有界（目录 LRU + 单目录行数封顶 + 按当前列表裁剪）。
 */
import { describe, expect, it } from "vitest";
import {
  MAX_DIRS,
  MAX_ROWS_PER_DIR,
  applyCachedLabels,
  emptyHydrationCache,
  parseHydrationCache,
  pruneLabels,
  rememberLabels,
  touchDir,
  type DirLabels,
} from "../remote-hydration-cache";

const row = (path: string, size: number, over: Partial<{ name: string | null; firstMessage: string; messageCount: number }> = {}) => ({
  path,
  size,
  name: null as string | null,
  firstMessage: "",
  messageCount: 0,
  ...over,
});

describe("applyCachedLabels：只填空、且 size 相同", () => {
  const labels: DirLabels = {
    "/a.jsonl": { size: 100, name: null, firstMessage: "旧的问候", messageCount: 7 },
    "/b.jsonl": { size: 200, name: "改过名", firstMessage: "", messageCount: 3 },
  };

  it("size 相同 → 命中，行立刻有内容（不必再读服务器）", () => {
    const out = applyCachedLabels([row("/a.jsonl", 100)], labels);
    expect(out[0]).toMatchObject({ firstMessage: "旧的问候", messageCount: 7 });
  });

  it("size 变了（追加过消息/改过名）→ 不命中，交给水合重读", () => {
    const out = applyCachedLabels([row("/a.jsonl", 120)], labels);
    expect(out[0]).toMatchObject({ firstMessage: "", messageCount: 0 });
  });

  it("行已经有内容 → 一个字都不动（内存里的新鲜值优先）", () => {
    const fresh = row("/a.jsonl", 100, { firstMessage: "内存里的新值", messageCount: 9 });
    const out = applyCachedLabels([fresh], labels);
    expect(out[0]).toBe(fresh);
  });

  it("没有命中时返回**同一个数组**（调用方据此避免无谓重渲染）", () => {
    const rows = [row("/zzz.jsonl", 1)];
    expect(applyCachedLabels(rows, labels)).toBe(rows);
    expect(applyCachedLabels(rows, undefined)).toBe(rows);
  });
});

describe("rememberLabels / pruneLabels", () => {
  it("只记已经水合的行（未水合的行什么都没证明）", () => {
    const labels = rememberLabels(undefined, [row("/a.jsonl", 5, { firstMessage: "hi", messageCount: 1 }), row("/b.jsonl", 5)]);
    expect(Object.keys(labels)).toEqual(["/a.jsonl"]);
    expect(labels["/a.jsonl"]).toEqual({ size: 5, name: null, firstMessage: "hi", messageCount: 1 });
  });

  it("单目录行数封顶（超出只是不缓存，不影响正确性）", () => {
    const many = Array.from({ length: MAX_ROWS_PER_DIR + 25 }, (_, i) => row(`/s${String(i).padStart(4, "0")}.jsonl`, 10, { firstMessage: "x", messageCount: 1 }));
    const labels = rememberLabels(undefined, many);
    expect(Object.keys(labels)).toHaveLength(MAX_ROWS_PER_DIR);
  });

  it("按当前列表裁剪：删掉的会话不留下假名字", () => {
    const labels: DirLabels = {
      "/a.jsonl": { size: 1, name: null, firstMessage: "a", messageCount: 1 },
      "/gone.jsonl": { size: 2, name: null, firstMessage: "gone", messageCount: 1 },
    };
    expect(Object.keys(pruneLabels(labels, ["/a.jsonl"])!)).toEqual(["/a.jsonl"]);
    // 没变化时返回同一个对象
    expect(pruneLabels(labels, ["/a.jsonl", "/gone.jsonl"])).toBe(labels);
  });
});

describe("目录 LRU 与坏文件", () => {
  it("目录数封顶：最久未用的被淘汰", () => {
    let cache = emptyHydrationCache();
    for (let i = 0; i < MAX_DIRS + 3; i += 1) {
      cache = touchDir(cache, `dir-${i}`, 1000 + i);
      cache.dirs[`dir-${i}`] = {};
    }
    expect(Object.keys(cache.dirs)).toHaveLength(MAX_DIRS);
    expect(cache.dirs["dir-0"]).toBeUndefined(); // 最旧的三个被淘汰
    expect(cache.dirs[`dir-${MAX_DIRS + 2}`]).toBeDefined();
  });

  it("形状不认识 → 当空缓存重来（坏结构绝不当数据用）", () => {
    expect(parseHydrationCache(null)).toEqual(emptyHydrationCache());
    expect(parseHydrationCache({ version: 9, dirs: {} })).toEqual(emptyHydrationCache());
    expect(parseHydrationCache({ version: 1, dirs: { d: {} } })).toEqual({ version: 1, dirs: { d: {} }, usedAt: {} });
  });
});
