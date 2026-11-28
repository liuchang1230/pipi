/**
 * read-budget — 「打开一次会话读多深」的唯一决策点（ADR 0012 的 2026-11-04 补记）。
 *
 * 这里钉住的是三件会静默出错的事：
 *   1. **首开的保守值按通道给**：本机不受约束，SFTP/ssh 按实测下限 1.1MB/s 起步。
 *      给错了不会报错，只会让第一次打开卡 3 秒（正是这条改动要消除的）。
 *   2. **下限是 60 条消息**（= 渲染层 AUTO_CEILING）：预算算出来的总字节必须给得下
 *      60 条 × 每条的字节，否则读者贴底时铺不满，看起来像消息丢了。
 *   3. **上限是「最大等待」**：慢链路上「至少 60 条」会变成卡死，所以地板让位给等待上限。
 *
 * 记账（EWMA）也被钉住：坏样本不许污染信念，而且同一台服务器的不同项目目录共享一份
 * 速率（速率属于链路，不属于浏览根）。
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  __resetReadBudgetForTests,
  channelKeyOf,
  describeReadBudget,
  planRead,
  recordRead,
  READ_LATENCY_TARGET_MS,
  READ_MAX_WAIT_MS,
  READ_MIN_PAGE_BYTES,
} from "../read-budget";
import { sftpTarget, sshTarget, localTarget, wslTarget, type Target } from "../target-fs";
import { PAGE_BUDGET } from "../../shared/session-page";
import { TRANSCRIPT_READ_FLOOR_MESSAGES } from "../../shared/transcript";

const sftp = (path = "~", host = "example.test"): Target =>
  sftpTarget({ host, user: "u", port: 22, password: "x" }, path);
const ssh = (): Target => sshTarget({ host: "example.test", user: "u" }, "~");

beforeEach(() => {
  __resetReadBudgetForTests();
});

describe("首开的保守值", () => {
  it("SFTP 按实测下限起步：首屏页 ≈ 1.2s × 1.1MB/s，且不小于一页下限", () => {
    const plan = planRead(sftp());
    expect(plan.latencyTargetMs).toBe(READ_LATENCY_TARGET_MS);
    expect(plan.bytesPerMs).toBe(1_100);
    // 1200ms × 1100B/ms = 1.32MB
    expect(plan.firstPageBytes).toBe(1_320_000);
    expect(plan.firstPageBytes).toBeGreaterThanOrEqual(READ_MIN_PAGE_BYTES);
    // 页引擎三个维度一起缩：只缩 maxBytes 的话，400 条照样把 3MB 读回来。
    expect(plan.budget.maxPageBytes).toBe(plan.firstPageBytes);
    expect(plan.budget.maxBytes).toBeLessThanOrEqual(plan.firstPageBytes);
    expect(plan.budget.hardMaxBytes).toBeLessThanOrEqual(plan.firstPageBytes);
  });

  it("总封顶给得下 60 条（这是「首屏铺得满」的下限，不是延迟目标）", () => {
    const plan = planRead(sftp());
    const floorBytes = TRANSCRIPT_READ_FLOOR_MESSAGES * plan.bytesPerMessage;
    expect(plan.totalBytes).toBeGreaterThanOrEqual(floorBytes);
    expect(plan.totalBytes).toBeGreaterThan(plan.firstPageBytes); // 先小后补：还有第二页的余量
  });

  it("本机不受约束：首屏页就是 PAGE_BUDGET 的上限", () => {
    const plan = planRead(localTarget("/tmp"));
    expect(plan.firstPageBytes).toBe(PAGE_BUDGET.maxPageBytes);
    expect(plan.budget.maxPageBytes).toBe(PAGE_BUDGET.maxPageBytes);
    expect(plan.totalBytes).toBeGreaterThanOrEqual(PAGE_BUDGET.maxPageBytes * 6 - 1);
  });

  it("WSL 走 UNC，按已知快档给（不是远端那一档）", () => {
    const plan = planRead(wslTarget("Ubuntu", "/home/u"));
    expect(plan.bytesPerMs).toBeGreaterThan(10_000);
    expect(plan.firstPageBytes).toBe(PAGE_BUDGET.maxPageBytes);
  });

  it("ssh（`cat` 通道）与 SFTP 分开记账：同一条链路但读法不同", () => {
    expect(channelKeyOf(ssh())).not.toBe(channelKeyOf(sftp()));
  });
});

describe("显式请求当下限（ADR 0012 的「请求为准」不许因预算失效）", () => {
  it("请求 300 条时总封顶按 300 条给", () => {
    const small = planRead(sftp());
    const asked = planRead(sftp(), { floorMessages: 300 });
    expect(asked.totalBytes).toBeGreaterThan(small.totalBytes);
    expect(asked.totalBytes).toBeGreaterThanOrEqual(300 * asked.bytesPerMessage);
    expect(asked.floorMessages).toBe(300);
  });

  it("请求低于 60 时仍按 60 给（渲染层的自动铺足是硬契约）", () => {
    const plan = planRead(sftp(), { floorMessages: 10 });
    expect(plan.floorMessages).toBe(TRANSCRIPT_READ_FLOOR_MESSAGES);
  });
});

describe("记账（EWMA）", () => {
  it("一次快的读把下一次的深度抬上去", () => {
    const before = planRead(sftp());
    recordRead(sftp(), { bytes: 3_000_000, ms: 300, messages: 109 }); // 10MB/s
    const after = planRead(sftp());
    expect(after.bytesPerMs).toBeGreaterThan(before.bytesPerMs);
    expect(after.firstPageBytes).toBeGreaterThan(before.firstPageBytes);
    expect(describeReadBudget(sftp()).fresh).toBe(false);
    expect(describeReadBudget(sftp()).rateSamples).toBe(1);
  });

  it("一次慢的读把下一次的深度压下去", () => {
    const before = planRead(sftp());
    recordRead(sftp(), { bytes: 3_000_000, ms: 6_000, messages: 109 }); // 500KB/s
    const after = planRead(sftp());
    expect(after.bytesPerMs).toBeLessThan(before.bytesPerMs);
    expect(after.firstPageBytes).toBeLessThan(before.firstPageBytes);
  });

  it("坏样本不污染信念（没有字节 / 没有耗时 / 样本太小）", () => {
    recordRead(sftp(), { bytes: 0, ms: 100, messages: 3 });
    recordRead(sftp(), { bytes: 3_000_000, ms: 0, messages: 109 });
    recordRead(sftp(), { bytes: 1_000, ms: 5, messages: 1 }); // 小于 MIN_SAMPLE_BYTES
    const stats = describeReadBudget(sftp());
    expect(stats.fresh).toBe(true);
    expect(stats.rateSamples).toBe(0);
    expect(stats.densitySamples).toBe(0);
  });

  it("速率属于链路，不属于浏览根：同一台服务器两个项目共享一份记账", () => {
    recordRead(sftp("/proj/a"), { bytes: 3_000_000, ms: 300, messages: 109 });
    expect(describeReadBudget(sftp("/proj/b")).rateSamples).toBe(1);
    expect(channelKeyOf(sftp("/proj/a"))).toBe(channelKeyOf(sftp("/proj/b")));
  });

  it("密度随消息长度变化：同样的字节、更少的消息 → 每条的字节更多", () => {
    recordRead(sftp(), { bytes: 3_000_000, ms: 400, messages: 100 });
    const dense = planRead(sftp()).bytesPerMessage;
    __resetReadBudgetForTests();
    recordRead(sftp(), { bytes: 3_000_000, ms: 400, messages: 300 });
    const sparse = planRead(sftp()).bytesPerMessage;
    expect(dense).toBeGreaterThan(sparse);
  });
});

describe("上限是「最大等待」：慢到离谱时地板让位", () => {
  it("30KB/s 的链路上不为了凑 60 条去等 55 秒", () => {
    // 3MB / 100 秒 = 30KB/s
    recordRead(sftp(), { bytes: 3_000_000, ms: 100_000, messages: 100 });
    const plan = planRead(sftp());
    const waitBytes = READ_MAX_WAIT_MS * plan.bytesPerMs;
    expect(plan.totalBytes).toBeLessThanOrEqual(Math.max(READ_MIN_PAGE_BYTES, waitBytes) + 1);
    // 一页的下限仍在：页小到切不出一条完整行时，快的是降级而不是加载。
    expect(plan.firstPageBytes).toBeGreaterThanOrEqual(READ_MIN_PAGE_BYTES);
    expect(plan.totalBytes).toBeGreaterThanOrEqual(plan.firstPageBytes);
  });
});
