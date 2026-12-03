/**
 * employee-scheduler.ts — 员工定时任务的 app 侧调度器（ADR 0033 决策 6/7）。
 *
 * 调度器住 app：app 开着才跑；启动后的第一次 tick 自然完成「补跑一次」（判据
 * 是员工条目里持久化的 `lastRunAt`——错过一天也只补一次，不按次数追平）。
 * app 关闭时所有运行随进程消失；`markEmployeeRan` 只在**成功收尾**时写，
 * 所以被用户关掉/超时的轮次下次到点会再试。
 *
 * 运行单元 = 一个真实的员工 tab（复用 tab:create 的完整路径：辖区解析、
 * 人设/播种落位、三通道派发），prompt 在 tab 建好后立即发送：
 * - SDK 通道要等 open 完成（getSdkTab 非空才送）；
 * - RPC 通道 stdin 自 spawn 起就 writable，pi 从启动起持续读 stdin，早发的
 *   prompt 会在初始化完成后被执行。
 * 回合结束的判据是 `agent_settled`（pi 的「这一轮忙完了」事件，两个后端都会
 * 转发）；single-flight：同一员工同时至多一个运行。
 *
 * 「无人值守 = 只读 + 报告」的强制：pi 环境合流器把审批闸环境注入每个 spawn（闸
 * 关着时靠人设的权限边界文本）；任务提示词显式要求「只读辖区、报告写进自己
 * agentDir 的 reports/」。诚实边界：审批策略为 off 时这是文本约束，不是机械
 * 约束——后续可给员工轮次注入专用审批策略。
 */
import { listEmployees, markEmployeeRunOutcome, getEmployee } from "./employees";
import type { EmployeeRecord } from "../shared/employees";
import { debugLog, debugLogWarn } from "./debug-log";
import type { TabSpawnOpts } from "../shared/tab-spawn";

/** tab:create 的参数形状（wire 形状 TabSpawnOpts 的调度器子集）。`remote.path` /
 *  `wsl.path` 在这里必填——调度器总是带着辖区的目录；wire 形状允许省略。 */
export type EmployeeSpawnOpts = Pick<TabSpawnOpts, "cwd" | "employeeId" | "title"> & {
  remote?: { host: string; user: string; port?: number; path: string; agentDir?: string };
  wsl?: { distro: string; path: string };
};

export interface SchedulerDeps {
  /** 开一个员工 tab（index.ts 的 createTabInternal——与用户手开同一条路）。 */
  spawnTab: (opts: EmployeeSpawnOpts) => Promise<string>;
  /** 两个后端转发给渲染层的每一帧都会经过这里（rpc-session / sdk-host 的 tap）。 */
  onTabEvent: (cb: (tabId: string, event: Record<string, unknown>) => void) => () => void;
  /** 发命令到 tab（调度器不认识后端，由 index.ts 注入 sdk/rpc 的分派）。 */
  sendToTab: (tabId: string, cmd: Record<string, unknown>) => boolean;
  /** tab 是否已经能收命令（SDK 通道 open 完成；RPC 通道 spawn 即真）。 */
  tabReady: (tabId: string) => boolean;
  /** 连续失败升级钩子（≥2 次时触发；index.ts 转发到失败中心）。可选——测试不关心。 */
  onRunFailed?: (payload: { employeeId: string; name: string; error: string; consecutiveFailures: number }) => void;
}

interface EmployeeRun {
  runId: string;
  employeeId: string;
  employeeName: string;
  tabId: string | null;
  /** 入队时刻（markEmployeeRan 的值；send 失败/超时/tab 被关都不记账）。 */
  scheduledAt: number;
  /** prompt 已经发出（避免 waitForReady 的重试重复发送）。 */
  promptSent: boolean;
  /** 验收门 v1：本轮 `tool_execution_end` 帧计数（工具名入 VERIFIED_TOOLS 且
   *  无 error 标记才计数；计数 >0 = 有执行依据）。 */
  toolCount: number;
  /** 失败记账用的人话原因（spawn 失败时填）。 */
  failError?: string;
  offTabEvent?: () => void;
}

const activeRuns = new Map<string, EmployeeRun>();
let deps: SchedulerDeps | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null;

// ---- 纯函数（测试钉住） ----------------------------------------------------

function parseDailyAt(at: string): { hour: number; minute: number } | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(at);
  if (!m) return null;
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

/** 每日定时：今天的开火点已过、且 lastRunAt 在它之前（今天还没跑过）→ 到点。
 *  错过 N 天也只满足一次（补跑一次，不追平）。 */
export function dailyDue(lastRunAt: number | undefined, at: string, now: number): boolean {
  const parsed = parseDailyAt(at);
  if (!parsed) return false;
  const fire = new Date(now);
  fire.setHours(parsed.hour, parsed.minute, 0, 0);
  const fireEpoch = fire.getTime();
  if (now < fireEpoch) return false;
  return lastRunAt === undefined || lastRunAt < fireEpoch;
}

