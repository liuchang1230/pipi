/**
 * employees.ts — 员工实体的权威存储（GLOSSARY「员工」；ADR 0033）。
 *
 * 一个员工 = 独立 agentDir + 人设 + 辖区 + 可选定时。本模块只拥有「实体记录」：
 * 记录住在 `<userData>/employees.json`（json-store 纪律：原子写、损坏封锁、
 * 损坏必须上报），员工自己的 agentDir 在 `<userData>/employees/<id>/`（本机；
 * 远程员工沿用 ADR 0018 的隔离 agentDir 通路，在派发侧解析）。
 *
 * 类型与校验住 `src/shared/employees.ts`（main 与 renderer 同一套校验，
 * ADR 0027 的精神）。刻意不在本模块的：定时调度（app 开着才跑，接在 app 侧
 * 调度器）、人设文件的三段式内容（模板层）、记忆/报告的读取（那些是员工
 * agentDir 里的文件，员工自写自管，app 只读展示——见 GLOSSARY「记忆」「报告」）。
 */
import { app } from "electron";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { readJsonRecoverable, writeJsonAtomic, onCorruptReport } from "./json-store";
import {
  validateEmployeeTerritory as validateTerritory,
  validateEmployeeSchedule as validateSchedule,
  type EmployeeRecord,
  type EmployeeListItem,
  type NewEmployee,
  type EmployeePatch,
} from "../shared/employees";

export type {
  EmployeeTerritory,
  EmployeeSchedule,
  EmployeeRecord,
  EmployeeListItem,
  NewEmployee,
  EmployeePatch,
} from "../shared/employees";

function employeesFile(): string {
  return join(app.getPath("userData"), "employees.json");
}

/** 本机员工 agentDir 根：`<userData>/employees/<id>/`。 */
export function employeeAgentDirRoot(): string {
  return join(app.getPath("userData"), "employees");
}

export function employeeAgentDir(id: string): string {
  return join(employeeAgentDirRoot(), id);
}

/** 读失败 ≠ 不存在：坏文件由 json-store 封锁写入并上报，列表回空但绝不写回。 */
function readEmployees(): EmployeeRecord[] {
  return readJsonRecoverable<EmployeeRecord[]>(employeesFile(), [], (raw) => {
    if (!Array.isArray(raw)) return null;
    const out: EmployeeRecord[] = [];
    for (const item of raw) {
      if (typeof item !== "object" || item === null) return null;
      const e = item as Record<string, unknown>;
      if (typeof e.id !== "string" || typeof e.name !== "string" || typeof e.role !== "string") return null;
      const territory = validateTerritory(e.territory);
      if (!territory) return null;
      out.push({
        id: e.id,
        name: e.name,
        role: e.role,
        territory,
        schedule: e.schedule === undefined ? undefined : (validateSchedule(e.schedule) ?? undefined),
        taskPrompt: typeof e.taskPrompt === "string" ? e.taskPrompt : undefined,
        createdAt: typeof e.createdAt === "number" ? e.createdAt : 0,
        updatedAt: typeof e.updatedAt === "number" ? e.updatedAt : 0,
        lastRunAt: typeof e.lastRunAt === "number" ? e.lastRunAt : undefined,
        lastRunStatus: e.lastRunStatus === "ok" || e.lastRunStatus === "failed" || e.lastRunStatus === "unverified" ? e.lastRunStatus : undefined,
        lastRunError: typeof e.lastRunError === "string" ? e.lastRunError : undefined,
        consecutiveFailures: typeof e.consecutiveFailures === "number" ? e.consecutiveFailures : undefined,
      });
    }
    return out;
  }).value;
}

function writeEmployees(list: EmployeeRecord[]): void {
  writeJsonAtomic(employeesFile(), list);
}

export function listEmployees(): EmployeeListItem[] {
  return readEmployees().map((e) => ({
    ...e,
    // 远程员工的 agentDir 在目标机上（`<remoteAgentDir>/employees/<id>`），
    // 本机解析不到，列表里只给本机员工的实体路径。
    agentDir: e.territory.kind === "remote" ? undefined : employeeAgentDir(e.id),
  }));
}

export function getEmployee(id: string): EmployeeRecord | undefined {
  return readEmployees().find((e) => e.id === id);
}

