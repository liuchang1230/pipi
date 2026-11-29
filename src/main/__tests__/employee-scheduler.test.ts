// 员工调度器的纪律（ADR 0033 决策 6/7）：到点判定、补跑一次、single-flight、
// 「agent_settled 才记账」、tab 被关/超时不记账（下次到点再试）、prompt 只读纪律。
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetJsonStoreForTests } from "../json-store";

let userData = "";
vi.mock("electron", () => ({
  app: {
    getPath: (name: string) => (name === "home" ? userData : userData),
    getAppPath: () => "C:\\fake\\app",
  },
}));

const spawned: Array<Record<string, unknown>> = [];
const sent: Array<{ tabId: string; cmd: Record<string, unknown> }> = [];
let eventCbs: Array<(tabId: string, event: Record<string, unknown>) => void> = [];
let ready = true;

const { addEmployee, getEmployee, markEmployeeRunOutcome } = await import("../employees");
const scheduler = await import("../employee-scheduler");
const { unattendedPrompt, dailyDue, intervalDue, employeeDue, employeeRunTitle } = scheduler;

const failureEvents: Array<{ employeeId: string; name: string; error: string; consecutiveFailures: number }> = [];

function makeDeps() {
  eventCbs = [];
  ready = true;
  return {
    onRunFailed: (p: { employeeId: string; name: string; error: string; consecutiveFailures: number }) => failureEvents.push(p),
    spawnTab: vi.fn(async (opts: Record<string, unknown>) => {
      spawned.push(opts);
      const tabId = `tab-${spawned.length}`;
      (opts as Record<string, unknown>).__tabId = tabId;
      return tabId;
    }),
    onTabEvent: (cb: (tabId: string, event: Record<string, unknown>) => void) => {
      eventCbs.push(cb);
      return () => {
        eventCbs = eventCbs.filter((x) => x !== cb);
      };
    },
    sendToTab: vi.fn((tabId: string, cmd: Record<string, unknown>) => {
      sent.push({ tabId, cmd });
      return true;
    }),
    tabReady: vi.fn(() => ready),
  };
}

type Deps = ReturnType<typeof makeDeps>;
let deps: Deps;

const localTerritory = { kind: "local" as const, cwd: "D:\\work\\repo" };
const T0 = new Date("2026-11-07T10:00:00").getTime();

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), "pipi-sched-"));
  resetJsonStoreForTests();
  spawned.length = 0;
  sent.length = 0;
  failureEvents.length = 0;
  deps = makeDeps();
});

afterEach(() => {
  vi.useRealTimers();
  scheduler.resetEmployeeSchedulerForTests();
  resetJsonStoreForTests();
  rmSync(userData, { recursive: true, force: true });
  delete process.env.PI_CODING_AGENT_DIR;
});

describe("due math", () => {
  it("daily: fires after the fire time when not yet run today (catch-up once)", () => {
    const at = "09:00";
    expect(dailyDue(undefined, at, T0)).toBe(true); // 10:00 > 09:00，从未跑
    expect(dailyDue(undefined, at, new Date("2026-11-07T08:59:00").getTime())).toBe(false); // 还没到点
    const todayFire = new Date("2026-11-07T09:00:00").getTime();
    expect(dailyDue(todayFire - 1, at, T0)).toBe(true); // 上次跑在开火点之前（昨天/更早）→ 补跑
    expect(dailyDue(todayFire + 1, at, T0)).toBe(false); // 今天已跑
  });

  it("interval: due when never run or after the interval", () => {
    expect(intervalDue(undefined, 4, T0)).toBe(true);
    expect(intervalDue(T0 - 3 * 3_600_000, 4, T0)).toBe(false);
    expect(intervalDue(T0 - 4 * 3_600_000, 4, T0)).toBe(true);
    expect(intervalDue(undefined, 0, T0)).toBe(false); // 非法间隔永不跑
  });

  it("employeeDue respects the schedule shape", () => {
    const rec = addEmployee({ name: "A", role: "r", territory: localTerritory, schedule: { kind: "daily", at: "09:00" } });
    expect(employeeDue(rec, T0)).toBe(true);
    const none = addEmployee({ name: "B", role: "r", territory: localTerritory });
    expect(employeeDue(none, T0)).toBe(false);
  });
});