/** 间隔定时：从未跑过，或距上次 ≥ 间隔。 */
export function intervalDue(lastRunAt: number | undefined, everyHours: number, now: number): boolean {
  if (!(everyHours >= 1)) return false;
  return lastRunAt === undefined || now - lastRunAt >= everyHours * 3_600_000;
}

export function employeeDue(record: EmployeeRecord, now: number): boolean {
  if (!record.schedule) return false;
  if (record.schedule.kind === "daily") return dailyDue(record.lastRunAt, record.schedule.at, now);
  return intervalDue(record.lastRunAt, record.schedule.everyHours, now);
}

/** 无人值守轮次的提示词：任务来自员工条目（模板默认，用户可改），纪律显式重申。
 *  验收段（2026-11-29 验收门 v1）：报告必须有一节「验收」，列出本轮真实执行过
 *  的检查命令与结果——调度器会用「本轮执行过 bash 类工具且无错误」机械核对；
 *  一条命令都没跑的报告会被记为「未验收」。 */
export function unattendedPrompt(record: EmployeeRecord): string {
  const task = record.taskPrompt?.trim() || "按你的岗位对辖区做一次例行检查";
  const retry = record.lastRunStatus === "failed" && record.lastRunError
    ? [`上次定时轮次失败，原因：${record.lastRunError.slice(0, 200)}。这次先确认那个问题是否已解决，再继续例行任务。`]
    : [];
  return [
    `（无人值守轮次）${task}。`,
    ...retry,
    "纪律：只读辖区，不修改任何文件；把结论写进你自己 agentDir 的 reports/ 目录，文件名带日期时间（如 reports/2026-11-07-0900.md）；有需要人来决定的事，写进报告的「待决定」一节。",
    "验收：报告末尾必须有一节「验收」，逐条列出本轮真实执行过的检查命令（或工具）及其结果；一条都没执行的话，这轮会被记为「未验收」而不是完成。",
  ].join("\n");
}