/** 建员工：agentDir 目录随实体创建（人设/记忆/报告的内容由后续层写）。 */
export function addEmployee(input: NewEmployee): EmployeeListItem {
  const name = input.name.trim();
  if (!name) throw new Error("员工需要一个名字");
  const territory = validateTerritory(input.territory);
  if (!territory) throw new Error("辖区不完整：需要本机目录、WSL 发行版或远程目标");
  const schedule = input.schedule === undefined ? undefined : validateSchedule(input.schedule) ?? undefined;
  if (input.schedule !== undefined && !schedule) throw new Error("定时格式不对：daily 需要 HH:MM，interval 需要 1–168 小时");
  const now = Date.now();
  const record: EmployeeRecord = {
    id: `employee-${now}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    role: input.role.trim(),
    territory,
    schedule,
    taskPrompt: input.taskPrompt?.trim() || undefined,
    createdAt: now,
    updatedAt: now,
  };
  const list = readEmployees();
  list.push(record);
  writeEmployees(list);
  if (territory.kind !== "remote" && !existsSync(employeeAgentDir(record.id))) {
    mkdirSync(employeeAgentDir(record.id), { recursive: true });
  }
  return { ...record, agentDir: territory.kind === "remote" ? undefined : employeeAgentDir(record.id) };
}

export function updateEmployee(id: string, patch: EmployeePatch): EmployeeListItem | undefined {
  const list = readEmployees();
  const existing = list.find((e) => e.id === id);
  if (!existing) return undefined;
  if (patch.name !== undefined) {
    const name = patch.name.trim();
    if (!name) throw new Error("员工名字不能为空");
    existing.name = name;
  }
  if (patch.role !== undefined) existing.role = patch.role.trim();
  if (patch.schedule !== undefined) {
    if (patch.schedule === null) {
      existing.schedule = undefined;
    } else {
      const schedule = validateSchedule(patch.schedule);
      if (!schedule) throw new Error("定时格式不对：daily 需要 HH:MM，interval 需要 1–168 小时");
      existing.schedule = schedule;
    }
  }
  if (patch.taskPrompt !== undefined) existing.taskPrompt = patch.taskPrompt === null ? undefined : patch.taskPrompt.trim() || undefined;
  existing.updatedAt = Date.now();
  writeEmployees(list);
  return { ...existing, agentDir: existing.territory.kind === "remote" ? undefined : employeeAgentDir(existing.id) };
}

/** 删除员工：只删实体记录（agentDir 里是员工自写的记忆与报告，留给用户处置）。 */
export function deleteEmployee(id: string): boolean {
  const list = readEmployees();
  const next = list.filter((e) => e.id !== id);
  if (next.length === list.length) return false;
  writeEmployees(next);
  return true;
}

/**
 * 定时执行后记账（补跑判据 + 状态面 + 连败升级的权威来源）。
 * 成功与失败**都**推进 lastRunAt：失败轮次不记账会让每个 tick 重新触发同一
 * 个坏任务（风暴）；补跑语义由 lastRunStatus=failed 在下次成功时自然满足。
 *
 * `unverified`（验收门 v1，2026-11-29）：agent 收尾了但整个轮次没有执行过
 * 任何 bash 类工具——报告没有执行依据。推进 lastRunAt（照常补跑），但不进
 * 连败（不是失败，是证据不足）；lastRunError 带原因供状态面展示。
 */
export function markEmployeeRunOutcome(
  id: string,
  at: number,
  outcome: { ok: boolean; error?: string; status?: "ok" | "failed" | "unverified" },
): boolean {
  const list = readEmployees();
  const existing = list.find((e) => e.id === id);
  if (!existing) return false;
  existing.lastRunAt = at;
  existing.lastRunStatus = outcome.status ?? (outcome.ok ? "ok" : "failed");
  if (existing.lastRunStatus === "unverified") {
    // 证据不足：不算失败（连败清零——之前若有真失败也不该由这轮赎），但也不算
    // 成功（错误留面）。
    existing.lastRunError = outcome.error?.slice(0, 300);
    existing.consecutiveFailures = 0;
    existing.updatedAt = Date.now();
    writeEmployees(list);
    return true;
  }
  if (outcome.ok) {
    existing.lastRunError = undefined;
    existing.consecutiveFailures = 0;
  } else {
    existing.lastRunError = outcome.error?.slice(0, 300);
    existing.consecutiveFailures = (existing.consecutiveFailures ?? 0) + 1;
  }
  existing.updatedAt = Date.now();
  writeEmployees(list);
  return true;
}

/** 损坏上报接到主进程统一通道（index.ts 启动时 drain）。 */
export function onEmployeesCorrupt(listener: (report: { file: string; reason: string }) => void): () => void {
  return onCorruptReport((report) => {
    if (report.file === employeesFile()) listener(report);
  });
}
