/**
 * session-hydration —— 「这一行水合了没有」与「下一批读哪几行」。
 *
 * 这些用例钉住的是 2026-11-05 那次改动的原因：进度**按行**，不按水位。
 * 水位线（"前 N 行已水合"）在集合一变时就归零，于是新建一个会话会让整个项目
 * 重新水合（真机 65 个会话 = 9 批 / 3.6s）。按行判定后，增删一行只影响一行。
 */
import { describe, expect, it } from "vitest";
import { hydratedCountOf, needsHydration, nextHydrationBatch, pendingHydration } from "../session-hydration";

const raw = (path: string) => ({ path, name: null, firstMessage: "", messageCount: 0 });
const done = (path: string, extra: Partial<{ name: string | null; firstMessage: string; messageCount: number }> = {}) => ({
  path,
  name: "名字" as string | null,
  firstMessage: "第一条",
  messageCount: 3,
  ...extra,
});

describe("needsHydration：只看这一行自己的数据", () => {
  it("三样全空才算待水合", () => {
    expect(needsHydration(raw("a"))).toBe(true);
    expect(needsHydration(done("a"))).toBe(false);
    // 任何一项有内容就说明读过一次了
    expect(needsHydration(raw("a") as never | ReturnType<typeof raw> & { name: string | null })).toBe(true);
    expect(needsHydration({ path: "a", name: "有名字", firstMessage: "", messageCount: 0 })).toBe(false);
    expect(needsHydration({ path: "a", name: null, firstMessage: "有首条", messageCount: 0 })).toBe(false);
    expect(needsHydration({ path: "a", name: null, firstMessage: "", messageCount: 2 })).toBe(false);
  });
});

describe("进度不再是一条水位线", () => {
  it("集合新增一行时，其余行的「已水合」不受影响", () => {
    const before = [done("a"), done("b")];
    // 新建一个会话：它在列表里是新的、空的；旧的 a/b 仍是 done。
    const after = [raw("c"), done("a"), done("b")];
    expect(hydratedCountOf(before)).toBe(2);
    expect(hydratedCountOf(after)).toBe(2);
    // 只剩新那一行待水合 —— 不是「全部重来」。
    expect(pendingHydration(after).map((s) => s.path)).toEqual(["c"]);
  });

  it("集合删除一行时同理", () => {
    const before = [done("a"), done("b"), done("c")];
    const after = before.filter((s) => s.path !== "b");
    expect(hydratedCountOf(after)).toBe(2);
    expect(pendingHydration(after)).toEqual([]);
  });
});

describe("pendingHydration / nextHydrationBatch", () => {
  const many = Array.from({ length: 10 }, (_, i) => raw(`s${i}`));

  it("保持原顺序，并跳过 attempted（失败过的行不会变成热循环）", () => {
    const attempted = new Set(["s1", "s3"]);
    expect(pendingHydration(many, attempted).map((s) => s.path)).toEqual(["s0", "s2", "s4", "s5", "s6", "s7", "s8", "s9"]);
  });

  it("一轮都没水合过时先读一屏（headLimit），之后每批 batchSize", () => {
    expect(nextHydrationBatch(many, { headLimit: 5, batchSize: 2 }).map((s) => s.path)).toEqual(["s0", "s1", "s2", "s3", "s4"]);
    const half = [done("s0"), done("s1"), ...many.slice(2)];
    expect(nextHydrationBatch(half, { headLimit: 5, batchSize: 2 }).map((s) => s.path)).toEqual(["s2", "s3"]);
  });

  it("全部水合完 → 空批（调度器据此把这一项移出队列）", () => {
    const finished = many.map((s) => done(s.path));
    expect(nextHydrationBatch(finished, { headLimit: 5, batchSize: 2 })).toEqual([]);
  });

  it("坏行全部 attempted → 空批，而不是每轮空跑一次", () => {
    const attempted = new Set(many.map((s) => s.path));
    expect(nextHydrationBatch(many, { headLimit: 5, batchSize: 2, attempted })).toEqual([]);
  });
});