export function employeeRunTitle(record: EmployeeRecord, now: number): string {
  const d = new Date(now);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${record.name} · 定时 ${hh}:${mm}`;
}

function spawnOptsFor(record: EmployeeRecord, now: number): EmployeeSpawnOpts {
  const title = employeeRunTitle(record, now);
  if (record.territory.kind === "local") {
    return { cwd: record.territory.cwd, employeeId: record.id, title };
  }
  if (record.territory.kind === "wsl") {
    return { cwd: record.territory.cwd, employeeId: record.id, wsl: { distro: record.territory.distro, path: record.territory.cwd }, title };
  }
  return {
    cwd: record.territory.path,
    employeeId: record.id,
    title,
    remote: { host: record.territory.host, user: record.territory.user, port: record.territory.port, path: record.territory.path, agentDir: record.territory.agentDir },
  };
}

// ---- 运行生命周期 -----------------------------------------------------------

/** 单员工兜底：一轮最多等这么久；到点放弃跟踪（tab 留着当现场），不记账。 */
export const EMPLOYEE_RUN_TIMEOUT_MS = 15 * 60_000;
/** prompt 发送的等待上限（SDK open 通常 <2s）。 */
const PROMPT_READY_TIMEOUT_MS = 15_000;

/** 验收门 v1（2026-11-29）：「成功」的判据从 agent 收尾升级为收尾**且有执行
 *  依据**。观察本轮的 `tool_execution_end` 帧：执行过至少一个 bash 类工具且
 *  没有 error 标记 → 有依据；一个都没执行 → `unverified`（不进连败，但也不算
 *  成功）。调度器已经从 tab-events 看得到这些帧（与 renderer 同一份），零后端
 *  改动；不解析命令文本、不做白名单——那是下一拍的策略面，这拍只看「动没动
 *  手」。 */
const VERIFIED_TOOLS = new Set(["bash", "execute", "read", "grep", "find", "ls", "glob"]);

function finishRun(run: EmployeeRun, reason: "settled" | "closed" | "timeout", outcome: "success" | "abandoned"): void {
  if (run.offTabEvent) {
    run.offTabEvent();
    run.offTabEvent = undefined;
  }
  if (activeRuns.get(run.employeeId) === run) activeRuns.delete(run.employeeId);
  if (outcome === "success") {
    if (run.toolCount > 0) {
      markEmployeeRunOutcome(run.employeeId, run.scheduledAt, { ok: true });
      debugLog("employee", `[employee] 定时轮次完成：${run.employeeName}（${Math.round((Date.now() - run.scheduledAt) / 1000)}s，执行 ${run.toolCount} 个工具）`);
    } else {
      markEmployeeRunOutcome(run.employeeId, run.scheduledAt, { ok: false, status: "unverified", error: "整轮未执行任何检查命令（报告无执行依据）" });
      debugLogWarn("employee", `[employee] 轮次未验收：${run.employeeName} —— agent 收尾但未执行任何工具`);
    }
    return;
  }
  // 失败（tab 被关 / 超时 / spawn 失败）也记账：推进 lastRunAt（否则每个 tick
  // 重新触发同一个坏任务——风暴），累计连败并升级（≥2 次弹失败中心）。
  const error = run.failError ?? `轮次未完成（${reason === "timeout" ? "超时" : reason === "closed" ? "会话被关闭" : "未收尾"}）`;
  markEmployeeRunOutcome(run.employeeId, run.scheduledAt, { ok: false, error });
  // 记账**后**读：consecutiveFailures 是自增后的值（先读会拿到上一轮的旧值）。
  const streak = getEmployee(run.employeeId)?.consecutiveFailures ?? 0;
  debugLogWarn("employee", `[employee] 轮次失败（${reason}）：${run.employeeName} —— 连败 ${streak} 次${error ? `：${error}` : ""}`);
  if (streak >= 2) {
    deps?.onRunFailed?.({ employeeId: run.employeeId, name: run.employeeName, error, consecutiveFailures: streak });
  }
}

/** 发 prompt：等 tab 能收命令（SDK open 完成）再送；失败留下 run（超时兜底会收）。 */
function sendPrompt(run: EmployeeRun, record: EmployeeRecord): void {
  if (!deps || run.promptSent) return;
  const deadline = Date.now() + PROMPT_READY_TIMEOUT_MS;
  const attempt = (): void => {
    if (run.promptSent || !deps || !run.tabId) return;
    if (deps.tabReady(run.tabId)) {
      run.promptSent = true;
      const ok = deps.sendToTab(run.tabId, { type: "prompt", message: unattendedPrompt(record) });
      if (!ok) debugLogWarn("employee", `[employee] prompt 发送失败：${run.employeeName}（tab 留存待查）`);
      return;
    }
    if (Date.now() > deadline) {
      debugLogWarn("employee", `[employee] tab 迟迟不就绪，放弃发送：${run.employeeName}`);
      return;
    }
    setTimeout(attempt, 300);
  };
  attempt();
}

function startRun(record: EmployeeRecord, now: number): void {
  if (!deps) return;
  if (activeRuns.has(record.id)) return; // single-flight
  const run: EmployeeRun = {
    runId: `${record.id}:${now}`,
    employeeId: record.id,
    employeeName: record.name,
    tabId: null,
    scheduledAt: now,
    promptSent: false,
    toolCount: 0,
  };
  activeRuns.set(record.id, run);
  run.offTabEvent = deps.onTabEvent((tabId, event) => {
    if (run.tabId !== tabId) return;
    if (event.type === "tool_execution_end") {
      const toolName = typeof event.toolName === "string" ? event.toolName.toLowerCase() : "";
      if (VERIFIED_TOOLS.has(toolName) && event.isError !== true) run.toolCount += 1;
      return;
    }
    if (event.type === "agent_settled") finishRun(run, "settled", "success");
  });
  void deps
    .spawnTab(spawnOptsFor(record, now))
    .then((tabId) => {
      run.tabId = tabId;
      sendPrompt(run, record);
      // T1 兜底：一轮 15 分钟还没收尾就放弃跟踪（不记账；tab 留给用户看现场）。
      setTimeout(() => {
        if (activeRuns.get(run.employeeId) === run) finishRun(run, "timeout", "abandoned");
      }, EMPLOYEE_RUN_TIMEOUT_MS);
    })
    .catch((e) => {
      run.failError = `会话创建失败：${e instanceof Error ? e.message : String(e)}`.slice(0, 300);
      debugLogWarn("employee", `[employee] tab 创建失败：${record.name}: ${e instanceof Error ? e.message : String(e)}`);
      finishRun(run, "closed", "abandoned");
    });
}

/** 一次调度 tick：所有到点的员工各起一个运行（启动后的第一次 tick 就是补跑）。 */
export function tick(now = Date.now(), records: EmployeeRecord[] = listEmployees()): number {
  let started = 0;
  for (const record of records) {
    if (!employeeDue(record, now)) continue;
    if (activeRuns.has(record.id)) continue;
    startRun(record, now);
    started += 1;
  }
  return started;
}

// ---- 生命周期 ---------------------------------------------------------------

const TICK_MS = 30_000;

export function startEmployeeScheduler(d: SchedulerDeps): void {
  deps = d;
  if (tickTimer) clearInterval(tickTimer);
  void tick();
  tickTimer = setInterval(() => void tick(), TICK_MS);
}

function stopEmployeeScheduler(): void {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  for (const run of [...activeRuns.values()]) finishRun(run, "closed", "abandoned");
  deps = null;
}

/** tab:close 的挂钩：运行中的 tab 被关 = 轮次作废（不记账，下次到点再试）。 */
export function notifyTabClosed(tabId: string): void {
  for (const run of [...activeRuns.values()]) {
    if (run.tabId === tabId) finishRun(run, "closed", "abandoned");
  }
}

export function activeEmployeeRuns(): Array<{ employeeId: string; tabId: string | null; scheduledAt: number }> {
  return [...activeRuns.values()].map((r) => ({ employeeId: r.employeeId, tabId: r.tabId, scheduledAt: r.scheduledAt }));
}

export function resetEmployeeSchedulerForTests(): void {
  stopEmployeeScheduler();
  deps = null;
}