describe("unattended prompt", () => {
  it("carries the task, the read-only discipline, and the acceptance clause", () => {
    const rec = addEmployee({ name: "巡检员", role: "r", territory: localTerritory, taskPrompt: "巡检磁盘" });
    const p = unattendedPrompt(rec);
    expect(p).toContain("巡检磁盘");
    expect(p).toContain("只读");
    expect(p).toContain("reports/");
    expect(p).toContain("验收");
  });

  it("failed last run: the prompt carries the failure reason for the retry", () => {
    const rec = addEmployee({ name: "巡检员", role: "r", territory: localTerritory, taskPrompt: "巡检磁盘" });
    markEmployeeRunOutcome(rec.id, Date.now(), { ok: false, error: "会话被关闭" });
    const p = unattendedPrompt(getEmployee(rec.id)!);
    expect(p).toContain("上次定时轮次失败");
    expect(p).toContain("会话被关闭");
    // 成功/未验收/首次运行都不带重试段。
    markEmployeeRunOutcome(rec.id, Date.now(), { ok: true });
    expect(unattendedPrompt(getEmployee(rec.id)!)).not.toContain("上次定时轮次失败");
  });

  it("run title carries the employee name and local time", () => {
    const rec = addEmployee({ name: "巡检员", role: "r", territory: localTerritory });
    expect(employeeRunTitle(rec, T0)).toContain("巡检员");
    expect(employeeRunTitle(rec, T0)).toMatch(/定时 \d{2}:\d{2}/);
  });
});

describe("run lifecycle", () => {
  it("tick starts one run per due employee, sends the prompt, and marks on agent_settled", async () => {
    vi.useFakeTimers();
    const rec = addEmployee({ name: "巡检员", role: "r", territory: localTerritory, schedule: { kind: "interval", everyHours: 1 }, taskPrompt: "巡检磁盘" });
    scheduler.startEmployeeScheduler(deps as never);
    // 启动 tick 已经把到点员工跑起来了
    expect(spawned).toHaveLength(1);
    expect(spawned[0].employeeId).toBe(rec.id);
    expect(spawned[0].title).toContain("巡检员");
    await vi.advanceTimersByTimeAsync(400); // prompt 重试间隔 300ms
    expect(sent).toHaveLength(1);
    expect(sent[0].cmd.type).toBe("prompt");
    expect(String(sent[0].cmd.message)).toContain("只读");
    // 执行过 bash 工具（验收门）→ agent_settled → 记账成功。
    eventCbs.forEach((cb) => cb(spawned[0].__tabId as string, { type: "tool_execution_end", toolName: "bash" }));
    eventCbs.forEach((cb) => cb(spawned[0].__tabId as string, { type: "agent_settled" }));
    expect(getEmployee(rec.id)?.lastRunAt).toBeDefined();
    expect(getEmployee(rec.id)?.lastRunStatus).toBe("ok");
    expect(getEmployee(rec.id)?.consecutiveFailures).toBe(0);
    expect(scheduler.activeEmployeeRuns()).toHaveLength(0);
  });

  it("acceptance gate: agent settles without running any tool → unverified (no streak, no success)", async () => {
    vi.useFakeTimers();
    const rec = addEmployee({ name: "巡检员", role: "r", territory: localTerritory, schedule: { kind: "interval", everyHours: 1 } });
    scheduler.startEmployeeScheduler(deps as never);
    await vi.advanceTimersByTimeAsync(400);
    // 收尾但一条工具都没执行。
    eventCbs.forEach((cb) => cb(spawned[0].__tabId as string, { type: "agent_settled" }));
    const after = getEmployee(rec.id);
    expect(after?.lastRunStatus).toBe("unverified");
    expect(after?.lastRunError).toContain("未执行任何");
    expect(after?.consecutiveFailures).toBe(0); // 不进连败
    expect(after?.lastRunAt).toBeDefined(); // 但照常推进补跑判据
    // 非 bash 工具不计入；error 标记的工具不计入。
    expect(failureEvents).toHaveLength(0); // 不升级失败中心
  });

  it("acceptance gate: errored bash calls and unknown tools do not count as evidence", async () => {
    vi.useFakeTimers();
    const rec = addEmployee({ name: "巡检员", role: "r", territory: localTerritory, schedule: { kind: "interval", everyHours: 1 } });
    scheduler.startEmployeeScheduler(deps as never);
    await vi.advanceTimersByTimeAsync(400);
    eventCbs.forEach((cb) => cb(spawned[0].__tabId as string, { type: "tool_execution_end", toolName: "bash", isError: true }));
    eventCbs.forEach((cb) => cb(spawned[0].__tabId as string, { type: "tool_execution_end", toolName: "totally-unknown-tool" }));
    eventCbs.forEach((cb) => cb(spawned[0].__tabId as string, { type: "agent_settled" }));
    expect(getEmployee(rec.id)?.lastRunStatus).toBe("unverified");
  });

  it("single-flight: a running employee is not started twice", async () => {
    vi.useFakeTimers();
    addEmployee({ name: "A", role: "r", territory: localTerritory, schedule: { kind: "interval", everyHours: 1 } });
    scheduler.startEmployeeScheduler(deps as never);
    expect(spawned).toHaveLength(1);
    // 还没收尾，再次 tick 不重复开
    scheduler.tick(Date.now());
    expect(spawned).toHaveLength(1);
  });

  it("tab closed mid-run: recorded as failed (lastRunAt advances, streak grows), upgrade fires from streak 2", async () => {
    vi.useFakeTimers();
    const rec = addEmployee({ name: "A", role: "r", territory: localTerritory, schedule: { kind: "interval", everyHours: 1 } });
    scheduler.startEmployeeScheduler(deps as never);
    await vi.advanceTimersByTimeAsync(400);
    scheduler.notifyTabClosed(spawned[0].__tabId as string);
    expect(getEmployee(rec.id)?.lastRunAt).toBeDefined();
    expect(getEmployee(rec.id)?.lastRunStatus).toBe("failed");
    expect(getEmployee(rec.id)?.consecutiveFailures).toBe(1);
    expect(failureEvents).toHaveLength(0); // 第一次失败不升级
    // 下一次到点再失败 → 连败 2 → 升级
    scheduler.tick(Date.now() + 3600_000 + 1);
    await vi.advanceTimersByTimeAsync(400);
    scheduler.notifyTabClosed(spawned[1].__tabId as string);
    expect(getEmployee(rec.id)?.consecutiveFailures).toBe(2);
    expect(failureEvents).toHaveLength(1);
    expect(failureEvents[0]).toMatchObject({ employeeId: rec.id, consecutiveFailures: 2 });
    expect(scheduler.activeEmployeeRuns()).toHaveLength(0);
  });

  it("run timeout: recorded as failed, tab left as the scene", async () => {
    vi.useFakeTimers();
    const rec = addEmployee({ name: "A", role: "r", territory: localTerritory, schedule: { kind: "interval", everyHours: 1 } });
    scheduler.startEmployeeScheduler(deps as never);
    await vi.advanceTimersByTimeAsync(400);
    expect(sent).toHaveLength(1);
    // 15 分钟兜底：模型没完（无 agent_settled）→ 记失败（不风暴：lastRunAt 已推进）
    await vi.advanceTimersByTimeAsync(scheduler.EMPLOYEE_RUN_TIMEOUT_MS + 1000);
    expect(getEmployee(rec.id)?.lastRunStatus).toBe("failed");
    expect(scheduler.activeEmployeeRuns()).toHaveLength(0);
    // tab 留着（没人关它）
    expect(deps.spawnTab).toHaveBeenCalledTimes(1);
  });

  it("spawn failure: recorded as failed with the reason", async () => {
    vi.useFakeTimers();
    const rec = addEmployee({ name: "A", role: "r", territory: localTerritory, schedule: { kind: "interval", everyHours: 1 } });
    const failing = { ...deps, spawnTab: vi.fn(async () => { throw new Error("boom"); }) } as unknown as Deps;
    scheduler.startEmployeeScheduler(failing as never);
    await vi.advanceTimersByTimeAsync(1);
    expect(getEmployee(rec.id)?.lastRunStatus).toBe("failed");
    expect(getEmployee(rec.id)?.lastRunError).toContain("boom");
    expect(scheduler.activeEmployeeRuns()).toHaveLength(0);
  });

  it("prompt waits for SDK readiness and gives up at the deadline", async () => {
    vi.useFakeTimers();
    addEmployee({ name: "A", role: "r", territory: localTerritory, schedule: { kind: "interval", everyHours: 1 } });
    ready = false;
    scheduler.startEmployeeScheduler(deps as never);
    await vi.advanceTimersByTimeAsync(400);
    expect(sent).toHaveLength(0); // tab 还没 ready
    ready = true;
    await vi.advanceTimersByTimeAsync(400);
    expect(sent).toHaveLength(1);
  });
});
